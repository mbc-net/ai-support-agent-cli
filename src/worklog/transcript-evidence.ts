import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { getConfigDir } from '../config-manager'
import { isValidSessionId } from './session-targets'
import type { WorklogTranscriptEvent, WorklogTranscriptEvidence } from './transcript-eligibility'
import {
  ensureWorklogDir, isPlainObject, readSmallJsonFile, spoolIncomingDir, worklogDir, WORKLOG_FILE_MODE, writeWorklogJson,
} from './worklog-files'

type Tool = WorklogTranscriptEvidence['tool']
type Receipt = NonNullable<WorklogTranscriptEvent['receipt']>

interface JournalEvent {
  event: WorklogTranscriptEvent
  transcriptPath?: string
  startedHere: boolean
  pending: boolean
}

interface Candidate {
  sessionId: string
  transcriptPath: string
  evidence: WorklogTranscriptEvidence
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const JOURNAL_FILE = /^([0-9a-f-]{36})\.(event|receipt)\.json$/
const SESSION_DIRECTORY = /^(claude_code|codex)-([A-Za-z0-9._:-]{1,256})$/
const RETENTION_MS = 60 * 24 * 60 * 60 * 1000

function journalRoot(configDir: string, create = false): string | undefined {
  if (create) ensureWorklogDir(configDir)
  if (!fs.statSync(configDir, { throwIfNoEntry: false })?.isDirectory()) return undefined
  const worklog = worklogDir(fs.realpathSync(configDir))
  if (!secureDirectory(worklog, create)) return undefined
  const root = path.join(worklog, 'transcript-evidence')
  return secureDirectory(root, create) ? root : undefined
}

function sessionDirectory(root: string, tool: Tool, sessionId: string): string {
  if (!isValidSessionId(sessionId) || (tool !== 'claude_code' && tool !== 'codex')) {
    throw new Error('Invalid worklog evidence session')
  }
  return path.join(root, `${tool}-${sessionId}`)
}

function gapName(tool: Tool, sessionId: string): string {
  const key = createHash('sha256').update(JSON.stringify([tool, sessionId])).digest('hex')
  return `transcript-gap-${key}.json`
}

function gapPaths(configDir: string, tool: Tool, sessionId: string): string[] {
  const name = gapName(tool, sessionId)
  return [path.join(spoolIncomingDir(configDir), name), path.join(worklogDir(configDir), name)]
}

/** Use a second location if a spool-specific write failure prevents recording the gap. */
export function markTranscriptEvidenceGap(tool: Tool, sessionId: string, configDir = getConfigDir()): void {
  const [primary, fallback] = gapPaths(configDir, tool, sessionId)
  let hasFreshPrimary = false
  try {
    const stat = fs.lstatSync(primary, { throwIfNoEntry: false })
    if (stat && !stat.isFile()) return
    hasFreshPrimary = stat !== undefined && stat.mtimeMs > Date.now() - RETENTION_MS
    writeWorklogJson(primary, { gap: true })
  } catch {
    if (hasFreshPrimary) return
    // This marker only needs to exist. It needs no temporary file or payload.
    const stat = fs.lstatSync(fallback, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.mtimeMs > Date.now() - RETENTION_MS)) return
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    const fd = fs.openSync(fallback, flags, WORKLOG_FILE_MODE)
    try {
      const now = new Date()
      if (fs.fstatSync(fd).isFile()) fs.futimesSync(fd, now, now)
    } finally {
      fs.closeSync(fd)
    }
  }
}

function pruneGapMarkers(directory: string, now: number): void {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^transcript-gap-[0-9a-f]{64}\.json$/.test(entry.name)) continue
    const file = path.join(directory, entry.name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.mtimeMs < now - RETENTION_MS) fs.rmSync(file, { force: true })
  }
}

function secureDirectory(directory: string, create = false): boolean {
  if (create) ensureWorklogDir(directory)
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
  if (!stat?.isDirectory() || (stat.mode & 0o077) !== 0) return false
  return fs.realpathSync(directory) === path.resolve(directory)
}

function writeEvidence(directory: string, filename: string, value: unknown): void {
  if (!secureDirectory(directory, true)) throw new Error('Unsafe worklog evidence directory')
  const temporary = fs.mkdtempSync(path.join(directory, '.evidence-'))
  const file = path.join(temporary, 'record')
  const target = path.join(directory, filename)
  const payload = JSON.stringify(value)
  try {
    fs.writeFileSync(file, payload, { flag: 'wx', mode: WORKLOG_FILE_MODE })
    try {
      fs.linkSync(file, target)
    } catch (error) {
      if (!isPlainObject(error) || error.code !== 'EEXIST') throw error
      const existing = readSmallJsonFile(target)
      if (existing.status !== 'ok' || existing.raw.toString('utf8') !== payload) {
        throw new Error('Conflicting worklog evidence')
      }
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

function eventPath(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value)
    ? value : undefined
}

function parseJournalEvent(value: unknown, eventId: string): JournalEvent | undefined {
  if (!isPlainObject(value) || !isPlainObject(value.event) || typeof value.startedHere !== 'boolean' ||
      typeof value.pending !== 'boolean') return undefined
  const { event, startedHere, pending } = value
  const { kind, occurredAt, turnId, textMissing, destination } = event
  if (event.eventId !== eventId || (kind !== 'final' && kind !== 'prompt') ||
      typeof occurredAt !== 'number' || !Number.isFinite(occurredAt) || occurredAt <= 0 ||
      (turnId !== undefined && !isValidSessionId(turnId)) ||
      (textMissing !== undefined && typeof textMissing !== 'boolean')) return undefined
  if (destination !== undefined && (!isPlainObject(destination) ||
      destination.visibility !== 'internal' ||
      (destination.subjectTenantCode !== undefined && typeof destination.subjectTenantCode !== 'string') ||
      (destination.subjectProjectCode !== undefined && typeof destination.subjectProjectCode !== 'string'))) return undefined
  const transcriptPath = eventPath(value.transcriptPath)
  if (value.transcriptPath !== undefined && !transcriptPath) return undefined
  return {
    startedHere, pending, transcriptPath,
    event: {
      eventId, kind, occurredAt, turnId, textMissing,
      destination: isPlainObject(destination) ? {
        visibility: 'internal',
        subjectTenantCode: typeof destination.subjectTenantCode === 'string' ? destination.subjectTenantCode : undefined,
        subjectProjectCode: typeof destination.subjectProjectCode === 'string' ? destination.subjectProjectCode : undefined,
      } : undefined,
    },
  }
}

function parseReceipt(value: unknown): Receipt | undefined {
  if (!isPlainObject(value)) return undefined
  const { origin, batchId, status, skippedCount } = value
  if (typeof origin !== 'string' || typeof batchId !== 'string' || !UUID_V7.test(batchId) ||
      (status !== 'ingested' && status !== 'rejected') ||
      typeof skippedCount !== 'number' || !Number.isSafeInteger(skippedCount) || skippedCount < 0) return undefined
  try {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin) return undefined
  } catch {
    return undefined
  }
  return { origin, batchId, status, skippedCount }
}

export function recordTranscriptEvent(
  tool: Tool, sessionId: string, event: WorklogTranscriptEvent, transcriptPath: string | undefined,
  startedHere: boolean, pending: boolean, configDir = getConfigDir(),
): void {
  if (!UUID_V7.test(event.eventId)) throw new Error('Invalid worklog evidence event')
  const record = parseJournalEvent({ event, transcriptPath, startedHere, pending }, event.eventId)
  if (!record) throw new Error('Invalid worklog evidence event')
  const root = journalRoot(configDir, true)
  if (!root) throw new Error('Unsafe worklog evidence directory')
  writeEvidence(sessionDirectory(root, tool, sessionId), `${event.eventId}.event.json`, record)
}

export function acknowledgeTranscriptEvent(
  tool: Tool, sessionId: string, eventId: string, receipt: {
    origin: string; batchId: string; status: 'ingested' | 'rejected'; skippedCount: number
  }, configDir = getConfigDir(),
): void {
  if (!UUID_V7.test(eventId)) return
  const root = journalRoot(configDir)
  if (!root) return
  const directory = sessionDirectory(root, tool, sessionId)
  if (!secureDirectory(directory)) return
  const event = readSmallJsonFile(path.join(directory, `${eventId}.event.json`))
  if (event.status !== 'ok' || !parseJournalEvent(event.value, eventId)) return
  const parsed = parseReceipt(receipt)
  if (!parsed) throw new Error('Invalid worklog evidence acknowledgment')
  writeEvidence(directory, `${eventId}.receipt.json`, parsed)
}

function readCandidate(directory: string, tool: Tool, sessionId: string, now: number): Candidate | undefined {
  if (!secureDirectory(directory)) return undefined
  const facts = new Map<string, { event?: JournalEvent; receipt?: Receipt }>()
  const expiry = now - RETENTION_MS
  const files: Array<{ filename: string; oldest: boolean }> = []
  let valid = true
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('.evidence-')) continue
    const match = JOURNAL_FILE.exec(entry.name)
    if (!entry.isFile() || !match || !UUID_V7.test(match[1])) {
      valid = false
      continue
    }
    const filename = path.join(directory, entry.name)
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false })
    if (!stat?.isFile() || (stat.mode & 0o077) !== 0) {
      valid = false
      continue
    }
    files.push({ filename, oldest: stat.mtimeMs < expiry })
    const result = readSmallJsonFile(filename)
    if (result.status !== 'ok') {
      valid = false
      continue
    }
    const [ , eventId, kind ] = match
    const fact = facts.get(eventId) ?? {}
    if (kind === 'event') {
      fact.event = parseJournalEvent(result.value, eventId)
      if (!fact.event) valid = false
    } else {
      fact.receipt = parseReceipt(result.value)
      if (!fact.receipt) valid = false
    }
    facts.set(eventId, fact)
  }
  // Never remove fresh evidence written concurrently or drop a prefix of a live session.
  if (files.length && files.every(file => file.oldest)) {
    for (const file of files) fs.rmSync(file.filename, { force: true })
    return undefined
  }
  if (!valid || !facts.size) return undefined
  let transcriptPath: string | undefined
  let startedHere = true
  let rerouted = false
  const events: WorklogTranscriptEvent[] = []
  for (const { event: journal, receipt } of facts.values()) {
    if (!journal?.transcriptPath || (transcriptPath !== undefined && transcriptPath !== journal.transcriptPath)) return undefined
    transcriptPath = journal.transcriptPath
    startedHere &&= journal.startedHere
    rerouted ||= journal.pending
    events.push({ ...journal.event, receipt })
  }
  if (transcriptPath === undefined) return undefined
  events.sort((a, b) => a.occurredAt - b.occurredAt || a.eventId.localeCompare(b.eventId))
  const hasGap = events.some((event, index) => index > 0 && event.occurredAt === events[index - 1].occurredAt)
  return { sessionId, transcriptPath, evidence: { tool, startedHere, hasGap, rerouted, events } }
}

export function listTranscriptEvidence(configDir = getConfigDir()): Candidate[] {
  const now = Date.now()
  pruneGapMarkers(spoolIncomingDir(configDir), now)
  pruneGapMarkers(worklogDir(configDir), now)
  const root = journalRoot(configDir)
  if (!root) return []
  const candidates: Candidate[] = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const match = SESSION_DIRECTORY.exec(entry.name)
    if (!entry.isDirectory() || !match) continue
    try {
      const candidate = readCandidate(path.join(root, entry.name), match[1] as Tool, match[2], now)
      if (candidate && gapPaths(configDir, candidate.evidence.tool, candidate.sessionId)
        .every(file => readSmallJsonFile(file).status === 'missing')) {
        candidates.push(candidate)
      }
    } catch {
      // An unreadable or changing session is not eligible.
    }
  }
  return candidates
}
