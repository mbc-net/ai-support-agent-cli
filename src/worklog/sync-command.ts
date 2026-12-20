import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { gzipSync } from 'node:zlib'

import { getConfigDir } from '../config-manager'
import { loadWorklogCredential } from './credentials'
import { PENDING_REASONS, resolveDestination } from './destination'
import { isWorklogSessionId } from './hook-input'
import { normalizeGitRemote } from './git-remote'
import { isValidSessionId, lookupSessionTarget, readSessionTargets } from './session-targets'
import { acquireWorklogSyncLock } from './sync-lock'
import { TransientWorklogError, withWorklogRetry } from './sync-retry'
import { pruneWorklogSpool, withinWorklogSendAge, WORKLOG_EVENT_FILE } from './spool-retention'
import { acknowledgeTranscriptEvent, listTranscriptEvidence, markTranscriptEvidenceGap } from './transcript-evidence'
import { prepareWorklogTranscript } from './transcript-preparation'
import { syncWorklogTranscripts } from './transcript-sync'
import {
  appendJsonLine, endpointPath, ensureWorklogDir, isPlainObject, readSmallJsonFile,
  spoolIncomingDir, spoolRejectedDir, syncErrorsPath, syncLockPath, syncStatePath, userConfigPath, writeWorklogJson,
} from './worklog-files'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const SHA256 = /^[a-f0-9]{64}$/
const MAX_EVENTS = 100
const API_EVENT_FIELDS = new Set([
  'v', 'eventId', 'tool', 'sessionId', 'turnId', 'kind', 'state', 'occurredAt', 'text', 'textMissing',
  'gitRemote', 'gitBranch', 'cwdLabel', 'gitCommit', 'gitDirty', 'deviceId', 'deviceLabel', 'redactedCount',
])

type EventRef = { file: string; hash: string }
type DestinationHeaders = Record<string, string>
type QueuedEvent = { ref: EventRef; record: Record<string, unknown>; headers: DestinationHeaders }

class WorklogHttpError extends Error {
  constructor(readonly status: number) {
    super(`Worklog API returned HTTP ${status}`)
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
  if (!isPlainObject(value) || value.visibility !== 'internal') return undefined
  // Initial trial is confined to the operator's unclassified internal history.
  if (value.subjectTenantCode != null || value.subjectProjectCode != null) return undefined
  return { 'x-work-log-visibility': 'internal' }
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0')
}

function resolvePendingDestination(configDir: string, event: Record<string, unknown>): unknown {
  const { sessionId, pendingReason, routingContext } = event
  if (!isValidSessionId(sessionId) || !PENDING_REASONS.some(reason => reason === pendingReason)) return undefined
  if (pendingReason === 'resumed_elsewhere' || !isPlainObject(routingContext) || routingContext.resumedElsewhere !== false ||
      !isAbsolutePath(routingContext.cwd)) {
    const target = lookupSessionTarget(readSessionTargets(configDir), sessionId)
    return target.status === 'ok' ? target.entry : undefined
  }
  const { cwd, repoRoot, gitRemote } = routingContext
  if (repoRoot !== undefined && !isAbsolutePath(repoRoot)) return undefined
  if (gitRemote !== undefined && typeof gitRemote !== 'string') return undefined
  const decision = resolveDestination({
    configDir, sessionId, cwd, repoRoot, gitRemote: normalizeGitRemote(gitRemote), resumedElsewhere: false,
  })
  return decision.status === 'resolved' ? decision.destination : undefined
}

function readEvent(configDir: string, file: string, now: number): QueuedEvent | undefined {
  const result = readSmallJsonFile(path.join(spoolIncomingDir(configDir), file))
  if (result.status !== 'ok' || !isPlainObject(result.value)) return undefined
  const event = result.value
  if (event.eventId !== file.slice(0, -5) || !withinWorklogSendAge(event.occurredAt, now)) return undefined
  if (!isWorklogSessionId(event.sessionId)) {
    finishEvents(configDir, [{ file, hash: createHash('sha256').update(result.raw).digest('hex') }], true)
    return undefined
  }
  const headers = destinationHeaders(event.pendingReason === undefined ? event.destination : resolvePendingDestination(configDir, event))
  if (!headers) return undefined
  // Only wire-format fields leave the computer, including when a spool record has local routing data.
  const record = Object.fromEntries(Object.entries(event).filter(([key]) => API_EVENT_FIELDS.has(key)))
  return { ref: { file, hash: createHash('sha256').update(result.raw).digest('hex') }, record, headers }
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
}

async function request(apiUrl: string, token: string, suffix: string, options?: { headers: DestinationHeaders; body: Uint8Array }): Promise<unknown> {
  const response = await fetch(`${apiUrl}/api/my/work-logs/batches${suffix}`, {
    method: options ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, ...options?.headers },
    body: options?.body,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new TransientWorklogError('Worklog API request failed') })
  if (response.status === 429 || response.status >= 500) {
    throw new TransientWorklogError(`Worklog API returned HTTP ${response.status}`, response.headers.get('retry-after'))
  }
  if (response.status !== (options ? 202 : 200)) throw new WorklogHttpError(response.status)
  try {
    return await response.json()
  } catch (error) {
    if (isPlainObject(error) && ['AbortError', 'TimeoutError', 'TypeError'].some(name => error.name === name)) {
      throw new TransientWorklogError('Worklog API response could not be read')
    }
    throw error
  }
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
    if (current.status !== 'ok' || createHash('sha256').update(current.raw).digest('hex') !== ref.hash) continue
    if (transcriptReceipt && isPlainObject(current.value)) {
      const { tool, sessionId, eventId } = current.value
      if ((tool === 'claude_code' || tool === 'codex') && isValidSessionId(sessionId) && eventId === ref.file.slice(0, -5)) {
        try {
          acknowledgeTranscriptEvent(tool, sessionId, eventId, transcriptReceipt, configDir)
        } catch {
          markTranscriptEvidenceGap(tool, sessionId, configDir)
        }
      }
    }
    if (rejected) fs.renameSync(source, path.join(rejectedDir, ref.file))
    else fs.unlinkSync(source)
  }
}

async function acknowledge(configDir: string, apiUrl: string, token: string): Promise<boolean> {
  const receipt = readSmallJsonFile(syncStatePath(configDir))
  if (receipt.status === 'missing') return true
  if (receipt.status !== 'ok' || !isPlainObject(receipt.value)) throw new Error('Invalid worklog upload receipt')
  const { batchId, origin, refs, rejected } = receipt.value
  if (origin !== apiUrl || !Array.isArray(refs) || !refs.length || refs.length > MAX_EVENTS || !refs.every(isRef)) {
    throw new Error('Invalid worklog upload receipt or endpoint changed')
  }
  if (rejected === true) {
    finishEvents(configDir, refs, true)
    fs.unlinkSync(syncStatePath(configDir))
    return true
  }
  if (typeof batchId !== 'string' || !UUID.test(batchId)) throw new Error('Invalid worklog upload receipt')
  let result: unknown
  try {
    result = await request(apiUrl, token, `/${batchId}`)
  } catch (error) {
    if (!(error instanceof WorklogHttpError) || ![404, 410].includes(error.status)) throw error
    finishEvents(configDir, refs, true)
    fs.unlinkSync(syncStatePath(configDir))
    throw error
  }
  if (!isPlainObject(result) || result.batchId !== batchId || result.eventCount !== refs.length) {
    throw new Error('Unexpected worklog batch status')
  }
  if (result.status === 'accepted' || result.status === 'reserved') return false
  if (result.status === 'rejected' || (result.status === 'ingested' && typeof result.skippedCount === 'number' && result.skippedCount > 0)) {
    finishEvents(configDir, refs, true, {
      origin: apiUrl, batchId, status: 'rejected', skippedCount: typeof result.skippedCount === 'number' ? result.skippedCount : 0,
    })
    fs.unlinkSync(syncStatePath(configDir))
    return true
  }
  if (result.status !== 'ingested' || result.skippedCount !== 0) throw new Error('Unexpected worklog batch status')
  finishEvents(configDir, refs, false, { origin: apiUrl, batchId, status: 'ingested', skippedCount: 0 })
  fs.unlinkSync(syncStatePath(configDir))
  return true
}

async function sendQueuedEvents(configDir: string, apiUrl: string, token: string): Promise<void> {
  const selected: QueuedEvent[] = []
  const now = Date.now()
  for (const file of eventFiles(configDir)) {
    const event = readEvent(configDir, file, now)
    if (event) selected.push(event)
    if (selected.length === MAX_EVENTS) break
  }
  if (!selected.length) return
  const gzip = gzipSync(selected.map(entry => JSON.stringify(entry.record)).join('\n') + '\n')
  if (gzip.byteLength > 5 * 1024 * 1024) throw new Error('Worklog batch exceeds 5 MiB')
  const refs = selected.map(entry => entry.ref)
  let response: unknown
  try {
    response = await request(apiUrl, token, '', {
      headers: {
        ...selected[0].headers,
        'content-type': 'application/gzip',
        'x-work-log-event-count': String(selected.length),
      },
      body: Uint8Array.from(gzip),
    })
  } catch (error) {
    if (error instanceof WorklogHttpError && [400, 410, 413, 422].includes(error.status)) {
      writeWorklogJson(syncStatePath(configDir), { origin: apiUrl, rejected: true, refs })
      finishEvents(configDir, refs, true)
      fs.unlinkSync(syncStatePath(configDir))
    }
    throw error
  }
  if (!isPlainObject(response) || typeof response.batchId !== 'string' || !UUID.test(response.batchId)) {
    throw new Error('Invalid accepted worklog batch response')
  }
  writeWorklogJson(syncStatePath(configDir), { batchId: response.batchId, origin: apiUrl, refs })
}

async function syncToEndpoint(configDir: string, apiUrl: string, retryFailed: boolean): Promise<void> {
  const token = await loadWorklogCredential(apiUrl, configDir)
  if (!(await acknowledge(configDir, apiUrl, token))) {
    await syncWorklogTranscripts(apiUrl, token, [], configDir, { pollOnly: true })
    return
  }
  await sendQueuedEvents(configDir, apiUrl, token)
  const candidates = listTranscriptEvidence(configDir).map(({ sessionId, transcriptPath, evidence }) => ({
    tool: evidence.tool,
    sessionId,
    prepare: () => prepareWorklogTranscript({ evidence, origin: apiUrl, sessionId, transcriptPath, now: Date.now() }),
  }))
  await syncWorklogTranscripts(apiUrl, token, candidates, configDir, { retryFailed })
}

async function sync(configDir: string, retryFailed: boolean): Promise<void> {
  const config = readSmallJsonFile(userConfigPath(configDir))
  if (config.status === 'missing') return
  if (config.status !== 'ok' || !isPlainObject(config.value)) throw new Error('Invalid worklog configuration')
  pruneWorklogSpool(undefined, undefined, configDir)
  const endpoint = readSmallJsonFile(endpointPath(configDir))
  if (endpoint.status !== 'ok' || !isPlainObject(endpoint.value) || typeof endpoint.value.apiUrl !== 'string') {
    throw new Error('Worklog endpoint is not configured; run worklog login')
  }
  const apiUrl = worklogApiOrigin(endpoint.value.apiUrl)
  await withWorklogRetry(apiUrl, () => syncToEndpoint(configDir, apiUrl, retryFailed), configDir)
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
    appendJsonLine(syncErrorsPath(configDir), { timestamp: new Date().toISOString(), error: 'sync_failed' })
    throw error
  } finally {
    release()
  }
}
