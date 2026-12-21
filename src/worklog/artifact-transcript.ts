import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  ARTIFACT_TOOL_RULES, type ArtifactLink, findArtifactRule, MAX_EVENT_ARTIFACT_LINKS, mergeArtifactLinks, readArtifactLink,
} from './artifact-links'
import type { DestinationDecision } from './destination'
import type { WorklogHookInput } from './hook-input'
import { isValidSessionId } from './session-targets'
import { claudeTranscriptPath, openClaudeTranscript } from './transcript-file'
import { ensureWorklogDir, isPlainObject, readSmallJsonFile, WORKLOG_FILE_MODE, worklogDir, writeWorklogJson } from './worklog-files'

/*
 * Reads what a transcript gained since the previous reply. The hook runs with a
 * time limit of 5 seconds, so every read has a limit; the rest is read at the
 * next reply. Only the reading position and the calls that still have no result
 * are stored.
 */
const TIME_LIMIT_MS = 800
const MAX_READ_BYTES = 32 * 1024 * 1024
const MAX_LINE_BYTES = 2 * 1024 * 1024
const MAX_AGENT_FILES = 64
const MAX_AGENT_ENTRIES = 5000
const MAX_TRACKED_FILES = 1000
const MAX_OPEN_CALLS = 20
const MAX_STATE_BYTES = 1024 * 1024
const STALE_LOCK_MS = 10_000
const RETENTION_MS = 30 * 24 * 60 * 60_000
const AGENT_FILE = /^agent-[A-Za-z0-9_-]{1,128}\.jsonl$/
const NEWLINE = 0x0a

type Hook = Pick<WorklogHookInput, 'tool' | 'sessionId' | 'transcriptPath'>

interface FilePosition {
  offset: number
  inode: number
  /** The position is inside a line that is too long to read. */
  insideLine?: true
}

interface OpenCall {
  rule: string
  at: number
  title?: string
}

interface ArtifactState {
  v: 1
  /** Where the replies since `since` went. Nothing read under one destination is stored with another. */
  destination: string
  /** Lines with an earlier time are ignored: a fork copies old lines into its transcript after the first prompt. */
  since: number
  promptAt: number
  main?: FilePosition
  agents: Record<string, FilePosition>
  open: Record<string, OpenCall>
}

export interface CollectedArtifactLinks {
  links: ArtifactLink[]
  /** Store the new position. Call it after the event is stored: links may then repeat, but are not lost. */
  commit(): void
  /** Must always be called. */
  release(): void
}

function stateDirectory(configDir: string): string {
  return path.join(worklogDir(configDir), 'artifacts', 'state')
}

function statePath(configDir: string, sessionId: string): string {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid worklog session')
  return path.join(stateDirectory(configDir), `claude_code-${sessionId}.json`)
}

function droppedPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'artifact-links-dropped')
}

/** Links of replies with more than the limit. One byte for each, so that concurrent hooks need no lock. */
export function countDroppedArtifactLinks(configDir: string): number {
  const stat = fs.lstatSync(droppedPath(configDir), { throwIfNoEntry: false })
  return stat?.isFile() ? stat.size : 0
}

function addDropped(configDir: string, count: number): void {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(droppedPath(configDir), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, WORKLOG_FILE_MODE)
  try {
    fs.writeSync(fd, '.'.repeat(count))
  } finally {
    fs.closeSync(fd)
  }
}

/** `artifacts.markdown: "off"` in `worklog.json` turns everything about artifacts off. So does a value that is not known. */
export function artifactsEnabled(config: Record<string, unknown>): boolean {
  const { artifacts } = config
  if (artifacts === undefined) return true
  return isPlainObject(artifacts) && [undefined, 'auto', 'ask'].includes(artifacts.markdown as string | undefined)
}

function supports(hook: Hook): boolean {
  return ARTIFACT_TOOL_RULES.some(rule => rule.tool === hook.tool)
}

function destinationKey(decision: DestinationDecision): string {
  if (decision.status !== 'resolved') return decision.status
  const { visibility, subjectTenantCode, subjectProjectCode } = decision.destination
  return JSON.stringify([visibility, subjectTenantCode, subjectProjectCode])
}

function isPosition(value: unknown): value is FilePosition {
  return isPlainObject(value) && Number.isSafeInteger(value.offset) && (value.offset as number) >= 0 && typeof value.inode === 'number'
}

function readState(file: string): ArtifactState | undefined {
  const stored = readSmallJsonFile(file, MAX_STATE_BYTES)
  if (stored.status !== 'ok' || !isPlainObject(stored.value)) return undefined
  const { v, destination, since, promptAt, main, agents, open } = stored.value
  if (v !== 1 || typeof destination !== 'string' || typeof since !== 'number' || typeof promptAt !== 'number' ||
      (main !== undefined && !isPosition(main)) || !isPlainObject(agents) || !Object.values(agents).every(isPosition) ||
      !isPlainObject(open) || !Object.values(open).every(call => isPlainObject(call) && typeof call.rule === 'string' &&
        typeof call.at === 'number' && (call.title === undefined || typeof call.title === 'string'))) return undefined
  return stored.value as unknown as ArtifactState
}

/** Undefined when another hook of the session holds the lock. */
function lockState(file: string): (() => void) | undefined {
  const lock = `${file}.lock`
  ensureWorklogDir(path.dirname(file))
  for (const retry of [false, true]) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', WORKLOG_FILE_MODE))
      return () => fs.rmSync(lock, { force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const stat = fs.lstatSync(lock, { throwIfNoEntry: false })
      // A hook that was stopped leaves its lock. It cannot be running after the time limit of the hook.
      if (retry || (stat && Date.now() - stat.mtimeMs < STALE_LOCK_MS)) return undefined
      fs.rmSync(lock, { force: true })
    }
  }
  return undefined
}

/** Forget the position, so that nothing up to the next prompt is read. */
export function forgetArtifactState(configDir: string, sessionId: string): void {
  fs.rmSync(statePath(configDir, sessionId), { force: true })
}

export function pruneArtifactState(configDir: string, now: number): void {
  const directory = stateDirectory(configDir)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.mtimeMs < now - RETENTION_MS) fs.rmSync(file, { force: true })
  }
}

/** A prompt of a recorded conversation: from here on its transcript is read. */
export function beginArtifactReply(configDir: string, hook: Hook, decision: DestinationDecision, promptAt: number): void {
  if (!supports(hook) || hook.transcriptPath === undefined) return
  const file = statePath(configDir, hook.sessionId)
  const release = lockState(file)
  if (!release) {
    // Without this prompt in the state, the next reply could get pages of an earlier one.
    forgetArtifactState(configDir, hook.sessionId)
    return
  }
  try {
    const destination = destinationKey(decision)
    const previous = readState(file)
    if (previous?.destination === destination) {
      writeWorklogJson(file, { ...previous, promptAt })
      return
    }
    const state: ArtifactState = { v: 1, destination, since: promptAt, promptAt, agents: {}, open: {} }
    const transcript = claudeTranscriptPath(hook.sessionId, hook.transcriptPath)
    const stat = transcript === undefined ? undefined : fs.lstatSync(transcript, { throwIfNoEntry: false })
    if (stat) state.main = { offset: stat.size, inode: stat.ino }
    writeWorklogJson(file, state)
  } finally {
    release()
  }
}

/**
 * The links of a reply. Undefined when there is nothing to read from, which
 * includes a reply whose prompt was not recorded.
 */
export function collectArtifactLinks(configDir: string, hook: Hook, decision: DestinationDecision): CollectedArtifactLinks | undefined {
  if (!supports(hook) || hook.transcriptPath === undefined) return undefined
  const file = statePath(configDir, hook.sessionId)
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined
  const release = lockState(file)
  if (!release) return undefined
  try {
    const state = readState(file)
    const transcript = claudeTranscriptPath(hook.sessionId, hook.transcriptPath)
    if (!state || transcript === undefined) {
      release()
      return undefined
    }
    const destination = destinationKey(decision)
    if (state.destination !== destination) {
      // The destination changed during this reply. Leave out what belongs to earlier ones.
      state.destination = destination
      state.since = state.promptAt
      state.open = Object.fromEntries(Object.entries(state.open).filter(([, call]) => call.at >= state.since))
    }
    const reader = new TranscriptReader(state)
    reader.readAll(transcript)
    const links = mergeArtifactLinks(reader.links)
    const dropped = Math.max(0, links.length - MAX_EVENT_ARTIFACT_LINKS)
    return {
      links: links.slice(0, MAX_EVENT_ARTIFACT_LINKS),
      commit() {
        writeWorklogJson(file, state)
        if (dropped) addDropped(configDir, dropped)
      },
      release,
    }
  } catch (error) {
    release()
    throw error
  }
}

/** Transcripts of the subagents of a session, also of those in workflows. Links are not followed. */
function agentFiles(transcript: string): { key: string; file: string; stat: fs.Stats }[] {
  const root = path.join(transcript.slice(0, -'.jsonl'.length), 'subagents')
  const found: { key: string; file: string; stat: fs.Stats }[] = []
  const directories = ['']
  let entries = 0
  for (const relative of directories) {
    const directory = path.join(root, relative)
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++entries > MAX_AGENT_ENTRIES) return found
      const key = path.join(relative, entry.name)
      if (entry.isDirectory() && key.split(path.sep).length <= 2) directories.push(key)
      else if (entry.isFile() && AGENT_FILE.test(entry.name)) {
        const file = path.join(directory, entry.name)
        const stat = fs.lstatSync(file, { throwIfNoEntry: false })
        if (stat?.isFile()) found.push({ key, file, stat })
      }
    }
  }
  return found
}

class TranscriptReader {
  readonly links: ArtifactLink[] = []
  private readonly deadline = performance.now() + TIME_LIMIT_MS
  private remaining = MAX_READ_BYTES
  private readonly names = [...new Set(ARTIFACT_TOOL_RULES.map(rule => JSON.stringify(rule.name)))]

  constructor(private readonly state: ArtifactState) {}

  readAll(transcript: string): void {
    this.state.main = this.readFile(transcript, this.state.main) ?? this.state.main
    let count = 0
    for (const { key, file, stat } of agentFiles(transcript)) {
      if (this.finished()) return
      const position = this.state.agents[key] as FilePosition | undefined
      const unchanged = position ? position.inode === stat.ino && position.offset === stat.size : stat.mtimeMs < this.state.since
      if (unchanged) continue
      if (++count > MAX_AGENT_FILES) return
      const next = this.readFile(file, position)
      if (next) this.state.agents[key] = next
    }
    const keys = Object.keys(this.state.agents)
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED_FILES))) delete this.state.agents[key]
  }

  private finished(): boolean {
    return this.remaining <= 0 || performance.now() > this.deadline
  }

  private readFile(file: string, position?: FilePosition): FilePosition | undefined {
    const fd = openClaudeTranscript(file)
    if (fd === undefined) return undefined
    try {
      const { ino: inode, size } = fs.fstatSync(fd)
      let next: FilePosition = position ?? { offset: 0, inode }
      if (next.inode !== inode || size < next.offset) {
        // The file was replaced. Its lines may be old, so take only those of this reply.
        this.state.since = this.state.promptAt
        const offset = Math.max(0, size - MAX_READ_BYTES)
        next = { offset, inode, ...(offset ? { insideLine: true } : {}) }
      }
      const buffer = Buffer.allocUnsafe(Math.min(MAX_LINE_BYTES, Math.max(1, size - next.offset)))
      while (next.offset < size && !this.finished()) {
        const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - next.offset), next.offset)
        if (!length) break
        const used = this.readLines(buffer.subarray(0, length), next)
        if (used === 0) break // The time is over.
        if (used !== undefined) next = { offset: next.offset + used, inode }
        else if (length === MAX_LINE_BYTES) next = { offset: next.offset + length, inode, insideLine: true }
        else break // The last line is still being written.
        this.remaining -= used ?? length
      }
      return next
    } finally {
      fs.closeSync(fd)
    }
  }

  /** Read complete lines until the time is over and return their length. Undefined when no line is complete. */
  private readLines(bytes: Buffer, position: FilePosition): number | undefined {
    const last = bytes.lastIndexOf(NEWLINE)
    if (last < 0) return undefined
    let start = position.insideLine ? bytes.indexOf(NEWLINE) + 1 : 0
    // Most of a transcript has nothing to do with pages, and parsing it is what takes time.
    if (!this.mayMatter(bytes)) return last + 1
    while (start <= last) {
      if (performance.now() > this.deadline) return start
      const end = bytes.indexOf(NEWLINE, start)
      const line = bytes.subarray(start, end)
      if (this.mayMatter(line)) this.readLine(line)
      start = end + 1
    }
    return last + 1
  }

  private mayMatter(bytes: Buffer): boolean {
    return this.names.some(name => bytes.includes(name)) || Object.keys(this.state.open).some(id => bytes.includes(id))
  }

  private readLine(line: Buffer): void {
    let row: unknown
    try {
      row = JSON.parse(line.toString('utf8'))
    } catch {
      return
    }
    // Lines of other types repeat the same messages.
    if (!isPlainObject(row) || (row.type !== 'assistant' && row.type !== 'user')) return
    const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
    if (!(at >= this.state.since) || !isPlainObject(row.message) || !Array.isArray(row.message.content)) return
    const blocks = (row.message.content as unknown[]).filter(isPlainObject)
    const results = blocks.filter(block => block.type === 'tool_result')
    if (row.type === 'assistant') {
      for (const block of blocks) if (block.type === 'tool_use') this.openCall(block, at)
    } else {
      // `toolUseResult` does not say which result it belongs to.
      for (const block of results) this.closeCall(block, results.length === 1 ? row.toolUseResult : undefined)
    }
  }

  private openCall(block: Record<string, unknown>, at: number): void {
    const found = findArtifactRule(block.name, block.input)
    if (!found || typeof block.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(block.id)) return
    const { open } = this.state
    open[block.id] = { rule: found.rule.id, at, ...(found.title === undefined ? {} : { title: found.title }) }
    const ids = Object.keys(open)
    if (ids.length > MAX_OPEN_CALLS) delete open[ids[0]]
  }

  private closeCall(block: Record<string, unknown>, details: unknown): void {
    const { open } = this.state
    if (typeof block.tool_use_id !== 'string' || !Object.hasOwn(open, block.tool_use_id)) return
    const call = open[block.tool_use_id]
    delete open[block.tool_use_id]
    const rule = ARTIFACT_TOOL_RULES.find(candidate => candidate.id === call.rule)
    if (!rule || block.is_error === true) return
    const link = readArtifactLink(rule, call.title, block.content, details)
    if (link) this.links.push(link)
  }
}
