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
    writeWorklogJson(userConfigPath(configDir), { version: 1, rules: [], hookSource: { claude_code: 'mbc' } })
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
})
