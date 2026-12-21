import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { isPlainObject, readSmallJsonFile, worklogDir, writeWorklogJson } from './worklog-files'

const DAY_MS = 24 * 60 * 60_000
let bootId: string | null | undefined

export interface CaptureClock {
  bootId: string
  elapsedMs: number
  source?: 'linux-uptime'
}

export interface ServerClock {
  serverTime: number
  captureClock?: CaptureClock
  unverifiedExpiryUntil?: number
  wallClockBehind?: boolean
}

export function readCaptureClock(): CaptureClock | undefined {
  if (bootId === undefined) {
    try {
      const value = process.platform === 'darwin'
        ? execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
            encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
          })
        : process.platform === 'linux' ? fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8') : ''
      bootId = /^[a-fA-F0-9-]{36}$/.test(value.trim()) ? value.trim() : null
    } catch {
      bootId = null
    }
  }
  if (!bootId) return undefined
  if (process.platform === 'linux') {
    try {
      // /proc/uptime includes time spent suspended.
      const [seconds] = fs.readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/, 1)
      const elapsedMs = Math.round(Number(seconds) * 1000)
      if (seconds && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0) {
        return { bootId, elapsedMs, source: 'linux-uptime' }
      }
    } catch {
      // A monotonic fallback would not be comparable with an uptime sample.
    }
    return undefined
  }
  return { bootId, elapsedMs: Number(process.hrtime.bigint() / 1_000_000n) }
}

export function parseCaptureClock(value: unknown): CaptureClock | undefined {
  if (!isPlainObject(value) || typeof value.bootId !== 'string' ||
      (value.source !== undefined && value.source !== 'linux-uptime') ||
      typeof value.elapsedMs !== 'number' || !Number.isSafeInteger(value.elapsedMs) || value.elapsedMs < 0) return undefined
  return { bootId: value.bootId, elapsedMs: value.elapsedMs, source: value.source }
}

function clockPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'server-clock.json')
}

export function readServerClock(configDir: string): ServerClock | undefined {
  const file = readSmallJsonFile(clockPath(configDir))
  if (file.status !== 'ok' || !isPlainObject(file.value)) return undefined
  const { serverTime, captureClock, unverifiedExpiryUntil, wallClockBehind } = file.value
  if (typeof serverTime !== 'number' || !Number.isSafeInteger(serverTime) || serverTime <= 0 || serverTime >= 2 ** 48) return undefined
  return {
    serverTime, captureClock: parseCaptureClock(captureClock),
    wallClockBehind: typeof wallClockBehind === 'boolean' ? wallClockBehind : undefined,
    unverifiedExpiryUntil: typeof unverifiedExpiryUntil === 'number' ? unverifiedExpiryUntil : undefined,
  }
}

export function observeServerClock(configDir: string, serverTime: number, captureClock = readCaptureClock()): ServerClock {
  const previous = readServerClock(configDir)
  const wallClockBehind = serverTime - Date.now() > 5 * 60_000
  const newBoot = captureClock && previous?.captureClock && captureClock.bootId !== previous.captureClock.bootId
  // Renew protection for a new skew episode or boot, without extending it on every sync.
  const unverifiedExpiryUntil = wallClockBehind && (previous?.wallClockBehind !== true || newBoot)
    ? serverTime + 30 * DAY_MS : previous?.unverifiedExpiryUntil
  const clock = { serverTime, captureClock, unverifiedExpiryUntil, wallClockBehind }
  writeWorklogJson(clockPath(configDir), clock)
  return clock
}

export function projectCaptureTime(clock: ServerClock | undefined, capture: unknown): number | undefined {
  const sample = parseCaptureClock(capture)
  if (!clock?.captureClock || !sample || clock.captureClock.bootId !== sample.bootId ||
      clock.captureClock.source !== sample.source) return undefined
  const projected = clock.serverTime + (sample.elapsedMs - clock.captureClock.elapsedMs)
  return projected > 0 && projected < 2 ** 48 ? projected : undefined
}
