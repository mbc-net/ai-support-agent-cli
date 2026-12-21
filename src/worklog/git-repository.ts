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
