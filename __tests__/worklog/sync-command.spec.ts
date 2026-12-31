import fs = require('node:fs')
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'

import { getConfigDir } from '../../src/config-manager'
import * as worklogAccount from '../../src/worklog/account'
import * as worklogClock from '../../src/worklog/clock'
import { CredentialStore } from '../../src/vault/credential-store'
import { readFolderId } from '../../src/worklog/git-repository'
import { runWorklogStatus } from '../../src/worklog/setup-command'
import { setSessionTarget } from '../../src/worklog/session-targets'
import * as unsentRecords from '../../src/worklog/unsent-records'
import * as projects from '../../src/worklog/projects'
import { TransientWorklogError } from '../../src/worklog/sync-retry'
import * as evidence from '../../src/worklog/transcript-evidence'
import { hasTranscriptEvidenceGap, listTranscriptEvidence, recordTranscriptEvent } from '../../src/worklog/transcript-evidence'
import { getWorklogTranscriptEligibility } from '../../src/worklog/transcript-eligibility'
import * as transcriptSync from '../../src/worklog/transcript-sync'
import { recordTrust, sha256Hex } from '../../src/worklog/trust'
import { countUnrecorded } from '../../src/worklog/unrecorded'
import * as batchIds from '../../src/worklog/uuidv7'
import { runWorklogSync, worklogApiOrigin } from '../../src/worklog/sync-command'
import {
  deferredSyncDir, deferredSyncReceipts, endpointPath, repoConfigPath, spoolIncomingDir, syncErrorsPath, syncStatePath, userConfigPath, writeWorklogJson,
} from '../../src/worklog/worklog-files'

jest.mock('../../src/config-manager', () => ({ getConfigDir: jest.fn() }))

const endpoint = 'https://example.test'
const batchId = '00000000-0000-7000-8000-111111111111'
const eventId = '00000000-0000-7000-8000-222222222222'

describe('worklog sync', () => {
  let dir: string
  let eventPath: string
  let occurredAt: string
  let fetchMock: jest.SpiedFunction<typeof fetch>

  function acceptBatch(id: string): Response {
    jest.mocked(batchIds.uuidv7).mockReturnValueOnce(id)
    return Response.json({ batchId: id }, { status: 202 })
  }

  function status(): Record<string, unknown> {
    const output = jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      runWorklogStatus()
      return JSON.parse(String(output.mock.calls[0][0]))
    } finally {
      output.mockRestore()
    }
  }

  beforeEach(() => {
    jest.spyOn(batchIds, 'uuidv7')
    jest.spyOn(projects, 'refreshWorklogProjects').mockResolvedValue(undefined)
    // Retry-boundary tests advance server time explicitly between sync runs.
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test', elapsedMs: 1000 })
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-sync-'))
    jest.mocked(getConfigDir).mockReturnValue(dir)
    eventPath = path.join(spoolIncomingDir(), `${eventId}.json`)
    writeWorklogJson(userConfigPath(), {})
    writeWorklogJson(endpointPath(), { apiUrl: endpoint })
    worklogAccount.bindWorklogOwner(dir, endpoint, 'user-a')
    occurredAt = new Date().toISOString()
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', text: 'synthetic', occurredAt, destination: { visibility: 'internal' } })
    jest.spyOn(worklogAccount, 'fetchWorklogIdentity').mockImplementation(async () => ({ userId: 'user-a', tokenId: 'token-a', serverTime: Date.now() }))
    jest.spyOn(CredentialStore.prototype, 'loadSecret').mockResolvedValue('synthetic-token')
    fetchMock = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected fetch'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  describe('link and projects', () => {
    const link = { webUrl: 'https://app.example.test', operatorTenantCode: 'operator' }
    const linkFile = () => path.join(dir, 'worklog', 'link.json')
    const identity = (extra: object = {}) => jest.mocked(worklogAccount.fetchWorklogIdentity)
      .mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: Date.now(), ...extra })

    beforeEach(() => fs.unlinkSync(eventPath))

    it('follows the identity response and keeps the link when the request fails', async () => {
      identity({ link })
      await runWorklogSync()
      expect(JSON.parse(fs.readFileSync(linkFile(), 'utf8'))).toEqual(link)
      expect(projects.refreshWorklogProjects).toHaveBeenCalledWith(fs.realpathSync(dir), endpoint, 'synthetic-token', expect.any(Number))
      jest.mocked(worklogAccount.fetchWorklogIdentity).mockRejectedValue(new Error('offline'))
      await expect(runWorklogSync()).rejects.toThrow('offline')
      expect(fs.existsSync(linkFile())).toBe(true)
      identity()
      await runWorklogSync()
      expect(fs.existsSync(linkFile())).toBe(false)
    })

    it('finishes when the API has no projects endpoint', async () => {
      jest.mocked(projects.refreshWorklogProjects).mockRestore()
      identity()
      fetchMock.mockResolvedValue(new Response('', { status: 404 }))
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fs.existsSync(path.join(dir, 'worklog', 'projects.json'))).toBe(false)
    })
  })

  describe('links to pages', () => {
    const link = { provider: 'claude', kind: 'artifact', action: 'upsert', title: 'Example plan', url: 'https://claude.ai/artifact/a1' }
    const features = (values?: string[]) => jest.mocked(worklogAccount.fetchWorklogIdentity)
      .mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: Date.now(), ...(values && { features: values }) })
    const queue = (extra: object = {}) => writeWorklogJson(eventPath, {
      eventId, sessionId: 'synthetic-session', text: 'synthetic', kind: 'final', occurredAt, destination: { visibility: 'internal' }, artifactLinks: [link], ...extra,
    })
    const sent = (index = 0) => {
      const bodies = fetchMock.mock.calls.map(([, init]) => init?.body).filter(body => body instanceof Uint8Array)
      return JSON.parse(gunzipSync(bodies[index] as Uint8Array).toString())
    }

    it('sends them only when the server accepts them', async () => {
      queue()
      features(['artifact-links'])
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(sent().artifactLinks).toEqual([link])
    })

    it.each([[undefined], [[]], [['other']]])('sends the reply without them when the features are %p', async (values) => {
      queue()
      features(values)
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(sent()).toMatchObject({ text: 'synthetic' })
      expect(sent()).not.toHaveProperty('artifactLinks')
    })

    it('sends those of a held reply together with it to the destination that the user chose', async () => {
      queue({ destination: undefined, pendingReason: 'no_matching_rule', routingContext: { cwd: '/work/gone', resumedElsewhere: false, gitRemoteUnknown: true, folderMissing: true, unverified: true } })
      features(['artifact-links'])
      await runWorklogSync()
      expect(fetchMock).not.toHaveBeenCalled()
      setSessionTarget('synthetic-session', { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'CHOSEN' }, { configDir: dir })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('x-work-log-subject-project-code')).toBe('CHOSEN')
      expect(sent()).toMatchObject({ text: 'synthetic', artifactLinks: [link] })
      expect(sent()).not.toHaveProperty('routingContext')
    })

    it('sends nothing but the agreed fields', async () => {
      queue({ artifactLinks: [{ ...link, local: '/work' }, { ...link, url: 'https://claude.ai/artifact/a1?key=1' }, { ...link, title: 1 }, 'x'] })
      features(['artifact-links'])
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(sent().artifactLinks).toEqual([link])
    })

    it.each([['a prompt', { kind: 'prompt' }], ['a value that is not a list', { artifactLinks: link }], ['no usable link', { artifactLinks: [{}] }]])('leaves the field out for %s', async (_label, extra) => {
      queue(extra)
      features(['artifact-links'])
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(sent()).not.toHaveProperty('artifactLinks')
    })

    it.each([[true], [false]])('repeats a batch without an answer with the same content (links: %p)', async (withLinks) => {
      queue()
      features(withLinks ? ['artifact-links'] : [])
      jest.mocked(batchIds.uuidv7).mockReturnValueOnce(batchId)
      fetchMock.mockRejectedValueOnce(new TypeError('connection lost'))
      await runWorklogSync().catch(() => undefined)
      expect(JSON.parse(fs.readFileSync(syncStatePath(), 'utf8'))).toMatchObject({ batchId, submitting: true })
      fs.rmSync(path.join(dir, 'worklog', 'sync-retry.json'), { force: true })
      features(withLinks ? [] : ['artifact-links'])
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
      await runWorklogSync()
      expect(sent(1)).toEqual(sent(0))
      expect('artifactLinks' in sent(1)).toBe(withLinks)
    })

    describe('to files that Git tracks', () => {
      const file = { provider: 'git', kind: 'file', action: 'upsert', title: 'docs/plan.md', url: 'https://gitlab.com/example/repo/-/blob/main/docs/plan.md' }

      it.each<[string[] | undefined, object[] | undefined]>([
        [['artifact-links', 'artifact-git-links'], [link, file]],
        [['artifact-links'], [link]],
        [['artifact-git-links'], [file]],
        [undefined, undefined],
      ])('sends those of the providers that the server accepts (features: %p)', async (values, expected) => {
        queue({ artifactLinks: [link, file, { ...file, url: 'https://gitlab.com/example/repo/-/blob/main/%2e%2e/x.md' }] })
        features(values)
        fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
        await runWorklogSync()
        expect(sent().artifactLinks).toEqual(expected)
      })

      it.each<[string, string[], string[]]>([
        ['both', ['artifact-links', 'artifact-git-links'], []],
        ['files only', ['artifact-git-links'], ['artifact-links', 'artifact-git-links']],
        ['pages only', ['artifact-links'], ['artifact-links', 'artifact-git-links']],
      ])('repeats a batch without an answer with the links of the same providers (%s)', async (_label, before, after) => {
        queue({ artifactLinks: [link, file] })
        features(before)
        jest.mocked(batchIds.uuidv7).mockReturnValueOnce(batchId)
        fetchMock.mockRejectedValueOnce(new TypeError('connection lost'))
        await runWorklogSync().catch(() => undefined)
        fs.rmSync(path.join(dir, 'worklog', 'sync-retry.json'), { force: true })
        features(after)
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
        await runWorklogSync()
        expect(sent(1)).toEqual(sent(0))
      })

      it('keeps the form of earlier versions for a batch with page links only', async () => {
        queue()
        features(['artifact-links', 'artifact-git-links'])
        jest.mocked(batchIds.uuidv7).mockReturnValueOnce(batchId)
        fetchMock.mockRejectedValueOnce(new TypeError('connection lost'))
        await runWorklogSync().catch(() => undefined)
        expect(JSON.parse(fs.readFileSync(syncStatePath(), 'utf8')).refs[0]).toMatchObject({ links: true })
      })

      it('sends no links for a reference whose providers are damaged', async () => {
        queue({ artifactLinks: [link, file] })
        features(['artifact-links', 'artifact-git-links'])
        jest.mocked(batchIds.uuidv7).mockReturnValueOnce(batchId)
        fetchMock.mockRejectedValueOnce(new TypeError('connection lost'))
        await runWorklogSync().catch(() => undefined)
        const state = JSON.parse(fs.readFileSync(syncStatePath(), 'utf8'))
        expect(state.refs[0].links).toEqual(['claude', 'git'])
        writeWorklogJson(syncStatePath(), { ...state, refs: [{ ...state.refs[0], links: 'git' }] })
        fs.rmSync(path.join(dir, 'worklog', 'sync-retry.json'), { force: true })
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json({ batchId }, { status: 202 }))
        await runWorklogSync()
        expect(sent(1)).not.toHaveProperty('artifactLinks')
      })
    })
  })

  describe('held records that are not recorded any more', () => {
    const cwd = '/work/private'
    const held = (pendingReason: string, extra: object = {}) => ({
      v: 1, eventId, occurredAt, text: 'synthetic', tool: 'claude_code', sessionId: 'synthetic-session', pendingReason,
      routingContext: { cwd, resumedElsewhere: pendingReason === 'resumed_elsewhere' }, ...extra,
    })
    const noRecord = { version: 1, rules: [{ match: { path: cwd }, record: false }], unmatched: 'internal' }
    const hasGap = (sessionId = 'synthetic-session') => hasTranscriptEvidenceGap('claude_code', sessionId, dir)

    it.each(['invalid_user_config', 'invalid_repository_config', 'invalid_session_target'])(
      'deletes a record held as %s once its folder is not recorded', async (reason) => {
        const otherId = '00000000-0000-7000-8000-0000000000aa'
        const otherPath = path.join(path.dirname(eventPath), `${otherId}.json`)
        writeWorklogJson(eventPath, held(reason))
        writeWorklogJson(otherPath, held('resumed_elsewhere', { eventId: otherId, sessionId: 'other', routingContext: { cwd: '/other', resumedElsewhere: true } }))
        recordTranscriptEvent('claude_code', 'synthetic-session', { eventId, kind: 'prompt', occurredAt: Date.now() }, `${cwd}/t.jsonl`, true, true, dir)
        writeWorklogJson(userConfigPath(), noRecord)
        const out = jest.spyOn(process.stdout, 'write').mockReturnValue(true)
        await runWorklogSync()
        expect(fetchMock).not.toHaveBeenCalled()
        expect(fs.existsSync(eventPath)).toBe(false)
        expect(out.mock.calls).toEqual([['Deleted 1 held record that the current settings do not record.\n']])
        expect(hasGap()).toBe(true)
        expect(fs.readdirSync(path.join(dir, 'worklog', 'transcript-evidence'))).toEqual([])
        expect(fs.existsSync(otherPath)).toBe(true)
        expect(hasGap('other')).toBe(false)
        expect(countUnrecorded(dir)).toBe(1)
      })

    it.each([
      ['no_matching_rule', noRecord], ['resumed_elsewhere', noRecord], ['repository_untrusted', noRecord], ['visibility_tenant', noRecord],
      ['no_matching_rule', { version: 1, rules: [], unmatched: 'skip' }], ['resumed_elsewhere', { version: 1, rules: [], unmatched: 'skip' }],
    ])('neither deletes nor sends a record held as %s', async (reason, settings) => {
      const out = jest.spyOn(process.stdout, 'write').mockReturnValue(true)
      writeWorklogJson(eventPath, held(reason))
      const before = fs.readFileSync(eventPath, 'utf8')
      writeWorklogJson(userConfigPath(), settings)
      await runWorklogSync()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fs.readFileSync(eventPath, 'utf8')).toBe(before)
      expect(out).not.toHaveBeenCalled()
    })

    it('deletes a record held for damaged settings that unmatched: skip does not record', async () => {
      writeWorklogJson(eventPath, held('invalid_user_config', { routingContext: { cwd: dir, resumedElsewhere: false, cwdId: readFolderId(dir) } }))
      writeWorklogJson(userConfigPath(), { version: 1, rules: [], unmatched: 'skip' })
      await runWorklogSync()
      expect(fs.existsSync(eventPath)).toBe(false)
      expect(hasGap()).toBe(true)
    })

    it.each([
      ['could not be read', { gitRemoteUnknown: true }, true],
      ['may not have been read (held by an earlier version)', {}, true],
      ['is known to be missing', { gitRemoteUnknown: false }, false],
    ])('decides a held record whose Git remote %s', async (_label, state, kept) => {
      const gitRemote = 'https://git.example.com/example/app.git'
      writeWorklogJson(eventPath, held('invalid_user_config', { routingContext: { cwd, resumedElsewhere: false, ...state } }))
      writeWorklogJson(userConfigPath(), { version: 1, rules: [{ match: { gitRemote }, visibility: 'internal' }], unmatched: 'skip' })
      await runWorklogSync()
      expect(fs.existsSync(eventPath)).toBe(kept)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('reads a repository again that git could not read, and keeps a record whose folder is gone from the default', async () => {
      const gitRemote = 'https://git.example.com/example/app.git'
      const { execFileSync } = jest.requireActual<typeof import('node:child_process')>('node:child_process')
      const repository = path.join(dir, 'app')
      execFileSync('git', ['init', '-q', repository])
      execFileSync('git', ['-C', repository, 'remote', 'add', 'origin', gitRemote])
      const goneId = '00000000-0000-7000-8000-0000000000bb'
      const gonePath = path.join(path.dirname(eventPath), `${goneId}.json`)
      const context = (folder: string) => ({ routingContext: { cwd: folder, resumedElsewhere: false, gitRemoteUnknown: true, unverified: true, ...(readFolderId(folder) ? { cwdId: readFolderId(folder) } : { folderMissing: true }) } })
      writeWorklogJson(eventPath, held('no_matching_rule', context(repository)))
      writeWorklogJson(gonePath, held('no_matching_rule', { eventId: goneId, ...context(path.join(dir, 'gone')) }))
      const to = (project: string) => ({ visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: project })
      writeWorklogJson(userConfigPath(), { version: 1, rules: [{ match: { gitRemote }, ...to('APP') }], default: to('DEFAULT') })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const request = fetchMock.mock.calls[0][1]
      expect(new Headers(request?.headers).get('x-work-log-subject-project-code')).toBe('APP')
      expect(gunzipSync(request?.body as Buffer).toString()).not.toMatch(/routingContext|unverified|cwdId|repoRootId/)
      expect(fs.existsSync(gonePath)).toBe(true)
    })

    it('sends the other records when the held ones cannot be examined', async () => {
      const error = jest.spyOn(process.stderr, 'write').mockReturnValue(true)
      jest.spyOn(unsentRecords, 'filesBeingSent').mockImplementation(() => { throw new Error('unreadable') })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledWith('Held records could not be checked: unreadable\n')
    })

    it('deletes them without a connection, but not while the settings are damaged', async () => {
      jest.mocked(worklogAccount.fetchWorklogIdentity).mockRejectedValue(new Error('offline'))
      writeWorklogJson(eventPath, held('invalid_user_config'))
      writeWorklogJson(userConfigPath(), { ...noRecord, unmatched: 'broken' })
      await expect(runWorklogSync()).rejects.toThrow('offline')
      expect(fs.existsSync(eventPath)).toBe(true)
      writeWorklogJson(userConfigPath(), noRecord)
      await expect(runWorklogSync()).rejects.toThrow('offline')
      expect(fs.existsSync(eventPath)).toBe(false)
    })

    it('keeps the record when the transcript cannot be excluded', async () => {
      const error = jest.spyOn(process.stderr, 'write').mockReturnValue(true)
      writeWorklogJson(eventPath, held('invalid_user_config'))
      writeWorklogJson(userConfigPath(), noRecord)
      jest.spyOn(evidence, 'markTranscriptEvidenceGap').mockImplementation(() => { throw new Error('disk full') })
      await runWorklogSync()
      expect(error).toHaveBeenCalledWith('1 held record that the current settings do not record could not be deleted: disk full\n')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fs.existsSync(eventPath)).toBe(true)
    })

    it('does not touch a record of a batch that is being sent, nor any record when a receipt is damaged', async () => {
      writeWorklogJson(eventPath, held('invalid_user_config'))
      writeWorklogJson(userConfigPath(), noRecord)
      jest.mocked(worklogAccount.fetchWorklogIdentity).mockRejectedValue(new Error('offline'))
      writeWorklogJson(syncStatePath(), { refs: [{ file: path.basename(eventPath), hash: 'a'.repeat(64) }] })
      await expect(runWorklogSync()).rejects.toThrow('offline')
      fs.writeFileSync(syncStatePath(), '{')
      await expect(runWorklogSync()).rejects.toThrow('offline')
      expect(fs.existsSync(eventPath)).toBe(true)
    })

    it('leaves the records of a session to the user, except those captured while its target could not be read', async () => {
      setSessionTarget('synthetic-session', { record: false }, { configDir: dir })
      for (const reason of ['resumed_elsewhere', 'no_matching_rule']) {
        writeWorklogJson(eventPath, held(reason))
        await runWorklogSync()
        expect(fs.existsSync(eventPath)).toBe(true)
      }
      writeWorklogJson(eventPath, held('invalid_session_target'))
      await runWorklogSync()
      expect(fs.existsSync(eventPath)).toBe(false)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  it('stops before sending another account’s queued work', async () => {
    worklogAccount.bindWorklogOwner(dir, endpoint, 'user-a')
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-b', tokenId: 'token-b', serverTime: Date.now() }))
    await expect(runWorklogSync()).rejects.toThrow('different worklog account')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('does not bind an existing queue to the installed token automatically', async () => {
    fs.unlinkSync(path.join(dir, 'worklog', 'owner.json'))
    await expect(runWorklogSync()).rejects.toThrow('queue ownership is unconfirmed')
    expect(worklogAccount.fetchWorklogIdentity).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('applies confirmed spool expiry independently of credential failures and the device clock', async () => {
    const wallTime = Date.now() + 60 * 24 * 60 * 60 * 1000
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockRejectedValue(new Error('HTTP 401'))
    const clock = jest.spyOn(Date, 'now').mockReturnValue(wallTime)
    try {
      await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
      expect(fs.existsSync(eventPath)).toBe(true)
      worklogClock.observeServerClock(dir, Date.parse(occurredAt) + 31 * 24 * 60 * 60 * 1000)
      await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    } finally {
      clock.mockRestore()
    }
    expect(fs.existsSync(eventPath)).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('advances spool expiry and the unverified grace period without a new identity response', async () => {
    const day = 24 * 60 * 60_000
    const serverTime = Date.parse(occurredAt)
    const sample = { bootId: 'first', elapsedMs: 1000, source: 'linux-uptime' } as const
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(sample)
    jest.spyOn(Date, 'now').mockReturnValue(serverTime - day)
    worklogClock.observeServerClock(dir, serverTime, sample)
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockRejectedValue(new Error('HTTP 401'))
    writeWorklogJson(eventPath, { occurredAt: new Date(serverTime - 2 * day).toISOString() })

    capture.mockReturnValue({ ...sample, bootId: 'second', elapsedMs: sample.elapsedMs + 31 * day })
    await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    expect(fs.existsSync(eventPath)).toBe(true)

    capture.mockReturnValue({ ...sample, elapsedMs: sample.elapsedMs + 29 * day })
    await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    expect(fs.existsSync(eventPath)).toBe(true)

    capture.mockReturnValue({ ...sample, elapsedMs: sample.elapsedMs + 31 * day })
    await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it('uses suspend-inclusive elapsed time for transcript expiry checks during sync', async () => {
    const serverTime = Date.parse(occurredAt)
    const sample = { bootId: 'first', elapsedMs: 1000, source: 'linux-uptime' } as const
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(sample)
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    const suspendedFor = 30 * 60_000
    const transcripts = jest.spyOn(transcriptSync, 'syncWorklogTranscripts').mockImplementation(async (_origin, _token, _candidates, _dir, options) => {
      expect(options?.now?.()).toBe(serverTime)
      capture.mockReturnValue({ ...sample, elapsedMs: sample.elapsedMs + suspendedFor })
      expect(options?.now?.()).toBe(serverTime + suspendedFor)
      capture.mockReturnValue(undefined)
      expect(options?.now?.()).toBeGreaterThanOrEqual(serverTime + suspendedFor)
    })

    await runWorklogSync()
    expect(transcripts).toHaveBeenCalledTimes(1)
  })

  it('uses server time for the batch ID and holds future events while sending other logs', async () => {
    const serverTime = Date.now()
    const ahead = serverTime + 2 * 24 * 60 * 60 * 1000
    const nextId = '00000000-0000-7000-8000-333333333333'
    const event = { sessionId: 'synthetic-session', destination: { visibility: 'internal' } }
    writeWorklogJson(eventPath, { ...event, eventId, occurredAt: new Date(ahead).toISOString() })
    writeWorklogJson(path.join(spoolIncomingDir(), nextId + '.json'), { ...event, eventId: nextId, occurredAt })
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime })
    fetchMock.mockImplementationOnce(async (_url, request) => Response.json({
      batchId: (request?.headers as Record<string, string>)['x-work-log-batch-id'],
    }, { status: 202 }))
    const clock = jest.spyOn(Date, 'now').mockReturnValue(serverTime - 35 * 24 * 60 * 60 * 1000)
    try {
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    const [, request] = fetchMock.mock.calls[0]
    const issuedId = (request?.headers as Record<string, string>)['x-work-log-batch-id']
    expect(Number.parseInt(issuedId.replace(/-/g, '').slice(0, 12), 16)).toBe(serverTime)
    expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString()).eventId).toBe(nextId)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('continues sending other events when an opened spool file cannot be read', async () => {
    const nextId = '00000000-0000-7000-8000-333333333333'
    writeWorklogJson(path.join(spoolIncomingDir(), nextId + '.json'), {
      eventId: nextId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    let damagedFd: number | undefined
    const damagedPath = fs.realpathSync(eventPath)
    const open = fs.openSync
    const read = fs.readSync
    jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const fd = Reflect.apply(open, fs, args) as number
      if (args[0] === damagedPath) damagedFd = fd
      else if (fd === damagedFd) damagedFd = undefined
      return fd
    })
    jest.spyOn(fs, 'readSync').mockImplementation((...args) => {
      if (args[0] === damagedFd) throw Object.assign(new Error('I/O failure'), { code: 'EIO' })
      return Reflect.apply(read, fs, args) as number
    })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(JSON.parse(gunzipSync(fetchMock.mock.calls[0][1]?.body as Uint8Array).toString()).eventId).toBe(nextId)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('resends an unauthorized batch only after rotation, with its original project destination', async () => {
    const sessionId = 'synthetic-session'
    writeWorklogJson(eventPath, { eventId, sessionId, occurredAt, pendingReason: 'resumed_elsewhere' })
    setSessionTarget(sessionId, { visibility: 'tenant', subjectTenantCode: 'tenant-a', subjectProjectCode: 'OLD_PROJECT' })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()

    setSessionTarget(sessionId, { visibility: 'tenant', subjectTenantCode: 'tenant-b', subjectProjectCode: 'NEW_PROJECT' })
    const rejection = () => Response.json({ batchId, status: 'rejected', reason: 'unauthorized', eventCount: 1, skippedCount: 0 })
    fetchMock.mockResolvedValueOnce(rejection())
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(deferredSyncReceipts()).toHaveLength(1)
    expect(fs.existsSync(eventPath)).toBe(true)

    jest.mocked(CredentialStore.prototype.loadSecret).mockResolvedValue('new-credential')
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-a', tokenId: 'new-token-id', serverTime: Date.now() }))
    fetchMock.mockResolvedValueOnce(rejection())
    fetchMock.mockImplementationOnce(async (_url, request) => Response.json({
      batchId: (request?.headers as Record<string, string>)['x-work-log-batch-id'],
    }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[3][1]).toMatchObject({
      method: 'POST',
      headers: {
        authorization: 'Bearer new-credential',
        'x-work-log-visibility': 'tenant',
        'x-work-log-subject-tenant-code': 'tenant-a',
        'x-work-log-subject-project-code': 'OLD_PROJECT',
      },
    })
    const replacementId = (fetchMock.mock.calls[3][1]?.headers as Record<string, string>)['x-work-log-batch-id']
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: replacementId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[4][0]).toContain(replacementId)
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(deferredSyncReceipts()).toHaveLength(0)
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it.each([429, 413])('continues with the next destination when a resubmission returns HTTP %i', async status => {
    const anotherId = '00000000-0000-7000-8000-333333333333'
    const nextBatchId = '00000000-0000-7000-8000-999999999999'
    const anotherPath = path.join(spoolIncomingDir(), anotherId + '.json')
    const event = { sessionId: 'synthetic-session', occurredAt }
    writeWorklogJson(eventPath, { ...event, eventId, destination: { visibility: 'tenant', subjectTenantCode: 'tenant-a' } })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()

    writeWorklogJson(anotherPath, { ...event, eventId: anotherId, destination: { visibility: 'internal' } })
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-a', tokenId: 'rotated-token', serverTime: Date.now() }))
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'rejected', reason: 'unauthorized', eventCount: 1, skippedCount: 0 }))
    fetchMock.mockResolvedValueOnce(new Response(null, { status, headers: { 'retry-after': '600' } }))
    jest.mocked(batchIds.uuidv7).mockReturnValueOnce('00000000-0000-7000-8000-111111111117')
    fetchMock.mockResolvedValueOnce(acceptBatch(nextBatchId))
    await runWorklogSync()
    expect(fetchMock.mock.calls[3][1]?.headers).toMatchObject({ 'x-work-log-visibility': 'internal' })
    expect(fs.existsSync(eventPath)).toBe(status === 429)
    expect(deferredSyncReceipts()).toHaveLength(status === 429 ? 1 : 0)

    fetchMock.mockResolvedValueOnce(Response.json({ batchId: nextBatchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(5)
    expect(fs.existsSync(anotherPath)).toBe(false)
  })

  it('resubmits the unexpired events even when part of the original batch expired', async () => {
    const newerId = '00000000-0000-7000-8000-333333333333'
    const day = 24 * 60 * 60 * 1000
    const event = { sessionId: 'synthetic-session', destination: { visibility: 'internal' } }
    writeWorklogJson(eventPath, { ...event, eventId, occurredAt: new Date(Date.now() - 28 * day).toISOString() })
    writeWorklogJson(path.join(spoolIncomingDir(), newerId + '.json'), { ...event, eventId: newerId, occurredAt })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'x-work-log-event-count': '2' })

    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-a', tokenId: 'rotated-token', serverTime: Date.now() }))
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'rejected', reason: 'unauthorized', eventCount: 2, skippedCount: 0 }))
    fetchMock.mockImplementationOnce(async (_url, request) => Response.json({
      batchId: (request?.headers as Record<string, string>)['x-work-log-batch-id'],
    }, { status: 202 }))
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * day)
    try {
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({ 'x-work-log-event-count': '1' })
    expect(JSON.parse(gunzipSync(fetchMock.mock.calls[2][1]?.body as Uint8Array).toString()).eventId).toBe(newerId)
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it('recovers a replacement batch after the server accepted it and the response was lost', async () => {
    const destination = { visibility: 'internal' }
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', occurredAt, destination })
    const rejection = () => Response.json({ batchId, status: 'rejected', reason: 'unauthorized', eventCount: 1 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-a', tokenId: 'rotated-token', serverTime: Date.now() }))
    fetchMock.mockResolvedValueOnce(rejection())
    let replacementId: string | undefined
    fetchMock.mockImplementationOnce(async (_url, request) => {
      replacementId = (request?.headers as Record<string, string>)['x-work-log-batch-id']
      throw new Error('lost response')
    })
    await runWorklogSync()
    expect(replacementId).toMatch(/^[a-f0-9-]{36}$/)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    try {
      fetchMock.mockResolvedValueOnce(rejection())
      const ingested = () => Response.json({ batchId: replacementId, status: 'ingested', eventCount: 1, skippedCount: 0 })
      fetchMock.mockResolvedValueOnce(ingested()).mockResolvedValueOnce(ingested())
      await runWorklogSync()
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2)
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it.each(['upload_failed', 'reservation_expired'])('uses a new replacement ID only after a terminal pre-ingestion failure (%s)', async (reason) => {
    const rejection = () => Response.json({ batchId, status: 'rejected', reason: 'unauthorized', eventCount: 1 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-a', tokenId: 'rotated-token', serverTime: Date.now() }))
    fetchMock.mockResolvedValueOnce(rejection())
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await runWorklogSync()
    const oldId = (fetchMock.mock.calls[2][1]?.headers as Record<string, string>)['x-work-log-batch-id']
    const now = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 6 * 60_000)
    try {
      fetchMock.mockResolvedValueOnce(rejection())
      fetchMock.mockResolvedValueOnce(Response.json({ batchId: oldId, status: 'rejected', reason, eventCount: 1 }))
      await runWorklogSync()
      clock.mockReturnValue(now + 12 * 60_000)
      fetchMock.mockResolvedValueOnce(rejection())
      fetchMock.mockImplementationOnce(async (_url, request) => {
        const newId = (request?.headers as Record<string, string>)['x-work-log-batch-id']
        expect(newId).not.toEqual(oldId)
        return Response.json({ batchId: newId }, { status: 202 })
      })
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(3)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('resumes quota-blocked sends by server time after the device clock is moved backward', async () => {
    const serverTime = Date.now()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(serverTime + 2 * 24 * 60 * 60_000)
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime })
    try {
      fetchMock.mockResolvedValueOnce(Response.json({ code: 'WORK_LOG_DAILY_QUOTA_EXCEEDED' }, { status: 429 }))
      await runWorklogSync()
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(1)

      clock.mockReturnValue(serverTime)
      identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: serverTime + 6 * 60_000 })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  it('makes a transcript eligible using the corrected times acknowledged by sync', async () => {
    const serverTime = Date.now()
    const first = serverTime - 30 * 60_000
    const last = first + 60_000
    const lag = 35 * 24 * 60 * 60_000
    const sessionId = 'synthetic-session'
    const transcriptPath = path.join(dir, 'transcript.jsonl')
    const destination = { visibility: 'internal' } as const
    const finalId = '00000000-0000-7000-8000-333333333333'
    for (const [id, kind, timestamp] of [[eventId, 'prompt', first], [finalId, 'final', last]] as const) {
      recordTranscriptEvent('codex', sessionId, {
        eventId: id, kind, destination, turnId: 'synthetic-turn', occurredAt: timestamp - lag,
      }, transcriptPath, true, false, dir)
      writeWorklogJson(path.join(spoolIncomingDir(), id + '.json'), {
        eventId: id, tool: 'codex', kind, sessionId, destination, captureClock: { bootId: 'capture-test', elapsedMs: timestamp - first },
        occurredAt: new Date(timestamp - lag).toISOString(),
      })
    }
    const observe = worklogClock.observeServerClock
    jest.spyOn(worklogClock, 'observeServerClock').mockImplementation((configDir, now) =>
      observe(configDir, now, { bootId: 'capture-test', elapsedMs: now - first }))
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 2, skippedCount: 0 }))
    await runWorklogSync()
    const { evidence } = listTranscriptEvidence(dir)[0]
    expect(evidence.events.map(event => event.occurredAt)).toEqual([first, last])
    expect(getWorklogTranscriptEligibility(evidence, endpoint, 1, serverTime)).toMatchObject({ eligible: true })
  })

  it('keeps the original payload when an ambiguous submission is retried with a new clock observation', async () => {
    const serverTime = Date.now()
    const correctedTime = jest.spyOn(worklogClock, 'projectCaptureTime').mockReturnValue(serverTime)
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime })
    let originalBody: Buffer
    let originalId: string
    fetchMock.mockImplementationOnce(async (_url, request) => {
      originalBody = Buffer.from(request?.body as Uint8Array)
      originalId = (request?.headers as Record<string, string>)['x-work-log-batch-id']
      throw new Error('connection interrupted')
    })
    await expect(runWorklogSync()).rejects.toThrow('Worklog API request failed')

    correctedTime.mockReturnValue(serverTime + 1_000)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: serverTime + 6 * 60_000 })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    fetchMock.mockImplementationOnce(async (_url, request) => {
      expect(Buffer.from(request?.body as Uint8Array)).toEqual(originalBody)
      expect((request?.headers as Record<string, string>)['x-work-log-batch-id']).toBe(originalId)
      return Response.json({ batchId: originalId }, { status: 202 })
    })
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('polls a parked receipt touched while the device clock was ahead', async () => {
    const serverTime = Date.now()
    const secondId = '00000000-0000-7000-8000-111111111119'
    const files = [batchId, secondId].map((id) => path.join(deferredSyncDir(), id + '.json'))
    const ref = { file: path.basename(eventPath), hash: sha256Hex(fs.readFileSync(eventPath)) }
    for (const [index, id] of [batchId, secondId].entries()) {
      writeWorklogJson(files[index], { batchId: id, origin: endpoint, refs: [ref] })
    }
    const prior = new Date(serverTime - 60_000)
    const future = new Date(serverTime + 24 * 60 * 60_000)
    fs.utimesSync(files[0], prior, prior)
    fs.utimesSync(files[1], future, future)
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)

    fetchMock.mockImplementation(async (url) => {
      const id = new URL(String(url)).pathname.split('/').at(-1)
      return Response.json({ batchId: id, status: 'accepted', eventCount: 1 })
    })
    for (let index = 0; index < 3; index++) {
      identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: serverTime + index * 60_000 })
      await runWorklogSync()
    }
    const urls = fetchMock.mock.calls.map(([url]) => String(url))
    expect(urls).toContain(endpoint + '/api/my/work-logs/batches/' + secondId)
    expect(fs.statSync(files[1]).mtimeMs).toBeLessThan(future.getTime())
  })

  it('shares a tenant quota wait across projects and leaves other tenants eligible', async () => {
    const tenantA = { visibility: 'tenant', subjectTenantCode: 'tenant-a' }
    const tenantB = { visibility: 'tenant', subjectTenantCode: 'tenant-b' }
    const record = (id: string, destination: object) =>
      writeWorklogJson(path.join(spoolIncomingDir(), id + '.json'), { eventId: id, sessionId: 'synthetic-session', occurredAt, destination })
    record(eventId, { ...tenantA, subjectProjectCode: 'FIRST' })
    record('00000000-0000-7000-8000-333333333333', { ...tenantA, subjectProjectCode: 'SECOND' })
    record('00000000-0000-7000-8000-444444444444', tenantB)
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'WORK_LOG_DAILY_QUOTA_EXCEEDED' }, { status: 429 }))
    jest.mocked(batchIds.uuidv7).mockReturnValueOnce('00000000-0000-7000-8000-111111111117')
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ 'x-work-log-subject-tenant-code': 'tenant-b' })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('rebuilds a rejected quota attempt with only unexpired events after the cooldown', async () => {
    const day = 24 * 60 * 60 * 1000
    const now = Date.now()
    const newerId = '00000000-0000-7000-8000-333333333333'
    const event = { sessionId: 'synthetic-session', destination: { visibility: 'internal' } }
    writeWorklogJson(eventPath, { ...event, eventId, occurredAt: new Date(now - 28 * day).toISOString() })
    writeWorklogJson(path.join(spoolIncomingDir(), newerId + '.json'), { ...event, eventId: newerId, occurredAt })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const rejection = () => Response.json({ batchId, status: 'rejected', reason: 'unauthorized', eventCount: 2 })
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockImplementation(async () => ({ userId: 'user-a', tokenId: 'rotated', serverTime: Date.now() }))
    fetchMock.mockResolvedValueOnce(rejection())
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'WORK_LOG_DAILY_QUOTA_EXCEEDED' }, { status: 429 }))
    await runWorklogSync()
    const firstAttemptId = (fetchMock.mock.calls[2][1]?.headers as Record<string, string>)['x-work-log-batch-id']

    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 3 * day)
    try {
      fetchMock.mockResolvedValueOnce(rejection())
      fetchMock.mockImplementationOnce(async (_url, request) => {
        const headers = request?.headers as Record<string, string>
        expect(headers['x-work-log-batch-id']).not.toBe(firstAttemptId)
        expect(headers['x-work-log-event-count']).toBe('1')
        expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString()).eventId).toBe(newerId)
        return Response.json({ batchId: headers['x-work-log-batch-id'] }, { status: 202 })
      })
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('reconciles the first submitted batch after losing its response, without a second POST', async () => {
    let firstId: string | undefined
    fetchMock.mockImplementationOnce(async (_url, request) => {
      firstId = (request?.headers as Record<string, string>)['x-work-log-batch-id']
      expect(JSON.parse(fs.readFileSync(syncStatePath(), 'utf8'))).toMatchObject({ batchId: firstId, submitting: true })
      throw new Error('connection lost after acceptance')
    })
    await expect(runWorklogSync()).rejects.toThrow('Worklog API request failed')
    expect(firstId).toMatch(/^[a-f0-9-]{36}$/)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    try {
      fetchMock.mockResolvedValueOnce(Response.json({ batchId: firstId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock.mock.calls.map(([, request]) => request?.method)).toEqual(['POST', 'GET'])
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it.each(['expired', 'damaged'])('waits for closure before submitting the good events when a record is %s', async condition => {
    const day = 24 * 60 * 60 * 1000
    const now = Date.now()
    const newerId = '00000000-0000-7000-8000-333333333333'
    const event = { sessionId: 'synthetic-session', destination: { visibility: 'internal' } }
    writeWorklogJson(eventPath, { ...event, eventId, occurredAt: new Date(now - 28 * day).toISOString() })
    writeWorklogJson(path.join(spoolIncomingDir(), newerId + '.json'), { ...event, eventId: newerId, occurredAt })
    let firstId: string | undefined
    fetchMock.mockImplementationOnce(async (_url, request) => {
      firstId = (request?.headers as Record<string, string>)['x-work-log-batch-id']
      throw new Error('connection interrupted')
    })
    await expect(runWorklogSync()).rejects.toThrow('Worklog API request failed')
    if (condition === 'damaged') fs.writeFileSync(eventPath, '{"partial":')
    const recoveredAt = now + (condition === 'expired' ? 3 * day : 6 * 60_000)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(recoveredAt)
    try {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
      await runWorklogSync()
      expect(fetchMock.mock.calls[2][0]).toContain('/' + firstId + '/close')
      expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: 'POST', headers: { 'x-work-log-event-count': '2' } })
      expect(fetchMock.mock.calls.filter(([, request]) => request?.body)).toHaveLength(1)

      fetchMock.mockResolvedValueOnce(Response.json({ batchId: firstId, status: 'rejected', reason: 'submission_closed', eventCount: 2 }))
      await runWorklogSync()
      const [file] = deferredSyncReceipts()
      const replacementId = JSON.parse(fs.readFileSync(file, 'utf8')).batchId
      expect(replacementId).not.toBe(firstId)

      if (condition === 'damaged') {
        const damagedPath = path.join(path.dirname(spoolIncomingDir()), 'rejected', eventId + '.json')
        expect(fs.readFileSync(damagedPath, 'utf8')).toBe('{"partial":')
      }
      clock.mockReturnValue(recoveredAt + 6 * 60_000)
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      fetchMock.mockResolvedValueOnce(Response.json({ batchId: replacementId }, { status: 202 }))
      await runWorklogSync()
      const request = fetchMock.mock.calls[5][1]
      expect(request?.headers).toMatchObject({ 'x-work-log-batch-id': replacementId, 'x-work-log-event-count': '1' })
      expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString()).eventId).toBe(newerId)
    } finally {
      clock.mockRestore()
    }
  })

  it('replaces an expired submission ID after closure using its saved destination', async () => {
    const project = { visibility: 'tenant', subjectTenantCode: 'tenant-a', subjectProjectCode: 'project-a' }
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', occurredAt, destination: project })
    jest.mocked(batchIds.uuidv7).mockReturnValueOnce(batchId)
    fetchMock.mockRejectedValueOnce(new Error('connection interrupted'))
    await expect(runWorklogSync()).rejects.toThrow('Worklog API request failed')
    const recoveredAt = Date.now() + 6 * 60_000
    jest.spyOn(Date, 'now').mockReturnValue(recoveredAt)
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ code: 'WORK_LOG_BATCH_ID_EXPIRED' }, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[3][0]).toContain('/' + batchId + '/close')
    expect(fetchMock.mock.calls.filter(([, request]) => request?.body)).toHaveLength(2)

    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'rejected', reason: 'submission_closed', eventCount: 1 }))
    await runWorklogSync()
    const [receipt] = deferredSyncReceipts()
    const { batchId: replacementId } = JSON.parse(fs.readFileSync(receipt, 'utf8'))
    expect(replacementId).not.toBe(batchId)

    jest.mocked(Date.now).mockReturnValue(recoveredAt + 6 * 60_000)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: replacementId }, { status: 202 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        'x-work-log-batch-id': replacementId,
        'x-work-log-visibility': 'tenant',
        'x-work-log-subject-tenant-code': 'tenant-a',
        'x-work-log-subject-project-code': 'project-a',
      }),
    }))
  })

  it('preserves queued logs when the device clock is too far ahead', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ code: 'WORK_LOG_BATCH_CLOCK_SKEW' }, { status: 400 }))
    await expect(runWorklogSync()).rejects.toThrow('device clock is ahead')
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fs.existsSync(syncStatePath())).toBe(false)
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', eventId + '.json'))).toBe(false)

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    try {
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ 'x-work-log-batch-id': batchId })
  })

  it('does not send a modified local event as new work when the original upload was ingested', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const changed = {
      eventId, sessionId: 'synthetic-session', text: 'changed local content', occurredAt,
      destination: { visibility: 'tenant', subjectTenantCode: 'other-tenant' },
    }
    writeWorklogJson(eventPath, changed)
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const damagedPath = path.join(path.dirname(spoolIncomingDir()), 'rejected', eventId + '.json')
    expect(JSON.parse(fs.readFileSync(damagedPath, 'utf8'))).toEqual(changed)
  })

  it('respects a close Retry-After longer than one hour across sync runs', async () => {
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test-clock', elapsedMs: 1000 })
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const secondId = '00000000-0000-7000-8000-333333333333'
    const event = { sessionId: 'synthetic-session', destination: { visibility: 'internal' } }
    writeWorklogJson(eventPath, { ...event, eventId, occurredAt: new Date(now - 28 * day).toISOString() })
    writeWorklogJson(path.join(spoolIncomingDir(), secondId + '.json'), { ...event, eventId: secondId, occurredAt })
    fetchMock.mockRejectedValueOnce(new Error('lost response'))
    await expect(runWorklogSync()).rejects.toThrow('Worklog API request failed')
    const attemptAt = now + 3 * day
    const clock = jest.spyOn(Date, 'now').mockReturnValue(attemptAt)
    try {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '7200' } }))
      await runWorklogSync()
      clock.mockReturnValue(attemptAt + 61 * 60_000)
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(4)
      clock.mockReturnValue(attemptAt + 120 * 60_000)
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
      await runWorklogSync()
      expect(fetchMock.mock.calls[5][0]).toMatch(/\/close$/)
    } finally {
      clock.mockRestore()
    }
  })

  it('retries with a new ID after the server confirms the first reservation expired', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'rejected', reason: 'reservation_expired', eventCount: 1 }))
    await runWorklogSync()
    const [receipt] = deferredSyncReceipts()
    const replacementId = JSON.parse(fs.readFileSync(receipt, 'utf8')).batchId
    expect(replacementId).not.toBe(batchId)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
    try {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      fetchMock.mockResolvedValueOnce(Response.json({ batchId: replacementId }, { status: 202 }))
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock.mock.calls[3][1]?.headers).toMatchObject({ 'x-work-log-batch-id': replacementId })
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('sends gzip NDJSON and retains the event until complete ingestion', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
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
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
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
    worklogAccount.bindWorklogOwner(first, endpoint, 'user-a')
    writeWorklogJson(path.join(spoolIncomingDir(first), `${eventId}.json`), { ...event, text: 'first profile' })
    writeWorklogJson(path.join(spoolIncomingDir(second), `${eventId}.json`), { ...event, text: 'second profile' })
    jest.mocked(getConfigDir).mockReturnValue(alias)
    jest.mocked(CredentialStore.prototype.loadSecret).mockImplementationOnce(async () => {
      fs.unlinkSync(alias)
      fs.symlinkSync(second, alias, 'dir')
      return 'synthetic-token'
    })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const [, request] = fetchMock.mock.calls[0]
    expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString()).text).toBe('first profile')
    expect(fs.existsSync(syncStatePath(first))).toBe(true)
    expect(fs.existsSync(syncStatePath(second))).toBe(false)
  })

  it('retains skipped events without blocking future sync', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 1 }))
    await runWorklogSync()
    expect(fs.existsSync(path.join(path.dirname(spoolIncomingDir()), 'rejected', `${eventId}.json`))).toBe(true)
    expect(fs.existsSync(syncStatePath())).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not poll a receipt on a changed endpoint', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    writeWorklogJson(endpointPath(), { apiUrl: 'https://other.example.test' })
    await expect(runWorklogSync()).rejects.toThrow('endpoint changed')
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not send unresolved events or invalid destinations', async () => {
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', occurredAt, pendingReason: 'resumed_elsewhere' })
    await runWorklogSync()
    writeWorklogJson(eventPath, { eventId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal', subjectProjectCode: 'project-1' } })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('sends queued project events only with events for the same destination', async () => {
    const destination = { visibility: 'internal', subjectTenantCode: 'tenant-1', subjectProjectCode: 'project-1' }
    const unclassifiedId = '00000000-0000-7000-8000-333333333333'
    const otherProjectId = '00000000-0000-7000-8000-444444444444'
    const sameProjectId = '00000000-0000-7000-8000-555555555555'
    const event = { sessionId: 'synthetic-session', occurredAt }
    writeWorklogJson(eventPath, { ...event, eventId, destination })
    writeWorklogJson(path.join(spoolIncomingDir(), `${unclassifiedId}.json`), {
      ...event, eventId: unclassifiedId, destination: { visibility: 'internal' },
    })
    writeWorklogJson(path.join(spoolIncomingDir(), `${otherProjectId}.json`), {
      ...event, eventId: otherProjectId, destination: { ...destination, subjectProjectCode: 'other' },
    })
    writeWorklogJson(path.join(spoolIncomingDir(), `${sameProjectId}.json`), {
      ...event, eventId: sameProjectId, destination,
    })

    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()

    const [, request] = fetchMock.mock.calls[0]
    expect(request?.headers).toMatchObject({
      'x-work-log-visibility': 'internal',
      'x-work-log-subject-tenant-code': 'tenant-1',
      'x-work-log-subject-project-code': 'project-1',
      'x-work-log-event-count': '2',
    })
    const body = gunzipSync(request?.body as Uint8Array).toString().trim()
    expect(body.split('\n').map(line => JSON.parse(line).eventId)).toEqual([eventId, sameProjectId])
  })

  it('sends previously held tenant events and polls in the same tenant', async () => {
    const routingContext = { cwd: dir, repoRoot: dir, resumedElsewhere: false }
    writeWorklogJson(eventPath, {
      eventId, sessionId: 'routing-session', occurredAt, text: 'synthetic',
      pendingReason: 'visibility_tenant', routingContext, transcriptPath: '/private/example.jsonl',
    })
    const rule = { match: { path: dir }, visibility: 'tenant', subjectTenantCode: 'tenant-a' }
    writeWorklogJson(userConfigPath(), { version: 1, rules: [rule] })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const [, request] = fetchMock.mock.calls[0]
    expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString())).toEqual({
      eventId, sessionId: 'routing-session', occurredAt, text: 'synthetic',
    })
    expect(request?.headers).toMatchObject({
      'x-work-log-visibility': 'tenant', 'x-work-log-subject-tenant-code': 'tenant-a',
    })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: 'GET', headers: { 'x-work-log-visibility': 'tenant', 'x-work-log-subject-tenant-code': 'tenant-a' },
    })
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it.each([403, 404])('keeps a denied tenant batch (HTTP %i) queued while sending another destination', async status => {
    const otherId = '00000000-0000-7000-8000-333333333333'
    const event = { sessionId: 'synthetic-session', occurredAt }
    writeWorklogJson(eventPath, { ...event, eventId, destination: { visibility: 'tenant', subjectTenantCode: 'tenant-a' } })
    writeWorklogJson(path.join(spoolIncomingDir(), `${otherId}.json`), {
      ...event, eventId: otherId, destination: { visibility: 'internal' },
    })
    jest.mocked(batchIds.uuidv7).mockReturnValueOnce('00000000-0000-7000-8000-111111111117')
    fetchMock.mockResolvedValueOnce(new Response(null, { status }))
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ 'x-work-log-visibility': 'internal' })
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('continues transcript synchronization when all queued events are denied', async () => {
    const transcripts = jest.spyOn(transcriptSync, 'syncWorklogTranscripts').mockResolvedValue()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 403')
    expect(transcripts).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(eventPath)).toBe(true)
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
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  describe('records held because no rule matches', () => {
    beforeEach(() => {
      writeWorklogJson(eventPath, {
        eventId, sessionId: 'unmatched-session', occurredAt, text: 'synthetic',
        pendingReason: 'no_matching_rule', routingContext: { cwd: dir, resumedElsewhere: false },
      })
      writeWorklogJson(userConfigPath(), { version: 1, rules: [], unmatched: 'hold' })
    })

    it('are sent to the project once a rule is added', async () => {
      await runWorklogSync()
      await runWorklogSync()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fs.existsSync(eventPath)).toBe(true)

      const rule = { match: { path: dir }, visibility: 'internal', subjectTenantCode: 'tenant-1', subjectProjectCode: 'project-1' }
      writeWorklogJson(userConfigPath(), { version: 1, rules: [rule], unmatched: 'hold' })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      const [, request] = fetchMock.mock.calls[0]
      expect(request?.headers).toMatchObject({
        'x-work-log-visibility': 'internal', 'x-work-log-subject-tenant-code': 'tenant-1', 'x-work-log-subject-project-code': 'project-1',
      })
      expect(JSON.parse(gunzipSync(request?.body as Uint8Array).toString())).toEqual({
        eventId, sessionId: 'unmatched-session', occurredAt, text: 'synthetic',
      })
    })

    it('are sent to the default once it is set', async () => {
      const fallback = { visibility: 'internal', subjectTenantCode: 'tenant-1', subjectProjectCode: 'project-1' }
      writeWorklogJson(userConfigPath(), { version: 1, rules: [], default: fallback })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
        'x-work-log-visibility': 'internal', 'x-work-log-subject-tenant-code': 'tenant-1', 'x-work-log-subject-project-code': 'project-1',
      })
    })

    it('stay held when the setting is removed', async () => {
      writeWorklogJson(userConfigPath(), { version: 1, rules: [] })
      await runWorklogSync()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fs.existsSync(eventPath)).toBe(true)
    })

    it('are sent unclassified once the setting is internal', async () => {
      writeWorklogJson(userConfigPath(), { version: 1, rules: [], unmatched: 'internal' })
      fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
      await runWorklogSync()
      const headers = fetchMock.mock.calls[0][1]?.headers
      expect(headers).toMatchObject({ 'x-work-log-visibility': 'internal' })
      expect(headers).not.toHaveProperty('x-work-log-subject-tenant-code')
    })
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
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('backs off across runs and keeps the same record for retry', async () => {
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test-clock', elapsedMs: 1000 })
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
    const sentId = (fetchMock.mock.calls[1][1]?.headers as Record<string, string>)['x-work-log-batch-id']
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: sentId, status: 'accepted', eventCount: 1 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[2][0]).toBe(endpoint + "/api/my/work-logs/batches/" + sentId)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it.each([false, true])('honors a two-hour wait for upload requests (tenant quota: %s)', async quota => {
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test-clock', elapsedMs: 1000 })
    const start = Date.now()
    const now = jest.spyOn(Date, 'now').mockReturnValue(start)
    const headers = { 'Retry-After': '7200' }
    if (quota) {
      writeWorklogJson(eventPath, {
        eventId, sessionId: 'synthetic-session', occurredAt,
        destination: { visibility: 'tenant', subjectTenantCode: 'tenant-a' },
      })
      fetchMock.mockResolvedValueOnce(Response.json({ code: 'WORK_LOG_DAILY_QUOTA_EXCEEDED' }, { status: 429, headers }))
      await runWorklogSync()
    } else {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers }))
      await expect(runWorklogSync()).rejects.toThrow('HTTP 429')
    }
    now.mockReturnValue(start + 60 * 60_000)
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    now.mockReturnValue(start + 120 * 60_000)
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('starts Retry-After when the response arrives (tenant quota: %s)', async quota => {
    const start = Date.now()
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test-clock', elapsedMs: 1000 })
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start })
    fetchMock.mockImplementationOnce(async () => {
      capture.mockReturnValue({ bootId: 'test-clock', elapsedMs: 46_000 })
      return Response.json(quota ? { code: 'WORK_LOG_DAILY_QUOTA_EXCEEDED' } : {}, {
        status: 429, headers: { 'Retry-After': '600' },
      })
    })
    if (quota) await runWorklogSync()
    else await expect(runWorklogSync()).rejects.toThrow('HTTP 429')
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start + 644_000 })
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start + 645_000 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each(['active', 'deferred'])('isolates an opaque damaged %s receipt without blocking valid receipts or later captures', async kind => {
    const damaged = kind === 'active' ? syncStatePath() : path.join(deferredSyncDir(), batchId + '.json')
    writeWorklogJson(damaged, {})
    fs.writeFileSync(damaged, '{"refs":')
    const validId = '00000000-0000-7000-8000-444444444444'
    const validEvent = '00000000-0000-7000-8000-333333333333'
    const validPath = path.join(spoolIncomingDir(), validEvent + '.json')
    const destination = { visibility: 'internal' }
    writeWorklogJson(validPath, { eventId: validEvent, sessionId: 'synthetic-session', occurredAt, destination })
    writeWorklogJson(path.join(deferredSyncDir(), validId + '.json'), {
      batchId: validId, origin: endpoint, refs: [{ file: path.basename(validPath), hash: sha256Hex(fs.readFileSync(validPath)) }],
    })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: validId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[0][0]).toContain('/' + validId)
    expect(fs.existsSync(validPath)).toBe(false)
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(deferredSyncReceipts()).toHaveLength(0)
    expect(fs.readdirSync(deferredSyncDir()).some(name => name.endsWith('.damaged'))).toBe(true)

    expect(status()).toMatchObject({
      queued: 0, pending: 0, heldByDamagedReceipt: 1, damagedReceipts: 1,
    })

    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination,
    })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const post = fetchMock.mock.calls[1][1]
    expect(JSON.parse(gunzipSync(post?.body as Uint8Array).toString()).eventId).toBe(freshId)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it.each(['damaged JSON', 'missing', 'directory', 'interrupted rebuild', 'legacy archive snapshot', 'stale archive snapshot'])('rebuilds %s hold metadata while processing an intact receipt', async problem => {
    const metadata = path.join(deferredSyncDir(), 'damaged-event-refs.json')
    if (problem === 'missing') {
      writeWorklogJson(path.join(deferredSyncDir(), batchId + '.damaged'), {})
    } else if (problem === 'interrupted rebuild') {
      writeWorklogJson(path.join(deferredSyncDir(), batchId + '.refs-damaged'), {})
    } else if (problem === 'legacy archive snapshot' || problem === 'stale archive snapshot') {
      const oldArchive = batchId + '.damaged'
      writeWorklogJson(path.join(deferredSyncDir(), oldArchive), {})
      writeWorklogJson(path.join(deferredSyncDir(), eventId + '.damaged'), {})
      writeWorklogJson(metadata, problem === 'legacy archive snapshot' ? [] : { refs: [], archives: [oldArchive] })
    } else if (problem === 'directory') {
      fs.mkdirSync(metadata, { recursive: true, mode: 0o700 })
      fs.writeFileSync(path.join(metadata, 'preserved.txt'), 'diagnostic evidence')
    } else {
      writeWorklogJson(metadata, [])
      fs.writeFileSync(metadata, '[')
    }
    const validId = '00000000-0000-7000-8000-444444444444'
    const validEvent = '00000000-0000-7000-8000-333333333333'
    const validPath = path.join(spoolIncomingDir(), validEvent + '.json')
    writeWorklogJson(validPath, { eventId: validEvent, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' } })
    writeWorklogJson(path.join(deferredSyncDir(), validId + '.json'), {
      batchId: validId, origin: endpoint, refs: [{ file: path.basename(validPath), hash: sha256Hex(fs.readFileSync(validPath)) }],
    })

    expect(status()).toMatchObject({ queued: 0, damagedReceiptRefsInvalid: true, heldByDamagedReceipt: 2 })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: validId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(validPath)).toBe(false)
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(status()).toMatchObject({ queued: 0, damagedReceiptRefsInvalid: false, heldByDamagedReceipt: 1 })
    if (problem === 'directory') {
      const archives = fs.readdirSync(deferredSyncDir(), { withFileTypes: true })
      const preserved = archives.find(entry => entry.isDirectory() && entry.name.endsWith('.refs-damaged'))
      expect(preserved).toBeDefined()
      expect(fs.readFileSync(path.join(deferredSyncDir(), preserved!.name, 'preserved.txt'), 'utf8')).toBe('diagnostic evidence')
    }

    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    const post = fetchMock.mock.calls[1][1]
    expect(JSON.parse(gunzipSync(post?.body as Uint8Array).toString()).eventId).toBe(freshId)
  })

  it('allows archive cleanup without holding unrelated queued work', async () => {
    const oldReceipt = path.join(deferredSyncDir(), batchId + '.damaged')
    writeWorklogJson(oldReceipt, {})
    // Start with a valid index from before archive history was recorded separately.
    writeWorklogJson(path.join(deferredSyncDir(), 'damaged-event-refs.json'), {
      refs: [path.basename(eventPath)], archiveDigest: sha256Hex(Buffer.from(JSON.stringify([path.basename(oldReceipt)]))),
    })
    await runWorklogSync()
    expect(status()).toMatchObject({ heldByDamagedReceipt: 1, damagedReceiptRefsInvalid: false, damagedReceipts: 1 })
    fs.unlinkSync(oldReceipt)

    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    expect(status()).toMatchObject({ queued: 1, heldByDamagedReceipt: 1, damagedReceiptRefsInvalid: false, damagedReceipts: 0 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const post = fetchMock.mock.calls[0][1]
    expect(JSON.parse(gunzipSync(post?.body as Uint8Array).toString()).eventId).toBe(freshId)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it.each(['read error', 'invalid JSON', 'digest mismatch'])('preserves the hold list after an archive history %s', async problem => {
    const root = deferredSyncDir()
    const historyDir = path.join(root, 'archive-history')
    const names = Array.from({ length: 300 }, (_, index) =>
      '00000000-0000-7000-8000-' + index.toString(16).padStart(12, '0') + '.damaged')
    for (const name of names) {
      writeWorklogJson(path.join(historyDir, sha256Hex(Buffer.from(JSON.stringify([name]))) + '.json'), [name])
    }
    const metadata = path.join(root, 'damaged-event-refs.json')
    writeWorklogJson(metadata, { refs: [path.basename(eventPath)], archiveDigest: sha256Hex(Buffer.from(JSON.stringify(names))) })
    const before = fs.readFileSync(metadata, 'utf8')
    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    const legacyRecord = path.join(historyDir, fs.readdirSync(historyDir)[0])
    const originalRecord = fs.readFileSync(legacyRecord)
    const open = fs.openSync
    const failure = problem === 'read error' ? jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]).includes('/archive-history/')) throw Object.assign(new Error('temporary failure'), { code: 'EIO' })
      return Reflect.apply(open, fs, args)
    }) : undefined
    if (problem === 'invalid JSON') fs.writeFileSync(legacyRecord, '[')
    if (problem === 'digest mismatch') fs.writeFileSync(legacyRecord, '[]')
    try {
      await expect(runWorklogSync()).rejects.toThrow('Worklog archive history is unavailable; new uploads were paused')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fs.readFileSync(metadata, 'utf8')).toBe(before)
      expect(status()).toMatchObject({
        archiveHistoryUnavailable: true, damagedReceiptRefsInvalid: false, pausedByArchiveHistory: 2, queued: 0, heldByDamagedReceipt: 0,
      })
      const logEntry = JSON.parse(fs.readFileSync(syncErrorsPath(), 'utf8').trim())
      expect(logEntry.error).toBe('archive_history_unavailable')
    } finally {
      failure?.mockRestore()
      if (!failure) fs.writeFileSync(legacyRecord, originalRecord)
    }
    expect(status()).toMatchObject({ archiveHistoryUnavailable: false, queued: 1, heldByDamagedReceipt: 1 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(gunzipSync(fetchMock.mock.calls[0][1]?.body as Uint8Array).toString()).eventId).toBe(freshId)
    const files = fs.readdirSync(historyDir)
    expect(files.length).toBeLessThanOrEqual(256)
    expect(files.every(file => /^bucket-[0-9a-f]{2}\.json$/.test(file))).toBe(true)
    expect(fs.readFileSync(metadata, 'utf8')).toBe(before)
  })

  it('pauses without rebuilding the hold list when the hold list cannot be read', async () => {
    const root = deferredSyncDir()
    const metadata = path.join(root, 'damaged-event-refs.json')
    writeWorklogJson(metadata, { refs: [path.basename(eventPath)], archiveDigest: sha256Hex(Buffer.from('[]')) })
    const before = fs.readFileSync(metadata, 'utf8')
    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    const transcripts = jest.spyOn(transcriptSync, 'syncWorklogTranscripts')
    const open = fs.openSync
    const failure = jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (String(args[0]).endsWith('/damaged-event-refs.json')) throw Object.assign(new Error('temporary failure'), { code: 'EIO' })
      return Reflect.apply(open, fs, args)
    })
    try {
      await expect(runWorklogSync()).rejects.toThrow('new uploads were paused (damaged-event-refs.json: cannot open (EIO))')
      expect(fetchMock).not.toHaveBeenCalled()
      // Only uploads already in progress are checked: no new transcript is offered.
      expect(transcripts).toHaveBeenCalled()
      for (const call of transcripts.mock.calls) {
        expect(call[2]).toEqual([])
        expect(call[4]).toMatchObject({ pollOnly: true })
      }
      expect(status()).toMatchObject({
        archiveHistoryUnavailable: true, archiveHistoryUnavailableReason: 'damaged-event-refs.json: cannot open (EIO)',
      })
      const logEntry = JSON.parse(fs.readFileSync(syncErrorsPath(), 'utf8').trim())
      expect(logEntry).toMatchObject({ error: 'archive_history_unavailable', reason: 'damaged-event-refs.json: cannot open (EIO)' })
    } finally {
      failure.mockRestore()
    }
    expect(fs.readFileSync(metadata, 'utf8')).toBe(before)
    expect(fs.readdirSync(root).filter(name => name.endsWith('.refs-damaged'))).toEqual([])
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(gunzipSync(fetchMock.mock.calls[0][1]?.body as Uint8Array).toString()).eventId).toBe(freshId)
    expect(fs.existsSync(eventPath)).toBe(true)
  })

  it('rebuilds the hold list when its archive fingerprint is malformed', async () => {
    const root = deferredSyncDir()
    const metadata = path.join(root, 'damaged-event-refs.json')
    writeWorklogJson(metadata, { refs: [], archiveDigest: '' })
    expect(status()).toMatchObject({ archiveHistoryUnavailable: false, damagedReceiptRefsInvalid: true })
    await runWorklogSync()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(fs.readdirSync(root).filter(name => name.endsWith('.refs-damaged'))).toHaveLength(1)
    const rebuilt = JSON.parse(fs.readFileSync(metadata, 'utf8'))
    expect(rebuilt.refs).toEqual([path.basename(eventPath)])
    expect(rebuilt.archiveDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(status()).toMatchObject({ archiveHistoryUnavailable: false, damagedReceiptRefsInvalid: false, heldByDamagedReceipt: 1 })
  })

  it('logs missing history independently of a receipt failure and leaves the hold index unchanged', async () => {
    const root = deferredSyncDir()
    const metadata = path.join(root, 'damaged-event-refs.json')
    const archive = batchId + '.damaged'
    writeWorklogJson(path.join(root, archive), {})
    writeWorklogJson(metadata, {
      refs: [path.basename(eventPath)], archiveDigest: sha256Hex(Buffer.from(JSON.stringify([archive]))),
    })
    await runWorklogSync()
    const before = fs.readFileSync(metadata, 'utf8')
    fs.unlinkSync(path.join(root, archive))
    const historyDir = path.join(root, 'archive-history')
    const piece = path.join(historyDir, fs.readdirSync(historyDir)[0])
    const backup = fs.readFileSync(piece)
    fs.unlinkSync(piece)
    const otherId = '00000000-0000-7000-8000-555555555555'
    const otherPath = path.join(spoolIncomingDir(), otherId + '.json')
    writeWorklogJson(otherPath, {
      eventId: otherId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    writeWorklogJson(syncStatePath(), {
      origin: endpoint, batchId: otherId, refs: [{ file: path.basename(otherPath), hash: sha256Hex(fs.readFileSync(otherPath)) }],
    })

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    expect(fs.readFileSync(metadata, 'utf8')).toBe(before)
    expect(status()).toMatchObject({ archiveHistoryUnavailable: true, damagedReceiptRefsInvalid: false })
    const errors = fs.readFileSync(syncErrorsPath(), 'utf8').trim().split('\n').map(line => JSON.parse(line).error)
    expect(errors).toEqual(['archive_history_unavailable', 'sync_failed'])

    fs.writeFileSync(piece, backup)
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: otherId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    await runWorklogSync()
    expect(fs.existsSync(otherPath)).toBe(false)
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(status()).toMatchObject({ archiveHistoryUnavailable: false, heldByDamagedReceipt: 1 })
  })

  it('recognizes an interrupted archive append without rebuilding the hold list', async () => {
    const root = deferredSyncDir()
    const archive = batchId + '.damaged'
    writeWorklogJson(path.join(root, archive), {})
    const metadata = path.join(root, 'damaged-event-refs.json')
    writeWorklogJson(metadata, {
      refs: [path.basename(eventPath)],
      archiveDigest: sha256Hex(Buffer.from('[]')),
      pendingArchive: archive,
    })
    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(gunzipSync(fetchMock.mock.calls[0][1]?.body as Uint8Array).toString()).eventId).toBe(freshId)
    expect(JSON.parse(fs.readFileSync(metadata, 'utf8'))).toEqual({
      refs: [path.basename(eventPath)], archiveDigest: sha256Hex(Buffer.from(JSON.stringify([archive]))),
    })
  })

  it('keeps the hold index readable after recovering an archive list larger than one MiB', async () => {
    const archives = Array.from({ length: 25_000 }, (_, index) =>
      '00000000-0000-7000-8000-' + index.toString(16).padStart(12, '0') + '.damaged')
    const metadata = path.join(deferredSyncDir(), 'damaged-event-refs.json')
    writeWorklogJson(metadata, { refs: [], archives })
    expect(fs.statSync(metadata).size).toBeGreaterThan(1024 * 1024)
    const fakeArchives = archives.map(name => ({ name, isFile: () => true }))
    const realReaddir = fs.readdirSync
    jest.spyOn(fs, 'readdirSync').mockImplementation((...args) => {
      const entries = Reflect.apply(realReaddir, fs, args)
      const options = args[1]
      return String(args[0]).endsWith('/worklog/sync-deferred') &&
          options && typeof options === 'object' && 'withFileTypes' in options && options.withFileTypes
        ? [...entries, ...fakeArchives] : entries
    })
    await runWorklogSync()
    expect(fs.statSync(metadata).size).toBeLessThan(1024)
    expect(status()).toMatchObject({ damagedReceiptRefsInvalid: false, heldByDamagedReceipt: 1 })

    const freshId = '00000000-0000-7000-8000-555555555555'
    writeWorklogJson(path.join(spoolIncomingDir(), freshId + '.json'), {
      eventId: freshId, sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const post = fetchMock.mock.calls[0][1]
    expect(JSON.parse(gunzipSync(post?.body as Uint8Array).toString()).eventId).toBe(freshId)
  })

  it('reports retained events with an unverified previous-boot capture time separately from the queue', async () => {
    const serverTime = Date.now()
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'current', elapsedMs: 2000 })
    writeWorklogJson(eventPath, {
      eventId, sessionId: 'synthetic-session',
      occurredAt: new Date(serverTime - 35 * 24 * 60 * 60_000).toISOString(),
      captureClock: { bootId: 'previous', elapsedMs: 1000 },
      destination: { visibility: 'internal' },
    })
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime })
    await runWorklogSync()
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(status()).toMatchObject({ queued: 0, heldForUnverifiedTime: 1 })
  })

  it('reports identity, tenant quota and receipt retry waits with their scope', () => {
    const start = Date.now()
    const sample = { bootId: 'status-clock', elapsedMs: 1000 }
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(sample)
    worklogClock.observeServerClock(dir, start, sample)
    const root = path.dirname(deferredSyncDir())
    writeWorklogJson(path.join(root, 'identity-retry.json'), {
      origin: endpoint, bootId: sample.bootId, retryElapsedAt: sample.elapsedMs + 5 * 60_000, delay: 5 * 60_000,
    })
    writeWorklogJson(path.join(root, 'tenant-cooldowns-server.json'), {
      clock: 'server', deadlines: { 'tenant:tenant-a': start + 2 * 60 * 60_000, 'tenant:expired': start - 1 },
    })
    writeWorklogJson(path.join(deferredSyncDir(), batchId + '.json'), {
      origin: endpoint, batchId, retryServerAt: start + 10 * 60_000,
      closeBatchId: batchId, closeRetryAt: start + 15 * 60_000,
    })
    writeWorklogJson(syncStatePath(), {
      origin: 'https://different.example.test', batchId: eventId, retryServerAt: start + 60_000,
    })
    const isoAfter = (minutes: number) => new Date(start + minutes * 60_000).toISOString()
    expect(status()).toMatchObject({
      nextRetryAt: isoAfter(5),
      retryWaits: {
        identity: isoAfter(5),
        identityClockUnavailable: false,
        identityWaitRestartsOnSync: false,
        tenantQuotas: [{ scope: 'tenant:tenant-a', retryAt: isoAfter(120) }],
        batches: [
          { batchId, operation: 'batch', retryAt: isoAfter(10) },
          { batchId, operation: 'close', retryAt: isoAfter(15) },
        ],
      },
    })
  })

  it('reports the end of a sync wait as the next retry even when a batch wait ends earlier', () => {
    const start = Date.now()
    const sample = { bootId: 'status-clock', elapsedMs: 1000 }
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(sample)
    worklogClock.observeServerClock(dir, start, sample)
    const root = path.dirname(deferredSyncDir())
    const origin = 'https://dev-api.ai-support-agent.com'
    writeWorklogJson(endpointPath(), { apiUrl: origin })
    writeWorklogJson(path.join(root, 'sync-retry.json'), { origin, clock: 'server', attempts: 1, retryAt: start + 2 * 60 * 60_000 })
    writeWorklogJson(path.join(deferredSyncDir(), batchId + '.json'), { origin, batchId, retryServerAt: start + 10 * 60_000 })
    expect(status()).toMatchObject({
      nextRetryAt: new Date(start + 2 * 60 * 60_000).toISOString(),
      retryWaits: { batches: [{ batchId, operation: 'batch', retryAt: new Date(start + 10 * 60_000).toISOString() }] },
    })
  })

  it('does not report a wait for a parked receipt whose events retention removed', () => {
    const start = Date.now()
    const sample = { bootId: 'status-clock', elapsedMs: 1000 }
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(sample)
    worklogClock.observeServerClock(dir, start, sample)
    const origin = 'https://dev-api.ai-support-agent.com'
    writeWorklogJson(endpointPath(), { apiUrl: origin })
    const ref = { file: '00000000-0000-7000-8000-666666666666.json', hash: 'a'.repeat(64) }
    writeWorklogJson(path.join(deferredSyncDir(), batchId + '.json'), { origin, batchId, refs: [ref], retryServerAt: start + 10 * 60_000 })
    expect(status()).toMatchObject({ nextRetryAt: null, retryWaits: { batches: [] } })
    writeWorklogJson(path.join(spoolIncomingDir(), ref.file), {
      eventId: ref.file.slice(0, -5), sessionId: 'synthetic-session', occurredAt, destination: { visibility: 'internal' },
    })
    expect(status()).toMatchObject({ nextRetryAt: new Date(start + 10 * 60_000).toISOString() })
  })

  it('does not present stale server deadlines as pending after reboot', () => {
    const start = Date.now()
    const day = 24 * 60 * 60_000
    const first = { bootId: 'before', elapsedMs: 1000 }
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(first)
    worklogClock.observeServerClock(dir, start, first)
    const root = path.dirname(deferredSyncDir())
    const origin = 'https://dev-api.ai-support-agent.com'
    const retryAt = start + 7200_000
    writeWorklogJson(endpointPath(), { apiUrl: origin })
    writeWorklogJson(path.join(root, 'sync-retry.json'), { origin, clock: 'server', attempts: 1, retryAt })
    writeWorklogJson(path.join(root, 'tenant-cooldowns-server.json'), { clock: 'server', deadlines: { 'tenant:tenant-a': retryAt } })
    writeWorklogJson(path.join(deferredSyncDir(), batchId + '.json'), { origin, batchId, retryServerAt: retryAt })
    writeWorklogJson(path.join(root, 'transcript-state', 'a'.repeat(64) + '.json'), {
      origin, clock: 'server', stage: 'complete', digest: 'b'.repeat(64), uploadId: batchId,
      startedAt: start, lastStartedAt: start, retryAt, attempts: 1, conflicts: 0, unavailable: 0,
    })
    expect(status().nextRetryAt).toBe(new Date(retryAt).toISOString())
    const afterReboot = { bootId: 'after', elapsedMs: 1000 }
    capture.mockReturnValue(afterReboot)
    jest.spyOn(Date, 'now').mockReturnValue(start + day)
    expect(status()).toMatchObject({
      nextRetryAt: null, retryWaits: { serverTimeUnverified: true, sync: null, tenantQuotas: [], batches: [], transcripts: [] },
    })
    worklogClock.observeServerClock(dir, start + day, afterReboot)
    expect(status()).toMatchObject({ nextRetryAt: null, retryWaits: { serverTimeUnverified: false } })
  })

  it('reports an identity wait as a duration until the rebooted device has a current server clock', async () => {
    const start = Date.now()
    const day = 24 * 60 * 60_000
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'before', elapsedMs: 1000 })
    worklogClock.observeServerClock(dir, start, { bootId: 'before', elapsedMs: 1000 })
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockRejectedValueOnce(new TransientWorklogError('Identity rate limited', '7200'))
    await expect(runWorklogSync()).rejects.toThrow('Identity rate limited')
    jest.spyOn(Date, 'now').mockReturnValue(start + day)
    capture.mockReturnValue({ bootId: 'after', elapsedMs: 10_000 })
    expect(status()).toMatchObject({
      nextRetryAt: null,
      retryWaits: { identity: null, identityRemainingMs: 7200_000, identityWaitRestartsOnSync: true },
    })
    await runWorklogSync()
    capture.mockReturnValue({ bootId: 'after', elapsedMs: 70_000 })
    expect(status()).toMatchObject({
      nextRetryAt: null,
      retryWaits: { identity: null, identityRemainingMs: 7140_000, identityWaitRestartsOnSync: false },
    })
  })

  it('reports transcript retry deadlines and counts for the current supported destination', () => {
    const now = Date.now()
    const origin = 'https://dev-api.ai-support-agent.com'
    const capture = { bootId: 'transcript-status', elapsedMs: 1000 }
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(capture)
    worklogClock.observeServerClock(dir, now, capture)
    writeWorklogJson(endpointPath(), { apiUrl: origin })
    const retryAt = now + 7200_000
    writeWorklogJson(path.join(dir, 'worklog', 'transcript-state', 'a'.repeat(64) + '.json'), {
      origin, clock: 'server', stage: 'complete', digest: 'b'.repeat(64), uploadId: batchId,
      startedAt: now, lastStartedAt: now, retryAt, attempts: 1, conflicts: 0, unavailable: 0,
    })
    const otherStates = [
      { origin: 'https://api.ai-support-agent.com' },
      { origin, destination: { visibility: 'tenant', subjectTenantCode: 'tenant-a' } },
    ]
    for (const [index, other] of otherStates.entries()) {
      writeWorklogJson(path.join(dir, 'worklog', 'transcript-state', String(index).repeat(64) + '.json'), {
        clock: 'server', stage: 'complete', digest: 'b'.repeat(64), uploadId: batchId,
        startedAt: now, lastStartedAt: now, retryAt: now + 60_000, attempts: 1, conflicts: 0, unavailable: 0, ...other,
      })
    }
    const open = fs.openSync
    const reads = new Map<string, number>()
    jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
      const filename = String(args[0])
      if (filename.includes('/transcript-state/')) reads.set(filename, (reads.get(filename) ?? 0) + 1)
      return Reflect.apply(open, fs, args)
    })
    expect(status()).toMatchObject({
      nextRetryAt: new Date(retryAt).toISOString(),
      retryWaits: { transcripts: [{ stage: 'complete', retryAt: new Date(retryAt).toISOString() }] },
      transcripts: { waiting: 1, ready: 0, failed: 0 },
    })
    expect([...reads.values()]).toEqual([1, 1, 1])
  })

  it.each([0, 1])('omits a transcript retry at or after expiration (offset %i)', offset => {
    const now = Date.now()
    const origin = 'https://dev-api.ai-support-agent.com'
    const capture = { bootId: 'transcript-status', elapsedMs: 1000 }
    const readClock = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(capture)
    worklogClock.observeServerClock(dir, now, capture)
    writeWorklogJson(endpointPath(), { apiUrl: origin })
    const expiresAt = now + 60 * 60_000
    const startedAt = expiresAt - 30 * 24 * 60 * 60_000
    writeWorklogJson(path.join(dir, 'worklog', 'transcript-state', 'a'.repeat(64) + '.json'), {
      origin, clock: 'server', stage: 'poll', digest: 'b'.repeat(64), uploadId: batchId,
      startedAt, lastStartedAt: startedAt, retryAt: expiresAt + offset, attempts: 1, conflicts: 0, unavailable: 0,
    })
    const expected = {
      nextRetryAt: null, retryWaits: { transcripts: [] },
      transcripts: { waiting: 0, expiresBeforeRetry: 1, ready: 0, failed: 0 },
    }
    expect(status()).toMatchObject(expected)
    readClock.mockReturnValue({ bootId: 'after-reboot', elapsedMs: 1000 })
    expect(status()).toMatchObject(expected)
  })

  it('reports a server retry deadline longer than an hour even after a wall-clock jump', async () => {
    const start = Date.now()
    const sample = { bootId: 'test-status-clock', elapsedMs: 1000 }
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue(sample)
    jest.mocked(worklogAccount.fetchWorklogIdentity).mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '7200' } }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 429')
    jest.spyOn(Date, 'now').mockReturnValue(start + 24 * 60 * 60_000)
    expect(status().nextRetryAt).toBe(new Date(start + 7200_000).toISOString())
    capture.mockReturnValue({ ...sample, elapsedMs: sample.elapsedMs + 7200_000 })
    expect(status().nextRetryAt).toBeNull()
  })

  it('backs off a failed identity lookup using elapsed time even after the wall clock jumps', async () => {
    const start = Date.now()
    const wall = jest.spyOn(Date, 'now').mockReturnValue(start)
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test', elapsedMs: 1000 })
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    identity.mockRejectedValueOnce(new TransientWorklogError('Identity rate limited', '7200'))
    await expect(runWorklogSync()).rejects.toThrow('Identity rate limited')
    const retryFile = path.join(dir, 'worklog', 'identity-retry.json')
    const savedRetry = fs.readFileSync(retryFile, 'utf8')
    wall.mockReturnValue(start + 24 * 60 * 60_000)
    capture.mockReturnValue(undefined)
    await expect(runWorklogSync()).rejects.toThrow('Restore access to the system boot ID and elapsed time')
    await expect(runWorklogSync({ retryFailed: true })).rejects.toThrow('Worklog sync is paused')
    expect(fs.readFileSync(retryFile, 'utf8')).toBe(savedRetry)
    expect(identity).toHaveBeenCalledTimes(1)
    capture.mockReturnValue({ bootId: 'test', elapsedMs: 1000 + 7199_000 })
    await runWorklogSync()
    expect(identity).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    capture.mockReturnValue({ bootId: 'test', elapsedMs: 1000 + 7200_000 })
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start + 7200_000 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(identity).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a reboot', { bootId: 'second', elapsedMs: 100 }],
    ['a Linux clock source change', { bootId: 'first', elapsedMs: 12_000_000, source: 'linux-uptime' } as const],
  ] as const)('reestablishes the identity wait after %s and a wall clock change', async (_reason, nextClock) => {
    const start = Date.now()
    const wall = jest.spyOn(Date, 'now').mockReturnValue(start)
    const capture = jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'first', elapsedMs: 1000 })
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    identity.mockRejectedValueOnce(new TransientWorklogError('Identity rate limited', '7200'))
    await expect(runWorklogSync()).rejects.toThrow('Identity rate limited')
    wall.mockReturnValue(start + 24 * 60 * 60_000)
    capture.mockReturnValue(nextClock)
    await runWorklogSync()
    capture.mockReturnValue({ ...nextClock, elapsedMs: nextClock.elapsedMs + 7199_000 })
    await runWorklogSync()
    expect(identity).toHaveBeenCalledTimes(1)
    capture.mockReturnValue({ ...nextClock, elapsedMs: nextClock.elapsedMs + 7200_000 })
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start + 7200_000 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(identity).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('polls the next deferred receipt on a slow device clock (long wait and token change: %s)', async longWait => {
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test-clock', elapsedMs: 1000 })
    const start = Date.now() + 2 * 60 * 60_000
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    const nextBatchId = '00000000-0000-7000-8000-444444444444'
    const nextEventId = '00000000-0000-7000-8000-333333333333'
    const pending = fs.readFileSync(eventPath)
    const nextEventPath = path.join(spoolIncomingDir(), nextEventId + '.json')
    writeWorklogJson(nextEventPath, { ...JSON.parse(pending.toString()), eventId: nextEventId })
    for (const [id, source, age] of [[batchId, eventPath, 10], [nextBatchId, nextEventPath, 9]] as const) {
      const filename = path.join(deferredSyncDir(), id + '.json')
      writeWorklogJson(filename, {
        batchId: id, origin: endpoint, refs: [{ file: path.basename(source), hash: sha256Hex(fs.readFileSync(source)) }],
      })
      const checked = new Date(start - age * 60_000)
      fs.utimesSync(filename, checked, checked)
    }
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start })
    fetchMock.mockResolvedValueOnce(new Response(null, {
      status: 503, headers: longWait ? { 'Retry-After': '7200' } : undefined,
    }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[0][0]).toContain('/' + batchId)

    if (longWait) {
      // Place the waiting receipt first in the queue to exercise skipping it before taking the poll slot.
      const oldest = new Date(start - 15 * 60_000)
      fs.utimesSync(path.join(deferredSyncDir(), batchId + '.json'), oldest, oldest)
    }
    identity.mockResolvedValue({
      userId: 'user-a', tokenId: longWait ? 'updated-token' : 'token-a', serverTime: start + 5 * 60_000,
    })
    fetchMock.mockResolvedValueOnce(Response.json({ batchId: nextBatchId, status: 'accepted', eventCount: 1 }))
    await runWorklogSync()
    expect(fetchMock.mock.calls[1][0]).toContain('/' + nextBatchId)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    if (longWait) {
      identity.mockResolvedValue({ userId: 'user-a', tokenId: 'updated-token', serverTime: start + 120 * 60_000 })
      fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'accepted', eventCount: 1 }))
      await runWorklogSync()
      expect(fetchMock.mock.calls[2][0]).toContain('/' + batchId)
    }
  })

  it('persists long waits across ambiguous resends and deferred status checks', async () => {
    jest.spyOn(worklogClock, 'readCaptureClock').mockReturnValue({ bootId: 'test-clock', elapsedMs: 1000 })
    const start = Date.now()
    const now = jest.spyOn(Date, 'now').mockReturnValue(start)
    fetchMock.mockRejectedValueOnce(new Error('connection interrupted'))
    await expect(runWorklogSync()).rejects.toThrow('Worklog API request failed')
    now.mockReturnValue(start + 5 * 60_000)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '7200' } }))
    await runWorklogSync()
    now.mockReturnValue(start + 65 * 60_000)
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    now.mockReturnValue(start + 125 * 60_000)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '7200' } }))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    now.mockReturnValue(start + 185 * 60_000)
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('honors Retry-After when the device wall clock jumps ahead', async () => {
    const start = Date.now()
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start })
    fetchMock.mockResolvedValueOnce(new Response(null, {
      status: 429, headers: { 'Retry-After': new Date(start + 600_000).toUTCString() },
    }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 429')

    jest.spyOn(Date, 'now').mockReturnValue(start + 24 * 60 * 60_000)
    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start + 599_000 })
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    identity.mockResolvedValue({ userId: 'user-a', tokenId: 'token-a', serverTime: start + 600_000 })
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    expect(fetchMock).toHaveBeenCalledTimes(2)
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
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 401')
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fs.existsSync(syncStatePath())).toBe(true)
  })

  it.each([[403, 403], [403, 429], [404, 404]])('recovers a receipt after HTTP %i and deferred HTTP %i', async (initialStatus, deferredStatus) => {
    const nextEventId = '00000000-0000-7000-8000-333333333333'
    const nextBatchId = '00000000-0000-7000-8000-444444444444'
    const nextEventPath = path.join(spoolIncomingDir(), nextEventId + '.json')
    const event = { sessionId: 'synthetic-session', occurredAt }
    writeWorklogJson(eventPath, { ...event, eventId, destination: { visibility: 'tenant', subjectTenantCode: 'tenant-a' } })
    jest.mocked(CredentialStore.prototype.loadSecret).mockResolvedValue('synthetic-a')
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()

    writeWorklogJson(nextEventPath, { ...event, eventId: nextEventId, destination: { visibility: 'tenant', subjectTenantCode: 'tenant-b' } })
    jest.mocked(CredentialStore.prototype.loadSecret).mockResolvedValue('synthetic-b')
    fetchMock.mockResolvedValueOnce(new Response(null, { status: initialStatus }))
    fetchMock.mockResolvedValueOnce(acceptBatch(nextBatchId))
    await runWorklogSync()
    expect(deferredSyncReceipts()).toHaveLength(1)
    expect(fs.existsSync(eventPath)).toBe(true)
    const [, post] = fetchMock.mock.calls[2]
    expect(post?.headers).toMatchObject({ 'x-work-log-subject-tenant-code': 'tenant-b' })
    expect(JSON.parse(gunzipSync(post?.body as Uint8Array).toString())).toMatchObject({ eventId: nextEventId })

    fetchMock.mockResolvedValueOnce(Response.json({ batchId: nextBatchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    fetchMock.mockResolvedValueOnce(new Response(null, { status: deferredStatus }))
    await runWorklogSync()
    expect(fs.existsSync(nextEventPath)).toBe(false)
    expect(fs.existsSync(eventPath)).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(5)

    if (deferredStatus === 429) {
      await runWorklogSync()
      expect(fetchMock).toHaveBeenCalledTimes(5)
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000)
    }
    jest.mocked(CredentialStore.prototype.loadSecret).mockResolvedValue('synthetic-a')
    fetchMock.mockResolvedValueOnce(Response.json({ batchId, status: 'ingested', eventCount: 1, skippedCount: 0 }))
    const clock = deferredStatus === 429
      ? jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000)
      : undefined
    try {
      await runWorklogSync()
    } finally {
      clock?.mockRestore()
    }
    expect(fetchMock.mock.calls[5][1]).toMatchObject({
      method: 'GET', headers: { authorization: 'Bearer synthetic-a', 'x-work-log-subject-tenant-code': 'tenant-a' },
    })
    expect(deferredSyncReceipts()).toHaveLength(0)
    expect(fs.existsSync(eventPath)).toBe(false)
  })

  it('stops polling a deferred receipt once every local event has expired', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await runWorklogSync()
    expect(deferredSyncReceipts()).toHaveLength(1)

    const future = Date.now() + 31 * 24 * 60 * 60 * 1000
    const clock = jest.spyOn(Date, 'now').mockReturnValue(future)
    try {
      await runWorklogSync()
    } finally {
      clock.mockRestore()
    }
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(eventPath)).toBe(false)
    expect(deferredSyncReceipts()).toHaveLength(0)
  })

  it('archives an active receipt when the server explicitly marks it gone', async () => {
    fetchMock.mockResolvedValueOnce(acceptBatch(batchId))
    await runWorklogSync()
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 410 }))
    await expect(runWorklogSync()).rejects.toThrow('HTTP 410')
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
