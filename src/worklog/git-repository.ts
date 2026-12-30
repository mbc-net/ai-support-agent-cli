import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { promisify } from 'node:util'

import { normalizeGitRemote } from './git-remote'

const execFileAsync = promisify(execFile)

export interface WorklogRepository {
  /** Root of the Git work tree, if any. */
  repoRoot?: string
  /** Normalized URL of `origin`. */
  gitRemote?: string
  /** There may be a remote, but Git could not read it (a failure or a timeout). */
  gitRemoteUnknown: boolean
}

export interface GitResult {
  /** The output as Git wrote it. Not trimmed: `-z` output ends with a NUL that belongs to the last entry. */
  stdout?: string
  /** A number when Git ran to its end. Anything else when it did not start or was stopped (also on a timeout). */
  exitCode?: unknown
}

/**
 * Variables that make Git use another repository, index or object store than
 * the one of the folder (§5.9). A hook may inherit them from a Git command that
 * runs the AI tool, so they are not passed on.
 */
const REPOSITORY_VARIABLES = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
]

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const name of REPOSITORY_VARIABLES) delete env[name]
  return env
}

/** The longest that one call of Git may take. */
export const GIT_TIMEOUT_MS = 400

/**
 * Run Git for the work log: at most `timeout` ms (400 by default) and 16 KiB of
 * output, for the repository of `cwd`.
 */
export async function runGit(cwd: string, args: string[], timeout: number = GIT_TIMEOUT_MS): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync(
      'git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { cwd, env: gitEnvironment(), encoding: 'utf8', timeout, maxBuffer: 16 * 1024 },
    )
    return { stdout, exitCode: 0 }
  } catch (error) {
    // Not a number when Git did not start or was stopped.
    return { exitCode: (error as { code?: unknown }).code }
  }
}

function trimmed(result: GitResult): string | undefined {
  return result.stdout?.trim() || undefined
}

export async function readWorklogGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  return trimmed(await runGit(cwd, args))
}

/**
 * False when anything about the repository of a folder may be missing from what
 * was read, also because the folder or its repository is gone.
 */
export function isRepositoryCertain(cwd: string, { repoRoot, gitRemoteUnknown }: WorklogRepository): boolean {
  if (gitRemoteUnknown || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return false
  return repoRoot !== undefined || isOutsideGit(cwd)
}

/** True only when no parent directory has a `.git`. Does not use Git, which may have failed. */
export function isOutsideGit(cwd: string): boolean {
  try {
    let directory = fs.realpathSync.native(cwd)
    for (;;) {
      if (fs.lstatSync(path.join(directory, '.git'), { throwIfNoEntry: false })) return false
      const parent = path.dirname(directory)
      if (parent === directory) return true
      directory = parent
    }
  } catch {
    return false
  }
}

export async function readWorklogRepository(cwd: string, timeout: number = GIT_TIMEOUT_MS): Promise<WorklogRepository> {
  const [root, remote] = await Promise.all([
    runGit(cwd, ['rev-parse', '--show-toplevel'], timeout),
    runGit(cwd, ['config', '--get', 'remote.origin.url'], timeout),
  ])
  // Exit code 1 means that the value is not set. Git also returns it for a
  // repository that it refuses to use, but then it does not report the root.
  const repoRoot = trimmed(root)
  const known = remote.exitCode === 0 || (remote.exitCode === 1 && repoRoot !== undefined) || isOutsideGit(cwd)
  return { repoRoot, gitRemote: normalizeGitRemote(trimmed(remote)), gitRemoteUnknown: !known }
}

/** A repository together with proof of which directories were read. */
export interface WorklogFolder extends WorklogRepository {
  /** Undefined when the directory was gone, or was replaced meanwhile. */
  cwdId?: string
  repoRootId?: string
}

/** The ID of a directory that exists but has no creation time, such as the root of an exFAT volume. */
const UNIDENTIFIED = 'unidentified'

/**
 * Tells a directory from another one that is made at the same path later.
 * Without the device number, which can change when the computer restarts.
 */
export function readFolderId(directory: string): string | undefined {
  try {
    const stat = fs.statSync(directory, { bigint: true })
    if (!stat.isDirectory()) return undefined
    return stat.birthtimeNs > 0n ? `${stat.ino}-${stat.birthtimeNs}` : UNIDENTIFIED
  } catch {
    return undefined
  }
}

/** Whether a directory is certainly the one that had this ID. */
export function isSameFolder(directory: string, id: unknown): boolean {
  return id !== undefined && id !== UNIDENTIFIED && readFolderId(directory) === id
}

/**
 * Whether a directory, or a directory or link on the way to it, was made after
 * a time: the path then led somewhere else before. A directory that was moved
 * to the path keeps the time when it was made and is not noticed.
 */
export function isMadeAfter(directory: string, time: number): boolean {
  const paths = new Set<string>()
  const add = (file: string) => {
    for (let current = file; !paths.has(current); current = path.dirname(current)) paths.add(current)
  }
  add(path.resolve(directory))
  try {
    add(fs.realpathSync.native(directory))
  } catch {
    // What is left of the path still counts.
  }
  return [...paths].some(file => {
    try {
      return Math.floor(fs.lstatSync(file).birthtimeMs) > time
    } catch {
      return false
    }
  })
}

export async function readWorklogFolder(cwd: string): Promise<WorklogFolder> {
  const cwdId = readFolderId(cwd)
  const repository = await readWorklogRepository(cwd)
  const repoRootId = repository.repoRoot === undefined ? undefined : readFolderId(repository.repoRoot)
  // What Git reported may be about another directory.
  if (cwdId === undefined || readFolderId(cwd) !== cwdId) return { gitRemoteUnknown: true }
  return { ...repository, cwdId, repoRootId }
}
