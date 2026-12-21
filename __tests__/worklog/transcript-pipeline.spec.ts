import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'

import { getConfigDir } from '../../src/config-manager'
import * as worklogAccount from '../../src/worklog/account'
import { CredentialStore } from '../../src/vault/credential-store'
import * as projects from '../../src/worklog/projects'
import * as batchIds from '../../src/worklog/uuidv7'
import { runWorklogSync } from '../../src/worklog/sync-command'
import { recordTranscriptEvent } from '../../src/worklog/transcript-evidence'
import { readTranscriptSyncStatus } from '../../src/worklog/transcript-sync'
import { endpointPath, spoolIncomingDir, userConfigPath, writeWorklogJson } from '../../src/worklog/worklog-files'

jest.mock('../../src/config-manager', () => ({ getConfigDir: jest.fn() }))

const origin = 'https://dev-api.ai-support-agent.com'
const bucket = 'dev-ai-support-agent-work-log'
const batchId = '00000000-0000-7000-8000-111111111111'
const uploadId = '00000000-0000-7000-8000-222222222222'
const sessionId = 'synthetic-transcript-pipeline'
const destination = { visibility: 'internal' } as const

describe('worklog transcript pipeline', () => {
  let configDir: string
  let fetchMock: jest.SpiedFunction<typeof fetch>
  const previousClaudeHome = process.env.CLAUDE_CONFIG_DIR

  function acceptBatch(id: string): Response {
    jest.mocked(batchIds.uuidv7).mockReturnValueOnce(id)
    return Response.json({ batchId: id }, { status: 202 })
  }

  beforeEach(() => {
    jest.spyOn(batchIds, 'uuidv7')
    jest.spyOn(projects, 'refreshWorklogProjects').mockResolvedValue(undefined)
    configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-transcript-pipeline-')))
    jest.mocked(getConfigDir).mockReturnValue(configDir)
    process.env.CLAUDE_CONFIG_DIR = configDir
    writeWorklogJson(userConfigPath(), { version: 1, rules: [] })
    writeWorklogJson(endpointPath(), { apiUrl: origin })
    worklogAccount.bindWorklogOwner(configDir, origin, 'user-a')
    jest.spyOn(worklogAccount, 'fetchWorklogIdentity').mockImplementation(async () => ({ userId: 'user-a', tokenId: 'token-a', serverTime: Date.now() }))
    jest.spyOn(CredentialStore.prototype, 'loadSecret').mockResolvedValue('synthetic-token')
    fetchMock = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  })

  afterEach(() => {
    if (previousClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeHome
    jest.restoreAllMocks()
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  function recordSession(pending: boolean, wallClockOffset = 0): void {
    const projects = path.join(configDir, 'projects')
    fs.mkdirSync(projects)
    const transcriptPath = path.join(projects, `${sessionId}.jsonl`)
    const began = Date.now() - 12 * 60_000
    fs.writeFileSync(transcriptPath, [
      { type: 'user', sessionId, message: { role: 'user', content: 'password=synthetic-value' } },
      { type: 'assistant', sessionId, message: { role: 'assistant', content: 'Synthetic response' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 })
    for (const [index, kind] of ['prompt', 'final'].entries()) {
      const eventId = `00000000-0000-7000-8000-33333333333${index}`
      const occurredAt = began + index + wallClockOffset
      recordTranscriptEvent('claude_code', sessionId, { eventId, kind: kind as 'prompt' | 'final', occurredAt, destination },
        transcriptPath, true, pending && kind === 'prompt', configDir)
      writeWorklogJson(path.join(spoolIncomingDir(), `${eventId}.json`), {
        v: 1, eventId, kind, occurredAt: new Date(occurredAt).toISOString(), destination,
        tool: 'claude_code', sessionId, text: 'Synthetic event',
        ...(wallClockOffset ? { trustedCaptureTime: began + index } : {}),
      })
    }
  }

  function uploadTicket() {
    return {
      uploadId, maxBytes: 100_000, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      upload: {
        url: `https://${bucket}.s3.ap-northeast-1.amazonaws.com/`,
        fields: {
          bucket, key: `transcripts-incoming/operator/${'a'.repeat(64)}/${uploadId}.jsonl.gz`,
          'Content-Type': 'application/gzip', 'x-amz-meta-issue': 'synthetic',
          'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': 'synthetic',
          'X-Amz-Date': 'synthetic', 'X-Amz-Signature': 'synthetic', Policy: 'synthetic',
        },
      },
    }
  }

  it('uploads only after the event batch is ingested, then records the ready result', async () => {
    recordSession(false)
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockResolvedValueOnce(Response.json({ batchId, eventCount: 2, status: 'ingested', skippedCount: 0 }))
      .mockResolvedValueOnce(Response.json(uploadTicket()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'issued' }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(5)
    const [, upload] = fetchMock.mock.calls[3]
    const file = (upload?.body as FormData).get('file') as Blob
    const transcript = gunzipSync(Buffer.from(await file.arrayBuffer())).toString()
    expect(transcript).toContain('password=[REDACTED:assignment]')
    expect(transcript).not.toContain('synthetic-value')
    expect(readTranscriptSyncStatus().waiting).toBe(1)

    fetchMock.mockResolvedValueOnce(Response.json({ uploadId, status: 'ready', completedAt: new Date().toISOString() }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(readTranscriptSyncStatus()).toEqual({ waiting: 0, failed: 0, ready: 1 })
  })

  it('uses the ingested event times for transcript eligibility after a clock correction', async () => {
    const offset = 2 * 24 * 60 * 60_000
    recordSession(false, offset)
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const body = fetchMock.mock.calls[0][1]?.body
    const events = gunzipSync(Buffer.from(body as Uint8Array)).toString().trim().split('\n')
      .map(line => JSON.parse(line))
    expect(events).toHaveLength(2)
    expect(Date.parse(events[0].occurredAt)).toBeLessThan(Date.now())

    fetchMock.mockResolvedValueOnce(Response.json({ batchId, eventCount: 2, status: 'ingested', skippedCount: 0 }))
      .mockResolvedValueOnce(Response.json(uploadTicket()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'issued' }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[2][0]).toContain('/transcripts/upload-urls')
    expect(readTranscriptSyncStatus().waiting).toBe(1)
  })

  it('polls an existing transcript while a later event batch is awaiting ingestion', async () => {
    recordSession(false)
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const nextBatchId = '00000000-0000-7000-8000-444444444444'
    const nextEventId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), `${nextEventId}.json`), {
      v: 1, eventId: nextEventId, kind: 'prompt', occurredAt: new Date().toISOString(), destination,
      tool: 'claude_code', sessionId: 'other-session', text: 'Synthetic event',
    })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, eventCount: 2, status: 'ingested', skippedCount: 0 }))
      .mockResolvedValueOnce(acceptBatch(nextBatchId))
      .mockResolvedValueOnce(Response.json(uploadTicket()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'issued' }, { status: 202 }))
    await runWorklogSync()
    const calls = fetchMock.mock.calls.length
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: nextBatchId, eventCount: 1, status: 'accepted' }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'ready', completedAt: new Date().toISOString() }))
    await runWorklogSync()
    expect(fetchMock.mock.calls.slice(calls).map(([, request]) => (request?.method ?? 'GET'))).toEqual(['GET', 'GET'])
    expect(readTranscriptSyncStatus()).toEqual({ waiting: 0, failed: 0, ready: 1 })
  })

  it('never uploads a transcript containing a rerouted event', async () => {
    recordSession(true)
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      .mockResolvedValueOnce(Response.json({ batchId, eventCount: 2, status: 'ingested', skippedCount: 0 }))
    await runWorklogSync()
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(readTranscriptSyncStatus()).toEqual({ waiting: 0, failed: 0, ready: 0 })
  })

  it('finishes the event batch when a transcript receipt cannot be written', async () => {
    recordSession(false)
    const receipts = path.join(configDir, 'worklog', 'transcript-evidence', `claude_code-${sessionId}`)
    fs.writeFileSync(path.join(receipts, '00000000-0000-7000-8000-333333333330.receipt.json'), 'invalid', { mode: 0o600 })
    const gap = createHash('sha256').update(JSON.stringify(['claude_code', sessionId])).digest('hex')
    const marker = `transcript-gap-${gap}.json`
    fs.mkdirSync(path.join(spoolIncomingDir(), `${marker}.tmp`))
    fs.mkdirSync(path.join(configDir, 'worklog', `${marker}.tmp`))
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      .mockResolvedValueOnce(Response.json({ batchId, eventCount: 2, status: 'ingested', skippedCount: 0 }))
    await runWorklogSync()
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fs.readdirSync(spoolIncomingDir())).toEqual([`${marker}.tmp`])
    expect(fs.statSync(path.join(configDir, 'worklog', marker)).isFile()).toBe(true)
    expect(readTranscriptSyncStatus()).toEqual({ waiting: 0, failed: 0, ready: 0 })
  })
})
