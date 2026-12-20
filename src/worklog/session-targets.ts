import { getConfigDir } from '../config-manager'

import { DestinationSpec, toDestinationSpec, validateDestinationSpec } from './destination-config'
import { isPlainObject, readSmallJsonFile, sessionTargetsPath, writeWorklogJson } from './worklog-files'

/**
 * `{config dir}/worklog/session-targets.json`: the destination chosen for one
 * AI tool session (rule 1 of the destination rules). Written by
 * `worklog target --session` or by an AI tool skill.
 *
 * ```json
 * {
 *   "version": 1,
 *   "sessions": {
 *     "<session id>": {
 *       "visibility": "internal",
 *       "subjectTenantCode": "example_corp",
 *       "subjectProjectCode": "EXAMPLE_01",
 *       "updatedAt": "2026-01-01T00:00:00.000Z"
 *     }
 *   }
 * }
 * ```
 *
 * Entries are validated one by one, so a broken entry written for one session
 * does not affect the others. An entry is removed 30 days after the last event
 * of its session (pruneSessionTargets).
 */

export const SESSION_TARGET_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/

export interface SessionTargetEntry extends DestinationSpec {
  /** When the entry was written. Optional because a skill may omit it. */
  updatedAt?: string
}

export interface SessionTargetsFile {
  version: 1
  /** Raw entries keyed by session ID; each is validated on lookup. */
  sessions: Record<string, unknown>
}

export type SessionTargetsReadResult =
  | { status: 'missing' }
  | { status: 'invalid'; error: string }
  | { status: 'ok'; file: SessionTargetsFile }

export type SessionTargetLookup =
  | { status: 'none' }
  | { status: 'invalid'; error: string }
  | { status: 'ok'; entry: SessionTargetEntry }

/** Null prototype: keys are session IDs from outside (`__proto__` must stay a plain key). */
function emptySessions(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

export function isValidSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId)
}

export function parseSessionTargetsFile(value: unknown): SessionTargetsReadResult {
  if (!isPlainObject(value)) return { status: 'invalid', error: 'the file must contain a JSON object' }
  if (value.version !== 1) return { status: 'invalid', error: 'version must be 1' }
  if (value.sessions === undefined) return { status: 'ok', file: { version: 1, sessions: emptySessions() } }
  if (!isPlainObject(value.sessions)) return { status: 'invalid', error: 'sessions must be an object' }
  return { status: 'ok', file: { version: 1, sessions: Object.assign(emptySessions(), value.sessions) } }
}

export function readSessionTargets(configDir: string = getConfigDir()): SessionTargetsReadResult {
  const read = readSmallJsonFile(sessionTargetsPath(configDir))
  if (read.status !== 'ok') return read
  return parseSessionTargetsFile(read.value)
}

export function parseSessionTargetEntry(value: unknown): { ok: true; entry: SessionTargetEntry } | { ok: false; error: string } {
  if (!isPlainObject(value)) return { ok: false, error: 'entry must be an object' }
  const { updatedAt, ...destination } = value
  if (updatedAt !== undefined && (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt)))) {
    return { ok: false, error: 'updatedAt must be an ISO 8601 date' }
  }
  const spec = validateDestinationSpec(destination)
  if (!spec.ok) return spec
  const entry: SessionTargetEntry = { ...spec.value }
  if (updatedAt !== undefined) entry.updatedAt = updatedAt as string
  return { ok: true, entry }
}

/**
 * Find the entry for a session. When the whole file is unreadable the result
 * is `invalid` for every session: whether this session had an entry cannot be
 * known, so the caller must not fall through to the next rule.
 */
export function lookupSessionTarget(read: SessionTargetsReadResult, sessionId: string): SessionTargetLookup {
  if (read.status === 'missing') return { status: 'none' }
  if (read.status === 'invalid') return { status: 'invalid', error: `session-targets.json: ${read.error}` }
  if (!Object.prototype.hasOwnProperty.call(read.file.sessions, sessionId)) return { status: 'none' }
  const parsed = parseSessionTargetEntry(read.file.sessions[sessionId])
  if (!parsed.ok) return { status: 'invalid', error: `session-targets.json: ${parsed.error}` }
  return { status: 'ok', entry: parsed.entry }
}

export interface SessionTargetsWriteOptions {
  configDir?: string
  now?: Date
}

function readForUpdate(configDir: string): SessionTargetsFile {
  const read = readSessionTargets(configDir)
  if (read.status === 'missing') return { version: 1, sessions: emptySessions() }
  // Do not overwrite a file we cannot parse: it may hold other sessions' targets.
  if (read.status === 'invalid') throw new Error(`Invalid session-targets.json: ${read.error}`)
  return read.file
}

/**
 * Record the destination of one session. `visibility: tenant` is rejected
 * (it cannot be used in phase 1, so the session would stay pending).
 */
export function setSessionTarget(sessionId: string, destination: DestinationSpec, options: SessionTargetsWriteOptions = {}): SessionTargetEntry {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session ID')
  const validated = validateDestinationSpec(destination)
  if (!validated.ok) throw new Error(`Invalid destination: ${validated.error}`)
  if (validated.value.visibility !== 'internal') throw new Error('Invalid destination: only visibility "internal" is available')
  const configDir = options.configDir ?? getConfigDir()
  const file = readForUpdate(configDir)
  const entry: SessionTargetEntry = { ...toDestinationSpec(validated.value), updatedAt: (options.now ?? new Date()).toISOString() }
  file.sessions[sessionId] = entry
  writeWorklogJson(sessionTargetsPath(configDir), file)
  return entry
}

/** Remove the entry of one session. Returns false when there was none. */
export function removeSessionTarget(sessionId: string, options: SessionTargetsWriteOptions = {}): boolean {
  const configDir = options.configDir ?? getConfigDir()
  const file = readForUpdate(configDir)
  if (!Object.prototype.hasOwnProperty.call(file.sessions, sessionId)) return false
  delete file.sessions[sessionId]
  writeWorklogJson(sessionTargetsPath(configDir), file)
  return true
}

/**
 * True when 30 days have passed since the session's last event. The last
 * event comes from the session record; the entry's own `updatedAt` counts as
 * well (a target set before the first event must not expire at once).
 */
export function isSessionTargetExpired(updatedAt: string | undefined, lastEventAt: Date | undefined, now: Date): boolean {
  const times = [lastEventAt?.getTime(), updatedAt === undefined ? undefined : Date.parse(updatedAt)]
    .filter((time): time is number => time !== undefined && !Number.isNaN(time))
  if (times.length === 0) return false
  return now.getTime() - Math.max(...times) > SESSION_TARGET_TTL_MS
}

export interface PruneSessionTargetsOptions extends SessionTargetsWriteOptions {
  /** Last event time of a session from its session record, if any. */
  lastEventAt: (sessionId: string) => Date | undefined
}

/**
 * Remove expired entries. An entry without a usable `updatedAt` and without a
 * known last event gets `updatedAt = now`, so it expires 30 days later instead
 * of staying forever. Returns the removed session IDs. A missing file is left
 * missing; an unreadable file is left untouched (throws).
 */
export function pruneSessionTargets(options: PruneSessionTargetsOptions): string[] {
  const configDir = options.configDir ?? getConfigDir()
  const now = options.now ?? new Date()
  const read = readSessionTargets(configDir)
  if (read.status === 'missing') return []
  if (read.status === 'invalid') throw new Error(`Invalid session-targets.json: ${read.error}`)
  const removed: string[] = []
  let changed = false
  for (const [sessionId, raw] of Object.entries(read.file.sessions)) {
    const lastEventAt = options.lastEventAt(sessionId)
    const updatedAt = isPlainObject(raw) && typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
      ? raw.updatedAt
      : undefined
    if (isSessionTargetExpired(updatedAt, lastEventAt, now)) {
      delete read.file.sessions[sessionId]
      removed.push(sessionId)
      changed = true
    } else if (updatedAt === undefined && lastEventAt === undefined && isPlainObject(raw)) {
      read.file.sessions[sessionId] = { ...raw, updatedAt: now.toISOString() }
      changed = true
    }
  }
  if (changed) writeWorklogJson(sessionTargetsPath(configDir), read.file)
  return removed
}
