import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { runWorklogHook } from '../../src/worklog/hook-command'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { spoolIncomingDir, userConfigPath, writeWorklogJson } from '../../src/worklog/worklog-files'

describe('worklog hook recording', () => {
  let configDir: string
  const sessionId = 'worklog-hook-test'

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-hook-'))
  })

  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  function prompt() {
    return { session_id: sessionId, cwd: configDir, hook_event_name: 'UserPromptSubmit', prompt: 'Test prompt' }
  }

  function configure() {
    writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [], hookSource: { claude_code: 'mbc', codex: 'mbc' } })
  }

  function readEvent() {
    const [filename] = fs.readdirSync(spoolIncomingDir(configDir))
    return JSON.parse(fs.readFileSync(path.join(spoolIncomingDir(configDir), filename), 'utf8'))
  }

  it('ignores calls with no config or a different source', async () => {
    await runWorklogHook('mbc', prompt(), configDir)
    configure()
    await runWorklogHook('another-plugin', prompt(), configDir)
    expect(fs.existsSync(spoolIncomingDir(configDir))).toBe(false)
  })

  it('keeps an event pending when its session destination is unknown', async () => {
    configure()
    await runWorklogHook('mbc', prompt(), configDir)
    expect(readEvent()).toMatchObject({ sessionId, kind: 'prompt', state: 'working', pendingReason: 'resumed_elsewhere' })
  })

  it('uses the internal default for a confirmed fresh Claude session', async () => {
    configure()
    const projects = path.join(fs.realpathSync(configDir), 'projects')
    fs.mkdirSync(projects)
    const transcript = path.join(projects, `${sessionId}.jsonl`)
    fs.writeFileSync(transcript, JSON.stringify({
      type: 'user', sessionId, parentUuid: null, message: { content: 'Test prompt' },
    }) + '\n')
    const previous = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = configDir
    try {
      await runWorklogHook('mbc', { ...prompt(), transcript_path: transcript }, configDir)
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = previous
    }
    expect(readEvent()).toMatchObject({ destination: { visibility: 'internal' } })
  })

  it('records the explicit session destination and marks absent final text', async () => {
    configure()
    setSessionTarget(sessionId, { visibility: 'internal' }, { configDir })
    await runWorklogHook('mbc', { ...prompt(), hook_event_name: 'Stop' }, configDir)
    expect(readEvent()).toMatchObject({ kind: 'final', state: 'done', text: '', textMissing: true, destination: { visibility: 'internal' } })
  })

  it('uses the internal default after a fresh Codex session-start hook', async () => {
    configure()
    const transcriptPath = path.join(configDir, 'startup.jsonl')
    await runWorklogHook('mbc', {
      session_id: sessionId, cwd: configDir, hook_event_name: 'SessionStart', source: 'startup', transcript_path: transcriptPath,
    }, configDir)
    expect(fs.existsSync(spoolIncomingDir(configDir))).toBe(false)
    await runWorklogHook('mbc', { ...prompt(), turn_id: 'turn-1', transcript_path: transcriptPath }, configDir)
    expect(readEvent()).toMatchObject({ tool: 'codex', destination: { visibility: 'internal' } })
  })

  it.each(['resume', 'fork'])('keeps an unknown Codex %s pending even after a later startup hook', async (source) => {
    configure()
    const transcriptPath = path.join(configDir, 'startup.jsonl')
    const envelope = { session_id: sessionId, cwd: configDir, hook_event_name: 'SessionStart', transcript_path: transcriptPath }
    await runWorklogHook('mbc', { ...envelope, source }, configDir)
    await runWorklogHook('mbc', { ...envelope, source: 'startup' }, configDir)
    await runWorklogHook('mbc', { ...prompt(), turn_id: 'turn-1', transcript_path: transcriptPath }, configDir)
    expect(readEvent()).toMatchObject({ tool: 'codex', pendingReason: 'resumed_elsewhere' })
  })

  it('invalidates an unconsumed startup marker when Codex resumes the session', async () => {
    configure()
    const transcriptPath = path.join(configDir, 'startup.jsonl')
    const envelope = { session_id: sessionId, cwd: configDir, hook_event_name: 'SessionStart', transcript_path: transcriptPath }
    await runWorklogHook('mbc', { ...envelope, source: 'startup' }, configDir)
    await runWorklogHook('mbc', { ...envelope, source: 'resume' }, configDir)
    await runWorklogHook('mbc', { ...prompt(), turn_id: 'turn-1', transcript_path: transcriptPath }, configDir)
    expect(readEvent()).toMatchObject({ pendingReason: 'resumed_elsewhere' })
  })

  it('keeps the first observed prompt pending when its startup signal has expired', async () => {
    configure()
    const startedAt = Date.now()
    const transcriptPath = path.join(configDir, 'startup.jsonl')
    const clock = jest.spyOn(Date, 'now').mockReturnValue(startedAt)
    try {
      await runWorklogHook('mbc', {
        session_id: sessionId, cwd: configDir, hook_event_name: 'SessionStart', source: 'startup', transcript_path: transcriptPath,
      }, configDir)
      clock.mockReturnValue(startedAt + 30_001)
      await runWorklogHook('mbc', { ...prompt(), turn_id: 'turn-1', transcript_path: transcriptPath }, configDir)
      expect(readEvent()).toMatchObject({ pendingReason: 'resumed_elsewhere' })
    } finally {
      clock.mockRestore()
    }
  })

  it.each(['startup', 'prompt'])('keeps a Codex session pending when its %s lacks a transcript path', async (missingFrom) => {
    configure()
    const transcriptPath = path.join(configDir, 'startup.jsonl')
    await runWorklogHook('mbc', {
      session_id: sessionId, cwd: configDir, hook_event_name: 'SessionStart', source: 'startup',
      transcript_path: missingFrom === 'startup' ? undefined : transcriptPath,
    }, configDir)
    await runWorklogHook('mbc', {
      ...prompt(), turn_id: 'turn-1', transcript_path: missingFrom === 'prompt' ? undefined : transcriptPath,
    }, configDir)
    expect(readEvent()).toMatchObject({ pendingReason: 'resumed_elsewhere' })
  })

  it('holds a prompt with a different transcript from its startup signal', async () => {
    configure()
    await runWorklogHook('mbc', {
      session_id: sessionId, cwd: configDir, hook_event_name: 'SessionStart', source: 'startup',
      transcript_path: path.join(configDir, 'startup.jsonl'),
    }, configDir)
    await runWorklogHook('mbc', {
      ...prompt(), turn_id: 'turn-1', transcript_path: path.join(configDir, 'resumed.jsonl'),
    }, configDir)
    expect(readEvent()).toMatchObject({ pendingReason: 'resumed_elsewhere' })
  })
})
