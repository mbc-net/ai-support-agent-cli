import { parseWorklogHookInput } from '../../src/worklog/hook-input'

describe('worklog hook input', () => {
  const envelope = { session_id: 'test-session', cwd: '/tmp/project' }

  it('recognizes a Claude Code prompt', () => {
    expect(parseWorklogHookInput({ ...envelope, hook_event_name: 'UserPromptSubmit', prompt: 'Hello' }))
      .toEqual({ tool: 'claude_code', sessionId: 'test-session', cwd: '/tmp/project', kind: 'prompt', text: 'Hello' })
  })

  it('recognizes a Codex final response and preserves the turn ID', () => {
    expect(parseWorklogHookInput({
      ...envelope, hook_event_name: 'Stop', turn_id: 'test-turn',
      last_assistant_message: 'Finished', transcript_path: '/tmp/transcript.jsonl',
    })).toEqual({
      tool: 'codex', sessionId: 'test-session', cwd: '/tmp/project', kind: 'final',
      text: 'Finished', turnId: 'test-turn', transcriptPath: '/tmp/transcript.jsonl',
    })
  })

  it('preserves a final event that still needs its text resolved', () => {
    expect(parseWorklogHookInput({ ...envelope, hook_event_name: 'Stop' }))
      .toEqual({ tool: 'claude_code', sessionId: 'test-session', cwd: '/tmp/project', kind: 'final' })
  })

  it('limits worklog session IDs to the API limit', () => {
    const input = { ...envelope, hook_event_name: 'Stop' }
    expect(parseWorklogHookInput({ ...input, session_id: 'a'.repeat(128) })).toBeDefined()
    expect(parseWorklogHookInput({ ...input, session_id: 'a'.repeat(129) })).toBeUndefined()
  })

  it('rejects unsupported and malformed events', () => {
    expect(parseWorklogHookInput({ ...envelope, hook_event_name: 'PreToolUse' })).toBeUndefined()
    expect(parseWorklogHookInput({ ...envelope, hook_event_name: 'UserPromptSubmit' })).toBeUndefined()
    expect(parseWorklogHookInput({ ...envelope, cwd: 'relative', hook_event_name: 'Stop' })).toBeUndefined()
    expect(parseWorklogHookInput({ ...envelope, turn_id: {}, hook_event_name: 'Stop' })).toBeUndefined()
  })
})
