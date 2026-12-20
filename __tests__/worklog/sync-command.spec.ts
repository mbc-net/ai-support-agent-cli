import fs = require('node:fs')
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'

import { getConfigDir } from '../../src/config-manager'
import { CredentialStore } from '../../src/vault/credential-store'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { recordTrust, sha256Hex } from '../../src/worklog/trust'
import { runWorklogSync, worklogApiOrigin } from '../../src/worklog/sync-command'
import {
  endpointPath, repoConfigPath, spoolIncomingDir, syncStatePath, userConfigPath, writeWorklogJson,
} from '../../src/worklog/worklog-files'

jest.mock('../../src/config-manager', () => ({ getConfigDir: jest.fn() }))

const endpoint = 'https://example.test'
const batchId = '00000000-0000-4000-8000-111111111111'
const eventId = '00000000-0000-7000-8000-222222222222'

describe('worklog sync', () => {
  let dir: string
  let eventPath: string
  let occurredAt: string
  let fetchMock: jest.SpiedFunction<typeof fetch>

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-sync-'))
    jest.mocked(getConfigDir).mockReturnValue(dir)
    eventPath = path.join(spoolIncomingDir(), `${eventId}.json`)
    writeWorklogJson(userConfigPath(), {})
    writeWorklogJson(endpointPath(), { apiUrl: endpoint })
    occurredAt = new Date().toISOString()
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', text: 'synthetic', occurredAt, destination: { visibility: 'internal' } })
    jest.spyOn(CredentialStore.prototype, 'loadSecret').mockResolvedValue('synthetic-token')
    fetchMock = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected fetch'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('sends gzip NDJSON and retains the event until complete ingestion', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    expect(fs.existsSync(eventPath)).toBe(true)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`${endpoint}/api/my/work-logs/batches`)
    expect(init).toMatchObject({
      method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer synthetic-token', 'content-type': 'application/gzip', 'x-work-log-event-count': '1', 'x-work-log-visibility': 'internal' },
    })
    expect(gunzipSync(init?.body as Uint8Array).toString()).toBe(JSON.stringify({ eventId, sessionId: 'synthetic-session', text: 'synthetic', occurredAt }) + '\n')

    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'accepted', eventCount: 1 }))
    await runWorklogSync()
    expect(fs.existsSync(eventPath)).toBe(true)

    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fs.existsSync(eventPath)).toBe(false)
    expect(fs.existsSync(syncStatePath())).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('quarantines an old spool record with an invalid session ID without poisoning its batch', async () => {
    const invalidId = '00000000-0000-7000-8000-111111111111'
    const invalidPath = path.join(spoolIncomingDir(), `${invalidId}.json`)
    writeWorklogJson(invalidPath, {
      eventId: invalidId, sessionId: 'a'.repeat(129), text: 'synthetic', occurredAt,
      destination: { visibility: 'internal' },
    })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    const [, request] = fetchMock.mock.calls[0]
    expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString()).eventId).toBe(eventId)
    expect(fs.existsSync(invalidPath)).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', `${invalidId}.json`))).toBe(true)
  })

  it('keeps the original profile when a config alias changes during credential lookup', async () => {
    const first = path.join(dir, 'first')
    const second = path.join(dir, 'second')
    const alias = path.join(dir, 'alias')
    fs.mkdirSync(first)
    fs.mkdirSync(second)
    fs.symlinkSync(first, alias, 'dir')
    const event = { eventId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' } }
    writeWorklogJson(userConfigPath(first), {})
    writeWorklogJson(endpointPath(first), { apiUrl: endpoint })
    writeWorklogJson(path.join(spoolIncomingDir(first), `${eventId}.json`), { ...event, text: 'first profile' })
    writeWorklogJson(path.join(spoolIncomingDir(second), `${eventId}.json`), { ...event, text: 'second profile' })
    jest.mocked(getConfigDir).mockReturnValue(alias)
    jest.mocked(CredentialStore.prototype.loadSecret).mockImplementationOnce(async () => {
      fs.unlinkSync(alias)
      fs.symlinkSync(second, alias, 'dir')
      return 'synthetic-token'
    })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    const [, request] = fetchMock.mock.calls[0]
    expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString()).text).toBe('first profile')
    expect(fs.existsSync(syncStatePath(first))).toBe(true)
    expect(fs.existsSync(syncStatePath(second))).toBe(false)
  })

  it('retains skipped events without blocking future sync', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 1 }))
    await runWorklogSync()
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', `${eventId}.json`))).toBe(true)
    expect(fs.existsSync(syncStatePath())).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not poll a receipt on a changed endpoint', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    writeWorklogJson(endpointPath(), { apiUrl: 'https://other.example.test' })
    await expect(runWorklogSync()).rejects.toThrow('endpoint changed')
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not send unresolved and classified events', async () => {
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', occurredAt, pendingReason: 'resumed_elsewhere' })
    await runWorklogSync()
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal', subjectTenantCode: 'tenant-1' } })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('reclassifies a pending event after the user corrects its routing rule', async () => {
    const routingContext = { cwd: dir, repoRoot: dir, resumedElsewhere: false }
    writeWorklogJson(eventPath, {
      eventId, sessionId: 'routing-session', occurredAt, text: 'synthetic',
      pendingReason: 'visibility_tenant', routingContext, transcriptPath: '/private/example.jsonl',
    })
    const rule = { match: { path: dir }, visibility: 'tenant' }
    writeWorklogJson(userConfigPath(), { version: 1, rules: [rule] })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    writeWorklogJson(userConfigPath(), { version: 1, rules: [{ ...rule, visibility: 'internal' }] })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    const [, request] = fetchMock.mock.calls[0]
    expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString())).toEqual({
      eventId, sessionId: 'routing-session', occurredAt, text: 'synthetic',
    })
  })

  it('requires an explicit target for resumed work even when its pending reason has changed', async () => {
    const sessionId = 'resumed-session'
    writeWorklogJson(userConfigPath(), { version: 1, rules: [{ match: { path: dir }, visibility: 'internal' }] })
    writeWorklogJson(eventPath, {
      eventId, sessionId, occurredAt, text: 'synthetic', pendingReason: 'invalid_session_target',
      routingContext: { cwd: dir, resumedElsewhere: true },
    })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    setSessionTarget(sessionId, { visibility: 'internal' }, { configDir: dir })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps repository-routed events pending until the exact rule file is trusted', async () => {
    const repository = fs.realpathSync(dir)
    const configPath = repoConfigPath(repository)
    const settings = { version: 1, rules: [{ visibility: 'internal' }] }
    writeWorklogJson(userConfigPath(), { version: 1, rules: [] })
    writeWorklogJson(configPath, settings)
    writeWorklogJson(eventPath, {
      eventId, sessionId: 'repo-routing-session', occurredAt, text: 'synthetic',
      pendingReason: 'repository_untrusted', routingContext: { cwd: repository, repoRoot: repository, resumedElsewhere: false },
    })
    recordTrust(configPath, sha256Hex(Buffer.from('previous rules')), { configDir: dir })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    recordTrust(configPath, sha256Hex(fs.readFileSync(configPath)), { configDir: dir })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('backs off across runs and keeps the same record for retry', async () => {
    const start = Date.now()
    const now = jest.spyOn(Date, 'now').mockReturnValue(start)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '600' } }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 429')
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(eventPath)).toBe(true)

    now.mockReturnValue(start + 600_000)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 503')
    now.mockReturnValue(start + 1_199_000)
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    now.mockReturnValue(start + 1_200_000)
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('does not send records older than 29 days before their 30-day deletion', async () => {
    const day = 24 * 60 * 60 * 1000
    const start = Date.now()
    const now = jest.spyOn(Date, 'now').mockReturnValue(start)
    writeWorklogJson(eventPath, {
      eventId, sessionId: 'synthetic-session', occurredAt: new Date(start - 29 * day - 1).toISOString(), destination: { visibility: 'internal' },
    })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(eventPath)).toBe(true)
    now.mockReturnValue(start + day + 1)
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it('archives a rejected upload without retrying it', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 422 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 422')
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', `${eventId}.json`))).toBe(true)
  })

  it('resumes interrupted archiving without re-posting a rejected upload', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 422 }))
    const rename = fs.renameSync
    const archive = jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (String(destination).includes(`${path.sep}rejected${path.sep}`)) throw new Error('Interrupted archiving')
      rename(source, destination)
    })
    try {
      await expect(runWorklogSync()).rejects.toThrow('Interrupted archiving')
    } finally {
      archive.mockRestore()
    }
    expect(fs.existsSync(syncStatePath())).toBe(true)
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(syncStatePath())).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', `${eventId}.json`))).toBe(true)
  })

  it('keeps the active receipt and event when authentication fails', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fs.existsSync(syncStatePath())).toBe(true)
  })

  it('archives a receipt the server can no longer find', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 404')
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(syncStatePath())).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', `${eventId}.json`))).toBe(true)
  })

  it.each(['http://example.test', 'https://user@example.test', 'https://example.test/something'])(
    'rejects an unsafe endpoint %s', endpoint => {
      expect(() => worklogApiOrigin(endpoint)).toThrow('HTTPS origin')
    },
  )
})
