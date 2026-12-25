import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { type WorklogDestination, validateDestinationSpec } from './destination-config'
import { retryAfterMs } from './sync-retry'
import type { PreparedWorklogTranscript } from './transcript-preparation'
import { supportsWorklogTranscriptOrigin, type TranscriptTicket, TranscriptHttpError, TranscriptTicketError, WorklogTranscriptTransport } from './transcript-transport'
import { ensureWorklogDir, isPlainObject, readSmallJsonFile, worklogDir, writeWorklogJson } from './worklog-files'

const MINUTE = 60_000
const MAX_AGE = 30 * 24 * 60 * MINUTE
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SHA_256 = /^[0-9a-f]{64}$/
const STAGES = ['issue', 'complete', 'poll', 'ready', 'failed'] as const
type Stage = (typeof STAGES)[number]

export interface WorklogTranscriptCandidate {
  tool: 'claude_code' | 'codex'
  sessionId: string
  prepare: () => PreparedWorklogTranscript | undefined
}

interface TranscriptState {
  origin: string
  stage: Stage
  clock?: 'server'
  digest: string
  destination?: WorklogDestination
  readyDigest?: string
  startedAt: number
  lastStartedAt: number
  retryAt: number
  attempts: number
  conflicts: number
  unavailable: number
  needsCompleteRetry?: boolean
  uploadId?: string
  authorizationRetryTokenId?: string
  error?: string
}

function stateName(origin: string, candidate: WorklogTranscriptCandidate): string {
  const hash = createHash('sha256').update(JSON.stringify([origin, candidate.tool, candidate.sessionId])).digest('hex')
  return `${hash}.json`
}

function readState(file: string): TranscriptState | undefined {
  const result = readSmallJsonFile(file)
  if (result.status === 'missing') return undefined
  if (result.status !== 'ok' || !isPlainObject(result.value)) throw new Error('Invalid worklog transcript state')
  const state = result.value
  if (typeof state.origin !== 'string' || !STAGES.includes(state.stage as Stage)
    || (state.clock !== undefined && state.clock !== 'server')
    || typeof state.digest !== 'string' || !SHA_256.test(state.digest)
    || (state.readyDigest !== undefined && (typeof state.readyDigest !== 'string' || !SHA_256.test(state.readyDigest)))
    || ![state.startedAt, state.lastStartedAt, state.retryAt, state.attempts, state.conflicts, state.unavailable]
      .every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    || (state.destination !== undefined && !validateDestinationSpec(state.destination).ok)
    || (state.needsCompleteRetry !== undefined && typeof state.needsCompleteRetry !== 'boolean')
    || (state.authorizationRetryTokenId !== undefined && typeof state.authorizationRetryTokenId !== 'string')
    || (state.uploadId !== undefined && (typeof state.uploadId !== 'string' || !UUID_V7.test(state.uploadId)))
    || ((state.stage === 'complete' || state.stage === 'poll') && !state.uploadId)) {
    throw new Error('Invalid worklog transcript state')
  }
  return state as unknown as TranscriptState
}

function save(file: string, state: TranscriptState): void {
  writeWorklogJson(file, state)
}

function defer(file: string, state: TranscriptState, error: string, now: number, retryAfter?: string | null): void {
  const attempts = Math.min(state.attempts + 1, 16)
  save(file, { ...state, error, attempts, retryAt: now + Math.max(retryAfterMs(retryAfter, now), Math.min(60 * MINUTE, MINUTE * 2 ** (attempts - 1))) })
}

function fail(file: string, state: TranscriptState, error: string): void {
  save(file, { ...state, stage: 'failed', error })
}

type Operation = 'poll' | 'issue' | 'upload' | 'complete'

function applyError(file: string, state: TranscriptState, operation: Operation, error: unknown, now: number): void {
  if (error instanceof TranscriptTicketError) {
    if (error.reason === 'expired') defer(file, { ...state, stage: 'issue' }, 'ticket_expired', now)
    else fail(file, state, 'ticket_invalid')
    return
  }
  if (!(error instanceof TranscriptHttpError)) {
    defer(file, state, 'request_failed', now)
    return
  }
  const { status, reason } = error
  const code = `http_${status}`
  if (operation === 'complete' && status === 409) {
    const conflicts = state.conflicts + 1
    if (conflicts >= 3) fail(file, { ...state, conflicts }, code)
    else defer(file, { ...state, stage: 'issue', conflicts, unavailable: 0 }, code, now, error.retryAfter)
    return
  }
  if (operation === 'complete' && status === 503) {
    const unavailable = state.unavailable + 1
    defer(file, { ...state, needsCompleteRetry: true, unavailable: unavailable >= 3 ? 0 : unavailable, stage: unavailable >= 3 ? 'issue' : 'complete' }, code, now, error.retryAfter)
    return
  }
  if (operation === 'complete' && reason === 'not_issued') {
    defer(file, { ...state, stage: 'poll', conflicts: 0, unavailable: 0 }, reason, now, error.retryAfter)
    return
  }
  const authMayChange = operation !== 'upload' && status === 403 ||
    (operation === 'poll' || operation === 'complete') && status === 404
  if (authMayChange || status === 401 || status === 429 || status >= 500 || (operation === 'issue' && status === 409)) {
    defer(file, operation === 'complete' ? { ...state, needsCompleteRetry: state.needsCompleteRetry ?? state.unavailable > 0, unavailable: 0 } : state, code, now, error.retryAfter)
    if (status === 401) throw new Error('Worklog transcript authentication expired')
    return
  }
  fail(file, state, reason || code)
}

async function transition(
  transport: WorklogTranscriptTransport, file: string, state: TranscriptState,
  pollOnly: boolean, tokenId: string | undefined, now: () => number, input?: { candidate: WorklogTranscriptCandidate; prepared: PreparedWorklogTranscript },
): Promise<void> {
  let current = state
  let operation: Operation = 'poll'
  try {
    if (current.stage === 'complete' || current.stage === 'poll') {
      const uploadId = current.uploadId!
      const result = await transport.poll(uploadId, current.destination)
      switch (result.status) {
        case 'ready':
          save(file, { ...current, stage: 'ready', readyDigest: current.digest, error: undefined })
          return
        case 'rejected':
        case 'revoked':
          if (result.superseded) {
            save(file, { ...current, stage: 'ready', readyDigest: current.digest, error: undefined })
          } else if (result.retryableReason === 'unauthorized') {
            if (!tokenId || current.authorizationRetryTokenId === tokenId) {
              fail(file, current, 'transcript_unauthorized')
            } else {
              defer(file, {
                ...current, stage: 'issue', uploadId: undefined, needsCompleteRetry: undefined,
                conflicts: 0, unavailable: 0, authorizationRetryTokenId: tokenId,
              }, 'unauthorized', now())
            }
          } else if (result.retryableReason) {
            defer(file, { ...current, stage: 'issue', uploadId: undefined, needsCompleteRetry: undefined, conflicts: 0, unavailable: 0 }, result.retryableReason, now())
          } else {
            fail(file, current, `transcript_${result.status}`)
          }
          return
        case 'issued':
          if (current.stage === 'poll' || (result.completedAt !== null && !(current.needsCompleteRetry ?? current.unavailable > 0))) {
            if (current.stage !== 'poll') save(file, { ...current, stage: 'poll', error: undefined })
            return
          }
      }
    }
    if (pollOnly) return
    if (current.stage === 'issue') {
      if (!input) return
      if (input.prepared.digest !== current.digest) {
        fail(file, current, 'transcript_changed_during_upload')
        return
      }
      const { candidate: { tool, sessionId }, prepared } = input
      operation = 'issue'
      const ticket: TranscriptTicket = await transport.issue({ tool, sessionId, batchIds: prepared.batchIds, ...(current.destination ? { destination: current.destination } : {}) })
      const sameUpload = current.uploadId === ticket.uploadId
      current = {
        ...current, stage: 'complete', uploadId: ticket.uploadId,
        conflicts: sameUpload ? current.conflicts : 0, unavailable: sameUpload ? current.unavailable : 0,
        needsCompleteRetry: sameUpload ? current.needsCompleteRetry : undefined,
      }
      // On a crash after the POST to S3, use the same upload ID to confirm or recover the object.
      save(file, current)
      operation = 'upload'
      await transport.upload(ticket, new Blob([Uint8Array.from(prepared.gzip)], { type: 'application/gzip' }))
    }
    if (current.stage === 'complete' && current.uploadId) {
      operation = 'complete'
      await transport.complete(current.uploadId, current.destination)
      save(file, { ...current, stage: 'poll', error: undefined, needsCompleteRetry: undefined, unavailable: 0, conflicts: 0, attempts: 0, retryAt: 0 })
    }
  } catch (error) {
    applyError(file, current, operation, error, now())
  }
}

function onServerClock(state: TranscriptState, now: number): TranscriptState {
  if (state.clock === 'server') return state
  // Preserve the elapsed age and remaining wait when moving legacy timestamps to server time.
  const wallTime = Math.max(Date.now(), state.startedAt, state.lastStartedAt)
  const translate = (timestamp: number) => Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, now + (timestamp - wallTime)))
  return {
    ...state, clock: 'server',
    startedAt: translate(state.startedAt),
    lastStartedAt: translate(state.lastStartedAt),
    retryAt: state.retryAt === 0 ? 0 : translate(state.retryAt),
  }
}

function transcriptStateFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function readTranscriptStatusSnapshot(configDir?: string, origin?: string, now?: number) {
  const waits: Array<{ stage: 'issue' | 'complete' | 'poll'; retryAt: number }> = []
  const counts = { waiting: 0, failed: 0, ready: 0, expiresBeforeRetry: 0 }
  if (origin !== undefined && !supportsWorklogTranscriptOrigin(origin)) return { counts, waits }
  const dir = path.join(worklogDir(configDir), 'transcript-state')
  for (const name of transcriptStateFiles(dir)) {
    try {
      const state = readState(path.join(dir, name))
      if (!state || (origin !== undefined && state.origin !== origin)) continue
      if (state.stage === 'failed' || state.stage === 'ready') {
        counts[state.stage]++
        continue
      }
      if (origin === undefined) {
        counts.waiting++
        continue
      }
      if (state.destination?.visibility === 'tenant') continue
      const timing = now === undefined ? state : onServerClock(state, now)
      if (timing.retryAt - timing.startedAt >= MAX_AGE) {
        counts.expiresBeforeRetry++
        continue
      }
      counts.waiting++
      if (now !== undefined && timing.retryAt > now && now - timing.startedAt < MAX_AGE) {
        waits.push({ stage: state.stage, retryAt: timing.retryAt })
      }
    } catch {
      counts.failed++
    }
  }
  return { counts, waits }
}

export async function syncWorklogTranscripts(
  apiOrigin: string, token: string, candidates: WorklogTranscriptCandidate[], configDir?: string, options: { retryFailed?: boolean; pollOnly?: boolean; tokenId?: string; now?: () => number } = {},
): Promise<void> {
  if (!supportsWorklogTranscriptOrigin(apiOrigin)) return
  const dir = path.join(worklogDir(configDir), 'transcript-state')
  const now = options.now ?? Date.now
  const transport = new WorklogTranscriptTransport(apiOrigin, token, now)
  ensureWorklogDir(dir)
  const byFile = new Map(candidates.map(candidate => [stateName(apiOrigin, candidate), candidate]))
  const stateFiles = transcriptStateFiles(dir)
  for (const name of new Set([...stateFiles, ...byFile.keys()])) {
    const file = path.join(dir, name)
    let state: TranscriptState | undefined
    try {
      state = readState(file)
    } catch {
      // Preserve invalid state for diagnosis without blocking or restarting other uploads.
      continue
    }
    if (state?.origin === apiOrigin && state.destination?.visibility === 'tenant') {
      if (state.stage !== 'failed' && state.stage !== 'ready') {
        fail(file, state, 'transcript_tenant_unavailable')
      }
      continue
    }
    if (options.pollOnly && state?.stage !== 'poll' && state?.stage !== 'complete') continue
    const candidate = byFile.get(name)
    const currentTime = now()
    if (state?.origin === apiOrigin && state.clock !== 'server' && options.now) {
      state = onServerClock(state, currentTime)
      save(file, state)
    }
    const credentialChanged = state?.error === 'transcript_unauthorized' && options.tokenId !== undefined &&
      state.authorizationRetryTokenId !== options.tokenId && currentTime - state.startedAt < MAX_AGE
    const reopeningFailure = state?.stage === 'failed' && (options.retryFailed || credentialChanged)
    if (state && (state.origin !== apiOrigin || (state.stage === 'failed' && !reopeningFailure))) continue
    if (state && state.stage !== 'ready' && !reopeningFailure && currentTime - state.startedAt >= MAX_AGE) {
      fail(file, state, 'transcript_attempt_expired')
      continue
    }
    if (state && !reopeningFailure && currentTime < state.retryAt) continue
    const opening = !state || state.stage === 'ready' || reopeningFailure
    if (opening && (!candidate || (state?.stage === 'ready' && currentTime - state.lastStartedAt < 30 * MINUTE))) continue
    const prepared = candidate && (opening || state?.stage === 'issue') ? candidate.prepare() : undefined
    if (opening) {
      if (!prepared || prepared.destination?.visibility === 'tenant' || !SHA_256.test(prepared.digest) || state?.readyDigest === prepared.digest) continue
      state = {
        origin: apiOrigin, stage: 'issue', digest: prepared.digest, destination: prepared.destination, readyDigest: state?.readyDigest,
        authorizationRetryTokenId: credentialChanged ? options.tokenId : undefined,
        clock: options.now ? 'server' : undefined,
        startedAt: currentTime, lastStartedAt: currentTime, retryAt: 0, attempts: 0, conflicts: 0, unavailable: 0,
      }
      // Persist intent before network calls. Reissuing unresolved intent uses the same server row.
      save(file, state)
    }
    if (state) await transition(transport, file, state, options.pollOnly === true, options.tokenId, now, candidate && prepared ? { candidate, prepared } : undefined)
  }
}

export function readTranscriptSyncStatus(configDir?: string): { waiting: number; failed: number; ready: number } {
  const { counts } = readTranscriptStatusSnapshot(configDir)
  return { waiting: counts.waiting, failed: counts.failed, ready: counts.ready }
}
