import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  ARTIFACT_TOOL_RULES, type ArtifactLink, findArtifactRule, MAX_EVENT_ARTIFACT_LINKS, mergeArtifactLinks, readArtifactLink,
} from './artifact-links'
import type { DestinationDecision } from './destination'
import { hasDocumentExtension, MAX_WRITTEN_FILES, mayNameDocument } from './artifact-git-link'
import { isMadeAfter } from './git-repository'
import type { WorklogHookInput } from './hook-input'
import { isValidSessionId } from './session-targets'
import { claudeTranscriptPath, openClaudeTranscript } from './transcript-file'
import { ensureWorklogDir, isPlainObject, readSmallJsonFile, WORKLOG_FILE_MODE, worklogDir, writeWorklogJson } from './worklog-files'

/*
 * Reads what the current prompt added to a transcript. Whatever was written
 * under another prompt is ignored, because recording may have been off then: no
 * hook would tell us. The price is that pages of an agent that outlives its
 * prompt are not recorded.
 *
 * The hook has 5 seconds, so every read has a limit. A second end of the same
 * reply continues where the first one stopped. Only the reading position and
 * the calls that still have no result are stored.
 */
const TIME_LIMIT_MS = 800
const MAX_READ_BYTES = 32 * 1024 * 1024
const MAX_LINE_BYTES = 2 * 1024 * 1024
const MAX_AGENT_FILES = 64
const MAX_AGENT_ENTRIES = 5000
const MAX_TRACKED_FILES = 1000
const MAX_OPEN_CALLS = 20
const MAX_FOLDERS = 5
const MAX_STATE_BYTES = 1024 * 1024
const STALE_LOCK_MS = 10_000
const RETENTION_MS = 30 * 24 * 60 * 60_000
const AGENT_FILE = /^agent-[A-Za-z0-9_-]{1,128}\.jsonl$/
/** Tools of Claude Code that write a file named by `input.file_path`. */
const WRITE_TOOLS = ['Write', 'Edit', 'MultiEdit']
const MAX_OPEN_WRITES = 200
/**
 * Lines that only write tools or their results name are parsed under limits of
 * their own, so that they cannot use up the time of the pages. A write result
 * repeats the file, so it can be large: a larger line is not parsed, and its
 * file gets no link.
 */
const MAX_WRITE_LINE_BYTES = 256 * 1024
const WRITE_TIME_LIMIT_MS = 300
const MAX_WRITE_PARSE_BYTES = 8 * 1024 * 1024
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/
/** Documents written beyond MAX_WRITTEN_FILES are counted up to this many distinct paths. */
const MAX_COUNTED_BEYOND = 10_000
const NEWLINE = 0x0a

type Hook = Pick<WorklogHookInput, 'tool' | 'sessionId' | 'transcriptPath' | 'cwd' | 'promptId'>

interface FilePosition {
  offset: number
  inode: number
  /** The position is inside a line that is too long to read. */
  insideLine?: true
}

interface OpenCall {
  rule: string
  /** Hash of the working directory. Its name may not be stored: it can be a folder that is not recorded. */
  folder: string
}

interface ArtifactState {
  v: 2
  promptId: string
  /** Lines with an earlier time are ignored: a fork copies old lines into its transcript and gives them the new prompt ID. */
  promptAt: number
  main?: FilePosition
  agents: Record<string, FilePosition>
  open: Record<string, OpenCall>
}

interface FoundLink {
  cwd: string
  at: number
  link: ArtifactLink
}

/** The destination that a record made in a folder at a time would have, if it is certain. */
type DecideFolder = (cwd: string, since: number) => Promise<DestinationDecision | undefined>

export interface CollectedArtifactLinks {
  links: ArtifactLink[]
  /**
   * Documents (by their extension) that a write tool of the reply wrote
   * successfully, in the order of their first write. At most MAX_WRITTEN_FILES.
   */
  writtenFiles: string[]
  /** Other documents that were written successfully after the first MAX_WRITTEN_FILES. */
  writtenBeyondLimit: number
  /** Add links of another provider into the room that is left. Those beyond the limit are counted as dropped. */
  addLinks(links: readonly ArtifactLink[]): void
  /** Store the new position. Call it after the event is stored: links may then repeat, but are not lost. */
  commit(): void
  /** Must always be called. */
  release(): void
}

export function stateDirectory(configDir: string): string {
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

function folderHash(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex')
}

function sameDestination(first: DestinationDecision, second: DestinationDecision | undefined): boolean {
  // A held record is decided later, from its own folder only.
  if (first.status !== 'resolved' || second?.status !== 'resolved') return false
  return (['visibility', 'subjectTenantCode', 'subjectProjectCode'] as const).every(key => first.destination[key] === second.destination[key])
}

/** Leave out pages made in a folder whose own records would not go where this reply goes. */
async function selectLinks(
  found: readonly FoundLink[], cwd: string, decision: DestinationDecision, decide: DecideFolder,
): Promise<ArtifactLink[]> {
  const others = [...new Set(found.map(entry => entry.cwd))].filter(folder => folder !== cwd).slice(0, MAX_FOLDERS)
  // The reply is decided from what its folder is now. Pages from before that are left out, unless the folder does not matter.
  const allowed = new Set<string>()
  const madeAt = (folder: string) => Math.min(...found.filter(entry => entry.cwd === folder).map(entry => entry.at))
  if (decision.source === 'session' || !isMadeAfter(cwd, madeAt(cwd))) allowed.add(cwd)
  if (decision.status === 'resolved') {
    await Promise.all(others.map(async folder => {
      if (path.isAbsolute(folder) && !folder.includes('\0') && sameDestination(decision, await decide(folder, madeAt(folder)))) allowed.add(folder)
    }))
  }
  return found.filter(entry => allowed.has(entry.cwd)).map(entry => entry.link)
}

function isPosition(value: unknown): value is FilePosition {
  return isPlainObject(value) && Number.isSafeInteger(value.offset) && (value.offset as number) >= 0 && typeof value.inode === 'number'
}

function readState(file: string): ArtifactState | undefined {
  const stored = readSmallJsonFile(file, MAX_STATE_BYTES)
  if (stored.status !== 'ok' || !isPlainObject(stored.value)) return undefined
  const { v, promptId, promptAt, main, agents, open } = stored.value
  if (v !== 2 || typeof promptId !== 'string' || typeof promptAt !== 'number' ||
      (main !== undefined && !isPosition(main)) || !isPlainObject(agents) || !Object.values(agents).every(isPosition) ||
      !isPlainObject(open) || !Object.values(open).every(call => isPlainObject(call) && typeof call.rule === 'string' &&
        typeof call.folder === 'string')) return undefined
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
  const directory = stateDirectory(configDir)
  fs.rmSync(path.join(directory, `codex-${sessionId}.json`), { force: true })
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  for (const name of fs.readdirSync(directory)) {
    if (!name.startsWith('pdf-')) continue
    const file = path.join(directory, name)
    const result = readSmallJsonFile(file)
    if (result.status === 'ok' && isPlainObject(result.value) && result.value.sessionId === sessionId)
      fs.rmSync(file, { force: true })
  }
}

/** Forget everything when recording is turned off. */
export function clearArtifactStates(configDir: string): void {
  fs.rmSync(path.dirname(stateDirectory(configDir)), { recursive: true, force: true })
}

export function pruneArtifactState(configDir: string, now: number): void {
  const directory = stateDirectory(configDir)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name)
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    const retention = name.startsWith('pdf-') ? 7 * 24 * 60 * 60_000 : RETENTION_MS
    if (stat?.isFile() && stat.mtimeMs < now - retention) fs.rmSync(file, { force: true })
  }
}

/** A prompt of a recorded conversation: its reply is read from here on. */
export function beginArtifactReply(configDir: string, hook: Hook, promptAt: number): void {
  if (!supports(hook)) return
  const transcript = hook.transcriptPath === undefined ? undefined : claudeTranscriptPath(hook.sessionId, hook.transcriptPath)
  const file = statePath(configDir, hook.sessionId)
  const release = transcript === undefined || hook.promptId === undefined ? undefined : lockState(file)
  if (!release || transcript === undefined || hook.promptId === undefined) {
    forgetArtifactState(configDir, hook.sessionId)
    return
  }
  try {
    // A message added while the AI tool works belongs to the same prompt.
    if (readState(file)?.promptId === hook.promptId) return
    const stat = fs.lstatSync(transcript, { throwIfNoEntry: false })
    const state: ArtifactState = {
      v: 2, promptId: hook.promptId, promptAt, ...(stat ? { main: { offset: stat.size, inode: stat.ino } } : {}), agents: {}, open: {},
    }
    writeWorklogJson(file, state)
  } finally {
    release()
  }
}

/**
 * The links of a reply. Undefined when there is nothing to read from, which
 * includes a reply whose prompt was not recorded. `decide` gives the
 * destination that a record made in another folder would have, if it is certain.
 */
export async function collectArtifactLinks(
  configDir: string, hook: Hook, decision: DestinationDecision, decide: DecideFolder,
): Promise<CollectedArtifactLinks | undefined> {
  if (!supports(hook) || hook.transcriptPath === undefined || hook.promptId === undefined) return undefined
  const file = statePath(configDir, hook.sessionId)
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined
  const release = lockState(file)
  if (!release) return undefined
  try {
    const state = readState(file)
    const transcript = claudeTranscriptPath(hook.sessionId, hook.transcriptPath)
    if (state?.promptId !== hook.promptId || transcript === undefined) {
      release()
      return undefined
    }
    const reader = new TranscriptReader(state)
    reader.readAll(transcript)
    const links = mergeArtifactLinks(await selectLinks(reader.found, hook.cwd, decision, decide))
    let dropped = Math.max(0, links.length - MAX_EVENT_ARTIFACT_LINKS)
    const collected: CollectedArtifactLinks = {
      links: links.slice(0, MAX_EVENT_ARTIFACT_LINKS),
      writtenFiles: [...reader.written],
      writtenBeyondLimit: reader.writtenBeyond.size,
      addLinks(extra) {
        const known = new Set(collected.links.map(link => link.url))
        const added = mergeArtifactLinks(extra).filter(link => !known.has(link.url))
        const room = Math.max(0, MAX_EVENT_ARTIFACT_LINKS - collected.links.length)
        collected.links = [...collected.links, ...added.slice(0, room)]
        dropped += Math.max(0, added.length - room)
      },
      commit() {
        writeWorklogJson(file, state)
        if (dropped) addDropped(configDir, dropped)
      },
      release,
    }
    return collected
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
  readonly found: FoundLink[] = []
  /** Paths written by the reply. Kept apart from the pages: write tools are called often, and their results can be large. */
  readonly written = new Set<string>()
  /** Documents written after `written` was full. Only counted. */
  readonly writtenBeyond = new Set<string>()
  /** Write calls that have no result yet, by their ID. Not stored: the paths may name folders that are not recorded. */
  private readonly writes = new Map<string, string>()
  /** Titles in the input of open calls. Not stored: the folder may be one that is not recorded. */
  private readonly titles = new Map<string, string>()
  private readonly deadline = performance.now() + TIME_LIMIT_MS
  private remaining = MAX_READ_BYTES
  /** Time and bytes left for parsing lines that matter for written files only. */
  private writeTime = WRITE_TIME_LIMIT_MS
  private writeBytes = MAX_WRITE_PARSE_BYTES
  private readonly pageNames = [...new Set(ARTIFACT_TOOL_RULES.map(rule => rule.name))].map(name => JSON.stringify(name))
  private readonly writeNames = WRITE_TOOLS.map(name => JSON.stringify(name))

  constructor(private readonly state: ArtifactState) {}

  readAll(transcript: string): void {
    this.state.main = this.readFile(transcript, this.state.main) ?? this.state.main
    let count = 0
    for (const { key, file, stat } of agentFiles(transcript)) {
      if (this.finished()) return
      const position = this.state.agents[key] as FilePosition | undefined
      const unchanged = position ? position.inode === stat.ino && position.offset === stat.size : stat.mtimeMs < this.state.promptAt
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
        // The file was replaced.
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
      if (this.mattersForPages(line)) this.readLine(line)
      else {
        // Searched once for each line: each open write is one more search.
        const namesOpen = this.namesOpenWrite(line)
        if (namesOpen || this.writeNames.some(name => line.includes(name))) this.readWriteLine(line, namesOpen)
      }
      start = end + 1
    }
    return last + 1
  }

  private mayMatter(bytes: Buffer): boolean {
    return this.mattersForPages(bytes) || this.mattersForWrites(bytes)
  }

  private mattersForPages(bytes: Buffer): boolean {
    return this.pageNames.some(name => bytes.includes(name)) || Object.keys(this.state.open).some(id => bytes.includes(id))
  }

  private mattersForWrites(bytes: Buffer): boolean {
    return this.writeNames.some(name => bytes.includes(name)) || this.namesOpenWrite(bytes)
  }

  private namesOpenWrite(bytes: Buffer): boolean {
    return [...this.writes.keys()].some(id => bytes.includes(id))
  }

  /**
   * Parse a line that matters for written files only, within the limits of those
   * lines. A line that names no open write and no document is not parsed and
   * uses none of the limits: calls that write other files can be large too.
   */
  private readWriteLine(line: Buffer, namesOpen: boolean): void {
    if (this.writesEnded()) return
    if (line.length > MAX_WRITE_LINE_BYTES) {
      // The result of a write that it names is never read: the write would stay open and be searched for in each later line.
      if (namesOpen) for (const id of this.writes.keys()) if (line.includes(id)) this.writes.delete(id)
      return
    }
    if (!namesOpen && !mayNameDocument(line)) return
    // A line that does not fit uses up the bytes, so that no later write line is parsed either.
    if (line.length > this.writeBytes) {
      this.endWrites()
      return
    }
    const started = performance.now()
    this.readLine(line)
    this.writeTime -= performance.now() - started
    this.writeBytes -= line.length
    if (this.writesEnded()) this.endWrites()
  }

  private writesEnded(): boolean {
    return this.writeTime <= 0 || this.writeBytes <= 0
  }

  /** No write line is parsed any more: the open writes can never be closed, and are no longer searched for. */
  private endWrites(): void {
    this.writeBytes = 0
    this.writes.clear()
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
    if (!(at >= this.state.promptAt) || typeof row.cwd !== 'string' || !isPlainObject(row.message) || !Array.isArray(row.message.content)) return
    const blocks = (row.message.content as unknown[]).filter(isPlainObject)
    const results = blocks.filter(block => block.type === 'tool_result')
    if (row.type === 'assistant') {
      for (const block of blocks) if (block.type === 'tool_use') this.openCall(block, row.cwd)
    } else if (row.promptId === this.state.promptId) {
      // `toolUseResult` does not say which result it belongs to.
      for (const block of results) this.closeCall(block, row.cwd, at, results.length === 1 ? row.toolUseResult : undefined)
      for (const block of results) this.closeWrite(block)
    }
  }

  /**
   * Remember a call of a write tool to a document. True when the call is one of
   * a write tool, also when it cannot be used. Writes of other files are not
   * remembered, so that their results, which can be large, are never parsed.
   */
  private openWrite(block: Record<string, unknown>): boolean {
    if (!WRITE_TOOLS.includes(block.name as string)) return false
    const file = isPlainObject(block.input) ? block.input.file_path : undefined
    if (typeof block.id !== 'string' || !TOOL_USE_ID.test(block.id) || typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') ||
        !hasDocumentExtension(file) || this.writesEnded()) return true
    this.writes.set(block.id, file)
    if (this.writes.size > MAX_OPEN_WRITES) this.writes.delete(this.writes.keys().next().value as string)
    return true
  }

  private closeWrite(block: Record<string, unknown>): void {
    const id = block.tool_use_id
    const file = typeof id === 'string' ? this.writes.get(id) : undefined
    if (file === undefined) return
    this.writes.delete(id as string)
    if (block.is_error === true || this.written.has(file)) return
    if (this.written.size < MAX_WRITTEN_FILES) this.written.add(file)
    else if (this.writtenBeyond.size < MAX_COUNTED_BEYOND) this.writtenBeyond.add(file)
  }

  private openCall(block: Record<string, unknown>, cwd: string): void {
    if (this.openWrite(block)) return
    const found = findArtifactRule(block.name, block.input)
    if (!found || typeof block.id !== 'string' || !TOOL_USE_ID.test(block.id)) return
    const { open } = this.state
    open[block.id] = { rule: found.rule.id, folder: folderHash(cwd) }
    if (found.title !== undefined) this.titles.set(block.id, found.title)
    const ids = Object.keys(open)
    if (ids.length > MAX_OPEN_CALLS) delete open[ids[0]]
  }

  private closeCall(block: Record<string, unknown>, cwd: string, at: number, details: unknown): void {
    const { open } = this.state
    if (typeof block.tool_use_id !== 'string' || !Object.hasOwn(open, block.tool_use_id)) return
    const call = open[block.tool_use_id]
    delete open[block.tool_use_id]
    const rule = ARTIFACT_TOOL_RULES.find(candidate => candidate.id === call.rule)
    if (!rule || block.is_error === true || call.folder !== folderHash(cwd)) return
    const link = readArtifactLink(rule, this.titles.get(block.tool_use_id), block.content, details)
    if (link) this.found.push({ cwd, at, link })
  }
}
