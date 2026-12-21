import * as path from 'path'

import { isValidSessionId } from './session-targets'
import { isPlainObject } from './worklog-files'

// The worklog API limits session IDs to 128 characters.
export function isWorklogSessionId(value: unknown): value is string {
  return isValidSessionId(value) && value.length <= 128
}

interface HookEnvelope {
  tool: 'claude_code' | 'codex'
  sessionId: string
  cwd: string
  turnId?: string
  transcriptPath?: string
  /** Claude Code writes the same ID to the transcript lines that a prompt led to. */
  promptId?: string
}

export type WorklogHookInput = HookEnvelope & (
  | { kind: 'prompt'; text: string }
  | { kind: 'final'; text?: string }
)

export function parseWorklogHookInput(value: unknown): WorklogHookInput | undefined {
  if (!isPlainObject(value)) return undefined
  const { session_id: sessionId, turn_id: turnId, cwd, transcript_path: transcriptPath } = value
  if (!isWorklogSessionId(sessionId)) return undefined
  if (typeof cwd !== 'string' || cwd.includes('\0') || !path.isAbsolute(cwd)) return undefined
  if (turnId !== undefined && !isValidSessionId(turnId)) return undefined

  const envelope: HookEnvelope = { tool: turnId === undefined ? 'claude_code' : 'codex', sessionId, cwd }
  if (turnId !== undefined) envelope.turnId = turnId
  if (typeof transcriptPath === 'string') envelope.transcriptPath = transcriptPath

  if (isValidSessionId(value.prompt_id)) envelope.promptId = value.prompt_id

  if (value.hook_event_name === 'UserPromptSubmit' && typeof value.prompt === 'string') {
    return { ...envelope, kind: 'prompt', text: value.prompt }
  }
  if (value.hook_event_name === 'Stop') {
    const text = value.last_assistant_message
    return typeof text === 'string' ? { ...envelope, kind: 'final', text } : { ...envelope, kind: 'final' }
  }
  return undefined
}
