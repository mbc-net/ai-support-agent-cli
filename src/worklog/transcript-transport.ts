import { type WorklogDestination, worklogDestinationHeaders } from './destination-config'
import { isPlainObject } from './worklog-files'

const API_PATH = '/api/my/work-logs/transcripts'
const MAX_BYTES = 50 * 1024 * 1024
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const S3_BUCKETS = new Map([
  ['https://dev-api.ai-support-agent.com', 'dev-ai-support-agent-work-log'],
  ['https://api.ai-support-agent.com', 'prod-ai-support-agent-work-log'],
])
const REQUIRED_FIELDS = [
  'key', 'bucket', 'Content-Type', 'x-amz-meta-issue', 'Policy',
  'X-Amz-Algorithm', 'X-Amz-Credential', 'X-Amz-Date', 'X-Amz-Signature',
] as const
const FIELD_NAMES = new Set<string>([...REQUIRED_FIELDS, 'X-Amz-Security-Token'])
const STATUSES = ['issued', 'ready', 'revoked', 'rejected'] as const
const RETRYABLE_REASONS = ['stale', 'replaced', 'unauthorized'] as const
type RetryableReason = (typeof RETRYABLE_REASONS)[number]
type TranscriptStatus = (typeof STATUSES)[number]

interface IssueInput {
  destination?: WorklogDestination
  tool: 'claude_code' | 'codex'
  sessionId: string
  batchIds: string[]
}

export interface TranscriptTicket {
  uploadId: string
  upload: { url: string; fields: Record<string, string> }
  expiresAt: string
  maxBytes: number
}

export function supportsWorklogTranscriptOrigin(apiOrigin: string): boolean {
  return S3_BUCKETS.has(apiOrigin)
}

export class TranscriptTicketError extends Error {
  constructor(readonly reason: 'invalid' | 'expired') {
    super(`Worklog transcript upload ticket is ${reason}`)
  }
}

export class TranscriptHttpError extends Error {
  constructor(readonly status: number, readonly reason?: 'no_session' | 'not_issued', readonly retryAfter?: string | null) {
    super(`Worklog transcript request returned HTTP ${status}${reason ? ` (${reason})` : ''}`)
  }
}

function validUploadId(id: unknown): id is string {
  return typeof id === 'string' && UUID_V7.test(id)
}

function allowedS3Url(value: string, bucket: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return false
  const regionHost = 's3.ap-northeast-1.amazonaws.com'
  return (url.hostname === `${bucket}.${regionHost}` && url.pathname === '/')
    || (url.hostname === regionHost && (url.pathname === `/${bucket}` || url.pathname === `/${bucket}/`))
}

function readTicket(value: unknown, bucket: string, now: number): TranscriptTicket {
  if (!isPlainObject(value) || !validUploadId(value.uploadId) || typeof value.expiresAt !== 'string'
    || !Number.isFinite(Date.parse(value.expiresAt))
    || typeof value.maxBytes !== 'number' || !Number.isSafeInteger(value.maxBytes)
    || value.maxBytes <= 0 || value.maxBytes > MAX_BYTES || !isPlainObject(value.upload)
    || typeof value.upload.url !== 'string' || !allowedS3Url(value.upload.url, bucket)
    || !isPlainObject(value.upload.fields)) {
    throw new TranscriptTicketError('invalid')
  }
  if (Date.parse(value.expiresAt) <= now) throw new TranscriptTicketError('expired')
  const fields = value.upload.fields
  if (REQUIRED_FIELDS.some(field => !Object.hasOwn(fields, field))
    || Object.entries(fields).some(([field, item]) => !FIELD_NAMES.has(field) || typeof item !== 'string' || !item || item.length > 16_384)
    || fields.bucket !== bucket || fields['Content-Type'] !== 'application/gzip' || fields['X-Amz-Algorithm'] !== 'AWS4-HMAC-SHA256'
    || typeof fields.key !== 'string' || !/^transcripts-incoming\/[A-Za-z0-9_-]{1,64}\/[0-9a-f]{64}\/[0-9a-f-]+\.jsonl\.gz$/.test(fields.key)
    || !fields.key.endsWith(`/${value.uploadId}.jsonl.gz`)) {
    throw new TranscriptTicketError('invalid')
  }
  return {
    uploadId: value.uploadId, upload: { url: value.upload.url, fields: fields as Record<string, string> },
    expiresAt: value.expiresAt, maxBytes: value.maxBytes,
  }
}

async function send(kind: 'API' | 'upload', url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) })
  } catch {
    // Signed fields and tokens must never be included in error output.
    throw new Error(`Worklog transcript ${kind} request failed`)
  }
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new Error('Invalid worklog transcript API response')
  }
}

export class WorklogTranscriptTransport {
  private readonly bucket: string

  constructor(
    private readonly apiOrigin: string,
    private readonly token: string,
    private readonly now: () => number = Date.now,
  ) {
    const bucket = S3_BUCKETS.get(apiOrigin)
    if (!bucket) throw new Error('Unsupported worklog transcript API origin')
    if (!/^[!-~]+$/.test(token)) throw new Error('Invalid worklog transcript credential')
    this.bucket = bucket
  }

  private async api(suffix: string, expectedStatus: number, init: RequestInit = {}): Promise<unknown> {
    const response = await send('API', this.apiOrigin + API_PATH + suffix, {
      ...init, headers: { ...init.headers, authorization: `Bearer ${this.token}` },
    })
    if (response.status === expectedStatus) return json(response)
    const body = response.status === 422 ? await json(response).catch(() => undefined) : undefined
    const reason = isPlainObject(body) && (body.reason === 'no_session' || body.reason === 'not_issued')
      ? body.reason : undefined
    throw new TranscriptHttpError(response.status, reason, response.headers.get('retry-after'))
  }

  async issue(input: IssueInput): Promise<TranscriptTicket> {
    const { tool, sessionId, batchIds } = input
    if ((tool !== 'codex' && tool !== 'claude_code') || !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId)
      || batchIds.length === 0 || batchIds.length > 100 || !batchIds.every(validUploadId)
      || new Set(batchIds).size !== batchIds.length) {
      throw new Error('Invalid worklog transcript issue input')
    }
    return readTicket(await this.api('/upload-urls', 200, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...worklogDestinationHeaders(input.destination ?? { visibility: 'internal' }) },
      body: JSON.stringify({ tool, sessionId, batchIds }),
    }), this.bucket, this.now())
  }

  async upload(ticket: TranscriptTicket, gzip: Blob): Promise<void> {
    const { upload, maxBytes } = readTicket(ticket, this.bucket, this.now())
    if (gzip.size === 0 || gzip.size > maxBytes || gzip.type !== 'application/gzip') {
      throw new Error('Invalid worklog transcript upload payload')
    }
    const body = new FormData()
    for (const [field, value] of Object.entries(upload.fields)) body.append(field, value)
    body.append('file', gzip, 'transcript.jsonl.gz')
    const response = await send('upload', upload.url, { method: 'POST', body, credentials: 'omit' })
    if (response.status !== 204) throw new TranscriptHttpError(response.status, undefined, response.headers.get('retry-after'))
  }

  async complete(uploadId: string, destination?: WorklogDestination): Promise<void> {
    if (!validUploadId(uploadId)) throw new Error('Invalid worklog transcript upload ID')
    const result = await this.api(`/${uploadId}/complete`, 202, { method: 'POST', headers: destination && worklogDestinationHeaders(destination) })
    if (!isPlainObject(result) || result.uploadId !== uploadId || result.status !== 'issued') {
      throw new Error('Unexpected worklog transcript completion response')
    }
  }

  async poll(uploadId: string, destination?: WorklogDestination): Promise<{ status: TranscriptStatus; completedAt: string | null; retryableReason?: RetryableReason; superseded?: boolean }> {
    if (!validUploadId(uploadId)) throw new Error('Invalid worklog transcript upload ID')
    const result = await this.api(`/${uploadId}`, 200, destination && { headers: worklogDestinationHeaders(destination) })
    if (!isPlainObject(result) || result.uploadId !== uploadId || !STATUSES.includes(result.status as TranscriptStatus)
      || (result.completedAt !== null && (typeof result.completedAt !== 'string' || !Number.isFinite(Date.parse(result.completedAt))))) {
      throw new Error('Unexpected worklog transcript status response')
    }
    const retryableReason = result.status === 'rejected'
      ? RETRYABLE_REASONS.find(reason => reason === result.reason)
      : undefined
    return { status: result.status as TranscriptStatus, completedAt: result.completedAt as string | null, retryableReason, superseded: result.reason === 'superseded' }
  }
}
