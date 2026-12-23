import { constants, type Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import { fetchWorklogIdentity, readWorklogOwner } from './account'
import { artifactFingerprint, type ArtifactReceipt, withArtifactReceipts } from './artifact-add-receipts'
import { loadWorklogCredential } from './credentials'
import { findNoRecordRule, isNoRecord, validateDestinationSpec, validateRuleFile, worklogDestinationHeaders, type WorklogDestination } from './destination-config'
import { redactLines } from './redaction'
import { isValidSessionId, lookupSessionTarget, readSessionTargets } from './session-targets'
import { worklogApiOrigin } from './sync-command'
import { retryAfterMs } from './sync-retry'
import { hasTranscriptEventForSession } from './transcript-evidence'
import { uuidv7, UUID_V7_PATTERN } from './uuidv7'
import { endpointPath, isPlainObject, readSmallJsonFile, spoolIncomingDir, spoolPendingDir, spoolRejectedDir, userConfigPath } from './worklog-files'

const MAX_BYTES = 10 * 1024 * 1024
const FILE_TYPES = new Set(['md', 'mdx', 'txt', 'csv', 'tsv', 'pdf'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SYSTEM_ROOTS = new Set(['bin', 'dev', 'etc', 'lib', 'lib64', 'proc', 'sbin', 'sys', 'system', 'usr', 'var'])
const UNSAFE_SEGMENT = /[\p{C}/\\:]|^\.|^(?:node_modules|credentials?|secrets?)(?:[.-]|$)/iu
const API_PATH = '/api/my/work-logs/artifacts'
const MAX_REPLAY_AGE = 24 * 60 * 60 * 1000
const NON_RETRYABLE = new Set([400, 409, 410, 413])
const STATUSES = new Set(['reserved', 'accepted', 'ready', 'unchanged', 'rejected'])
const CONFIRMATIONS = new Set(['pending', 'confirmed', 'discarded', 'expired', 'superseded'])
const REJECTION_REASONS = new Set([
  'artifact_hidden', 'content_mismatch', 'conversation_deleted', 'destination_mismatch',
  'event_missing', 'key_mismatch', 'pending_limit', 'stale', 'storage_unavailable',
  'superseded', 'too_large', 'unauthorized', 'unsupported_type',
])
const RETRYABLE = new Set(['queue_unavailable', 'enqueue_unconfirmed', 'reservation_pending'])

interface WorklogArtifactDestinationOptions {
  tenant: string
  project: string
  visibility?: string
}

export interface WorklogArtifactAddOptions extends WorklogArtifactDestinationOptions {
  file: string
  eventId: string
  unchecked?: boolean
  yes?: boolean
}

interface Dependencies {
  configDir: string
  cwd: string
  out: (line: string) => void
  confirm: (prompt: string) => Promise<boolean>
  newId?: () => string
  sleep?: (milliseconds: number) => Promise<void>
}

function checkFolderPolicy(configDir: string, directory: string): void {
  const config = readSmallJsonFile(userConfigPath(configDir))
  if (config.status === 'missing') return
  if (config.status !== 'ok') throw new Error('Unable to read the worklog folder rules')
  const rules = validateRuleFile(config.value, true)
  if (!rules.ok) throw new Error('Invalid worklog folder rules')
  const blocked = findNoRecordRule(rules.value.rules, { cwd: directory })
  if (blocked.status === 'match') throw new Error('The selected folder has worklog recording disabled')
  if (blocked.status === 'unknown') throw new Error('Unable to verify the worklog folder rules')
}

function checkSessionPolicy(configDir: string, eventId: string): void {
  const targets = readSessionTargets(configDir)
  if (targets.status === 'missing') return
  if (targets.status !== 'ok') throw new Error('Unable to read the worklog session targets')
  const excluded = Object.keys(targets.file.sessions).filter(sessionId => {
    if (!isValidSessionId(sessionId)) return false
    const lookup = lookupSessionTarget(targets, sessionId)
    return lookup.status === 'ok' && isNoRecord(lookup.entry)
  })
  if (excluded.length === 0) return
  const mappedRecordIsExcluded = [spoolIncomingDir, spoolPendingDir, spoolRejectedDir].some(directory => {
    const record = readSmallJsonFile(path.join(directory(configDir), `${eventId}.json`))
    return record.status === 'ok' && isPlainObject(record.value) && record.value.eventId === eventId &&
      isValidSessionId(record.value.sessionId) && excluded.includes(record.value.sessionId)
  })
  if (mappedRecordIsExcluded || excluded.some(sessionId => hasTranscriptEventForSession(configDir, sessionId, eventId)))
    throw new Error('The selected event belongs to a session with worklog recording disabled')
}

async function preflightArtifact(
  origin: string,
  token: string,
  destination: WorklogDestination,
  eventId: string,
): Promise<void> {
  const response = await fetch(`${origin}${API_PATH}/preflight/${eventId}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, ...worklogDestinationHeaders(destination) },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error('Worklog artifact preflight request failed') })
  if (response.status !== 204)
    throw new Error(`Worklog artifact preflight returned HTTP ${response.status}`)
}

function safeFileError(): Error {
  return new Error('Choose a safe regular file in the current workspace (maximum 10 MiB)')
}

async function selection(cwd: string, file: string): Promise<{ candidate: string; displayPath: string }> {
  const workspace = await fs.realpath(cwd)
  const root = path.parse(workspace).root
  const components = path.relative(root, workspace).split(path.sep)
  const [top, second] = components.map(component => component.toLowerCase())
  if (!top || SYSTEM_ROOTS.has(top) || (top === 'private' && second === 'etc') ||
      components.some(component => component.startsWith('.'))) throw safeFileError()
  const candidate = path.resolve(cwd, file)
  const display = path.relative(path.resolve(cwd), candidate)
  const segments = display.split(path.sep)
  const segmentsInInput = file.split(path.sep)
  if (!display || path.isAbsolute(display) ||
      segmentsInInput.some(segment => segment === '..') ||
      segments.some(segment => segment.trim() !== segment || UNSAFE_SEGMENT.test(segment))) {
    throw safeFileError()
  }
  const displayPath = segments.join('/')
  if (displayPath.length > 1024 || segments.at(-1)!.length > 255 ||
      !segments.every(segment => redactLines([segment])[0] === segment)) throw safeFileError()
  return { candidate: path.join(workspace, display), displayPath }
}

function matchesFile(first: Stats, second: Stats): boolean {
  return second.isFile() && second.nlink === 1 && first.ino === second.ino &&
    first.dev === second.dev && first.size === second.size &&
    first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs
}

async function readSelectedFile(candidate: string): Promise<Buffer> {
  try {
    if (await fs.realpath(candidate) !== candidate) throw safeFileError()
    const initial = await fs.lstat(candidate)
    if (!initial.isFile() || initial.nlink !== 1 || initial.size < 1 || initial.size > MAX_BYTES)
      throw safeFileError()
    const file = await fs.open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!matchesFile(initial, await file.stat()) || await fs.realpath(candidate) !== candidate)
        throw safeFileError()
      const bytes = Buffer.alloc(initial.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const result = await file.read(bytes, offset, bytes.length - offset, offset)
        if (result.bytesRead === 0) break
        offset += result.bytesRead
      }
      if (offset !== initial.size || !matchesFile(initial, await file.stat()) ||
          await fs.realpath(candidate) !== candidate) throw safeFileError()
      return bytes.subarray(0, offset)
    } finally {
      await file.close()
    }
  } catch {
    throw safeFileError()
  }
}

function prepareContent(bytes: Buffer, fileType: string): Buffer {
  if (fileType === 'pdf') {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invalid PDF header')
    return bytes
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('The selected text artifact must be UTF-8')
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text))
    throw new Error('The selected artifact contains unsupported text controls')
  const content = Buffer.from(redactLines(text.split(/\r\n|\r|\n/)).join('\n'))
  if (!content.length || content.length > MAX_BYTES) throw new Error('Invalid redacted artifact size')
  return content
}

async function sendArtifact(
  url: string,
  versionId: string,
  headers: Record<string, string>,
  body: Buffer,
  sleep: (milliseconds: number) => Promise<void>,
  checkPolicy: () => void,
  onFailure: (status: number | undefined, reason: unknown, retryAt: number | undefined) => void,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    checkPolicy()
    const response = await fetch(url, {
      method: 'POST', headers, body: new Uint8Array(body),
      redirect: 'error', signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined)
    const result: unknown = await response?.json().catch(() => undefined)
    const reason = isPlainObject(result) ? result.reason : undefined
    if (response?.status === 202 && isPlainObject(result) && result.versionId === versionId) return
    const retryable = !response || (response.status === 503 && typeof reason === 'string' && RETRYABLE.has(reason))
    if (!retryable || attempt === 2) {
      const now = Date.now()
      const serverTime = Date.parse(response?.headers.get('date') ?? '')
      const retryAt = response?.status === 429
        ? now + (retryAfterMs(response.headers.get('retry-after'), Number.isFinite(serverTime) ? serverTime : now, MAX_REPLAY_AGE) || 60_000)
        : undefined
      onFailure(response?.status, reason, retryAt)
      throw new Error(`Worklog artifact request did not complete${response ? ` (HTTP ${response.status})` : ''}. Version: ${versionId}`)
    }
    await sleep(500 * (attempt + 1))
  }
}

function parseDestination(options: WorklogArtifactDestinationOptions) {
  const destination = validateDestinationSpec({
    visibility: options.visibility ?? 'internal', subjectTenantCode: options.tenant, subjectProjectCode: options.project,
  })
  if (!destination.ok || !destination.value.subjectTenantCode || !destination.value.subjectProjectCode)
    throw new Error('A valid visibility, tenant, and project are required')
  return destination.value
}

async function loadArtifactAccount(configDir: string) {
  const endpoint = readSmallJsonFile(endpointPath(configDir))
  if (endpoint.status !== 'ok' || !isPlainObject(endpoint.value) || typeof endpoint.value.apiUrl !== 'string')
    throw new Error('Worklog endpoint is not configured; run worklog login')
  const origin = worklogApiOrigin(endpoint.value.apiUrl)
  const owner = readWorklogOwner(configDir, origin)
  if (!owner) throw new Error('Worklog account is not configured; run worklog login')
  const token = await loadWorklogCredential(origin, configDir)
  if (!/^[!-~]+$/.test(token)) throw new Error('Invalid worklog credential')
  const identity = await fetchWorklogIdentity(origin, token)
  if (identity.userId !== owner) throw new Error('Worklog account does not match this configuration')
  if (!identity.features?.includes('artifact-files'))
    throw new Error('Worklog artifact transfers are unavailable for this account')

  return { origin, token, owner }
}

async function readArtifactStatus(origin: string, token: string, destination: WorklogDestination, versionId: string) {
  const response = await fetch(`${origin}${API_PATH}/${versionId}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, ...worklogDestinationHeaders(destination) },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error('Worklog artifact status request failed') })
  if (response.status === 404) return { status: 'missing', detail: undefined }
  if (response.status !== 200) throw new Error(`Worklog artifact status returned HTTP ${response.status}`)
  const result: unknown = await response.json().catch(() => undefined)
  if (!isPlainObject(result) || typeof result.status !== 'string' || !STATUSES.has(result.status) ||
      (result.status === 'ready' &&
        (typeof result.confirmation !== 'string' || !CONFIRMATIONS.has(result.confirmation)))) {
    throw new Error('Invalid worklog artifact status response')
  }
  const detail = result.status === 'ready' ? result.confirmation :
    result.status === 'rejected' && typeof result.reason === 'string' && REJECTION_REASONS.has(result.reason)
      ? result.reason : undefined
  return { status: result.status, detail }
}

export async function runWorklogArtifactStatus(
  options: WorklogArtifactDestinationOptions & { versionId: string },
  { configDir, out }: Pick<Dependencies, 'configDir' | 'out'>,
): Promise<void> {
  if (!UUID_V7_PATTERN.test(options.versionId)) throw new Error('A worklog artifact version UUIDv7 is required')
  const destination = parseDestination(options)
  const { origin, token } = await loadArtifactAccount(configDir)
  const { status, detail } = await readArtifactStatus(origin, token, destination, options.versionId)
  if (status === 'missing') throw new Error('Worklog artifact status returned HTTP 404')
  out(`Artifact status: ${status}${detail ? ` (${detail})` : ''}`)
}

export async function runWorklogArtifactAdd(options: WorklogArtifactAddOptions, deps: Dependencies): Promise<void> {
  const { configDir, cwd, out, confirm, newId = uuidv7,
    sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)) } = deps
  const destination = parseDestination(options)
  if (!UUID.test(options.eventId)) throw new Error('An existing worklog event UUID is required')
  const { origin, token, owner } = await loadArtifactAccount(configDir)
  const eventId = options.eventId.toLowerCase()
  await preflightArtifact(origin, token, destination, eventId)
  const { candidate, displayPath } = await selection(cwd, options.file)
  const name = path.basename(candidate)
  const fileType = path.extname(name).slice(1).toLowerCase()
  if (!FILE_TYPES.has(fileType)) throw new Error('Select Markdown, text, CSV, TSV or PDF')
  if (fileType === 'pdf' && !options.unchecked) throw new Error('PDF requires explicit --unchecked acknowledgment')
  if (fileType !== 'pdf' && options.unchecked) throw new Error('--unchecked applies only to PDF')
  const checkPolicy = () => {
    checkFolderPolicy(configDir, path.dirname(candidate))
    checkSessionPolicy(configDir, eventId)
  }
  checkPolicy()
  const content = prepareContent(await readSelectedFile(candidate), fileType)
  if (!options.yes && !await confirm(
    `Submit ${displayPath} to ${options.tenant} / ${options.project} [${destination.visibility}] for Web confirmation (${fileType === 'pdf' ? 'unchecked PDF' : 'local redaction applied'})?`,
  )) throw new Error('Artifact submission canceled; review the destination before using --yes')

  const receiptKey = artifactFingerprint(JSON.stringify([
    origin, owner, candidate, eventId, destination,
  ]))
  const requestHash = artifactFingerprint(JSON.stringify([
    name, displayPath, fileType, artifactFingerprint(content),
  ]))
  await withArtifactReceipts(configDir, async (lookup, save) => {
    let previous = lookup(receiptKey)
    const unchanged = previous?.requestHash === requestHash
    if (previous?.state === 'submitting') {
      const now = Date.now()
      if (previous.retryAt && previous.retryAt > now)
        throw new Error(`Worklog artifact retry is deferred for ${Math.ceil((previous.retryAt - now) / 1000)} seconds`)
      if (now - previous.createdAt >= MAX_REPLAY_AGE) {
        const { versionId } = previous
        const { status, detail } = await readArtifactStatus(origin, token, destination, versionId)
          .catch((error: Error) => { throw new Error(`${error.message}. Version: ${versionId}`) })
        if (status === 'reserved')
          throw new Error(`The previous artifact version is still reserved. Wait for the server to resolve it before retrying. Version: ${versionId}`)
        if (status === 'accepted' || status === 'ready' || status === 'unchanged') {
          previous = { ...previous, state: 'accepted', createdAt: now, retryAt: undefined }
          save(receiptKey, previous)
          if (!unchanged)
            throw new Error(`The previous version is already ${status}. Run the command again to submit the changed file. Version: ${versionId}`)
          out(`Existing artifact status: ${status}${detail ? ` (${detail})` : ''}. Version: ${versionId}`)
          return
        } else if (detail === 'stale' || detail === 'storage_unavailable') {
          previous = { ...previous, state: 'retry-new', createdAt: now, retryAt: undefined }
          save(receiptKey, previous)
        } else if (status !== 'missing') {
          save(receiptKey, { ...previous, state: 'refused', createdAt: now, retryAt: undefined })
          throw new Error(`The previous version was refused${detail ? ` (${detail})` : ''}. Version: ${versionId}`)
        }
        // An owner-scoped 404 leaves the original receipt in flight. A prior
        // admission attempt may have failed before it reserved this version.
      }
      if (previous.state === 'submitting' && !unchanged)
        throw new Error(`The selected artifact changed while its previous submission was unresolved. Version: ${previous.versionId}`)
    }
    if (previous?.state === 'refused' && unchanged)
      throw new Error(`The previous version was refused. Version: ${previous.versionId}`)

    const receipt: ArtifactReceipt = previous?.state === 'submitting' || (previous?.state === 'accepted' && unchanged)
      ? previous
      : {
        artifactId: previous?.artifactId ?? newId(),
        versionId: newId(),
        requestHash,
        createdAt: Date.now(),
        state: 'submitting',
      }
    const { artifactId, versionId } = receipt
    if (receipt.state !== 'accepted') {
      const metadata = Buffer.from(JSON.stringify({
        artifactId, eventId, name, displayPath, fileType, origin: 'path',
        ...(fileType === 'pdf' ? { unchecked: true } : {}),
      }))
      if (metadata.length > 4 * 1024) throw new Error('Artifact metadata exceeds the allowed size')
      checkPolicy()
      save(receiptKey, receipt)
      await sendArtifact(origin + API_PATH, versionId, {
        authorization: `Bearer ${token}`,
        'content-type': 'application/octet-stream',
        'x-work-log-artifact-version-id': versionId,
        'x-work-log-artifact-meta': metadata.toString('base64url'),
        ...worklogDestinationHeaders(destination),
      }, content, sleep, checkPolicy, (status, reason, retryAt) => {
        if (status === 503 && reason === 'storage_unavailable')
          save(receiptKey, { ...receipt, state: 'storage-failed' })
        else if (status !== undefined && NON_RETRYABLE.has(status))
          save(receiptKey, { ...receipt, state: 'refused' })
        else if (retryAt) save(receiptKey, { ...receipt, retryAt })
      })
      save(receiptKey, { ...receipt, state: 'accepted', retryAt: undefined })
    }
    out(`Artifact accepted for processing. Review and confirm it in the work-log Web interface. Version: ${versionId}`)
  })
}
