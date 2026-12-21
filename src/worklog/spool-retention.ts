import * as fs from 'node:fs'
import * as path from 'node:path'

import { parseCaptureClock, projectCaptureTime, readServerClock, type ServerClock } from './clock'
import {
  deferredSyncReceipts, isPlainObject, readSmallJsonFile, spoolIncomingDir, spoolPendingDir, spoolRejectedDir,
  syncStatePath, worklogDir, writeWorklogJson,
} from './worklog-files'

const DAY_MS = 24 * 60 * 60 * 1000
const SEND_AGE_MS = 29 * DAY_MS
const STORAGE_AGE_MS = 30 * DAY_MS
const MAX_QUEUED_EVENTS = 10_000
const MAX_FIRST_OBSERVED_BYTES = 2 * 1024 * 1024
export const WORKLOG_EVENT_FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/

interface DropCounts {
  expired: number
  capacity: number
}

interface StoredEvent {
  file: string
  timestamp: number
  protectedByReceipt: boolean
  holdExpiry: boolean
  needsObservation: boolean
}

function spoolDirectoryExists(directory: string): boolean {
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isDirectory()) throw new Error('Worklog spool must be a directory without symbolic links')
  return true
}

function eventTimestamp(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : NaN
}

export function withinWorklogSendAge(value: unknown, now: number): boolean {
  return eventTimestamp(value) >= now - SEND_AGE_MS
}

function retentionPath(configDir?: string): string {
  return path.join(worklogDir(configDir), 'spool-retention.json')
}

export function readWorklogRetention(configDir?: string): DropCounts {
  const saved = readSmallJsonFile(retentionPath(configDir))
  if (saved.status === 'ok' && isPlainObject(saved.value)) {
    const { expired, capacity } = saved.value
    if (typeof expired === 'number' && Number.isSafeInteger(expired) && expired >= 0 &&
        typeof capacity === 'number' && Number.isSafeInteger(capacity) && capacity >= 0) return { expired, capacity }
  }
  return { expired: 0, capacity: 0 }
}

function activeReceiptFiles(configDir?: string): Set<string> {
  const files = new Set<string>()
  for (const receiptPath of [syncStatePath(configDir), ...deferredSyncReceipts(configDir)]) {
    const receipt = readSmallJsonFile(receiptPath)
    if (receipt.status !== 'ok' || !isPlainObject(receipt.value) || !Array.isArray(receipt.value.refs)) continue
    for (const ref of receipt.value.refs) {
      if (isPlainObject(ref) && typeof ref.file === 'string' && WORKLOG_EVENT_FILE.test(ref.file)) files.add(ref.file)
    }
  }
  return files
}

function collectEvents(directory: string, active: Set<string>, clock: ServerClock | undefined, holdUnverified: boolean): StoredEvent[] {
  if (!spoolDirectoryExists(directory)) return []
  const records: StoredEvent[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !WORKLOG_EVENT_FILE.test(entry.name)) continue
    const file = path.join(directory, entry.name)
    let stat: fs.Stats | undefined
    try {
      stat = fs.lstatSync(file, { throwIfNoEntry: false })
    } catch {
      continue
    }
    if (!stat?.isFile()) continue
    const result = readSmallJsonFile(file)
    const event = result.status === 'ok' && isPlainObject(result.value) ? result.value : undefined
    const captured = typeof event?.trustedCaptureTime === 'number' ? event.trustedCaptureTime : projectCaptureTime(clock, event?.captureClock)
    const occurredAt = eventTimestamp(event?.occurredAt)
    records.push({
      file,
      timestamp: captured !== undefined
        ? captured
        : Number.isFinite(occurredAt) ? Math.min(occurredAt, stat.mtimeMs) : stat.mtimeMs,
      protectedByReceipt: active.has(entry.name),
      holdExpiry: captured === undefined && holdUnverified,
      needsObservation: captured === undefined && parseCaptureClock(event?.captureClock) !== undefined,
    })
  }
  return records
}

/** Called with the sync lock held. Hook writers only publish new filenames. */
export function pruneWorklogSpool(now: number | null = Date.now(), limit = MAX_QUEUED_EVENTS, configDir?: string, canRecordObservation = true): void {
  const incoming = spoolIncomingDir(configDir)
  if (!spoolDirectoryExists(worklogDir(configDir)) || !spoolDirectoryExists(path.dirname(incoming))) return
  const active = activeReceiptFiles(configDir)
  const clock = configDir === undefined ? undefined : readServerClock(configDir)
  const holdUnverified = now !== null && (clock?.unverifiedExpiryUntil ?? 0) > now
  const pending = spoolPendingDir(configDir)
  const events = [
    ...collectEvents(incoming, active, clock, holdUnverified),
    ...collectEvents(pending, new Set(), clock, holdUnverified),
    ...collectEvents(spoolRejectedDir(configDir), new Set(), clock, holdUnverified),
  ]
  const cutoff = now === null ? -Infinity : now - STORAGE_AGE_MS
  const observationPath = path.join(worklogDir(configDir), 'spool-first-observed.json')
  const previousObservations = now === null ? undefined : readSmallJsonFile(observationPath, MAX_FIRST_OBSERVED_BYTES)
  const saved = previousObservations?.status === 'ok' && isPlainObject(previousObservations.value)
    ? previousObservations.value : {}
  const observed: Record<string, number> = {}
  if (now !== null && clock) {
    for (const event of events) {
      if (!event.needsObservation) continue
      const name = path.basename(event.file)
      const firstObserved = saved[name]
      if (typeof firstObserved === 'number' && Number.isSafeInteger(firstObserved) && firstObserved > 0) {
        observed[name] = firstObserved
      } else if (path.dirname(event.file) === incoming || path.dirname(event.file) === pending) {
        // A previous boot's sample cannot safely date the event. Hold it until
        // a confirmed server response can start its retention window.
        if (canRecordObservation) observed[name] = now
        else event.holdExpiry = true
      }
      if (observed[name] !== undefined) event.timestamp = Math.max(event.timestamp, observed[name])
    }
  }
  const expired = events.filter(event => !event.holdExpiry && event.timestamp < cutoff)
  const current = events.filter(event => event.holdExpiry || event.timestamp >= cutoff)
  const excess = Math.max(0, current.length - limit)
  const capacity = current.filter(event => !event.protectedByReceipt)
    .sort((first, second) => first.timestamp - second.timestamp || first.file.localeCompare(second.file))
    .slice(0, excess)
  if (now !== null && clock) {
    if (Object.keys(observed).length || previousObservations?.status === 'ok') {
      if (JSON.stringify(saved) !== JSON.stringify(observed)) writeWorklogJson(observationPath, observed)
    }
  }
  if (!expired.length && !capacity.length) return
  for (const event of [...expired, ...capacity]) fs.rmSync(event.file, { force: true })
  const previous = readWorklogRetention(configDir)
  writeWorklogJson(retentionPath(configDir), { expired: previous.expired + expired.length, capacity: previous.capacity + capacity.length })
}
