import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { type ArtifactLink, hasControlOrFormatCharacter, isGitLinkUrl, isGitNameSegment, MAX_GIT_LINK_URL_LENGTH } from './artifact-links'
import { decideDestination, type DestinationDecision, loadDestinationSources } from './destination'
import { GIT_TIMEOUT_MS, isRepositoryCertain, readWorklogRepository, runGit, type WorklogRepository } from './git-repository'
import { redactLinkTitle, redactText } from './redaction'
import { ensureWorklogDir, WORKLOG_FILE_MODE, worklogDir } from './worklog-files'

/*
 * Links to documents that Git tracks and that the AI wrote in a reply (§5.9).
 * Their content is never read or sent: only the address of the file on the
 * default branch of `origin` and its path in the repository. Whatever cannot be
 * decided for certain gets no link.
 */

/** Files with these extensions are documents. Others are often part of the source or the settings. */
const DOCUMENT_EXTENSIONS = new Set(['.md', '.mdx', '.csv', '.tsv', '.xlsx', '.docx', '.pptx', '.pdf'])

/** Whether a path has the extension of a document, in any case. Only those may get a link. */
export function hasDocumentExtension(file: string): boolean {
  return DOCUMENT_EXTENSIONS.has(path.extname(file).toLowerCase())
}

/** The extension of a document at the end of a JSON string, in any case. */
const DOCUMENT_STRING_END = new RegExp(`\\.(?:${[...DOCUMENT_EXTENSIONS].map(extension => extension.slice(1)).join('|')})"`, 'i')

/**
 * Whether a line of a transcript may name a document: false when no extension
 * of one ends a JSON string in it. A cheap check before the line is parsed.
 * Latin-1 keeps each byte as one character, so ASCII is found as it is.
 */
export function mayNameDocument(line: Buffer): boolean {
  return DOCUMENT_STRING_END.test(line.toString('latin1'))
}
/** Changed along with the code so often that they say nothing about what the AI made. */
const EXCLUDED_NAMES = [/^readme/i, /^changelog/i, /^claude\.md$/i, /^agents\.md$/i]
/** Tables in these folders are test or seed data. */
const DATA_FOLDERS = new Set(['test', 'tests', '__tests__', 'spec', 'fixtures', '__fixtures__', 'mocks', '__mocks__', 'testdata', 'seed', 'seeds', 'seeders'])
const TABLE_EXTENSIONS = new Set(['.csv', '.tsv'])
/** Folders of by-products (§5.7). */
const EXCLUDED_FOLDERS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'coverage', '.next', '.cache', '__pycache__', '.venv', 'venv', 'vendor',
  '__snapshots__', 'test-results', 'playwright-report',
])
/** Names that may hold secrets (§5.7). */
const SECRET_NAMES = [/^\.env/i, /\.pem$/i, /\.key$/i, /^id_rsa/i, /^id_ed25519/i, /credential/i, /secret/i, /token/i, /\.min\./i]

export const MAX_WRITTEN_FILES = 200
const MAX_FOLDERS = 8
const MAX_PATHS_PER_CALL = 50
/**
 * The most bytes that the output of one call of `ls-files` may have, below the
 * 16 KiB buffer of `runGit`. It names each path with a NUL, and a path in a
 * merge conflict once for each stage, up to three times. `--deduplicate` is
 * not used: Git before 2.31 does not know it.
 */
const MAX_OUTPUT_BYTES_PER_CALL = 15 * 1024
/** The stages of a merge conflict, for each of which `ls-files` names a path. */
const MAX_STAGES = 3
/**
 * Each path is literal, so that `*`, `?`, `[` or a leading `:` mean themselves,
 * and its case is ignored, so that a file renamed on disk only in case is still
 * found. The global `--literal-pathspecs` would turn the magic off.
 */
const PATHSPEC_MAGIC = ':(literal,icase)'
/** Folders for temporary files besides `os.tmpdir()` (§5.9), by their real paths where they exist. */
export const FIXED_TEMPORARY_FOLDERS: string[] = ['/tmp', '/private/tmp']
/** `worklog status` counts the documents without a link of this many days (UTC). */
const SKIPPED_COUNT_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000
const HOSTS = new Set(['gitlab.com', 'github.com'])
const DEFAULT_BRANCH_PREFIX = 'refs/remotes/origin/'
/** Not a branch name: Git does not allow `:` in one. */
const MISSING = ':missing'

export interface GitLinkOptions {
  configDir: string
  sessionId: string
  resumedElsewhere: boolean
  /** The settled destination of the event that gets the links. */
  decision: DestinationDecision
  /** Documents that were written beyond the first MAX_WRITTEN_FILES, and so are not looked at. */
  writtenBeyondLimit?: number
  /** No link is made after this time (`Date.now()`). */
  deadline: number
}

export interface GitLinks {
  links: ArtifactLink[]
  /** Tracked documents without a link because `origin/HEAD` is not set. */
  noDefaultBranch: number
  /** Tracked documents without a link because `origin` is on another host. */
  otherHost: number
  /**
   * Documents that were not looked at because of a limit: beyond the first
   * MAX_WRITTEN_FILES, or in a folder beyond the first MAX_FOLDERS whose
   * repository is asked for. Whether Git tracks them is not known.
   */
  limit: number
}

export type SkippedGitLinks = Omit<GitLinks, 'links'>

const NONE: GitLinks = { links: [], noDefaultBranch: 0, otherHost: 0, limit: 0 }

type SkippedReason = 'no-default-branch' | 'other-host' | 'limit'
const SKIPPED_FILE = /^artifact-git-links-(\d{4}-\d{2}-\d{2})-(no-default-branch|other-host|limit)$/

function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10)
}

/** One file for each UTC day and reason, so that old counts can be dropped. */
function skippedPath(configDir: string, day: string, reason: SkippedReason): string {
  return path.join(worklogDir(configDir), `artifact-git-links-${day}-${reason}`)
}

function countBytes(file: string): number {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  return stat?.isFile() ? stat.size : 0
}

function recentDays(now: number): string[] {
  return Array.from({ length: SKIPPED_COUNT_DAYS }, (_value, index) => utcDay(now - index * DAY_MS))
}

/**
 * Documents without a link in the last 7 days (UTC), for `worklog status`. One
 * byte for each, so that concurrent hooks need no lock. Only recent days count,
 * so that the hint goes away after the setting is fixed.
 */
export function countSkippedGitLinks(configDir: string, now: number = Date.now()): SkippedGitLinks {
  const days = recentDays(now)
  const sum = (reason: SkippedReason) => days.reduce((total, day) => total + countBytes(skippedPath(configDir, day, reason)), 0)
  return { noDefaultBranch: sum('no-default-branch'), otherHost: sum('other-host'), limit: sum('limit') }
}

function addBytes(file: string, count: number): void {
  if (!count) return
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, WORKLOG_FILE_MODE)
  try {
    fs.writeSync(fd, '.'.repeat(count))
  } finally {
    fs.closeSync(fd)
  }
}

/** Remove the counts of days that `worklog status` no longer shows. */
function pruneSkippedGitLinks(configDir: string, now: number): void {
  const oldest = recentDays(now)[SKIPPED_COUNT_DAYS - 1]
  for (const name of fs.readdirSync(worklogDir(configDir))) {
    const day = SKIPPED_FILE.exec(name)?.[1]
    if (day !== undefined && day < oldest) fs.rmSync(path.join(worklogDir(configDir), name), { force: true })
  }
}

export function addSkippedGitLinks(configDir: string, { noDefaultBranch = 0, otherHost = 0, limit = 0 }: Partial<SkippedGitLinks>, now: number = Date.now()): void {
  if (!noDefaultBranch && !otherHost && !limit) return
  ensureWorklogDir(worklogDir(configDir))
  const day = utcDay(now)
  addBytes(skippedPath(configDir, day, 'no-default-branch'), noDefaultBranch)
  addBytes(skippedPath(configDir, day, 'other-host'), otherHost)
  addBytes(skippedPath(configDir, day, 'limit'), limit)
  pruneSkippedGitLinks(configDir, now)
}

function isInside(file: string, directory: string): boolean {
  const relative = path.relative(directory, file)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function realOrSelf(directory: string): string {
  try {
    return fs.realpathSync.native(directory)
  } catch {
    return path.resolve(directory)
  }
}

/**
 * Places that are never looked at automatically (§5.5, §5.9): the settings of
 * the AI tools, both where the environment points and at their default places,
 * downloads, and folders for temporary files.
 */
function isExcludedPlace(real: string): boolean {
  const home = os.homedir()
  const claudeFolders = [process.env.CLAUDE_CONFIG_DIR, path.join(home, '.claude')]
  for (const folder of claudeFolders) {
    if (!folder) continue
    const claude = realOrSelf(folder)
    if (isInside(real, claude) && !isInside(real, path.join(claude, 'plans'))) return true
  }
  const others = [process.env.CODEX_HOME, path.join(home, '.codex'), path.join(home, 'Downloads'), os.tmpdir(), ...FIXED_TEMPORARY_FOLDERS]
  return others.some(directory => !!directory && isInside(real, realOrSelf(directory)))
}

/** The real path of a file that may get a link: a document that exists as a plain file of the user. */
function documentPath(file: string): string | undefined {
  if (!path.isAbsolute(file) || file.includes('\0')) return undefined
  const name = path.basename(file)
  if (!hasDocumentExtension(name) || EXCLUDED_NAMES.some(pattern => pattern.test(name)) ||
      SECRET_NAMES.some(pattern => pattern.test(name))) return undefined
  try {
    const stat = fs.lstatSync(file)
    const uid = process.getuid?.()
    if (!stat.isFile() || stat.nlink !== 1 || (uid !== undefined && stat.uid !== uid)) return undefined
    const real = fs.realpathSync.native(file)
    return isExcludedPlace(real) ? undefined : real
  } catch {
    return undefined
  }
}

/** Whether a path in a repository may get a link, by its folders. */
function isLinkedPlace(relative: string): boolean {
  const folders = relative.split('/').slice(0, -1).map(folder => folder.toLowerCase())
  if (folders.some(folder => EXCLUDED_FOLDERS.has(folder))) return false
  return !TABLE_EXTENSIONS.has(path.extname(relative).toLowerCase()) || !folders.some(folder => DATA_FOLDERS.has(folder))
}

/**
 * The host and the path of a repository from a remote as `normalizeGitRemote`
 * writes it: `git@host:ns/repo.git`, or `scheme://host[:port]/ns/repo.git`.
 * Undefined for another scheme, a port, or a value of no such form, also for
 * the scp form with a host that is neither bracketed nor has a dot. `names` is
 * missing unless the host is gitlab.com or github.com and the path fits it.
 */
export function parseGitRemote(remote: string): { host: string; names?: string[] } | undefined {
  let host: string
  let repositoryPath: string
  const url = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(remote)
  if (url) {
    if (!['https', 'ssh', 'git+ssh'].includes(url[1])) return undefined
    const authority = url[2].slice(url[2].lastIndexOf('@') + 1)
    const hostPart = /^(\[[^\]]*\]|[^:[\]]+)(:.*)?$/.exec(authority)
    if (!hostPart || hostPart[2] !== undefined) return undefined
    host = hostPart[1]
    repositoryPath = url[3] ?? ''
  } else {
    const scp = /^(?:[^@/]+@)?(\[[^\]]*\]|[^:/[\]]+):(.*)$/.exec(remote)
    // Only a bracketed IPv6 address or a name with a dot is a host: not a Windows path (`C:/repo`) or a single label.
    if (!scp || (!scp[1].startsWith('[') && !scp[1].includes('.'))) return undefined
    host = scp[1]
    repositoryPath = scp[2]
  }
  host = host.toLowerCase()
  const names = repositoryPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/')
  const fits = HOSTS.has(host) && names.every(isGitNameSegment) && (host === 'github.com' ? names.length === 2 : names.length >= 2)
  return fits ? { host, names } : { host }
}

function encodePath(value: string): string {
  return value.split('/').map(encodeURIComponent).join('/')
}

/** A lone surrogate, which `encodeURIComponent` cannot encode. A pair is one code point in a `u` pattern. */
const LONE_SURROGATE = /\p{Cs}/u

/**
 * The address of a file on a branch, or undefined when it does not fit §19:
 * also when the branch or the path has `%`, which is left after decoding and
 * which the server rejects. Such a file gets no link.
 */
export function buildGitFileUrl(repository: { host: string; names: readonly string[] }, branch: string, relative: string): string | undefined {
  if (LONE_SURROGATE.test(branch) || LONE_SURROGATE.test(relative)) return undefined
  const blob = repository.host === 'github.com' ? 'blob' : '-/blob'
  const url = `https://${repository.host}/${repository.names.join('/')}/${blob}/${encodePath(branch)}/${encodePath(relative)}`
  return url.length <= MAX_GIT_LINK_URL_LENGTH && isGitLinkUrl(url) ? url : undefined
}

/**
 * The link, or undefined when its path or address has control (Cc), format
 * (Cf) or other invisible characters (Default_Ignorable_Code_Point), or when
 * its title or address would lose something to the redaction (§5.9). The
 * redaction is that of one string without state, like `redactText` of the
 * server (not `redactLines`, which remembers a key block across lines). Values
 * with those characters are dropped before the redaction, so that the
 * characters cannot split a secret to slip past it. A secret that the `/`
 * separators split into parts, each too short for a rule, is not looked for:
 * it is a residual risk (§9).
 */
export function gitFileLink(url: string, relative: string): ArtifactLink | undefined {
  if (hasControlOrFormatCharacter(relative)) return undefined
  const segments = url.split('/').map(decodeURIComponent)
  const decoded = segments.join('/')
  if (hasControlOrFormatCharacter(decoded)) return undefined
  // The address as it is too, besides the decoded one.
  if (redactText(relative) !== relative || redactText(decoded) !== decoded || redactText(url) !== url) return undefined
  const title = redactLinkTitle(relative)
  return { provider: 'git', kind: 'file', action: 'upsert', ...(title ? { title } : {}), url }
}

function sameDestination(first: DestinationDecision, second: DestinationDecision): boolean {
  if (first.status !== 'resolved' || second.status !== 'resolved') return false
  return (['visibility', 'subjectTenantCode', 'subjectProjectCode'] as const).every(key => first.destination[key] === second.destination[key])
}

class Budget {
  constructor(private readonly deadline: number) {}

  /** The timeout for the next call of Git: what is left, at most 400 ms. Undefined when nothing is left. */
  timeout(): number | undefined {
    const left = this.deadline - Date.now()
    return left > 0 ? Math.min(GIT_TIMEOUT_MS, left) : undefined
  }
}

/**
 * The spelling of Git for a path: the same bytes, else the only one that is the
 * same in NFC, else the only one that is the same in NFC with the case ignored.
 * Undefined when there is none or more than one. The real path keeps the form
 * the file system stored (NFD on macOS for many names), while Git with
 * `core.precomposeunicode` names it in NFC.
 */
export function matchTrackedPath(relative: string, entries: readonly string[]): string | undefined {
  if (entries.includes(relative)) return relative
  const only = (candidates: readonly string[]) => candidates.length === 1 ? candidates[0] : undefined
  const wanted = relative.normalize('NFC')
  const same = entries.filter(entry => entry.normalize('NFC') === wanted)
  if (same.length) return only(same)
  const lower = wanted.toLowerCase()
  return only(entries.filter(entry => entry.normalize('NFC').toLowerCase() === lower))
}

/**
 * Whether the spelling of Git names the file itself. Another spelling is
 * another file on a file system that tells the cases or the forms apart.
 */
function isSameFile(top: string, name: string, relative: string, real: string): boolean {
  if (name === relative) return true
  try {
    return fs.realpathSync.native(path.join(top, ...name.split('/'))) === real
  } catch {
    return false
  }
}

/** Batches of at most 50 paths and 15 KiB of output, so that the output of `ls-files` fits the buffer of `runGit`. */
function pathBatches(relatives: readonly string[]): string[][] {
  const batches: string[][] = []
  let batch: string[] = []
  let bytes = 0
  for (const relative of relatives) {
    // The output has the path and a NUL for each stage of a merge conflict.
    const size = MAX_STAGES * (Buffer.byteLength(relative) + 1)
    if (batch.length && (batch.length >= MAX_PATHS_PER_CALL || bytes + size > MAX_OUTPUT_BYTES_PER_CALL)) {
      batches.push(batch)
      batch = []
      bytes = 0
    }
    batch.push(relative)
    bytes += size
  }
  if (batch.length) batches.push(batch)
  return batches
}

/**
 * The tracked paths among `relatives`, as Git spells them, each once (Git
 * names a path in a merge conflict once for each stage). Undefined when Git
 * could not tell, also when its output is larger than the buffer.
 */
async function trackedPaths(top: string, relatives: string[], budget: Budget): Promise<string[] | undefined> {
  const tracked = new Set<string>()
  for (const batch of pathBatches(relatives)) {
    const timeout = budget.timeout()
    if (timeout === undefined) return undefined
    const result = await runGit(top, ['ls-files', '-z', '--full-name', '--', ...batch.map(relative => PATHSPEC_MAGIC + relative)], timeout)
    // No match is an empty output with exit code 0.
    if (result.exitCode !== 0 || result.stdout === undefined) return undefined
    for (const entry of result.stdout.split('\0')) if (entry) tracked.add(entry)
  }
  return [...tracked]
}

/**
 * The default branch of `origin`: a name, MISSING when it is not set (no
 * branch is guessed), or undefined when Git did not finish.
 */
async function defaultBranch(top: string, budget: Budget): Promise<string | undefined> {
  const timeout = budget.timeout()
  if (timeout === undefined) return undefined
  const result = await runGit(top, ['symbolic-ref', 'refs/remotes/origin/HEAD'], timeout)
  if (typeof result.exitCode !== 'number') return undefined
  const ref = result.exitCode === 0 ? result.stdout?.trim() : undefined
  const branch = ref?.startsWith(DEFAULT_BRANCH_PREFIX) ? ref.slice(DEFAULT_BRANCH_PREFIX.length) : ''
  return branch || MISSING
}

/**
 * Whether the records of a folder of a repository go to the destination of the
 * event. A target of the conversation does not count. Rules of `worklog.json`
 * match by folder, so this is asked for the top of the repository and for the
 * folder of each file.
 */
function hasSameDestination(folder: string, top: string, repository: WorklogRepository, options: GitLinkOptions): boolean {
  if (!isRepositoryCertain(folder, repository) || repository.repoRoot === undefined || realOrSelf(repository.repoRoot) !== top) return false
  const sources = loadDestinationSources({ configDir: options.configDir, sessionId: options.sessionId, cwd: folder, repoRoot: repository.repoRoot })
  const decision = decideDestination({ ...sources, sessionTarget: { status: 'none' } }, {
    cwd: folder, gitRemote: repository.gitRemote, gitRemoteUnknown: repository.gitRemoteUnknown, resumedElsewhere: options.resumedElsewhere,
  })
  return sameDestination(options.decision, decision)
}

/**
 * The paths of the files whose folders have the destination of the event too.
 * Each folder is decided once in a run.
 */
function filesWithSameDestination(
  top: string, byPath: Map<string, string>, repository: WorklogRepository, options: GitLinkOptions, decided: Map<string, boolean>,
): string[] {
  return [...byPath].filter(([, file]) => {
    const folder = path.dirname(file)
    if (!decided.has(folder)) decided.set(folder, hasSameDestination(folder, top, repository, options))
    return decided.get(folder)
  }).map(([relative]) => relative)
}

interface Repository {
  top: string
  /** Real paths of the files, by their path in the repository. */
  files: Map<string, string>
}

/**
 * Whether a folder inside a known top of a repository belongs to it: no folder
 * from it up to the top (not included) has a `.git` of another repository, such
 * as a submodule or a nested repository. The top is met by the comparison of
 * `isInside` (without the case on Windows). False (ask Git) when a folder
 * cannot be read, or when the root of the file system is reached first.
 */
export function isInKnownRepository(directory: string, top: string): boolean {
  try {
    for (let folder = directory; path.relative(top, folder) !== ''; folder = path.dirname(folder)) {
      if (fs.lstatSync(path.join(folder, '.git'), { throwIfNoEntry: false })) return false
      if (path.dirname(folder) === folder) return false
    }
    return true
  } catch {
    return false
  }
}

interface Grouped {
  repositories: Repository[]
  /** Documents in folders whose repository was not asked for, because of the limit of folders. */
  beyondLimit: number
}

async function groupByRepository(files: string[], budget: Budget): Promise<Grouped | undefined> {
  const tops = new Map<string, string | undefined>()
  const repositories = new Map<string, Repository>()
  let asked = 0
  let beyondLimit = 0
  for (const file of files) {
    const directory = path.dirname(file)
    if (!tops.has(directory)) {
      // A folder of a repository that is known needs no call of Git, and does not count as one of the folders asked for.
      const known = [...new Set(tops.values())].find(top => top !== undefined && isInside(directory, top) && isInKnownRepository(directory, top))
      if (known !== undefined) tops.set(directory, known)
      else if (asked >= MAX_FOLDERS) {
        beyondLimit++
        continue
      } else {
        const timeout = budget.timeout()
        if (timeout === undefined) return undefined
        asked++
        // The innermost repository: that of a submodule for a file in one.
        const result = await runGit(directory, ['rev-parse', '--show-toplevel'], timeout)
        const output = result.exitCode === 0 ? result.stdout?.trim() : undefined
        tops.set(directory, output ? realOrSelf(output) : undefined)
      }
    }
    const top = tops.get(directory)
    if (top === undefined || !isInside(file, top)) continue
    const relative = path.relative(top, file).split(path.sep).join('/')
    if (!isLinkedPlace(relative)) continue
    const repository = repositories.get(top) ?? { top, files: new Map<string, string>() }
    repository.files.set(relative, file)
    repositories.set(top, repository)
  }
  return { repositories: [...repositories.values()], beyondLimit }
}

/**
 * The links to the tracked documents among the files that the AI wrote in a
 * reply. Each call of Git ends at the deadline at the latest. When the time is
 * over, the repositories that were decided keep their links, and the others get
 * none.
 */
export async function collectGitLinks(written: readonly string[], options: GitLinkOptions): Promise<GitLinks> {
  if (options.decision.status !== 'resolved' || !written.length) return NONE
  const budget = new Budget(options.deadline)
  const first = written.slice(0, MAX_WRITTEN_FILES)
  const known = new Set(first)
  const beyond = new Set(written.slice(MAX_WRITTEN_FILES).filter(file => !known.has(file) && hasDocumentExtension(file)))
  const result: GitLinks = { ...NONE, links: [], limit: (options.writtenBeyondLimit ?? 0) + beyond.size }
  const files = [...new Set(first.map(documentPath).filter((file): file is string => file !== undefined))]
  if (!files.length) return result
  const grouped = await groupByRepository(files, budget)
  if (!grouped) return result
  result.limit += grouped.beyondLimit
  const decided = new Map<string, boolean>()
  for (const { top, files: byPath } of grouped.repositories) {
    const timeout = budget.timeout()
    if (timeout === undefined) break
    // Git is asked about the files only in repositories, and folders of them, whose records go to the destination of the event.
    const repository = await readWorklogRepository(top, timeout)
    if (!hasSameDestination(top, top, repository, options)) continue
    decided.set(top, true)
    const relatives = filesWithSameDestination(top, byPath, repository, options, decided)
    if (!relatives.length) continue
    const [tracked, branch] = await Promise.all([trackedPaths(top, relatives, budget), defaultBranch(top, budget)])
    // A repository that Git could not finish within the time gets no link.
    if (!tracked) continue
    const names = relatives.flatMap(relative => {
      const name = matchTrackedPath(relative, tracked)
      return name !== undefined && isSameFile(top, name, relative, byPath.get(relative) as string) ? [name] : []
    })
    const remote = repository.gitRemote === undefined ? undefined : parseGitRemote(repository.gitRemote)
    if (!names.length || !remote) continue
    if (!remote.names) {
      if (!HOSTS.has(remote.host)) result.otherHost += names.length
      continue
    }
    if (branch === MISSING) result.noDefaultBranch += names.length
    if (branch === undefined || branch === MISSING) continue
    for (const name of names) {
      const url = buildGitFileUrl({ host: remote.host, names: remote.names }, branch, name)
      const link = url && gitFileLink(url, name)
      if (link) result.links.push(link)
    }
  }
  return result
}
