import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { readTranscriptSyncStatus, syncWorklogTranscripts } from '../../src/worklog/transcript-sync'
import { TranscriptHttpError, WorklogTranscriptTransport } from '../../src/worklog/transcript-transport'

const dev = 'https://dev-api.ai-support-agent.com'
const prod = 'https://api.ai-support-agent.com'
const uploadId = '00000000-0000-7000-8000-111111111111'
const token = 'synthetic-token'

describe('worklog transcript sync', () => {
  let configDir: string
  let issue: jest.SpiedFunction<WorklogTranscriptTransport['issue']>
  let upload: jest.SpiedFunction<WorklogTranscriptTransport['upload']>
  let complete: jest.SpiedFunction<WorklogTranscriptTransport['complete']>
  let poll: jest.SpiedFunction<WorklogTranscriptTransport['poll']>
  let prepare: jest.Mock
  const candidates = () => [{ tool: 'codex' as const, sessionId: 'synthetic-session', prepare }]
  const sync = (items = candidates(), origin = dev) => syncWorklogTranscripts(origin, token, items, configDir)

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-transcript-sync-'))
    jest.useFakeTimers()
    prepare = jest.fn().mockReturnValue({ gzip: Buffer.from('synthetic'), digest: 'a'.repeat(64), batchIds: [uploadId] })
    issue = jest.spyOn(WorklogTranscriptTransport.prototype, 'issue').mockResolvedValue({
      uploadId, upload: { url: 'https://synthetic.test', fields: { Policy: 'synthetic-signed-fields' } },
      expiresAt: new Date().toISOString(), maxBytes: 1024,
    })
    upload = jest.spyOn(WorklogTranscriptTransport.prototype, 'upload').mockResolvedValue()
    complete = jest.spyOn(WorklogTranscriptTransport.prototype, 'complete').mockResolvedValue()
    poll = jest.spyOn(WorklogTranscriptTransport.prototype, 'poll').mockResolvedValue({ status: 'issued', completedAt: null })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  it('persists only metadata and confirms ready on a subsequent poll', async () => {
    await sync()
    expect(complete).toHaveBeenCalledWith(uploadId, undefined)
    expect(poll).not.toHaveBeenCalled()
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 1, failed: 0, ready: 0 })
    const stateDir = path.join(configDir, 'worklog', 'transcript-state')
    const state = fs.readFileSync(path.join(stateDir, fs.readdirSync(stateDir)[0]), 'utf8')
    for (const secret of [token, 'synthetic-signed-fields', 'synthetic-session']) expect(state).not.toContain(secret)
    await sync([])
    expect(readTranscriptSyncStatus(configDir).waiting).toBe(1)
    poll.mockResolvedValue({ status: 'ready', completedAt: new Date().toISOString() })
    await sync([])
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 0, failed: 0, ready: 1 })
    await sync()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('retries against server time even after the device clock is corrected backward', async () => {
    const baseline = Date.now()
    let serverTime = baseline
    jest.setSystemTime(baseline + 24 * 60 * 60_000)
    const run = () => syncWorklogTranscripts(dev, token, candidates(), configDir, { now: () => serverTime })
    issue.mockRejectedValueOnce(new TranscriptHttpError(503))
    await run()
    jest.setSystemTime(baseline)
    await run()
    expect(issue).toHaveBeenCalledTimes(1)
    serverTime += 60_000
    await run()
    expect(issue).toHaveBeenCalledTimes(2)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('preserves the remaining legacy wait when the wall clock is corrected backward', async () => {
    const baseline = Date.now()
    jest.setSystemTime(baseline + 24 * 60 * 60_000)
    issue.mockRejectedValueOnce(new TranscriptHttpError(503))
    await sync()
    jest.setSystemTime(baseline)
    await syncWorklogTranscripts(dev, token, candidates(), configDir, { now: () => baseline })
    expect(issue).toHaveBeenCalledTimes(1)
    await syncWorklogTranscripts(dev, token, candidates(), configDir, { now: () => baseline + 60_000 })
    expect(issue).toHaveBeenCalledTimes(2)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('does not poll a legacy upload that already exceeded its 30-day lifetime', async () => {
    await sync()
    const baseline = Date.now()
    const afterExpiry = baseline + 31 * 24 * 60 * 60_000
    jest.setSystemTime(afterExpiry)
    await syncWorklogTranscripts(dev, token, [], configDir, { now: () => afterExpiry + 60_000 })
    expect(poll).not.toHaveBeenCalled()
    expect(readTranscriptSyncStatus(configDir).failed).toBe(1)
  })

  it('uses the persisted scoped internal destination when polling after a restart', async () => {
    const destination = { visibility: 'internal', subjectTenantCode: 'tenant-a', subjectProjectCode: 'project-a' }
    prepare.mockReturnValue({ gzip: Buffer.from('synthetic'), digest: 'a'.repeat(64), batchIds: [uploadId], destination })
    await sync()
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ destination }))
    expect(complete).toHaveBeenCalledWith(uploadId, destination)
    poll.mockResolvedValue({ status: 'ready', completedAt: new Date().toISOString() })
    await sync([])
    expect(poll).toHaveBeenCalledWith(uploadId, destination)
  })

  it('skips new tenant transcripts and retires previously queued tenant transcripts without calling the API', async () => {
    const destination = { visibility: 'tenant', subjectTenantCode: 'tenant-a' }
    prepare.mockReturnValueOnce({ gzip: Buffer.from('synthetic'), digest: 'a'.repeat(64), batchIds: [uploadId], destination })
    await sync()
    expect(issue).not.toHaveBeenCalled()

    await sync()
    const dir = path.join(configDir, 'worklog', 'transcript-state')
    const file = path.join(dir, fs.readdirSync(dir)[0])
    const pending = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...pending, destination }))
    issue.mockClear()
    await sync([])
    expect(issue).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 0, failed: 1, ready: 0 })
  })

  it('honors a completion Retry-After on the server clock after the device clock changes', async () => {
    const start = Date.now()
    const now = jest.fn().mockReturnValue(start)
    complete.mockRejectedValueOnce(new TranscriptHttpError(503, undefined, '7200'))
    await syncWorklogTranscripts(dev, token, candidates(), configDir, { now })
    jest.setSystemTime(start + 35 * 24 * 60 * 60_000)
    now.mockReturnValue(start + 60 * 60_000)
    await syncWorklogTranscripts(dev, token, [], configDir, { now })
    expect(poll).not.toHaveBeenCalled()
    now.mockReturnValue(start + 120 * 60_000)
    await syncWorklogTranscripts(dev, token, [], configDir, { now })
    expect(poll).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('recovers an ambiguous complete without reuploading or completing again', async () => {
    complete.mockRejectedValueOnce(new Error('response lost'))
    await sync()
    jest.advanceTimersByTime(60_000)
    poll.mockResolvedValue({ status: 'issued', completedAt: new Date().toISOString() })
    await sync([])
    expect(complete).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(readTranscriptSyncStatus(configDir).waiting).toBe(1)
    poll.mockResolvedValue({ status: 'ready', completedAt: new Date().toISOString() })
    await sync([])
    expect(readTranscriptSyncStatus(configDir).ready).toBe(1)
  })

  it('does not reissue after repeated status failures while recovering a lost complete response', async () => {
    complete.mockRejectedValueOnce(new Error('response lost'))
    await sync()
    poll.mockRejectedValue(new TranscriptHttpError(503))
    for (const delay of [60_000, 120_000, 240_000]) {
      jest.advanceTimersByTime(delay)
      await sync()
    }
    expect(poll).toHaveBeenCalledTimes(3)
    poll.mockResolvedValue({ status: 'ready', completedAt: new Date().toISOString() })
    jest.advanceTimersByTime(480_000)
    await sync()
    expect(readTranscriptSyncStatus(configDir).ready).toBe(1)
    expect(issue).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
  })

  it('does not retry completion when syncing only remote status', async () => {
    complete.mockRejectedValueOnce(new Error('response lost'))
    await sync()
    jest.advanceTimersByTime(60_000)
    await syncWorklogTranscripts(dev, token, [], configDir, { pollOnly: true })
    expect(poll).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(issue).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(1)
    await sync()
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it('reissues the object on a complete conflict and stops after three conflicts', async () => {
    complete.mockRejectedValue(new TranscriptHttpError(409))
    await sync()
    jest.advanceTimersByTime(60_000)
    await sync()
    jest.advanceTimersByTime(120_000)
    await sync()
    jest.advanceTimersByTime(240_000)
    await sync()
    expect(issue).toHaveBeenCalledTimes(3)
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 0, failed: 1, ready: 0 })
  })

  it('retries an explicit 503 even when the API committed metadata before attempting to enqueue', async () => {
    complete.mockRejectedValueOnce(new TranscriptHttpError(503))
    await sync()
    jest.advanceTimersByTime(60_000)
    poll.mockResolvedValue({ status: 'issued', completedAt: new Date().toISOString() })
    await sync([])
    expect(complete).toHaveBeenCalledTimes(2)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(readTranscriptSyncStatus(configDir).waiting).toBe(1)
  })

  it('resets the complete 503 streak on a different complete response', async () => {
    complete.mockRejectedValueOnce(new TranscriptHttpError(503))
      .mockRejectedValueOnce(new TranscriptHttpError(429))
      .mockRejectedValueOnce(new TranscriptHttpError(503))
      .mockRejectedValueOnce(new TranscriptHttpError(503))
    await sync()
    poll.mockResolvedValue({ status: 'issued', completedAt: new Date().toISOString() })
    for (const delay of [60_000, 120_000, 240_000, 480_000]) {
      jest.advanceTimersByTime(delay)
      await sync()
    }
    expect(complete).toHaveBeenCalledTimes(5)
    expect(issue).toHaveBeenCalledTimes(1)
  })

  it('records a failure when preparation changes during interrupted issue', async () => {
    issue.mockRejectedValueOnce(new Error('response lost'))
    await sync()
    jest.advanceTimersByTime(60_000)
    prepare.mockReturnValue({ gzip: Buffer.from('different'), digest: 'b'.repeat(64), batchIds: [uploadId] })
    await sync()
    expect(issue).toHaveBeenCalledTimes(1)
    expect(readTranscriptSyncStatus(configDir).failed).toBe(1)
  })

  it('skips transcript sync on unsupported origins without preparing candidates', async () => {
    await sync(candidates(), 'https://self-hosted.test')
    expect(prepare).not.toHaveBeenCalled()
    expect(issue).not.toHaveBeenCalled()
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 0, failed: 0, ready: 0 })
  })

  it.each([403, 404])('resumes transcript polling after HTTP %i without reuploading', async status => {
    await sync()
    poll.mockRejectedValueOnce(new TranscriptHttpError(status))
    await sync([])
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 1, failed: 0, ready: 0 })

    jest.advanceTimersByTime(60_000)
    poll.mockResolvedValueOnce({ status: 'ready', completedAt: new Date().toISOString() })
    await syncWorklogTranscripts(dev, 'restored-token', [], configDir)
    expect(readTranscriptSyncStatus(configDir)).toEqual({ waiting: 0, failed: 0, ready: 1 })
    expect(issue).toHaveBeenCalledTimes(1)
    expect(upload).toHaveBeenCalledTimes(1)
  })

  it('reissues an unauthorized transcript once with a replacement credential', async () => {
    const syncWith = (tokenId: string) =>
      syncWorklogTranscripts(dev, tokenId, candidates(), configDir, { tokenId })

    await syncWith('old-token')
    poll.mockResolvedValueOnce({ status: 'rejected', completedAt: null, retryableReason: 'unauthorized' })
    await syncWith('replacement-token')
    expect(readTranscriptSyncStatus(configDir).waiting).toBe(1)
    jest.advanceTimersByTime(60_000)
    await syncWith('replacement-token')
    expect(issue).toHaveBeenCalledTimes(2)

    poll.mockResolvedValueOnce({ status: 'rejected', completedAt: null, retryableReason: 'unauthorized' })
    await syncWith('replacement-token')
    await syncWith('replacement-token')
    expect(readTranscriptSyncStatus(configDir).failed).toBe(1)
    expect(issue).toHaveBeenCalledTimes(2)
  })

  it('only retries a terminal failure after explicit request and fresh preparation', async () => {
    issue.mockRejectedValueOnce(new TranscriptHttpError(400))
    await sync()
    expect(issue).toHaveBeenCalledTimes(1)
    expect(readTranscriptSyncStatus(configDir).failed).toBe(1)
    await sync()
    expect(issue).toHaveBeenCalledTimes(1)

    await syncWorklogTranscripts(dev, token, [], configDir, { retryFailed: true })
    expect(issue).toHaveBeenCalledTimes(1)
    await syncWorklogTranscripts(dev, token, candidates(), configDir, { retryFailed: true })
    expect(issue).toHaveBeenCalledTimes(2)
    expect(readTranscriptSyncStatus(configDir).waiting).toBe(1)
  })

  it('keeps receipts isolated by origin and never queries another environment', async () => {
    await sync()
    await sync([], prod)
    expect(poll).not.toHaveBeenCalled()
    expect(readTranscriptSyncStatus(configDir).waiting).toBe(1)
  })
})
