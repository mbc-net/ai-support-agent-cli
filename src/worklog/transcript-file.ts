import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { isValidSessionId } from './session-targets'
import { isPlainObject } from './worklog-files'

type TranscriptTool = 'claude_code' | 'codex'

export interface ParsedWorklogTranscript {
  bytes: Buffer
  promptCount: number
}

const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024
const MAX_TAIL_BYTES = 1024 * 1024
const MAX_LINE_BYTES = 8 * 1024 * 1024
const CODEX_ROLLOUT_PREFIX = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-$/

function matchesFilename(tool: TranscriptTool, sessionId: string, filename: string): boolean {
  const suffix = `${sessionId}.jsonl`
  if (tool === 'claude_code') return filename === suffix
  return filename.endsWith(suffix) && CODEX_ROLLOUT_PREFIX.test(filename.slice(0, -suffix.length))
}

function isWithin(root: string, filename: string): boolean {
  const relative = path.relative(root, filename)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function transcriptRoot(tool: TranscriptTool): string {
  return tool === 'claude_code'
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
    : path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
}

function sameSnapshot(before: fs.Stats, after: fs.Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs
}

/** The canonical path of a transcript, or undefined when it is outside the root or reached through a link. */
function canonicalTranscript(configuredRoot: string, filename: string): string | undefined {
  // The configured home can use a system alias such as macOS /var. Paths
  // inside projects/ or sessions/ themselves must still be canonical.
  const root = path.join(fs.realpathSync(path.dirname(configuredRoot)), path.basename(configuredRoot))
  if (isWithin(configuredRoot, filename)) filename = path.join(root, path.relative(configuredRoot, filename))
  if (!isWithin(root, filename) || fs.realpathSync(root) !== root || fs.realpathSync(filename) !== filename) return undefined
  return filename
}

function readTranscript(configuredRoot: string, input: string, tailBytes?: number): Buffer | undefined {
  const filename = canonicalTranscript(configuredRoot, input)
  if (filename === undefined) return undefined
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const before = fs.fstatSync(fd)
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > MAX_TRANSCRIPT_BYTES) return undefined
    if (fs.realpathSync(filename) !== filename || !sameSnapshot(before, fs.lstatSync(filename))) return undefined

    const start = tailBytes === undefined ? 0 : Math.max(0, before.size - tailBytes)
    const bytes = Buffer.allocUnsafe(before.size - start)
    let offset = 0
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, start + offset)
      if (!count) return undefined
      offset += count
    }
    if (!sameSnapshot(before, fs.fstatSync(fd)) || fs.realpathSync(filename) !== filename ||
        !sameSnapshot(before, fs.lstatSync(filename))) return undefined
    if (!start) return bytes
    // The first line may be partial. Remove it rather than guessing a JSON boundary.
    const newline = bytes.indexOf(0x0a)
    return newline < 0 ? undefined : bytes.subarray(newline + 1)
  } finally {
    fs.closeSync(fd)
  }
}

function countClaudePrompt(value: Record<string, unknown>): number | undefined {
  if (value.type !== 'user') return 0
  const { message } = value
  if (!isPlainObject(message) || message.role !== 'user') return undefined
  if (value.isMeta === true) return 0
  if (typeof message.content === 'string') return Number(message.content.length > 0)
  if (!Array.isArray(message.content) || !message.content.length) return undefined
  const types = message.content.map(block => isPlainObject(block) ? block.type : undefined)
  if (types.every(type => type === 'tool_result')) return 0
  if (types.every(type => type === 'text' || type === 'image' || type === 'document')) return 1
  return undefined
}

function countCodexPrompt(value: Record<string, unknown>, sessionId: string, first: boolean): number | undefined {
  const payload = isPlainObject(value.payload) ? value.payload : undefined
  if (first || value.type === 'session_meta') {
    if (value.type !== 'session_meta' || !payload || payload.id !== sessionId || payload.session_id !== sessionId) return undefined
    if (isPlainObject(payload.source) && 'subagent' in payload.source) return undefined
    return 0
  }
  if (!payload) return undefined
  switch (value.type) {
    case 'event_msg':
      if (typeof payload.type !== 'string') return undefined
      return payload.type === 'user_message' ? Number(typeof payload.message === 'string') || undefined : 0
    case 'response_item':
    case 'turn_context':
    case 'compacted':
      return 0
    default:
      return undefined
  }
}

function countPrompts(bytes: Buffer, tool: TranscriptTool, sessionId: string): number | undefined {
  const decoder = new TextDecoder('utf8', { fatal: true })
  let count = 0
  let start = 0
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start)
    const end = newline === -1 ? bytes.length : newline
    if (end - start > MAX_LINE_BYTES) return undefined
    const text = decoder.decode(bytes.subarray(start, end))
    if (text.trim() === '') {
      if (tool === 'codex' && start === 0) return undefined
    } else {
      const value: unknown = JSON.parse(text)
      if (!isPlainObject(value) || typeof value.type !== 'string') return undefined
      if (tool === 'claude_code' && ((value.sessionId !== undefined && value.sessionId !== sessionId) ||
          value.isSidechain === true || (value.type === 'user' && value.sessionId !== sessionId))) return undefined
      const prompts = tool === 'claude_code'
        ? countClaudePrompt(value)
        : countCodexPrompt(value, sessionId, start === 0)
      if (prompts === undefined) return undefined
      count += prompts
    }
    start = end + 1
  }
  return count > 0 ? count : undefined
}

function transcriptFilename(tool: TranscriptTool, sessionId: string, input: string): string | undefined {
  if (!isValidSessionId(sessionId) || !path.isAbsolute(input) || input.includes('\0')) return undefined
  const filename = path.resolve(input)
  if (!matchesFilename(tool, sessionId, path.basename(filename)) || filename.split(path.sep).includes('subagents')) return undefined
  return filename
}

/** The transcript path of a Claude Code session, or undefined when the hook reported something else. */
export function claudeTranscriptPath(sessionId: string, input: string): string | undefined {
  return transcriptFilename('claude_code', sessionId, input)
}

/** Open a transcript of Claude Code, also of a subagent, that may still be growing. The caller closes it. */
export function openClaudeTranscript(input: string): number | undefined {
  let filename: string | undefined
  try {
    filename = canonicalTranscript(transcriptRoot('claude_code'), input)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (filename === undefined) return undefined
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  const stat = fs.fstatSync(fd)
  if (stat.isFile() && stat.nlink === 1) return fd
  fs.closeSync(fd)
  return undefined
}

/** Reads a bounded, consistent local transcript for a single main session. */
export function parseWorklogTranscript(
  tool: TranscriptTool, sessionId: string, transcriptPath: string,
): ParsedWorklogTranscript | undefined {
  const filename = transcriptFilename(tool, sessionId, transcriptPath)
  if (!filename) return undefined
  try {
    const bytes = readTranscript(transcriptRoot(tool), filename)
    if (!bytes) return undefined
    const promptCount = countPrompts(bytes, tool, sessionId)
    return promptCount === undefined ? undefined : { bytes, promptCount }
  } catch {
    return undefined
  }
}

function codexFinalReply(rows: Record<string, unknown>[], sessionId: string, turnId: string): string | undefined {
  let activeTurn: string | undefined
  let sawPrompt = false
  let reply: string | undefined
  for (const row of rows) {
    if (!isPlainObject(row.payload)) return undefined
    const { payload } = row
    if (row.type === 'session_meta' && (payload.id !== sessionId ||
        (payload.session_id !== undefined && payload.session_id !== sessionId) ||
        (isPlainObject(payload.source) && 'subagent' in payload.source))) return undefined
    if (row.type !== 'event_msg') continue
    if (payload.type === 'task_started' || payload.type === 'turn_started') {
      activeTurn = isValidSessionId(payload.turn_id) ? payload.turn_id : undefined
      sawPrompt = false
      reply = undefined
    } else if (payload.type === 'user_message') {
      sawPrompt = activeTurn === turnId && typeof payload.message === 'string' &&
        (payload.turn_id === undefined || payload.turn_id === turnId)
      reply = undefined
    } else if (payload.type === 'turn_aborted' || payload.type === 'task_aborted') {
      activeTurn = undefined
      sawPrompt = false
      reply = undefined
    } else if (payload.type === 'task_complete' || payload.type === 'turn_complete') {
      reply = sawPrompt && activeTurn === turnId && payload.turn_id === turnId &&
        typeof payload.last_agent_message === 'string' && payload.last_agent_message.length > 0
        ? payload.last_agent_message : undefined
    }
  }
  return reply
}

/** Recover explicitly attributable final text using at most the last 1 MiB of the transcript. */
export function readCodexFinalReply(
  sessionId: string, transcriptPath: string, turnId: string | undefined,
): string | undefined {
  const filename = transcriptFilename('codex', sessionId, transcriptPath)
  if (!filename || !isValidSessionId(turnId)) return undefined
  try {
    const bytes = readTranscript(transcriptRoot('codex'), filename, MAX_TAIL_BYTES)
    if (!bytes) return undefined
    const rows: Record<string, unknown>[] = []
    for (const line of new TextDecoder('utf8', { fatal: true }).decode(bytes).split('\n')) {
      if (!line.trim()) continue
      const row: unknown = JSON.parse(line)
      if (!isPlainObject(row) || typeof row.type !== 'string') return undefined
      rows.push(row)
    }
    return codexFinalReply(rows, sessionId, turnId)
  } catch {
    return undefined
  }
}
