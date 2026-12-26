import * as fs from 'node:fs'
import * as path from 'node:path'

import { parseWorklogLink, type WorklogLink } from './conversation-link'
import { projectCaptureTime, readCaptureClock, readServerClock, type CaptureClock } from './clock'
import { retryAfterMs, TransientWorklogError } from './sync-retry'
import { isPlainObject, readSmallJsonFile, spoolBatchesDir, spoolIncomingDir, spoolPendingDir, syncStatePath, worklogDir, writeWorklogJson } from './worklog-files'

const USER_ID = /^[A-Za-z0-9_-]{1,128}$/

export class WorklogIdentityError extends Error {
  constructor(readonly status: number) {
    super('Could not verify the worklog account (HTTP ' + status + ')')
  }
}

export interface WorklogIdentity {
  userId: string
  tokenId: string
  serverTime: number
  /** Absent when the server does not provide usable values for conversation links. */
  link?: WorklogLink
  /** What the server accepts besides the basic fields. */
  features?: string[]
}

export async function fetchWorklogIdentity(origin: string, token: string): Promise<WorklogIdentity> {
  const response = await fetch(origin + '/api/my/work-logs/identity', {
    headers: { authorization: 'Bearer ' + token, 'cache-control': 'no-store' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new TransientWorklogError('Worklog identity request failed') })
  if (response.status === 429 || response.status >= 500) {
    const retryAfter = response.headers.get('retry-after')
    const responseTime = Date.parse(response.headers.get('date') ?? '')
    const delay = Number.isFinite(responseTime) && retryAfter && !/^\d+$/.test(retryAfter)
      ? String(Math.ceil(retryAfterMs(retryAfter, responseTime) / 1000)) : retryAfter
    throw new TransientWorklogError('Worklog identity request failed with HTTP ' + response.status, delay)
  }
  if (!response.ok) throw new WorklogIdentityError(response.status)
  const identity: unknown = await response.json()
  if (!isPlainObject(identity) || typeof identity.userId !== 'string' || !USER_ID.test(identity.userId) ||
      typeof identity.tokenId !== 'string' || !identity.tokenId || identity.tokenId.length > 128 ||
      typeof identity.serverTime !== 'number' || !validServerTime(identity.serverTime)) {
    throw new Error('Invalid worklog identity response')
  }
  const link = parseWorklogLink(identity)
  const features = Array.isArray(identity.features) ? identity.features.filter((name): name is string => typeof name === 'string') : []
  return { userId: identity.userId, tokenId: identity.tokenId, serverTime: identity.serverTime, ...(link ? { link } : {}), ...(features.length ? { features } : {}) }
}

function identityRetryPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'identity-retry.json')
}

function identityRetryWait(
  value: unknown, origin: string, capture: CaptureClock | undefined, now: number,
): { remainingMs: number; rebase?: boolean } | undefined {
  if (!isPlainObject(value) || value.origin !== origin) return { remainingMs: 0 }
  const { bootId, source, retryElapsedAt, retryAt, delay } = value
  const hasElapsedDeadline = typeof retryElapsedAt === 'number' && Number.isSafeInteger(retryElapsedAt) && retryElapsedAt > 0
  if (!capture && hasElapsedDeadline) return undefined
  const comparable = capture !== undefined && bootId === capture.bootId && source === capture.source
  if (capture && !comparable && typeof delay === 'number' && Number.isSafeInteger(delay) && delay > 0) {
    return { remainingMs: delay, rebase: true }
  }
  const remainingMs = comparable && hasElapsedDeadline ? retryElapsedAt - capture.elapsedMs
    : typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt - now : 0
  return { remainingMs: Math.max(0, remainingMs) }
}

export function readWorklogIdentityRetry(configDir: string, origin: string, capture: CaptureClock | undefined) {
  const saved = readSmallJsonFile(identityRetryPath(configDir))
  return identityRetryWait(saved.status === 'ok' ? saved.value : undefined, origin, capture, Date.now())
}

export async function verifyWorklogIdentity(
  configDir: string, origin: string, fetchIdentity: () => ReturnType<typeof fetchWorklogIdentity>,
): Promise<Awaited<ReturnType<typeof fetchWorklogIdentity>> | undefined> {
  const file = identityRetryPath(configDir)
  const retry = readSmallJsonFile(file)
  const capture = readCaptureClock()
  const now = Date.now()
  const wait = identityRetryWait(retry.status === 'ok' ? retry.value : undefined, origin, capture, now)
  if (!wait) {
    throw new Error('Worklog sync is paused: the system clock for the saved identity retry is unavailable. ' +
      'Restore access to the system boot ID and elapsed time, then run worklog sync again with the same configuration.')
  }
  if (wait.rebase && capture) {
    const delay = wait.remainingMs
    writeWorklogJson(file, {
      origin, delay, bootId: capture.bootId, source: capture.source,
      retryElapsedAt: capture.elapsedMs + delay, retryAt: now + delay,
    })
  }
  if (wait.remainingMs > 0) return undefined
  try {
    const identity = await fetchIdentity()
    if (retry.status !== 'missing') fs.rmSync(file, { force: true })
    return identity
  } catch (error) {
    if (error instanceof TransientWorklogError) {
      const receivedAt = Date.now()
      const received = readCaptureClock()
      const serverTime = projectCaptureTime(readServerClock(configDir), received)
      const delay = Math.max(5 * 60_000, retryAfterMs(error.retryAfter, serverTime ?? receivedAt))
      writeWorklogJson(file, {
        origin, delay, retryAt: receivedAt + delay, bootId: received?.bootId, source: received?.source,
        retryElapsedAt: received && received.elapsedMs + delay,
      })
    }
    throw error
  }
}

function validServerTime(time: number): boolean {
  return Number.isSafeInteger(time) && time > 0 && time < 2 ** 48
}

function ownerPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'owner.json')
}

export function readWorklogOwner(configDir: string, origin: string): string | undefined {
  const file = readSmallJsonFile(ownerPath(configDir))
  if (file.status === 'missing') return undefined
  if (file.status !== 'ok' || !isPlainObject(file.value) || typeof file.value.origin !== 'string' ||
      typeof file.value.userId !== 'string' || !USER_ID.test(file.value.userId)) {
    throw new Error('Invalid worklog account binding')
  }
  if (file.value.origin !== origin) throw new Error('Worklog account endpoint changed')
  return file.value.userId
}

export function bindWorklogOwner(configDir: string, origin: string, userId: string): void {
  const owner = readWorklogOwner(configDir, origin)
  if (owner !== undefined && owner !== userId) {
    throw new Error('Use a separate configuration directory for a different worklog account')
  }
  if (owner === undefined) writeWorklogJson(ownerPath(configDir), { origin, userId })
}


export function requireWorklogOwner(configDir: string, origin: string, claimLegacyQueue = false): void {
  if (readWorklogOwner(configDir, origin) !== undefined || claimLegacyQueue) return
  const root = worklogDir(configDir)
  const directories = [
    spoolIncomingDir(configDir), spoolPendingDir(configDir), spoolBatchesDir(configDir),
    path.join(root, 'sync-deferred'), path.join(root, 'transcript-evidence'), path.join(root, 'transcript-state'),
    path.join(root, 'artifact-add-receipts'),
  ]
  if (fs.lstatSync(syncStatePath(configDir), { throwIfNoEntry: false }) ||
      directories.some(directory => {
        const entry = fs.lstatSync(directory, { throwIfNoEntry: false })
        return entry && (!entry.isDirectory() || fs.readdirSync(directory).length > 0)
      })) {
    throw new Error('Worklog queue ownership is unconfirmed; review the queue before using worklog login --claim-legacy-queue')
  }
}
