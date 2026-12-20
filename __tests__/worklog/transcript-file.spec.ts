import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { parseWorklogTranscript, readCodexFinalReply } from '../../src/worklog/transcript-file'

const sessionId = '01aa45eb-2afd-7b12-9000-69f8ce015abc'
const codexFilename = `rollout-2026-12-20T15-00-01-${sessionId}.jsonl`

describe('worklog transcript parser', () => {
  let directory: string
  let claudeRoot: string
  let codexRoot: string
  let savedEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    savedEnv = process.env
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-transcript-')))
    process.env = { ...savedEnv, CLAUDE_CONFIG_DIR: path.join(directory, 'claude'), CODEX_HOME: path.join(directory, 'codex') }
    claudeRoot = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects')
    codexRoot = path.join(process.env.CODEX_HOME!, 'sessions')
    fs.mkdirSync(claudeRoot, { recursive: true })
    fs.mkdirSync(codexRoot, { recursive: true })
  })

  afterEach(() => {
    process.env = savedEnv
    fs.rmSync(directory, { force: true, recursive: true })
  })

  function write(file: string, records: unknown[]): string {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, records.map(row => JSON.stringify(row)).join('\n'))
    return file
  }

  function claudePrompt(content: unknown = 'Hello') {
    return { type: 'user', sessionId, message: { role: 'user', content } }
  }

  function codexMeta(overrides?: Record<string, unknown>) {
    return { type: 'session_meta', payload: { id: sessionId, session_id: sessionId, ...overrides } }
  }

  it('counts genuine Claude user turns and skips tool results and metadata', () => {
    const file = write(path.join(claudeRoot, 'project', `${sessionId}.jsonl`), [
      claudePrompt(),
      claudePrompt([{ type: 'tool_result', content: 'tool output' }]),
      { ...claudePrompt(), isMeta: true },
      claudePrompt([{ type: 'text', text: 'next' }, { type: 'image', source: {} }]),
    ])
    expect(parseWorklogTranscript('claude_code', sessionId, file)).toEqual({ bytes: fs.readFileSync(file), promptCount: 2 })
  })

  it('counts Codex user-message events without counting mirrored model input', () => {
    const file = write(path.join(codexRoot, '2026', '12', '20', codexFilename), [
      codexMeta(), { type: 'response_item', payload: { type: 'message', role: 'user' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Hello' } },
    ])
    expect(parseWorklogTranscript('codex', sessionId, file)?.promptCount).toBe(1)
  })

  it('rejects Codex transcripts the server cannot associate with the session', () => {
    const file = path.join(codexRoot, codexFilename)
    const prompt = { type: 'event_msg', payload: { type: 'user_message', message: 'Hello' } }
    for (const invalid of [
      [codexMeta({ session_id: undefined }), prompt],
      [codexMeta({ source: { subagent: 'review' } }), prompt],
      [codexMeta(), prompt, codexMeta({ id: 'other', session_id: 'other' })],
    ]) {
      expect(parseWorklogTranscript('codex', sessionId, write(file, invalid))).toBeUndefined()
    }
  })

  it('rejects different sessions, subagents, and ambiguous Claude user rows', () => {
    const file = path.join(claudeRoot, `${sessionId}.jsonl`)
    expect(parseWorklogTranscript('claude_code', sessionId, write(file, [{ ...claudePrompt(), sessionId: 'other' }]))).toBeUndefined()
    expect(parseWorklogTranscript('claude_code', sessionId, write(file, [claudePrompt([{ type: 'unknown' }])]))).toBeUndefined()
    expect(parseWorklogTranscript('claude_code', sessionId,
      write(path.join(claudeRoot, 'subagents', `${sessionId}.jsonl`), [claudePrompt()]),
    )).toBeUndefined()
  })

  it('rejects leaf and ancestor symlinks, outside files, and filename suffix lookalikes', () => {
    const outside = write(path.join(directory, 'outside', `${sessionId}.jsonl`), [claudePrompt()])
    const alternate = write(path.join(claudeRoot, `lookalike-${sessionId}.jsonl`), [claudePrompt()])
    const leaf = path.join(claudeRoot, `${sessionId}.jsonl`)
    const symlink = path.join(claudeRoot, 'linked')
    fs.symlinkSync(outside, leaf)
    fs.symlinkSync(path.dirname(outside), symlink)
    for (const file of [outside, alternate, leaf, path.join(symlink, path.basename(outside))]) {
      expect(parseWorklogTranscript('claude_code', sessionId, file)).toBeUndefined()
    }
  })

  it('rejects a transcript over the 50 MiB limit before reading it', () => {
    const file = write(path.join(claudeRoot, `${sessionId}.jsonl`), [claudePrompt()])
    fs.truncateSync(file, 50 * 1024 * 1024 + 1)
    expect(parseWorklogTranscript('claude_code', sessionId, file)).toBeUndefined()
  })
  it('recovers only a completed matching Codex turn with its own user prompt', () => {
    const file = path.join(codexRoot, codexFilename)
    const event = (payload: Record<string, unknown>) => ({ type: 'event_msg', payload })
    const started = event({ type: 'task_started', turn_id: 'turn' })
    const prompted = event({ type: 'user_message', message: 'Question' })
    const complete = event({ type: 'task_complete', turn_id: 'turn', last_agent_message: 'Final' })
    const rows = [codexMeta(), started, prompted, complete]
    expect(readCodexFinalReply(sessionId, write(file, rows), 'turn')).toBe('Final')
    expect(readCodexFinalReply(sessionId, file, 'other')).toBeUndefined()
    expect(readCodexFinalReply(sessionId, write(file, rows.slice(2)), 'turn')).toBeUndefined()
    expect(readCodexFinalReply(sessionId, write(file, [
      ...rows, event({ type: 'task_started', turn_id: 'other' }), prompted,
    ]), 'turn')).toBeUndefined()
  })

  it('does not use an answer when its matching start and prompt are outside the 1 MiB tail', () => {
    const file = write(path.join(codexRoot, codexFilename), [
      codexMeta(),
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Prompt' } },
      { type: 'response_item', payload: { filler: 'a'.repeat(1024 * 1024) } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn', last_agent_message: 'Final' } },
    ])
    expect(readCodexFinalReply(sessionId, file, 'turn')).toBeUndefined()
  })
})
