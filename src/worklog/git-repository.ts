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

async function runGit(cwd: string, args: string[]): Promise<{ output?: string; exitCode?: unknown }> {
  try {
    const { stdout } = await execFileAsync(
      'git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { cwd, env: process.env, encoding: 'utf8', timeout: 400, maxBuffer: 16 * 1024 },
    )
    return { output: stdout.trim() || undefined, exitCode: 0 }
  } catch (error) {
    // Not a number when Git did not start or was stopped.
    return { exitCode: (error as { code?: unknown }).code }
  }
}

export async function readWorklogGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  return (await runGit(cwd, args)).output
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
function isOutsideGit(cwd: string): boolean {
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

export async function readWorklogRepository(cwd: string): Promise<WorklogRepository> {
  const [root, remote] = await Promise.all([
    runGit(cwd, ['rev-parse', '--show-toplevel']),
    runGit(cwd, ['config', '--get', 'remote.origin.url']),
  ])
  // Exit code 1 means that the value is not set. Git also returns it for a
  // repository that it refuses to use, but then it does not report the root.
  const known = remote.exitCode === 0 || (remote.exitCode === 1 && root.output !== undefined) || isOutsideGit(cwd)
  return { repoRoot: root.output, gitRemote: normalizeGitRemote(remote.output), gitRemoteUnknown: !known }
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
