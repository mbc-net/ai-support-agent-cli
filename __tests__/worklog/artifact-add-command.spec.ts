import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { runWorklogArtifactAttach, runWorklogArtifactAdd, runWorklogArtifactStatus } from '../../src/worklog/artifact-add-command'
import { initI18n } from '../../src/i18n'
import { runWorklogHook } from '../../src/worklog/hook-command'
import { worklogHookNotice } from '../../src/worklog/hook-notice'
import { saveWorklogLink } from '../../src/worklog/conversation-link'
import * as account from '../../src/worklog/account'
import * as git from '../../src/worklog/git-repository'
import * as credentials from '../../src/worklog/credentials'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { recordTranscriptEvent } from '../../src/worklog/transcript-evidence'
import { endpointPath, spoolIncomingDir, userConfigPath, writeWorklogJson } from '../../src/worklog/worklog-files'

const options = { file: 'report.md', eventId: '01938af9-fd34-77aa-8033-123456789abc',
  tenant: '00000004', project: 'JCCI_MAIL', yes: true }
const versionId = '01938af9-fd34-77aa-8033-123456789abe'
const recoveredVersionId = '01938af9-fd34-77aa-8033-123456789abf'

describe('worklog artifact add', () => {
  let cwd: string
  let configDir: string
  let fetchMock: jest.Mock
  let preflightMock: jest.Mock
  let out: jest.Mock
  let features: string[]
  let sleep: jest.Mock
  let newId: jest.Mock
  let run: (patch?: Partial<typeof options & { unchecked: boolean; visibility: string }>) => Promise<void>

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-artifact-add-'))
    configDir = path.join(cwd, '.config')
    writeWorklogJson(endpointPath(configDir), { apiUrl: 'https://dev-api.ai-support-agent.com' })
    account.bindWorklogOwner(configDir, 'https://dev-api.ai-support-agent.com', 'user-1')
    features = ['artifact-files']
    jest.spyOn(credentials, 'loadWorklogCredential').mockResolvedValue('test-token')
    jest.spyOn(account, 'fetchWorklogIdentity').mockImplementation(async () => ({
      userId: 'user-1', tokenId: 'token-1', serverTime: Date.now(), features,
    }))
    fetchMock = jest.fn()
    preflightMock = jest.fn().mockResolvedValue(new Response(null, { status: 204 }))
    jest.spyOn(global, 'fetch').mockImplementation((url, init) =>
      String(url).includes('/preflight/') ? preflightMock(url, init) : fetchMock(url, init),
    )
    out = jest.fn()
    sleep = jest.fn().mockResolvedValue(undefined)
    newId = jest.fn().mockReturnValue(versionId)
    run = patch => runWorklogArtifactAdd({ ...options, ...patch }, {
      configDir, cwd, out, confirm: async () => true, newId, sleep,
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  describe('Codex PDF suggestions', () => {
    beforeAll(() => initI18n('ja'))
    afterAll(() => initI18n('en'))
    const sessionId = '11111111-2222-4333-8444-555555555555'
    const pdf = Buffer.from('%PDF-1.7\nexample')
    const filename = 'omotenashi-gift_WebARENA_20261230.pdf'
    const confirm = jest.fn()
    const attach = (id: string) => runWorklogArtifactAttach(id, { configDir, cwd, confirm, out, newId, sleep })

    async function suggest(copy = true, contents = pdf, extra?: (original: string) => string, showLink = true) {
      cwd = fs.realpathSync(cwd)
      const home = path.join(cwd, 'home')
      jest.spyOn(jest.requireActual<typeof os>('node:os'), 'homedir').mockReturnValue(home)
      const downloads = path.join(home, 'Downloads')
      fs.mkdirSync(downloads, { recursive: true })
      writeWorklogJson(userConfigPath(configDir), {
        version: 1, rules: [], showLink, hookSource: { codex: 'mbc' },
      })
      setSessionTarget(sessionId, {
        visibility: 'internal', subjectTenantCode: '00000011', subjectProjectCode: 'OMOTENASHI_GIFT',
      }, { configDir })
      saveWorklogLink(configDir, { webUrl: 'https://app.example.test', operatorTenantCode: 'operator' })
      const hook = { session_id: sessionId, turn_id: 'turn-1', cwd }
      await runWorklogHook('mbc', { ...hook, hook_event_name: 'UserPromptSubmit', prompt: 'Create a report' }, configDir)
      const original = path.join(cwd, filename)
      fs.writeFileSync(original, pdf)
      const link = copy ? path.join(downloads, filename) : original
      if (copy) fs.writeFileSync(link, contents)
      const additional = extra?.(original) ?? ''
      const outcome = await runWorklogHook('mbc', {
        ...hook, hook_event_name: 'Stop', last_assistant_message: `[PDF](${link})${additional}`,
      }, configDir)
      const notice = worklogHookNotice(outcome!, configDir)!
      const id = notice.match(/worklog artifact attach ([a-f0-9-]+)/)?.[1]
      return { notice, id, original }
    }

    it('offers the original once and submits it to the exact final event after confirmation', async () => {
      const { notice, id } = await suggest()
      expect(notice).toContain(filename)
      expect(notice).toContain('OMOTENASHI_GIFT')
      expect(notice).not.toContain(cwd)
      expect(notice.match(/worklog artifact attach/g)).toHaveLength(1)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(preflightMock).not.toHaveBeenCalled()
      // The sync may have removed the local spool before the user runs the command.
      const events = fs.readdirSync(spoolIncomingDir(configDir)).map(name => {
        const file = path.join(spoolIncomingDir(configDir), name)
        const event = JSON.parse(fs.readFileSync(file, 'utf8'))
        fs.unlinkSync(file)
        return event
      })
      confirm.mockResolvedValueOnce(true)
      fetchMock.mockResolvedValueOnce(Response.json({ versionId }, { status: 202 }))
      await attach(id!)
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('unchecked PDF'))
      const [ , request] = fetchMock.mock.calls[0]
      const headers = new Headers(request.headers)
      const meta = JSON.parse(Buffer.from(headers.get('x-work-log-artifact-meta')!, 'base64url').toString())
      expect(meta).toMatchObject({ name: filename, eventId: events.find(event => event.kind === 'final').eventId, unchecked: true })
      expect(headers.get('x-work-log-subject-project-code')).toBe('OMOTENASHI_GIFT')
      expect(request.body).toEqual(pdf)
    })

    it('does not offer a different file with the same name', async () => {
      expect((await suggest(true, Buffer.from('%PDF-1.7\nother'))).id).toBeUndefined()
    })

    it('deduplicates links, offers distinct PDFs, and ignores old and external files', async () => {
      const { notice } = await suggest(true, pdf, original => {
        fs.writeFileSync(path.join(cwd, 'second.pdf'), pdf)
        fs.writeFileSync(path.join(cwd, 'old.pdf'), pdf)
        fs.utimesSync(path.join(cwd, 'old.pdf'), 1, 1)
        return ` [same](${original}) [old](old.pdf) [other](second.pdf) [external](https://example.com/a.pdf)`
      })
      expect(notice.match(/worklog artifact attach/g)).toHaveLength(2)
      expect(notice).toContain('second.pdf')
      expect(notice).not.toContain('old.pdf')
      expect(notice).not.toContain('example.com/a.pdf')
    })

    it('recognizes balanced parentheses and encoded local filenames without following escaped paths', async () => {
      const { notice } = await suggest(false, pdf, () => {
        fs.writeFileSync(path.join(cwd, 'report(1).pdf'), pdf)
        fs.writeFileSync(path.join(cwd, 'report (final).pdf'), pdf)
        return ' [one](report(1).pdf) [two](report%20%28final%29.pdf) [bad](%2e%2e%2fother.pdf)'
      })
      expect(notice.match(/worklog artifact attach/g)).toHaveLength(3)
    })

    it('supports link titles and literal percent signs in local filenames', async () => {
      const { notice } = await suggest(false, pdf, () => {
        fs.writeFileSync(path.join(cwd, '100%.pdf'), pdf)
        fs.writeFileSync(path.join(cwd, 'titled.pdf'), pdf)
        return ' [ratio](100%.pdf) [report](titled.pdf "title")'
      })
      expect(notice.match(/worklog artifact attach/g)).toHaveLength(3)
    })

    it('finds a PDF at the end of a long answer while keeping the spool within its size limit', async () => {
      const { notice } = await suggest(false, pdf, () => {
        fs.writeFileSync(path.join(cwd, 'last.pdf'), pdf)
        return '\n' + 'あ'.repeat(12000) + '\n[PDF](last.pdf)'
      })
      expect(notice).toContain('last.pdf')
      const events = fs.readdirSync(spoolIncomingDir(configDir)).map(name =>
        JSON.parse(fs.readFileSync(path.join(spoolIncomingDir(configDir), name), 'utf8')))
      const reply = events.find(event => event.kind === 'final')
      expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(32 * 1024)
      expect(reply.text).not.toContain('last.pdf')
    })

    it('does not inspect Git through a symlink leading outside the workspace', async () => {
      const runGit = jest.spyOn(git, 'runGit')
      const external = fs.mkdtempSync(path.join(path.dirname(cwd), 'external-repo-'))
      const { notice } = await suggest(false, pdf, () => {
        fs.mkdirSync(path.join(external, '.git'))
        fs.writeFileSync(path.join(external, 'other.pdf'), pdf)
        fs.symlinkSync(external, path.join(cwd, 'reports'))
        return ' [external](reports/other.pdf)'
      }).finally(() => fs.rmSync(external, { recursive: true, force: true }))
      expect(notice).not.toContain('other.pdf')
      expect(runGit.mock.calls.some(([, args]) => args[0] === 'ls-files')).toBe(false)
    })

    it('rejects an unrelated workspace and a disabled folder', async () => {
      const { id } = await suggest(false)
      await expect(runWorklogArtifactAttach(id!, { cwd: path.dirname(cwd), configDir, confirm, out }))
        .rejects.toThrow(/workspace/)
      writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [{ match: { path: cwd }, record: false }] })
      await expect(attach(id!)).rejects.toThrow(/disabled/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('shows the candidate independently of the conversation URL setting', async () => {
      const { notice, id } = await suggest(false, pdf, undefined, false)
      expect(id).toBeDefined()
      expect(notice).not.toContain('https://')
    })

    it('rejects a file added to Git while the confirmation is open', async () => {
      const { id } = await suggest(false)
      confirm.mockImplementationOnce(() => {
        execFileSync('git', ['init', '-q'], { cwd })
        execFileSync('git', ['add', '--', filename], { cwd })
        return true
      })
      await expect(attach(id!)).rejects.toThrow(/tracked by Git/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects changed contents and honors a later session opt-out', async () => {
      const { id, original } = await suggest(false)
      fs.writeFileSync(original, '%PDF-1.7\nchanged')
      await expect(attach(id!)).rejects.toThrow(/changed/)
      setSessionTarget(sessionId, { record: false }, { configDir })
      await expect(attach(id!)).rejects.toThrow(/disabled/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('keeps a candidate available after an unsynced event and a canceled confirmation', async () => {
      const { id } = await suggest(false)
      preflightMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      await expect(attach(id!)).rejects.toThrow(/404/)
      confirm.mockResolvedValueOnce(false)
      await expect(attach(id!)).rejects.toThrow(/canceled/)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  it('discovers capability before attempting to transfer a local file', async () => {
    features = []
    await expect(run()).rejects.toThrow(/unavailable/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends redacted Markdown and reuses the exact version and bytes on reservation replay', async () => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'Authorization: Bearer sensitive-credential\nbody')
    fetchMock.mockResolvedValueOnce(Response.json({ reason: 'reservation_pending' }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ versionId }, { status: 202 }))
    await run({ visibility: 'tenant' })
    const [[url, first], [, second]] = fetchMock.mock.calls
    expect(url).toBe('https://dev-api.ai-support-agent.com/api/my/work-logs/artifacts')
    expect(first).toEqual(second)
    const headers = new Headers(first!.headers)
    expect(headers.get('x-work-log-artifact-version-id')).toBe(versionId)
    expect(headers.get('x-work-log-subject-project-code')).toBe('JCCI_MAIL')
    expect(headers.get('x-work-log-visibility')).toBe('tenant')
    const meta = JSON.parse(Buffer.from(headers.get('x-work-log-artifact-meta')!, 'base64url').toString())
    expect(meta).toEqual({ artifactId: versionId, eventId: options.eventId, name: 'report.md',
      displayPath: 'report.md', fileType: 'md', origin: 'path' })
    expect(String(first!.body)).not.toContain('sensitive-credential')
    expect(out).toHaveBeenCalledWith(expect.stringContaining(versionId))
  })

  it('requires explicit unchecked acknowledgment for a PDF without rewriting its bytes', async () => {
    const bytes = Buffer.from('%PDF-1.7\n%%EOF')
    fs.writeFileSync(path.join(cwd, 'example.pdf'), bytes)
    await expect(run({ file: 'example.pdf' })).rejects.toThrow(/--unchecked/)
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockResolvedValueOnce(Response.json({ versionId }, { status: 202 }))
    await run({ file: 'example.pdf', unchecked: true })
    const init = fetchMock.mock.calls[0][1]!
    const meta = JSON.parse(Buffer.from(new Headers(init.headers).get('x-work-log-artifact-meta')!, 'base64url').toString())
    expect(meta).toMatchObject({ fileType: 'pdf', unchecked: true })
    expect(init.body).toEqual(new Uint8Array(bytes))
  })

  it('rejects hardlinks, hidden paths and symlinked parent directories before upload', async () => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'data')
    fs.linkSync(path.join(cwd, 'report.md'), path.join(cwd, 'link.md'))
    fs.mkdirSync(path.join(cwd, '.hidden'))
    fs.symlinkSync('.hidden', path.join(cwd, 'alias'))
    for (const file of ['report.md', '.hidden/report.md', 'alias/report.md', '../report.md']) {
      await expect(run({ file })).rejects.toThrow(/safe.*file/i)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('requires the server to verify the event and destination before reading a missing file', async () => {
    preflightMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(run()).rejects.toThrow(/preflight.*HTTP 404/)
    expect(preflightMock).toHaveBeenCalledWith(
      `https://dev-api.ai-support-agent.com/api/my/work-logs/artifacts/preflight/${options.eventId}`,
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({
        'x-work-log-subject-tenant-code': options.tenant,
        'x-work-log-subject-project-code': options.project,
      }) }),
    )
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('blocks explicitly excluded folders before reading a file', async () => {
    writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [{ record: false, match: { path: cwd } }] })
    await expect(run()).rejects.toThrow(/recording disabled/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each(['codex', 'claude_code'] as const)('blocks a known %s event after its session opts out', async tool => {
    setSessionTarget('excluded-session', { record: false }, { configDir })
    recordTranscriptEvent(tool, 'excluded-session', {
      eventId: options.eventId, kind: 'final', occurredAt: Date.now(),
    }, undefined, true, false, configDir)
    await expect(run()).rejects.toThrow(/session.*recording disabled/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops retries when the exact locally queued event is opted out between attempts', async () => {
    writeWorklogJson(path.join(spoolIncomingDir(configDir), `${options.eventId}.json`), {
      eventId: options.eventId, sessionId: 'excluded-session',
    })
    fs.writeFileSync(path.join(cwd, 'report.md'), 'text')
    fetchMock.mockResolvedValueOnce(Response.json({ reason: 'reservation_pending' }, { status: 503 }))
    sleep.mockImplementationOnce(async () => setSessionTarget('excluded-session', { record: false }, { configDir }))
    await expect(run()).rejects.toThrow(/session.*recording disabled/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('allows a server-verified event when no exact local session mapping remains', async () => {
    setSessionTarget('excluded-session', { record: false }, { configDir })
    fs.writeFileSync(path.join(cwd, 'report.md'), 'text')
    fetchMock.mockResolvedValueOnce(Response.json({ versionId }, { status: 202 }))
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('replays identical content and version after the original command exits', async () => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'unchanged')
    fetchMock.mockRejectedValue(new Error('lost response secret'))
    await expect(run()).rejects.toThrow(versionId)
    const first = fetchMock.mock.calls[0][1]
    expect(fetchMock).toHaveBeenCalledTimes(3)
    fetchMock.mockResolvedValueOnce(Response.json({ versionId }, { status: 202 }))
    await run()
    expect(fetchMock.mock.calls[3][1]).toEqual(first)
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('refuses a changed selection while the prior version might have been accepted', async () => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'first')
    fetchMock.mockRejectedValue(new Error('lost response'))
    await expect(run()).rejects.toThrow(versionId)
    fs.writeFileSync(path.join(cwd, 'report.md'), 'second')
    await expect(run()).rejects.toThrow(/changed/)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it.each(['stale', 'storage_unavailable'])('reconciles old unresolved versions rejected with %s before allocating a fresh ID', async reason => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'unchanged')
    fetchMock.mockRejectedValue(new Error('lost response'))
    await expect(run()).rejects.toThrow(versionId)
    const oldRequest = fetchMock.mock.calls[0][1]
    fetchMock.mockClear()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    newId.mockReturnValue(recoveredVersionId)
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'rejected', reason }))
      .mockResolvedValueOnce(Response.json({ versionId: recoveredVersionId }, { status: 202 }))
    await run()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toMatch(new RegExp(`/artifacts/${versionId}$`))
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET' })
    const recoveredRequest = fetchMock.mock.calls[1][1]
    const recoveredHeaders = new Headers(recoveredRequest.headers)
    expect(recoveredHeaders.get('x-work-log-artifact-version-id')).toBe(recoveredVersionId)
    expect(recoveredHeaders.get('x-work-log-artifact-meta')).toBe(new Headers(oldRequest.headers).get('x-work-log-artifact-meta'))
    expect(recoveredRequest.body).toEqual(oldRequest.body)
  })

  it.each([{ status: 'accepted' }, { status: 'ready', confirmation: 'pending' }, { status: 'unchanged' }])(
    'deduplicates an old unresolved receipt when status is $status', async state => {
      fs.writeFileSync(path.join(cwd, 'report.md'), 'unchanged')
      fetchMock.mockRejectedValue(new Error('lost response'))
      await expect(run()).rejects.toThrow(versionId)
      fetchMock.mockClear()
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
      fetchMock.mockResolvedValueOnce(Response.json(state))
      await run()
      await run()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET' })
      expect(out).toHaveBeenCalledWith(expect.stringContaining(versionId))
    },
  )

  it('does not post again while an old version is still reserved', async () => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'unchanged')
    fetchMock.mockRejectedValue(new Error('lost response'))
    await expect(run()).rejects.toThrow(versionId)
    fetchMock.mockClear()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'reserved' }))
    await expect(run()).rejects.toThrow(/still reserved/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET' })
  })

  it.each([
    { response: { status: 'rejected', reason: 'unauthorized' }, http: 200, message: /refused/ },
    { response: {}, http: 403, message: /HTTP 403/ },
  ])('does not allocate a new version if aged recovery cannot prove stale status', async ({ response, http, message }) => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'unchanged')
    fetchMock.mockRejectedValue(new Error('lost response'))
    await expect(run()).rejects.toThrow(versionId)
    fetchMock.mockClear()
    newId.mockClear()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    fetchMock.mockResolvedValueOnce(Response.json(response, { status: http }))
    await expect(run()).rejects.toThrow(message)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(newId).not.toHaveBeenCalled()
  })

  it.each([true, false])('replays an old missing version only with the original request (%s)', async unchanged => {
    const file = path.join(cwd, 'report.md')
    fs.writeFileSync(file, 'original')
    fetchMock.mockImplementation(async () => Response.json({ reason: 'queue_unavailable' }, { status: 503 }))
    await expect(run()).rejects.toThrow(versionId)
    const originalRequest = fetchMock.mock.calls[0][1]
    fetchMock.mockClear()
    newId.mockClear()
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ versionId }, { status: 202 }))
    if (unchanged) {
      await run()
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock.mock.calls[1][1]).toEqual(originalRequest)
      await run()
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } else {
      fs.writeFileSync(file, 'edited')
      await expect(run()).rejects.toThrow(/changed/)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET' })
    expect(newId).not.toHaveBeenCalled()
  })

  it('honors a rate limit after the original command exits', async () => {
    fs.writeFileSync(path.join(cwd, 'report.md'), 'unchanged')
    fetchMock.mockResolvedValueOnce(Response.json({ reason: 'daily_pending_limit' }, {
      status: 429, headers: { 'Retry-After': '120' },
    }))
    await expect(run()).rejects.toThrow(/HTTP 429/)
    await expect(run()).rejects.toThrow(/retry is deferred/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('checks owner status for a scoped version without sending any file bytes', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'ready', confirmation: 'pending' }))
    await runWorklogArtifactStatus({ versionId, tenant: options.tenant, project: options.project, visibility: 'tenant' }, { configDir, out })
    const [[url, request]] = fetchMock.mock.calls
    expect(url).toBe(`https://dev-api.ai-support-agent.com/api/my/work-logs/artifacts/${versionId}`)
    expect(request?.method).toBe('GET')
    expect(request?.body).toBeUndefined()
    expect(new Headers(request?.headers).get('x-work-log-visibility')).toBe('tenant')
    expect(out).toHaveBeenCalledWith('Artifact status: ready (pending)')
  })

})
