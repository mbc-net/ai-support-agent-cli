import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  isPlainObject, readSmallJsonFile, spoolIncomingDir, spoolPendingDir, spoolRejectedDir,
  syncStatePath, worklogDir, writeWorklogJson,
} from './worklog-files'

const DAY_MS = 24 * 60 * 60 * 1000
const SEND_AGE_MS = 29 * DAY_MS
const STORAGE_AGE_MS = 30 * DAY_MS
const MAX_QUEUED_EVENTS = 10_000
export const WORKLOG_EVENT_FILE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.json$/

interface DropCounts {
  expired: number
  capacity: number
}

interface StoredEvent {
  file: string
  timestamp: number
  protectedByReceipt: boolean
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
  const receipt = readSmallJsonFile(syncStatePath(configDir))
  if (receipt.status !== 'ok' || !isPlainObject(receipt.value) || !Array.isArray(receipt.value.refs)) return new Set()
  return new Set(receipt.value.refs.flatMap(ref => (
    isPlainObject(ref) && typeof ref.file === 'string' && WORKLOG_EVENT_FILE.test(ref.file) ? [ref.file] : []
  )))
}

function collectEvents(directory: string, active: Set<string>): StoredEvent[] {
  if (!spoolDirectoryExists(directory)) return []
  const records: StoredEvent[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !WORKLOG_EVENT_FILE.test(entry.name)) continue
    const file = path.join(directory, entry.name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) continue
    const result = readSmallJsonFile(file)
    const occurredAt = result.status === 'ok' && isPlainObject(result.value) ? eventTimestamp(result.value.occurredAt) : NaN
    records.push({
      file,
      timestamp: Number.isFinite(occurredAt) ? Math.min(occurredAt, stat.mtimeMs) : stat.mtimeMs,
      protectedByReceipt: active.has(entry.name),
    })
  }
  return records
}

/** Called with the sync lock held. Hook writers only publish new filenames. */
export function pruneWorklogSpool(now = Date.now(), limit = MAX_QUEUED_EVENTS, configDir?: string): void {
  const incoming = spoolIncomingDir(configDir)
  if (!spoolDirectoryExists(worklogDir(configDir)) || !spoolDirectoryExists(path.dirname(incoming))) return
  const active = activeReceiptFiles(configDir)
  const events = [
    ...collectEvents(incoming, active),
    ...collectEvents(spoolPendingDir(configDir), new Set()),
    ...collectEvents(spoolRejectedDir(configDir), new Set()),
  ]
  const expired = events.filter(event => event.timestamp < now - STORAGE_AGE_MS)
  const current = events.filter(event => event.timestamp >= now - STORAGE_AGE_MS)
  const excess = Math.max(0, current.length - limit)
  const capacity = current.filter(event => !event.protectedByReceipt)
    .sort((first, second) => first.timestamp - second.timestamp || first.file.localeCompare(second.file))
    .slice(0, excess)
  if (!expired.length && !capacity.length) return
  for (const event of [...expired, ...capacity]) fs.rmSync(event.file, { force: true })
  const previous = readWorklogRetention(configDir)
  writeWorklogJson(retentionPath(configDir), { expired: previous.expired + expired.length, capacity: previous.capacity + capacity.length })
}
