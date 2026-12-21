import { WorklogTranscriptTransport } from '../../src/worklog/transcript-transport'

const api = 'https://dev-api.ai-support-agent.com'
const s3 = 'https://dev-ai-support-agent-work-log.s3.ap-northeast-1.amazonaws.com/'
const uploadId = '00000000-0000-7000-8000-111111111111'
const input = { tool: 'codex' as const, sessionId: 'synthetic-session', batchIds: ['00000000-0000-7000-8000-222222222222'] }

function ticket(url = s3) {
  return {
    uploadId,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    maxBytes: 1024,
    upload: {
      url,
      fields: {
        'x-amz-meta-issue': 'synthetic-nonce', 'Content-Type': 'application/gzip', 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': 'synthetic-s3-credential', 'X-Amz-Date': '20261220T000000Z',
        'X-Amz-Signature': 'synthetic-signature', bucket: 'dev-ai-support-agent-work-log', Policy: 'synthetic-policy',
        key: `transcripts-incoming/operator/${'a'.repeat(64)}/${uploadId}.jsonl.gz`,
      },
    },
  }
}

describe('WorklogTranscriptTransport', () => {
  let transport: WorklogTranscriptTransport
  let request: jest.SpiedFunction<typeof fetch>
  beforeEach(() => {
    transport = new WorklogTranscriptTransport(api, 'synthetic-pat')
    request = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected request'))
  })
  afterEach(() => jest.restoreAllMocks())

  it('issues, uploads with only the signed fields, completes, and polls', async () => {
    request.mockResolvedValueOnce(Response.json(ticket()))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'issued' }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'ready', completedAt: '2026-12-20T00:01:00Z' }))
    const issued = await transport.issue(input)
    expect(request.mock.calls[0]).toMatchObject([
      api + '/api/my/work-logs/transcripts/upload-urls',
      { method: 'POST', headers: { authorization: 'Bearer synthetic-pat', 'x-work-log-visibility': 'internal' }, body: JSON.stringify(input) },
    ])
    await transport.upload(issued, new Blob(['mock gzip'], { type: 'application/gzip' }))
    const [url, init] = request.mock.calls[1]
    expect(url).toBe(s3)
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit' })
    expect(init?.headers).toBeUndefined()
    const form = init?.body as FormData
    expect(form.get('X-Amz-Signature')).toBe('synthetic-signature')
    expect((form.get('file') as Blob).size).toBe(9)
    expect(Array.from(form.keys()).at(-1)).toBe('file')
    await transport.complete(uploadId)
    expect(request.mock.calls[2][0]).toBe(api + `/api/my/work-logs/transcripts/${uploadId}/complete`)
    expect(await transport.poll(uploadId)).toMatchObject({ status: 'ready' })
  })

  it('checks ticket expiry against server time before both issue and upload', async () => {
    const payload = ticket()
    const serverTime = Date.parse(payload.expiresAt) - 60_000
    let now = serverTime
    jest.spyOn(Date, 'now').mockReturnValue(serverTime + 24 * 60 * 60_000)
    transport = new WorklogTranscriptTransport(api, 'synthetic-pat', () => now)

    request.mockResolvedValueOnce(Response.json(payload))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const issued = await transport.issue(input)
    await transport.upload(issued, new Blob(['mock gzip'], { type: 'application/gzip' }))
    now = Date.parse(payload.expiresAt)
    await expect(transport.upload(issued, new Blob(['mock gzip'], { type: 'application/gzip' })))
      .rejects.toMatchObject({ reason: 'expired' })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([
    'https://prod-ai-support-agent-work-log.s3.ap-northeast-1.amazonaws.com/',
    'https://dev-ai-support-agent-work-log.s3.ap-northeast-1.amazonaws.com.example.test/',
    'https://dev-ai-support-agent-work-log.s3.ap-northeast-1.amazonaws.com/?token=synthetic',
    'http://dev-ai-support-agent-work-log.s3.ap-northeast-1.amazonaws.com/',
  ])('rejects an unexpected upload URL', async url => {
    request.mockResolvedValueOnce(Response.json(ticket(url)))
    await expect(transport.issue(input)).rejects.toThrow('Worklog transcript upload ticket is invalid')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects extra multipart fields', async () => {
    const payload = ticket()
    Object.assign(payload.upload.fields, { success_action_redirect: 'https://example.test/' })
    request.mockResolvedValueOnce(Response.json(payload))
    await expect(transport.issue(input)).rejects.toThrow('Worklog transcript upload ticket is invalid')
  })

  it('does not reflect untrusted errors and exposes safe retry codes', async () => {
    request.mockRejectedValueOnce(new Error('synthetic secret'))
      .mockResolvedValueOnce(Response.json({ reason: 'not_issued', message: 'synthetic secret' }, { status: 422 }))
      .mockResolvedValueOnce(Response.json({ uploadId, status: 'rejected', completedAt: null, reason: 'stale' }))
    await expect(transport.issue(input)).rejects.toThrow('Worklog transcript API request failed')
    await expect(transport.complete(uploadId)).rejects.toMatchObject({ status: 422, reason: 'not_issued' })
    expect(await transport.poll(uploadId)).toMatchObject({ status: 'rejected', retryableReason: 'stale' })
  })
})
