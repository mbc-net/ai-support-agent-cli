import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { uptime } from 'node:os'
import * as path from 'node:path'
import { gzipSync } from 'node:zlib'

import { getConfigDir } from '../config-manager'
import { ARTIFACT_LINK_PROVIDERS, type ArtifactLinkProvider, wireArtifactLinks } from './artifact-links'
import { pruneArtifactState } from './artifact-transcript'
import { bindWorklogOwner, fetchWorklogIdentity, requireWorklogOwner, verifyWorklogIdentity } from './account'
import { observeServerClock, parseCaptureClock, projectCaptureTime, readCaptureClock, readServerClock, type ServerClock } from './clock'
import { saveWorklogLink } from './conversation-link'
import { loadWorklogCredential } from './credentials'
import { validateDestinationSpec, worklogDestinationHeaders } from './destination-config'
import { decidePendingRecord, discardUnrecordedPending, refreshUnreadRepositories } from './pending-records'
import { refreshWorklogProjects } from './projects'
import { isWorklogSessionId } from './hook-input'
import { isValidSessionId } from './session-targets'
import { acquireWorklogSyncLock } from './sync-lock'
import { retryAfterMs, TransientWorklogError, withWorklogRetry } from './sync-retry'
import { pruneWorklogSpool, withinWorklogSendAge, WORKLOG_EVENT_FILE } from './spool-retention'
import { acknowledgeTranscriptEvent, listTranscriptEvidence, markTranscriptEvidenceGap } from './transcript-evidence'
import { prepareWorklogTranscript } from './transcript-preparation'
import { syncWorklogTranscripts } from './transcript-sync'
import {
  damagedReceiptState, damagedRefsPath, rememberDamagedArchives, writeDamagedReceiptRefs,
} from './unsent-records'
import { uuidv7, UUID_V7_PATTERN } from './uuidv7'
import {
  appendJsonLine, deferredSyncDir, deferredSyncReceipts, endpointPath, ensureWorklogDir, isPlainObject, readSmallJsonFile,
  spoolIncomingDir, spoolRejectedDir, syncErrorsPath, syncLockPath, syncStatePath, userConfigPath, worklogDir, writeWorklogJson,
} from './worklog-files'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const SHA256 = /^[a-f0-9]{64}$/
const MAX_EVENTS = 100
const API_EVENT_FIELDS = new Set([
  'v', 'eventId', 'tool', 'sessionId', 'turnId', 'kind', 'state', 'occurredAt', 'text', 'textMissing',
  'gitRemote', 'gitBranch', 'cwdLabel', 'gitCommit', 'gitDirty', 'deviceId', 'deviceLabel', 'redactedCount',
])

/**
 * `links`: the providers of the links that the event was sent with. A repeated
 * batch must have the same content, also when the features of the server have
 * changed meanwhile. `true` stands for `claude` only, which is how earlier
 * versions wrote it.
 */
type EventRef = { file: string; hash: string; occurredAt?: string; links?: true | ArtifactLinkProvider[] }
type DestinationHeaders = Record<string, string>
type WorklogCredential = {
  token: string; tokenId: string; serverTime: number; clock: ServerClock; now: () => number
  /** The providers of links that the server accepts. */
  linkProviders: ReadonlySet<ArtifactLinkProvider>
}

/** Which features of the server let which links through. */
const LINK_FEATURES: Record<ArtifactLinkProvider, string> = { claude: 'artifact-links', git: 'artifact-git-links' }

function acceptedLinkProviders(features: readonly string[] | undefined): Set<ArtifactLinkProvider> {
  return new Set(ARTIFACT_LINK_PROVIDERS.filter(provider => features?.includes(LINK_FEATURES[provider]) === true))
}

/** The providers that a stored reference says the event was sent with. */
function sentLinkProviders(links: EventRef['links']): Set<ArtifactLinkProvider> {
  if (links === true) return new Set(['claude'])
  return new Set(Array.isArray(links) ? ARTIFACT_LINK_PROVIDERS.filter(provider => links.includes(provider)) : [])
}

function linkRef(providers: ReadonlySet<ArtifactLinkProvider>): Pick<EventRef, 'links'> {
  if (!providers.size) return {}
  // Earlier versions read `true` back, so a batch with page links only stays the same for them.
  return { links: providers.size === 1 && providers.has('claude') ? true : ARTIFACT_LINK_PROVIDERS.filter(provider => providers.has(provider)) }
}
type QueuedEvent = { ref: EventRef; record: Record<string, unknown>; headers: DestinationHeaders }

class WorklogHttpError extends Error {
  constructor(readonly status: number) {
    super(`Worklog API returned HTTP ${status}`)
  }
}

class InvalidWorklogReceipt extends Error {
  constructor(message: string, readonly refs?: EventRef[]) {
    super(message)
  }
}

class WorklogArchiveHistoryUnavailable extends Error {
  constructor(reason: string | undefined) {
    super(`Worklog archive history is unavailable; new uploads were paused${reason ? ` (${reason})` : ''}`)
  }
}

class WorklogClockSkewError extends TransientWorklogError {}
class WorklogBatchIdExpiredError extends WorklogClockSkewError {}
class WorklogRateLimitError extends TransientWorklogError {}
class WorklogTenantQuotaError extends WorklogRateLimitError {}

function quotaScope(headers: DestinationHeaders): string {
  return headers['x-work-log-visibility'] === 'tenant'
    ? 'tenant:' + headers['x-work-log-subject-tenant-code']
    : 'internal'
}

function tenantCooldownPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'tenant-cooldowns-server.json')
}

export function readTenantWorklogCooldowns(configDir: string, serverTime: number): Map<string, number> {
  const stored = readSmallJsonFile(tenantCooldownPath(configDir))
  const values = new Map<string, number>()
  if (stored.status === 'ok' && isPlainObject(stored.value) &&
      stored.value.clock === 'server' && isPlainObject(stored.value.deadlines)) {
    for (const [scope, until] of Object.entries(stored.value.deadlines)) {
      if (typeof until === 'number' && Number.isFinite(until) && until > serverTime) values.set(scope, until)
    }
  }
  return values
}

function tenantCooldowns(configDir: string, now: () => number) {
  const values = readTenantWorklogCooldowns(configDir, now())
  return {
    waiting(headers: DestinationHeaders) {
      return (values.get(quotaScope(headers)) ?? 0) > now()
    },
    defer(headers: DestinationHeaders, error: WorklogTenantQuotaError) {
      const serverTime = now()
      values.set(quotaScope(headers), serverTime + Math.max(5 * 60_000, retryAfterMs(error.retryAfter, serverTime)))
      writeWorklogJson(tenantCooldownPath(configDir), { clock: 'server', deadlines: Object.fromEntries(values) })
    },
  }
}

export function worklogApiOrigin(input: string): string {
  const url = new URL(input)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Worklog API URL must be an HTTPS origin')
  }
  return url.origin
}

function destinationHeaders(value: unknown): DestinationHeaders | undefined {
  if (!isPlainObject(value)) return undefined
  const destination = validateDestinationSpec({
    visibility: value.visibility,
    subjectTenantCode: value.subjectTenantCode ?? undefined,
    subjectProjectCode: value.subjectProjectCode ?? undefined,
  })
  if (!destination.ok) return undefined

  return worklogDestinationHeaders(destination.value)
}

function pendingDestination(configDir: string, event: Record<string, unknown>): unknown {
  const decision = decidePendingRecord(configDir, event)
  return decision?.status === 'resolved' ? decision.destination : undefined
}

function readEvent(configDir: string, file: string, { clock, linkProviders }: WorklogCredential): QueuedEvent | undefined {
  return parseEvent(configDir, file, clock, readSmallJsonFile(path.join(spoolIncomingDir(configDir), file)), linkProviders)
}

function capturedEventTime(event: Record<string, unknown>, clock: ServerClock): number | undefined {
  const captured = typeof event.trustedCaptureTime === 'number' ? event.trustedCaptureTime : projectCaptureTime(clock, event.captureClock)
  return captured !== undefined && Number.isSafeInteger(captured) && captured > 0 && captured < 2 ** 48 ? captured : undefined
}

export function isWorklogEventTimeUnverified(event: Record<string, unknown>, clock: ServerClock, now: number): boolean {
  return parseCaptureClock(event.captureClock) !== undefined && capturedEventTime(event, clock) === undefined &&
    (!withinWorklogSendAge(event.occurredAt, now) || isFutureEvent(event.occurredAt, now))
}

function isFutureEvent(occurredAt: unknown, now: number): boolean {
  return typeof occurredAt === 'string' && Date.parse(occurredAt) > now + 24 * 60 * 60_000
}

function parseEvent(
  configDir: string, file: string, clock: ServerClock,
  result: ReturnType<typeof readSmallJsonFile>, linkProviders: ReadonlySet<ArtifactLinkProvider>, originalHeaders?: DestinationHeaders, wireTime?: string,
): QueuedEvent | undefined {
  if (result.status !== 'ok' || !isPlainObject(result.value)) return undefined
  const hash = createHash('sha256').update(result.raw).digest('hex')
  const event = result.value
  const captured = wireTime === undefined ? capturedEventTime(event, clock) : undefined
  const occurredAt = wireTime ?? (captured === undefined ? event.occurredAt : new Date(captured).toISOString())
  if (typeof occurredAt !== 'string' || event.eventId !== file.slice(0, -5) || !withinWorklogSendAge(occurredAt, clock.serverTime) || isFutureEvent(occurredAt, clock.serverTime)) return undefined
  if (!isWorklogSessionId(event.sessionId)) {
    finishEvents(configDir, [{ file, hash }], true)
    return undefined
  }
  const headers = originalHeaders ?? destinationHeaders(event.pendingReason === undefined ? event.destination : pendingDestination(configDir, event))
  if (!headers) return undefined
  // Only wire-format fields leave the computer, including when a spool record has local routing data.
  const record = Object.fromEntries(Object.entries(event).filter(([key]) => API_EVENT_FIELDS.has(key)))
  record.occurredAt = occurredAt
  const links = event.kind === 'final' ? wireArtifactLinks(event.artifactLinks, linkProviders) : []
  if (links.length) record.artifactLinks = links
  return { ref: { file, hash, occurredAt, ...linkRef(new Set(links.map(link => link.provider))) }, record, headers }
}

function readRetryEvents(configDir: string, refs: EventRef[], headers: DestinationHeaders, clock: ServerClock): { events: QueuedEvent[]; damaged: string[]; waitingForTime: boolean } {
  const events: QueuedEvent[] = []
  const damaged: string[] = []
  let waitingForTime = false
  for (const ref of refs) {
    const result = readSmallJsonFile(path.join(spoolIncomingDir(configDir), ref.file))
    if (result.status === 'missing') continue
    if (result.status !== 'ok' || !isPlainObject(result.value) || !isWorklogSessionId(result.value.sessionId) ||
        createHash('sha256').update(result.raw).digest('hex') !== ref.hash) {
      damaged.push(ref.file)
      continue
    }
    // Re-observing the server clock must not change a pending submission payload.
    const occurredAt = ref.occurredAt ?? result.value.occurredAt
    if (isFutureEvent(occurredAt, clock.serverTime)) {
      waitingForTime = true
      continue
    }
    if (typeof occurredAt !== 'string' || !withinWorklogSendAge(occurredAt, clock.serverTime)) continue
    const event = parseEvent(configDir, ref.file, clock, result, sentLinkProviders(ref.links), headers, occurredAt)
    if (event) events.push(event)
    else damaged.push(ref.file)
  }
  return { events, damaged, waitingForTime }
}

function quarantineDamagedEvents(configDir: string, files: string[]): void {
  for (const file of files) {
    const source = path.join(spoolIncomingDir(configDir), file)
    if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) continue
    const rejected = spoolRejectedDir(configDir)
    ensureWorklogDir(rejected)
    const target = path.join(rejected, file)
    fs.renameSync(source, fs.existsSync(target) ? path.join(rejected, uuidv7() + '.json') : target)
  }
}

function eventFiles(configDir: string): string[] {
  try {
    return fs.readdirSync(spoolIncomingDir(configDir)).filter(file => WORKLOG_EVENT_FILE.test(file)).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return []
  }
}

function isRef(value: unknown): value is EventRef {
  return isPlainObject(value) && typeof value.file === 'string' && WORKLOG_EVENT_FILE.test(value.file)
    && typeof value.hash === 'string' && SHA256.test(value.hash)
    && (value.occurredAt === undefined || (typeof value.occurredAt === 'string' && Number.isFinite(Date.parse(value.occurredAt))))
}

async function request(apiUrl: string, token: string, suffix: string, options?: { headers: DestinationHeaders; body?: Uint8Array; close?: boolean }): Promise<unknown> {
  const response = await fetch(`${apiUrl}/api/my/work-logs/batches${suffix}`, {
    method: options?.body || options?.close ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...options?.headers },
    body: options?.body,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new TransientWorklogError('Worklog API request failed') })
  if (response.status === 400) {
    const error: unknown = await response.clone().json().catch(() => undefined)
    if (isPlainObject(error) && error.code === 'WORK_LOG_BATCH_CLOCK_SKEW') {
      throw new WorklogClockSkewError('Worklog is paused because the device clock is ahead of the server')
    }
    if (isPlainObject(error) && error.code === 'WORK_LOG_BATCH_ID_EXPIRED') {
      throw new WorklogBatchIdExpiredError('Worklog batch ID expired before it could be verified')
    }
  }
  if (options?.body && response.status === 429) {
    const error: unknown = await response.clone().json().catch(() => undefined)
    if (isPlainObject(error) && error.code === 'WORK_LOG_DAILY_QUOTA_EXCEEDED') {
      throw new WorklogTenantQuotaError('Worklog tenant daily quota exceeded', response.headers.get('retry-after'))
    }
  }
  if (response.status === 429) {
    throw new WorklogRateLimitError('Worklog API returned HTTP 429', response.headers.get('retry-after'))
  }
  if (response.status >= 500) {
    throw new TransientWorklogError(`Worklog API returned HTTP ${response.status}`, response.headers.get('retry-after'))
  }
  if (response.status !== (options?.close ? 204 : options?.body ? 202 : 200)) throw new WorklogHttpError(response.status)
  if (options?.close) return undefined
  try {
    return await response.json()
  } catch (error) {
    if (isPlainObject(error) && ['AbortError', 'TimeoutError', 'TypeError'].some(name => error.name === name)) {
      throw new TransientWorklogError('Worklog API response could not be read')
    }
    throw error
  }
}

async function closeUnreservedBatch(
  apiUrl: string, token: string, batchId: string, headers: DestinationHeaders, eventCount: number, now: () => number,
): Promise<number | undefined> {
  try {
    await request(apiUrl, token, '/' + batchId + '/close', {
      close: true,
      headers: { ...headers, 'x-work-log-event-count': String(eventCount) },
    })
  } catch (error) {
    if (error instanceof TransientWorklogError) {
      const serverTime = now()
      return serverTime + Math.max(
        5 * 60_000,
        retryAfterMs(error.retryAfter, serverTime, Number.MAX_SAFE_INTEGER - serverTime),
      )
    }
    if (error instanceof WorklogHttpError && [400, 403, 404, 409, 410].includes(error.status)) return
    throw error
  }
  return undefined
}

function finishEvents(
  configDir: string, refs: EventRef[], rejected: boolean,
  transcriptReceipt?: { origin: string; batchId: string; status: 'ingested' | 'rejected'; skippedCount: number },
): void {
  const incoming = spoolIncomingDir(configDir)
  const rejectedDir = spoolRejectedDir(configDir)
  if (rejected) ensureWorklogDir(rejectedDir)
  for (const ref of refs) {
    const source = path.join(incoming, ref.file)
    const current = readSmallJsonFile(source)
    if (current.status === 'missing') continue
    if (current.status !== 'ok' || createHash('sha256').update(current.raw).digest('hex') !== ref.hash) {
      quarantineDamagedEvents(configDir, [ref.file])
      continue
    }
    if (transcriptReceipt && isPlainObject(current.value)) {
      const { tool, sessionId, eventId } = current.value
      if ((tool === 'claude_code' || tool === 'codex') && isValidSessionId(sessionId) && eventId === ref.file.slice(0, -5)) {
        try {
          acknowledgeTranscriptEvent(tool, sessionId, eventId,
            ref.occurredAt ? { ...transcriptReceipt, occurredAt: Date.parse(ref.occurredAt) } : transcriptReceipt, configDir)
        } catch {
          markTranscriptEvidenceGap(tool, sessionId, configDir)
        }
      }
    }
    if (rejected) fs.renameSync(source, path.join(rejectedDir, ref.file))
    else fs.unlinkSync(source)
  }
}

/** A parked receipt whose events retention already removed is deleted on the next sync without a request. */
function receiptEventsGone(configDir: string, refs: Array<{ file: string }>): boolean {
  return refs.every(ref => !fs.lstatSync(path.join(spoolIncomingDir(configDir), ref.file), { throwIfNoEntry: false }))
}

export function readWorklogReceiptRetryWaits(configDir: string, origin: string, now: number) {
  const waits: Array<{ batchId: string; operation: 'batch' | 'close'; retryAt: number }> = []
  const current = syncStatePath(configDir)
  for (const file of [current, ...deferredSyncReceipts(configDir)]) {
    const result = readSmallJsonFile(file)
    if (result.status !== 'ok' || !isPlainObject(result.value) || result.value.origin !== origin) continue
    const { refs } = result.value
    if (file !== current && Array.isArray(refs) && refs.length && refs.every(isRef) && receiptEventsGone(configDir, refs)) continue
    const { batchId, retryServerAt, closeBatchId, closeRetryAt } = result.value
    if (typeof batchId === 'string' && UUID.test(batchId) &&
        typeof retryServerAt === 'number' && Number.isSafeInteger(retryServerAt) && retryServerAt > now) {
      waits.push({ batchId, operation: 'batch', retryAt: retryServerAt })
    }
    if (typeof closeBatchId === 'string' && UUID.test(closeBatchId) &&
        typeof closeRetryAt === 'number' && Number.isSafeInteger(closeRetryAt) && closeRetryAt > now) {
      waits.push({ batchId: closeBatchId, operation: 'close', retryAt: closeRetryAt })
    }
  }
  return waits
}

async function acknowledge(configDir: string, apiUrl: string, credential: WorklogCredential, receiptPath: string, deferredRefs: Set<string>, cooldowns: ReturnType<typeof tenantCooldowns>, deferred = false, claimPoll = () => true): Promise<boolean> {
  const receipt = readSmallJsonFile(receiptPath)
  if (receipt.status === 'missing') return true
  if (receipt.status !== 'ok' || !isPlainObject(receipt.value)) throw new InvalidWorklogReceipt('Invalid worklog upload receipt')
  const { batchId, origin, refs, rejected, subjectTenantCode, tokenId, destination, retryServerAt, replacementBatchId, replacementRefs, replacementTokenId, replacementFailures, submitting, submissionFailures, closeRetryAt, closeBatchId } = receipt.value
  if (!Array.isArray(refs) || !refs.length || refs.length > MAX_EVENTS || !refs.every(isRef)) {
    throw new InvalidWorklogReceipt('Invalid worklog upload receipt')
  }
  if (typeof origin !== 'string') throw new InvalidWorklogReceipt('Invalid worklog upload receipt origin', refs)
  if (deferred && receiptEventsGone(configDir, refs)) {
    // The spool has already applied retention. This receipt no longer protects local events.
    fs.unlinkSync(receiptPath)
    return true
  }
  const preserve = () => {
    for (const ref of refs) deferredRefs.add(ref.file)
  }
  if (origin !== apiUrl) {
    if (!deferred) throw new Error('Worklog upload receipt endpoint changed')
    preserve()
    return true
  }
  if (rejected === true) {
    finishEvents(configDir, refs, true)
    fs.unlinkSync(receiptPath)
    return true
  }
  if (typeof batchId !== 'string' || !UUID.test(batchId)) throw new InvalidWorklogReceipt('Invalid worklog upload receipt ID', refs)
  const park = () => {
    if (!deferred) {
      const directory = deferredSyncDir(configDir)
      ensureWorklogDir(directory)
      fs.renameSync(receiptPath, path.join(directory, batchId + '.json'))
    }
    preserve()
    return true
  }
  const statusHeaders = subjectTenantCode === undefined ? undefined : destinationHeaders({ visibility: 'tenant', subjectTenantCode })
  if (subjectTenantCode !== undefined && !statusHeaders) {
    throw new InvalidWorklogReceipt('Invalid worklog upload destination', refs)
  }
  if (typeof retryServerAt === 'number' && retryServerAt > credential.now()) return park()
  if (!claimPoll()) {
    preserve()
    return true
  }
  const persistedReceipt = receipt.value
  const pause = (error: TransientWorklogError, state = persistedReceipt) => {
    const now = credential.now()
    writeWorklogJson(receiptPath, {
      ...state,
      retryServerAt: now + Math.max(5 * 60_000, retryAfterMs(error.retryAfter, now)),
    })
    return park()
  }
  const close = async (id: string, headers: DestinationHeaders, count: number) => {
    if (closeBatchId === id && typeof closeRetryAt === 'number' && closeRetryAt > credential.now()) return
    const nextAttempt = await closeUnreservedBatch(apiUrl, credential.token, id, headers, count, credential.now)
    if (nextAttempt !== undefined) {
      writeWorklogJson(receiptPath, { ...persistedReceipt, closeBatchId: id, closeRetryAt: nextAttempt })
    }
  }
  let result: unknown
  try {
    result = await request(apiUrl, credential.token, `/${batchId}`, statusHeaders && { headers: statusHeaders })
  } catch (error) {
    if (deferred && error instanceof TransientWorklogError) return pause(error)
    if (!(error instanceof WorklogHttpError)) throw error
    if (submitting === true && error.status === 404) {
      const headers = destinationHeaders(destination)
      if (!headers || cooldowns.waiting(headers)) return park()
      const { events: pending, waitingForTime } = readRetryEvents(configDir, refs, headers, credential.clock)
      if (waitingForTime) return park()
      if (pending.length !== refs.length) {
        await close(batchId, headers, refs.length)
        return park()
      }
      try {
        await submitBatch(apiUrl, credential.token, pending, batchId)
        saveBatchReceipt(receiptPath, apiUrl, credential.tokenId, batchId, headers, refs, { submissionFailures })
        if (deferred) preserve()
        return deferred
      } catch (sendError) {
        if (sendError instanceof WorklogBatchIdExpiredError) {
          await close(batchId, headers, refs.length)
          return park()
        }
        if (sendError instanceof WorklogTenantQuotaError) cooldowns.defer(headers, sendError)
        if (sendError instanceof TransientWorklogError) return pause(sendError)
        if (sendError instanceof WorklogHttpError && [400, 403, 404, 409, 410, 413, 422].includes(sendError.status)) return park()
        throw sendError
      }
    }
    if ([403, 404].includes(error.status) || (deferred && error.status === 410)) {
      return park()
    }
    if (error.status !== 410) throw error
    finishEvents(configDir, refs, true)
    fs.unlinkSync(receiptPath)
    throw error
  }
  if (!isPlainObject(result) || result.batchId !== batchId || result.eventCount !== refs.length) {
    throw new Error('Unexpected worklog batch status')
  }
  if (result.status === 'accepted' || result.status === 'reserved') {
    if (deferred) preserve()
    return deferred
  }
  if (result.status === 'rejected' && isRecoverableSubmissionFailure(result.reason) && UUID_V7_PATTERN.test(batchId)) {
    const failures = typeof submissionFailures === 'number' ? submissionFailures : 0
    const headers = destinationHeaders(destination)
    const pending = headers && (result.reason === 'submission_closed' || failures < 2)
      ? readRetryEvents(configDir, refs, headers, credential.clock) : undefined
    if (pending?.waitingForTime) return park()
    if (pending) quarantineDamagedEvents(configDir, pending.damaged)
    if (headers && pending?.events.length) {
      saveBatchReceipt(receiptPath, apiUrl, credential.tokenId, uuidv7(credential.serverTime), headers, pending.events.map(event => event.ref), {
        submitting: true, submissionFailures: failures + Number(result.reason !== 'submission_closed'),
        retryServerAt: credential.serverTime + 5 * 60_000,
      })
      return park()
    }
  }
  if (result.status === 'rejected' && result.reason === 'unauthorized' && typeof tokenId === 'string') {
    // The worker rejected before ingesting any rows. Retry only using a different token
    // and the original request destination, never today's routing rules.
    if (tokenId === credential.tokenId) return park()
    const headers = destinationHeaders(destination)
    if (headers) {
      const recovering = typeof replacementBatchId === 'string' && UUID_V7_PATTERN.test(replacementBatchId) &&
        Array.isArray(replacementRefs) && replacementRefs.length > 0 && replacementRefs.every(isRef)
      if (recovering) {
        try {
          const existing = await request(apiUrl, credential.token, `/${replacementBatchId}`, { headers })
          if (!isPlainObject(existing) || existing.batchId !== replacementBatchId || existing.eventCount !== replacementRefs.length) {
            throw new Error('Unexpected worklog replacement status')
          }
          const failures = typeof replacementFailures === 'number' ? replacementFailures : 0
          if (existing.status === 'rejected' && isRecoverableSubmissionFailure(existing.reason) &&
              (existing.reason === 'submission_closed' || failures < 2)) {
            // The server explicitly failed before ingestion and exempts this batch from quota.
            // Use a new ID only after seeing that terminal status for the previous attempt.
            writeWorklogJson(receiptPath, {
              ...receipt.value, replacementBatchId: undefined, replacementRefs: undefined,
              replacementTokenId: undefined, replacementFailures: failures + Number(existing.reason !== 'submission_closed'),
              retryServerAt: credential.serverTime + 5 * 60_000,
            })
            return park()
          }
          saveBatchReceipt(
            receiptPath, apiUrl, typeof replacementTokenId === 'string' ? replacementTokenId : credential.tokenId,
            replacementBatchId, headers, replacementRefs, { submissionFailures: failures },
          )
          if (deferred) preserve()
          return deferred
        } catch (error) {
          if (error instanceof TransientWorklogError) return pause(error)
          if (error instanceof WorklogHttpError && error.status === 403) return park()
          if (!(error instanceof WorklogHttpError) || error.status !== 404) throw error
        }
      }
      if (cooldowns.waiting(headers)) return park()
      const retryRefs = recovering ? replacementRefs : refs
      const { events: retryEvents, damaged, waitingForTime } = readRetryEvents(configDir, retryRefs, headers, credential.clock)
      if (waitingForTime) return park()
      if (recovering && retryEvents.length !== retryRefs.length) {
        await close(replacementBatchId, headers, retryRefs.length)
        return park()
      }
      quarantineDamagedEvents(configDir, damaged)
      if (!retryEvents.length) {
        // Locally expired events age out under the usual retention rules.
        fs.unlinkSync(receiptPath)
        return true
      }
      const requestId = recovering ? replacementBatchId : uuidv7(credential.serverTime)
      const intent = {
        ...receipt.value, replacementBatchId: requestId, replacementTokenId: credential.tokenId,
        replacementRefs: retryEvents.map(event => event.ref),
      }
      writeWorklogJson(receiptPath, intent)
      let replacementId: string | undefined
      try {
        replacementId = await submitBatch(apiUrl, credential.token, retryEvents, requestId)
      } catch (error) {
        if (error instanceof WorklogBatchIdExpiredError && recovering) {
          await close(requestId, headers, retryRefs.length)
          return park()
        }
        if (error instanceof WorklogClockSkewError && !recovering) {
          writeWorklogJson(receiptPath, receipt.value)
          return park()
        }
        if (error instanceof WorklogTenantQuotaError) {
          cooldowns.defer(headers, error)
          if (!recovering) {
            // This attempt was definitively refused before reservation. The next attempt can omit expired events.
            writeWorklogJson(receiptPath, receipt.value)
          }
          return park()
        }
        if (error instanceof TransientWorklogError) return pause(error, intent)
        if (!(error instanceof WorklogHttpError)) throw error
        if ([403, 404].includes(error.status)) return park()
        if (![400, 410, 413, 422].includes(error.status)) throw error
        // A terminal refusal falls through to the existing rejected-event handling.
      }
      if (replacementId) {
        saveBatchReceipt(receiptPath, apiUrl, credential.tokenId, replacementId, headers, intent.replacementRefs, {
          submissionFailures: replacementFailures,
        })
        if (deferred) preserve()
        return deferred
      }
    }
  }
  if (result.status === 'rejected' || (result.status === 'ingested' && typeof result.skippedCount === 'number' && result.skippedCount > 0)) {
    finishEvents(configDir, refs, true, {
      origin: apiUrl, batchId, status: 'rejected', skippedCount: typeof result.skippedCount === 'number' ? result.skippedCount : 0,
    })
    fs.unlinkSync(receiptPath)
    return true
  }
  if (result.status !== 'ingested' || result.skippedCount !== 0) throw new Error('Unexpected worklog batch status')
  finishEvents(configDir, refs, false, { origin: apiUrl, batchId, status: 'ingested', skippedCount: 0 })
  fs.unlinkSync(receiptPath)
  return true
}

async function sendQueuedEvents(configDir: string, apiUrl: string, credential: WorklogCredential, deferredRefs: ReadonlySet<string>, cooldowns: ReturnType<typeof tenantCooldowns>): Promise<WorklogHttpError | undefined> {
  const files = eventFiles(configDir)
  const excluded = new Set<string>()
  let denied: WorklogHttpError | undefined
  while (true) {
    const selected: QueuedEvent[] = []
    let batchDestination: string | undefined
    for (const file of files) {
      if (deferredRefs.has(file)) continue
      const event = readEvent(configDir, file, credential)
      if (!event || cooldowns.waiting(event.headers)) continue
      // Destination headers apply to every event in the batch.
      const destination = JSON.stringify(event.headers)
      if (excluded.has(destination)) continue
      batchDestination ??= destination
      if (destination !== batchDestination) continue
      selected.push(event)
      if (selected.length === MAX_EVENTS) break
    }
    if (batchDestination === undefined) break
    try {
      await sendBatch(configDir, apiUrl, credential, selected)
      return
    } catch (error) {
      if (error instanceof WorklogTenantQuotaError) {
        cooldowns.defer(selected[0].headers, error)
        continue
      }
      if (!(error instanceof WorklogHttpError) || ![403, 404].includes(error.status)) throw error
      // An inaccessible or missing destination must not block other destinations.
      excluded.add(batchDestination)
      denied = error
    }
  }
  return denied
}

async function submitBatch(apiUrl: string, token: string, events: QueuedEvent[], requestedBatchId?: string): Promise<string> {
  const gzip = gzipSync(events.map(entry => JSON.stringify(entry.record)).join('\n') + '\n')
  if (gzip.byteLength > 5 * 1024 * 1024) throw new Error('Worklog batch exceeds 5 MiB')
  const response = await request(apiUrl, token, '', {
    headers: {
      ...events[0].headers,
      ...(requestedBatchId === undefined ? {} : { 'x-work-log-batch-id': requestedBatchId }),
      'content-type': 'application/gzip',
      'x-work-log-event-count': String(events.length),
    },
    body: Uint8Array.from(gzip),
  })
  if (!isPlainObject(response) || typeof response.batchId !== 'string' || !UUID.test(response.batchId) ||
      (requestedBatchId !== undefined && response.batchId !== requestedBatchId)) {
    throw new Error('Invalid accepted worklog batch response')
  }
  return response.batchId
}

function isRecoverableSubmissionFailure(reason: unknown): boolean {
  return reason === 'upload_failed' || reason === 'enqueue_failed' || reason === 'reservation_expired' || reason === 'submission_closed'
}

function saveBatchReceipt(receiptPath: string, origin: string, tokenId: string, batchId: string, headers: DestinationHeaders, refs: EventRef[], extra: Record<string, unknown> = {}): void {
  const destination = {
    visibility: headers['x-work-log-visibility'],
    subjectTenantCode: headers['x-work-log-subject-tenant-code'],
    subjectProjectCode: headers['x-work-log-subject-project-code'],
  }
  const subjectTenantCode = destination.visibility === 'tenant' ? destination.subjectTenantCode : undefined
  writeWorklogJson(receiptPath, { ...extra, batchId, origin, refs, subjectTenantCode, destination, tokenId })
}

async function sendBatch(configDir: string, apiUrl: string, credential: WorklogCredential, selected: QueuedEvent[]): Promise<void> {
  const receiptPath = syncStatePath(configDir)
  const batchId = uuidv7(credential.serverTime)
  const headers = selected[0].headers
  const refs = selected.map(entry => entry.ref)
  saveBatchReceipt(receiptPath, apiUrl, credential.tokenId, batchId, headers, refs, { submitting: true })
  try {
    await submitBatch(apiUrl, credential.token, selected, batchId)
  } catch (error) {
    if (error instanceof WorklogHttpError && [400, 410, 413, 422].includes(error.status)) {
      writeWorklogJson(receiptPath, { origin: apiUrl, rejected: true, refs })
      finishEvents(configDir, refs, true)
      fs.unlinkSync(receiptPath)
    } else if (error instanceof WorklogClockSkewError || error instanceof WorklogRateLimitError ||
        (error instanceof WorklogHttpError && [401, 403, 404].includes(error.status))) {
      // The request was explicitly refused before creating a reservation.
      fs.unlinkSync(receiptPath)
    }
    throw error
  }
  saveBatchReceipt(receiptPath, apiUrl, credential.tokenId, batchId, headers, refs)
}

async function syncToEndpoint(configDir: string, apiUrl: string, retryFailed: boolean, prune: (now: number) => void): Promise<void> {
  requireWorklogOwner(configDir, apiUrl)
  const token = await loadWorklogCredential(apiUrl, configDir)
  const identity = await verifyWorklogIdentity(configDir, apiUrl, () => fetchWorklogIdentity(apiUrl, token))
  if (!identity) return
  const { userId, tokenId, serverTime } = identity
  bindWorklogOwner(configDir, apiUrl, userId)
  saveWorklogLink(configDir, identity.link)
  const captureClock = readCaptureClock()
  const receivedAt = performance.now()
  const receivedUptime = linuxUptimeMs()
  const clock = observeServerClock(configDir, serverTime, captureClock)
  let latestTime = serverTime
  const now = () => {
    let estimate = projectCaptureTime(clock, readCaptureClock())
    if (estimate === undefined) {
      const currentUptime = linuxUptimeMs()
      const elapsed = receivedUptime !== undefined && currentUptime !== undefined
        ? currentUptime - receivedUptime
        : performance.now() - receivedAt
      estimate = serverTime + Math.floor(elapsed)
    }
    latestTime = Math.max(latestTime, estimate)
    return latestTime
  }
  prune(serverTime)
  await refreshWorklogProjects(configDir, apiUrl, token, serverTime)
  const credential = { token, tokenId, serverTime, clock, now, linkProviders: acceptedLinkProviders(identity.features) }
  await withWorklogRetry(apiUrl, now, () => synchronizeQueue(configDir, apiUrl, retryFailed, credential, now), configDir)
}

function linuxUptimeMs(): number | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    // libuv's Linux uptime includes suspend.
    return uptime() * 1000
  } catch {
    return undefined
  }
}

async function synchronizeQueue(configDir: string, apiUrl: string, retryFailed: boolean, credential: WorklogCredential, now: () => number): Promise<void> {
  const { token, tokenId, serverTime } = credential
  const cooldowns = tenantCooldowns(configDir, now)
  const { history, unavailableReason, archives, refs: savedRefs, pendingArchive } = damagedReceiptState(configDir)
  if (!history) {
    // Record the pause before receipt or transcript processing can fail separately.
    appendJsonLine(syncErrorsPath(configDir), {
      timestamp: new Date().toISOString(), error: 'archive_history_unavailable', reason: unavailableReason,
    })
  }
  const held = savedRefs ?? new Set<string>()
  // If the hold list was damaged, any existing event might already have been sent.
  // Recreate the hold before processing healthy receipts or allowing new sends.
  if (history) {
    if (!savedRefs) {
      for (const event of eventFiles(configDir)) held.add(event)
      const refsPath = damagedRefsPath(configDir)
      if (fs.lstatSync(refsPath, { throwIfNoEntry: false })) {
        // Leave a recovery signal even if the process stops before recreating the index.
        const archive = uuidv7(serverTime) + '.refs-damaged'
        fs.renameSync(refsPath, path.join(deferredSyncDir(configDir), archive))
        archives.push(archive)
      }
    }
    rememberDamagedArchives(configDir, history, archives)
    if (!savedRefs || pendingArchive) writeDamagedReceiptRefs(configDir, held, history)
  }
  const deferredRefs = new Set(held)
  const acknowledgeOrIsolate = async (file: string, deferred = false, claimPoll?: () => boolean): Promise<boolean> => {
    try {
      return await acknowledge(configDir, apiUrl, credential, file, deferredRefs, cooldowns, deferred, claimPoll)
    } catch (error) {
      if (!(error instanceof InvalidWorklogReceipt)) throw error
      if (!history) return true
      const incoming = eventFiles(configDir)
      const present = new Set(incoming)
      for (const ref of held) if (!present.has(ref)) held.delete(ref)
      // Opaque receipts may reference any event already queued. Hold that snapshot
      // before moving the receipt so an interruption cannot allow automatic rerouting.
      for (const ref of error.refs?.map(ref => ref.file) ?? incoming) {
        if (present.has(ref)) held.add(ref)
      }
      const archive = uuidv7(serverTime) + '.damaged'
      writeDamagedReceiptRefs(configDir, held, history, archive)
      rememberDamagedArchives(configDir, history, [archive])
      for (const ref of held) deferredRefs.add(ref)
      fs.renameSync(file, path.join(deferredSyncDir(configDir), archive))
      writeDamagedReceiptRefs(configDir, held, history)
      return true
    }
  }
  const checkedAt = new Date(serverTime)
  const parked = deferredSyncReceipts(configDir)
    .map(file => {
      const modifiedAt = fs.statSync(file).mtimeMs
      // Normalize receipts touched while the device clock was ahead.
      if (modifiedAt > serverTime) fs.utimesSync(file, checkedAt, checkedAt)
      return { file, modifiedAt: Math.min(modifiedAt, serverTime) }
    })
    .sort((first, second) => first.modifiedAt - second.modifiedAt)
  if (!(await acknowledgeOrIsolate(syncStatePath(configDir)))) {
    await syncWorklogTranscripts(apiUrl, token, [], configDir, { pollOnly: true, tokenId, now })
    if (!history) throw new WorklogArchiveHistoryUnavailable(unavailableReason)
    return
  }
  // Only a receipt that reaches a network request consumes the deferred poll for this run.
  let polled = false
  for (const { file } of parked) {
    let attempted = false
    try {
      await acknowledgeOrIsolate(file, true, () => {
        if (polled) return false
        polled = true
        attempted = true
        return true
      })
    } finally {
      // Receipt rewrites replace the inode and set mtime from the device clock.
      if (attempted && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) fs.utimesSync(file, checkedAt, checkedAt)
    }
  }
  if (!history) {
    // Only check uploads already in progress: a new transcript is a new upload.
    await syncWorklogTranscripts(apiUrl, token, [], configDir, { pollOnly: true, tokenId, now })
    throw new WorklogArchiveHistoryUnavailable(unavailableReason)
  }
  const denied = await sendQueuedEvents(configDir, apiUrl, credential, deferredRefs, cooldowns)
  const candidates = listTranscriptEvidence(configDir, serverTime).map(({ sessionId, transcriptPath, evidence }) => ({
    tool: evidence.tool,
    sessionId,
    prepare: () => prepareWorklogTranscript({ evidence, origin: apiUrl, sessionId, transcriptPath, now: serverTime }),
  }))
  await syncWorklogTranscripts(apiUrl, token, candidates, configDir, { retryFailed, tokenId, now })
  if (denied) throw denied
}

/** A failure leaves the records held. It must not keep the others from being sent. */
async function updateHeldRecords(configDir: string): Promise<void> {
  const records = (count: number) => `${count} held ${count === 1 ? 'record' : 'records'} that the current settings do not record`
  try {
    await refreshUnreadRepositories(configDir)
    const { deleted, failures } = discardUnrecordedPending(configDir)
    if (deleted) process.stdout.write(`Deleted ${records(deleted)}.\n`)
    if (failures.length) process.stderr.write(`${records(failures.length)} could not be deleted: ${failures[0]}\n`)
  } catch (error) {
    process.stderr.write(`Held records could not be checked: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  }
}

async function sync(configDir: string, retryFailed: boolean): Promise<void> {
  const config = readSmallJsonFile(userConfigPath(configDir))
  if (config.status === 'missing') return
  if (config.status !== 'ok' || !isPlainObject(config.value)) throw new Error('Invalid worklog configuration')
  await updateHeldRecords(configDir)
  try {
    pruneArtifactState(configDir, Date.now())
  } catch (error) {
    process.stderr.write(`Old reading positions could not be deleted: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  }
  let pruned = false
  const prune = (now: number | null, confirmed = true) => {
    pruned = true
    pruneWorklogSpool(now, undefined, configDir, confirmed)
  }
  try {
    const endpoint = readSmallJsonFile(endpointPath(configDir))
    if (endpoint.status !== 'ok' || !isPlainObject(endpoint.value) || typeof endpoint.value.apiUrl !== 'string') {
      throw new Error('Worklog endpoint is not configured; run worklog login')
    }
    const apiUrl = worklogApiOrigin(endpoint.value.apiUrl)
    await syncToEndpoint(configDir, apiUrl, retryFailed, prune)
  } finally {
    if (!pruned) {
      const clock = readServerClock(configDir)
      prune(projectCaptureTime(clock, readCaptureClock()) ?? clock?.serverTime ?? null, false)
    }
  }
}

export async function runWorklogSync(options: { retryFailed?: boolean } = {}): Promise<void> {
  const requestedDir = getConfigDir()
  ensureWorklogDir(requestedDir)
  const configDir = fs.realpathSync(requestedDir)
  const lockPath = syncLockPath(configDir)
  ensureWorklogDir(path.dirname(lockPath))
  const release = acquireWorklogSyncLock(lockPath)
  try {
    await sync(configDir, options.retryFailed === true)
  } catch (error) {
    if (!(error instanceof WorklogArchiveHistoryUnavailable)) {
      appendJsonLine(syncErrorsPath(configDir), { timestamp: new Date().toISOString(), error: 'sync_failed' })
    }
    throw error
  } finally {
    release()
  }
}
