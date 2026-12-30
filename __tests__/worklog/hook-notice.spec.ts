import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { initI18n } from '../../src/i18n'
import { readWorklogLink, saveWorklogLink } from '../../src/worklog/conversation-link'
import * as destination from '../../src/worklog/destination'
import { runWorklogHook } from '../../src/worklog/hook-command'
import { worklogHookNotice } from '../../src/worklog/hook-notice'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { hasTranscriptEvidenceGap } from '../../src/worklog/transcript-evidence'
import { countUnrecorded } from '../../src/worklog/unrecorded'
import { hookErrorsPath, repoConfigPath, sessionsDir, sessionTargetsPath, spoolIncomingDir, userConfigPath, worklogDir, writeWorklogJson } from '../../src/worklog/worklog-files'

const sessionId = '11111111-2222-4333-8444-555555555555'
const fallback = { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'EXAMPLE' } as const
const rule = (folder: string, extra: object = { visibility: 'internal', subjectTenantCode: 'customer', subjectProjectCode: 'APP_01' }) =>
  ({ match: { path: folder }, ...extra })

describe('worklog hook notices', () => {
  let configDir: string
  let folder: string
  const excluded = process.env.AI_SUPPORT_WORKLOG_DISABLED

  beforeEach(() => {
    configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-notice-')))
    folder = path.join(configDir, 'secret-folder-name')
    fs.mkdirSync(folder)
    initI18n('ja')
  })
  afterEach(() => {
    if (excluded === undefined) delete process.env.AI_SUPPORT_WORKLOG_DISABLED
    else process.env.AI_SUPPORT_WORKLOG_DISABLED = excluded
    jest.restoreAllMocks()
    fs.rmSync(configDir, { recursive: true, force: true })
    initI18n('en')
  })

  const configure = (settings: object = {}) => writeWorklogJson(userConfigPath(configDir), {
    version: 1, rules: [], hookSource: { claude_code: 'example-plugin', codex: 'example-plugin' }, ...settings,
  })
  const enableLink = () => saveWorklogLink(configDir, { webUrl: 'https://app.example.test', operatorTenantCode: 'operator' })
  const envelope = (event: string, extra: object = {}) => ({
    session_id: sessionId, cwd: folder, hook_event_name: event,
    transcript_path: path.join(configDir, 'projects', '-secret-folder-name', `${sessionId}.jsonl`), ...extra,
  })
  // Separate events of one conversation are further apart than duplicate hooks.
  const forget = () => {
    if (!fs.existsSync(sessionsDir(configDir))) return
    for (const name of fs.readdirSync(sessionsDir(configDir))) {
      if (name.endsWith('.notice')) fs.utimesSync(path.join(sessionsDir(configDir), name), 1, 1)
    }
  }
  const run = async (input: object, source = 'example-plugin') => {
    const outcome = await runWorklogHook(source, input, configDir)
    return outcome && worklogHookNotice(outcome, configDir)
  }
  const start = (source = 'startup', extra: object = {}) => run(envelope('SessionStart', { source, ...extra }))
  const prompt = (extra: object = {}) => run(envelope('UserPromptSubmit', { prompt: 'SECRET PROMPT', ...extra }))
  const stop = (extra: object = {}) => run(envelope('Stop', { last_assistant_message: 'SECRET REPLY', ...extra }))
  const spooled = () => fs.existsSync(spoolIncomingDir(configDir))
    ? fs.readdirSync(spoolIncomingDir(configDir)).filter(name => !name.startsWith('transcript-gap-')) : []

  describe('at session start', () => {
    it('shows the destination of the matching rule', async () => {
      configure({ rules: [rule(folder)] })
      expect(await start()).toBe('AI作業履歴: customer / APP_01 に記録します')
    })

    it.each(['clear', 'resume'])('is also shown for %s', async (source) => {
      configure({ rules: [rule(folder)] })
      await start()
      await prompt()
      forget()
      expect(await start(source)).toBe('AI作業履歴: customer / APP_01 に記録します')
    })

    it.each(['compact', 'fork', undefined])('is not shown for %s', async (source) => {
      configure({ rules: [rule(folder)] })
      expect(await start(source as string, { source })).toBeUndefined()
    })

    it('shows the default with the command that changes it', async () => {
      configure({ default: fallback })
      const notice = await start()
      expect(notice).toContain('AI作業履歴: 未登録のフォルダーのため、既定の example / EXAMPLE に記録します')
      expect(notice).toContain(`ai-support-agent worklog target --session ${sessionId} --tenant`)
    })

    it('shows that nothing is recorded', async () => {
      configure({ rules: [rule(folder, { record: false })] })
      expect(await start()).toBe('AI作業履歴: このフォルダーは記録しません')
      setSessionTarget(sessionId, { record: false }, { configDir })
      forget()
      expect(await start()).toBe('AI作業履歴: この会話は記録しません')
    })

    it('shows that a folder outside the registered ones is not recorded', async () => {
      configure({ unmatched: 'skip', rules: [rule('/registered')] })
      expect(await start()).toBe('AI作業履歴: 登録したフォルダーの外のため、記録しません')
      await prompt()
      await stop()
      expect(spooled()).toEqual([])
      expect(countUnrecorded(configDir)).toBe(2)
      initI18n('en')
      forget()
      expect(await start()).toBe('AI work log: not recorded because this folder is outside the registered folders')
    })

    it('holds a registered repository whose remote cannot be read, but keeps nothing of a plain folder', async () => {
      const gitRemote = 'https://git.example.com/example/app.git'
      configure({ unmatched: 'skip', rules: [{ match: { gitRemote }, visibility: 'internal' }] })
      const { execFileSync } = jest.requireActual<typeof import('child_process')>('child_process')
      execFileSync('git', ['init', '-q', folder])
      const plain = path.join(configDir, 'plain')
      fs.mkdirSync(plain)
      const previousPath = process.env.PATH
      fs.writeFileSync(path.join(configDir, 'git'), '#!/bin/sh\nexit 128\n', { mode: 0o755 })
      process.env.PATH = `${configDir}${path.delimiter}${previousPath}`
      try {
        await prompt({ cwd: plain })
        expect(spooled()).toEqual([])
        await prompt()
      } finally {
        process.env.PATH = previousPath
      }
      expect(JSON.parse(fs.readFileSync(path.join(spoolIncomingDir(configDir), spooled()[0]), 'utf8')))
        .toMatchObject({ pendingReason: 'resumed_elsewhere', routingContext: { cwd: folder, gitRemoteUnknown: true } })
    })

    it('shows unclassified recording and a tenant without a project', async () => {
      configure({ unmatched: 'internal' })
      expect(await start()).toBe('AI作業履歴: 未分類で記録します')
      configure({ rules: [rule(folder, { visibility: 'internal', subjectTenantCode: 'customer' })] })
      forget()
      expect(await start()).toBe('AI作業履歴: customer に記録します')
    })

    it('shows why a record would be held and how to resolve it', async () => {
      configure()
      expect(await start()).toMatch(/保留中（未登録のフォルダー）。worklog\.json に登録してください.*worklog target --session/s)
      forget()
      expect(await start('resume')).toContain('保留中（別の端末から再開した会話）。宛先の指定: ai-support-agent worklog target --session ' + sessionId)
      configure({ unmatched: 'broken' })
      forget()
      expect(await start('resume', { session_id: 'another-session' })).toContain('別の端末から再開した会話')
      expect(await start('startup', { session_id: 'new-session' })).toContain('worklog.json の設定に誤りがあります')
      fs.writeFileSync(sessionTargetsPath(configDir), '{')
      expect(await start('startup', { session_id: 'third-session' })).toContain('session-targets.json')
    })

    it('shows unusable repository settings', async () => {
      configure({ default: fallback })
      const git = jest.requireActual<typeof import('child_process')>('child_process')
      git.execFileSync('git', ['init', '-q', folder])
      writeWorklogJson(repoConfigPath(folder), { version: 1, rules: [{ visibility: 'internal' }] })
      expect(await start()).toContain('未確認のリポジトリ設定')
      writeWorklogJson(repoConfigPath(folder), { version: 2 })
      forget()
      expect(await start()).toContain('リポジトリの設定に誤りがあります')
    })

    it('shows one notice when two hooks report the same start', async () => {
      configure({ rules: [rule(folder)], hookSource: { claude_code: 'example-plugin', codex: 'other-plugin' } })
      const input = envelope('SessionStart', { source: 'startup', transcript_path: path.join(configDir, 'unknown.jsonl') })
      const notices = await Promise.all([run(input), run(input), run(input, 'other-plugin')])
      expect(notices.filter(Boolean)).toHaveLength(1)
    })

    it('leaves a session of the other tool to its own plugin', async () => {
      configure({ rules: [rule(folder)], hookSource: { claude_code: 'example-plugin', codex: 'other-plugin' } })
      const claude = envelope('SessionStart', { source: 'startup' })
      expect(await run(claude, 'other-plugin')).toBeUndefined()
      expect(await run(claude)).toContain('customer / APP_01')
      const codex = envelope('SessionStart', { source: 'startup', session_id: 'codex-session', transcript_path: path.join(configDir, 'rollout-codex-session.jsonl') })
      expect(await run(codex)).toBeUndefined()
      expect(await run(codex, 'other-plugin')).toContain('customer / APP_01')
    })

    it('is silent without a usable directory and records no hook error', async () => {
      configure({ rules: [rule(folder)] })
      expect(await start('startup', { cwd: 'relative' })).toBeUndefined()
      expect(fs.existsSync(hookErrorsPath(configDir))).toBe(false)
    })

    it('is available in English', async () => {
      initI18n('en')
      configure({ rules: [rule(folder)] })
      expect(await start()).toBe('AI work log: recording to customer / APP_01')
    })
  })

  describe('after a reply', () => {
    it('shows the next Codex turn immediately but suppresses duplicate Stop hooks for that turn', async () => {
      configure({ showLink: true })
      enableLink()
      setSessionTarget(sessionId, fallback, { configDir })
      await prompt({ turn_id: 'turn-1' })
      expect(await stop({ turn_id: 'turn-1' })).toContain('AI作業履歴を開く')
      await prompt({ turn_id: 'turn-2' })
      fs.writeFileSync(path.join(folder, 'report.pdf'), '%PDF-1.7\n')
      const reply = { turn_id: 'turn-2', last_assistant_message: '[PDF](report.pdf)' }
      expect(await stop(reply)).toContain('worklog artifact attach')
      expect(await stop(reply)).toBeUndefined()
    })

    it('delivers a PDF command once if a concurrent Stop already displayed the link', () => {
      configure({ showLink: true })
      enableLink()
      const outcome = {
        event: 'Stop', tool: 'codex', sessionId, turnId: 'turn-1',
        decision: { status: 'resolved', source: 'session', destination: fallback },
      } as const
      expect(worklogHookNotice(outcome, configDir)).toContain('AI作業履歴を開く')
      const withPdf = { ...outcome, pdfSuggestions: [{ file: 'report.pdf', id: sessionId }] }
      const message = worklogHookNotice(withPdf, configDir)
      expect(message).toContain('worklog artifact attach')
      expect(message).not.toContain('AI作業履歴を開く')
      expect(worklogHookNotice(withPdf, configDir)).toBeUndefined()
    })

    it('keeps all PDF commands within the plugin output limit for long names', () => {
      configure({ showLink: true })
      enableLink()
      const message = worklogHookNotice({
        event: 'Stop', tool: 'codex', sessionId,
        decision: { status: 'resolved', source: 'session', destination: {
          visibility: 'internal', subjectTenantCode: 'a'.repeat(64), subjectProjectCode: 'b'.repeat(128),
        } },
        pdfSuggestions: [1, 2, 3].map(index => ({
          file: `reports/${'報'.repeat(200)}${index}.pdf`, id: `11111111-2222-4333-8444-55555555555${index}`,
        })),
      }, configDir)
      expect(message?.match(/worklog artifact attach/g)).toHaveLength(3)
      expect(Buffer.byteLength(JSON.stringify({ systemMessage: message }) + '\n')).toBeLessThanOrEqual(2048)
    })

    it('shows the link of the conversation', async () => {
      configure({ showLink: true, rules: [rule(folder)] })
      enableLink()
      await start()
      expect(await prompt()).toBeUndefined()
      expect(await stop()).toBe(`[AI作業履歴を開く](https://app.example.test/operator/work-logs/open#tool=claude_code&session=${sessionId}&visibility=internal&tenant=customer&project=APP_01)`)
      expect(spooled()).toHaveLength(2)
    })

    it('uses the subject tenant for tenant visibility and omits missing codes', async () => {
      configure({ showLink: true, rules: [rule(folder, { visibility: 'tenant', subjectTenantCode: 'customer' })] })
      enableLink()
      await start()
      await prompt()
      expect(await stop()).toBe(`[AI作業履歴を開く](https://app.example.test/customer/work-logs/open#tool=claude_code&session=${sessionId}&visibility=tenant&tenant=customer)`)
      setSessionTarget('codex-session', { visibility: 'internal' }, { configDir })
      expect(await stop({ session_id: 'codex-session', turn_id: 'turn-1' }))
        .toBe('[AI作業履歴を開く](https://app.example.test/operator/work-logs/open#tool=codex&session=codex-session&visibility=internal)')
    })

    it('shows the reason of a held record', async () => {
      configure({ showLink: true })
      enableLink()
      expect(await stop()).toBe(`AI作業履歴: 保留中（別の端末から再開した会話）。宛先の指定: ai-support-agent worklog target --session ${sessionId} --visibility internal（案件なら --tenant・--project を付けてください）`)
      await start('startup', { session_id: 'fresh' })
      await prompt({ session_id: 'fresh', transcript_path: envelope('x').transcript_path })
      expect(await stop({ session_id: 'fresh' })).toBe('AI作業履歴: 保留中（未登録のフォルダー）。worklog.json に登録してください')
    })

    it.each([undefined, false, 'true', 1])('is off when showLink is %j', async (showLink) => {
      configure({ showLink, unmatched: 'internal' })
      enableLink()
      expect(await stop()).toBeUndefined()
      expect(spooled()).toHaveLength(1)
    })

    it('shows nothing without a valid link.json or when nothing was recorded', async () => {
      configure({ showLink: true, rules: [rule(folder)] })
      expect(await stop()).toBeUndefined()
      fs.writeFileSync(path.join(worklogDir(configDir), 'link.json'), '{')
      forget()
      expect(await stop()).toBeUndefined()
      enableLink()
      configure({ showLink: true, rules: [rule(folder, { record: false })] })
      forget()
      expect(await stop()).toBeUndefined()
      process.env.AI_SUPPORT_WORKLOG_DISABLED = '1'
      expect(await stop()).toBeUndefined()
      expect(await start()).toBeUndefined()
    })

    it('shows nothing when the record could not be written', async () => {
      configure({ showLink: true, unmatched: 'internal' })
      enableLink()
      fs.mkdirSync(path.dirname(spoolIncomingDir(configDir)), { recursive: true })
      fs.writeFileSync(spoolIncomingDir(configDir), '')
      expect(await stop()).toBeUndefined()
      expect(fs.readFileSync(hookErrorsPath(configDir), 'utf8')).toContain('hook_failed')
    })

    it('keeps the record when the notice cannot be claimed', async () => {
      configure({ showLink: true, rules: [rule(folder)] })
      enableLink()
      const outcome = await runWorklogHook('example-plugin', envelope('Stop', { last_assistant_message: 'x' }), configDir)
      fs.rmSync(sessionsDir(configDir), { recursive: true })
      fs.writeFileSync(sessionsDir(configDir), '')
      expect(outcome && worklogHookNotice(outcome, configDir)).toBeUndefined()
      expect(spooled()).toHaveLength(1)
      expect(fs.existsSync(hookErrorsPath(configDir))).toBe(false)
    })
  })

  describe('folders that are not recorded', () => {
    const everything = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
      const file = path.join(dir, entry.name)
      return `${entry.name}\n${entry.isDirectory() ? everything(file) : fs.readFileSync(file, 'utf8')}`
    }).join('\n')

    it('leaves no text and no folder name on the device, and counts the records', async () => {
      configure({ rules: [rule(folder, { record: false })], default: fallback })
      await start()
      await prompt()
      await stop()
      await prompt({ session_id: 'resumed-session' })
      const stored = everything(worklogDir(configDir))
      expect(stored).not.toContain('SECRET')
      expect(stored).not.toContain('secret-folder-name')
      expect(spooled()).toEqual([])
      expect(countUnrecorded(configDir)).toBe(3)
      expect(fs.readdirSync(spoolIncomingDir(configDir)).filter(name => name.startsWith('transcript-gap-'))).toHaveLength(2)
    })

    it('sends neither the record nor the transcript when the decision fails', async () => {
      configure({ rules: [rule(folder, { record: false })], default: fallback })
      await start()
      jest.spyOn(destination, 'resolveDestination').mockImplementation(() => { throw new Error('unreadable') })
      expect(await prompt()).toBeUndefined()
      expect(spooled()).toEqual([])
      expect(hasTranscriptEvidenceGap('claude_code', sessionId, configDir)).toBe(true)
      expect(everything(worklogDir(configDir))).not.toContain('SECRET')
    })

    it('records again after leaving the folder, without the path of the transcript', async () => {
      const other = path.join(configDir, 'other')
      fs.mkdirSync(other)
      configure({ rules: [rule(folder, { record: false })], default: fallback })
      await start()
      await prompt()
      await stop()
      await prompt({ cwd: other })
      expect(spooled()).toHaveLength(1)
      expect(JSON.parse(fs.readFileSync(path.join(spoolIncomingDir(configDir), spooled()[0]), 'utf8'))).toMatchObject({ destination: fallback })
      expect(everything(worklogDir(configDir))).not.toContain('secret-folder-name')
    })
  })

  describe('link.json', () => {
    it('is replaced or removed, and refuses unusable values', () => {
      enableLink()
      expect(readWorklogLink(configDir)).toEqual({ webUrl: 'https://app.example.test', operatorTenantCode: 'operator' })
      expect(fs.statSync(path.join(worklogDir(configDir), 'link.json')).mode & 0o777).toBe(0o600)
      saveWorklogLink(configDir, undefined)
      expect(readWorklogLink(configDir)).toBeUndefined()
      writeWorklogJson(path.join(worklogDir(configDir), 'link.json'), { webUrl: 'http://app.example.test', operatorTenantCode: 'operator' })
      expect(readWorklogLink(configDir)).toBeUndefined()
    })

    it('does not throw when it cannot be written', () => {
      fs.mkdirSync(path.join(worklogDir(configDir), 'link.json', 'x'), { recursive: true })
      expect(() => enableLink()).not.toThrow()
      expect(() => saveWorklogLink(configDir, undefined)).not.toThrow()
    })
  })
})
