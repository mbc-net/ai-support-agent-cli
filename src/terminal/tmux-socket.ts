/**
 * Per-terminal-session tmux servers.
 *
 * Every tmux call the terminal feature makes (new / resize / kill / list /
 * split) goes through this module, which points tmux at a dedicated socket
 * with `-S <absolute path>`:
 *
 * - One server per terminal session. A tmux server keeps the environment of
 *   its first client, so a shared server would hand the first session's
 *   environment (`SHELL` wrapper, `ZDOTDIR`, `GIT_SSH_COMMAND`, remote-host
 *   credentials, Web env overrides, the work-log marker) to every later
 *   session. A dedicated server gives each session its own.
 * - Never the user's default server, so agent sessions (and the work-log
 *   marker) do not leak into the user's own tmux, and vice versa.
 * - `-S` with an absolute path, not `-L` / `TMUX_TMPDIR`: the socket must be
 *   the same no matter how the calling process's environment differs.
 *
 * The socket is derived from the terminal identifier the API sends
 * (`ais-{userHash}-…`, stable across reconnects), never from the tmux session
 * name, which hooks may rename. Since each server holds exactly one session,
 * reattach / resize / split target "the only session" (no `-t`) and kill is
 * `kill-server`.
 *
 * Layout: `/tmp/ais-<uid>/` (0700, owned by us, not a symlink) holds
 *   - `<hash>`    the tmux socket (hash = first 16 hex chars of SHA-256 of
 *                 the identifier — keeps the path far below the 104-byte
 *                 macOS limit)
 *   - `<hash>.id` the identifier (first line) and a generation token written
 *                 anew by every registration (0600). Listing enumerates
 *                 these, so sessions are found again after the CLI restarts.
 */
import { execFile, spawnSync, type ExecFileException } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'

import { logger } from '../logger'
import { getErrorMessage, isErrnoException } from '../utils'

/** Short, fixed root: os.tmpdir() on macOS is too long for a socket path. */
const SOCKET_ROOT = '/tmp'
const SOCKET_DIR_PREFIX = 'ais-'
const ID_FILE_SUFFIX = '.id'
const SOCKET_HASH_LENGTH = 16
/** Identifier: letters, digits and `-` only. */
const IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+$/
/**
 * Upper bound for the identifier. The API sends `ais-{userHash}-{sessionId}`
 * and a sessionId is at most 100 characters (utils/safe-session-id.ts).
 */
export const TMUX_IDENTIFIER_MAX_LENGTH = 200
/** Listing probes each server; a server that does not answer is reported as unreachable. */
export const LIST_PROBE_TIMEOUT_MS = 3000
/**
 * No new probe starts after this long, so a listing answers within
 * LIST_DEADLINE_MS + LIST_PROBE_TIMEOUT_MS (8 s), before the Web gives up
 * waiting (10 s). Identifiers not probed by then are reported as unreachable.
 */
export const LIST_DEADLINE_MS = 5000
/** At most this many tmux processes run at once while listing. */
export const LIST_PROBE_CONCURRENCY = 8
/**
 * Timeout for tmux control commands (the "is the server up?" check before
 * attaching, kill-server, split-window). A server that does not answer in
 * time is reported as a failure, never as "no server".
 */
export const TMUX_COMMAND_TIMEOUT_MS = 5000
/**
 * checkTmuxServer runs synchronously (spawnSync) and blocks the agent's
 * event loop while it waits, so it gets a much shorter timeout. A live
 * server answers has-session in milliseconds.
 */
export const TMUX_HAS_SESSION_TIMEOUT_MS = 1500
const LIST_FORMAT =
  '#{session_windows}\t#{session_attached}\t#{session_created}\t#{session_activity}'

/**
 * A socket or identifier file younger than this is never treated as stale: a
 * session being created registers its identifier before tmux creates the
 * socket, and a fresh server may have just replaced a dead one's socket.
 */
export const TMUX_STALE_GRACE_MS = 10_000

/**
 * An identifier file with no socket at all is removed only after this long:
 * until then the session may still be starting its server.
 */
export const TMUX_ORPHAN_ID_GRACE_MS = 60_000

/**
 * tmux's answers when nothing is listening on the socket. `error connecting
 * to <path> (<reason>)` counts only for "no such file" / "connection
 * refused": other reasons (permission denied, too many open files, ...) can
 * hit a live server.
 */
const NO_SERVER_PATTERN =
  /no server running|error connecting to .*\((?:No such file or directory|Connection refused)\)|server exited unexpectedly/i

/**
 * Whether a failed tmux command failed only because the server is not there
 * (already gone, or never started). A timeout (the process was killed) is a
 * failure of its own, not "no server".
 */
export function isTmuxNoServerError(err: ExecFileException, stderr: string): boolean {
  if (err.killed) return false
  return NO_SERVER_PATTERN.test(stderr) || NO_SERVER_PATTERN.test(err.message)
}

/**
 * Information about a single terminal tmux session.
 */
export interface TmuxSessionInfo {
  /** Terminal identifier (e.g. "ais-{userHash}-{sessionId}") */
  name: string
  /** Number of windows in the session */
  windows: number
  /** Whether the session is currently attached */
  attached: boolean
  /** Session creation time as Unix timestamp (seconds since epoch) */
  created: number
  /** Last activity time as Unix timestamp (seconds since epoch) */
  activity: number
}

export type TmuxCallback = (err: ExecFileException | null, stdout: string, stderr: string) => void

let socketDirOverride: string | null = null

/**
 * Tests only: put sockets and identifier files under `dir` instead of
 * `/tmp/ais-<uid>`, so tests never touch a real user's terminal sessions.
 * Pass null to restore the default.
 */
export function _setTmuxSocketDirForTests(dir: string | null): void {
  socketDirOverride = dir
}

/** Whether `id` is an acceptable terminal identifier. */
export function isValidTmuxIdentifier(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= TMUX_IDENTIFIER_MAX_LENGTH &&
    IDENTIFIER_PATTERN.test(id)
  )
}

function assertValidIdentifier(id: string): void {
  if (!isValidTmuxIdentifier(id)) {
    throw new Error('Invalid terminal identifier for tmux')
  }
}

function currentUid(): number {
  /* istanbul ignore next -- process.getuid is missing only on Windows */
  if (typeof process.getuid !== 'function') {
    throw new Error('tmux sockets require a POSIX user id')
  }
  return process.getuid()
}

/** `/tmp/ais-<uid>` (or the test override). Does not create it. */
export function getTmuxSocketDir(): string {
  return socketDirOverride ?? path.join(SOCKET_ROOT, `${SOCKET_DIR_PREFIX}${currentUid()}`)
}

/**
 * Create the socket directory (0700) if needed and verify it is a real
 * directory (not a symlink) owned by us and closed to others. Another local
 * user could pre-create `/tmp/ais-<uid>`; using it would let them hijack or
 * eavesdrop on terminal sessions, so anything unexpected is an error.
 */
export function ensureTmuxSocketDir(): string {
  const dir = getTmuxSocketDir()
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (err) {
    if (!isErrnoException(err, 'EEXIST')) throw err
  }
  const st = fs.lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`tmux socket directory is not a directory: ${dir}`)
  }
  if (st.uid !== currentUid()) {
    throw new Error(`tmux socket directory is owned by another user: ${dir}`)
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`tmux socket directory is accessible by other users: ${dir}`)
  }
  return dir
}

function socketName(identifier: string): string {
  return createHash('sha256').update(identifier).digest('hex').slice(0, SOCKET_HASH_LENGTH)
}

/** Absolute socket path for a terminal identifier (validates; ensures the directory). */
export function getTmuxSocketPath(identifier: string): string {
  assertValidIdentifier(identifier)
  return path.join(ensureTmuxSocketDir(), socketName(identifier))
}

/** Full tmux argv for `args` on the identifier's dedicated server. */
export function buildTmuxArgs(identifier: string, args: readonly string[]): string[] {
  return ['-S', getTmuxSocketPath(identifier), ...args]
}

/**
 * Environment for tmux control commands. `TMUX` / `TMUX_PANE` would make
 * tmux resolve "the current session" from the agent's own surroundings (when
 * the agent itself runs inside tmux); drop them so the dedicated server's
 * only session is the target.
 */
function controlEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.TMUX
  delete env.TMUX_PANE
  delete env.TMUX_TMPDIR
  return env
}

/**
 * Run a tmux control command on the identifier's dedicated server. Throws
 * synchronously for an invalid identifier or an unsafe socket directory.
 */
export function runTmux(
  identifier: string,
  args: readonly string[],
  callback: TmuxCallback,
  options: { timeout?: number } = {},
): void {
  const argv = buildTmuxArgs(identifier, args)
  execFile(
    'tmux',
    argv,
    { env: controlEnv(), encoding: 'utf-8', ...(options.timeout ? { timeout: options.timeout } : {}) },
    (err, stdout, stderr) => callback(err, String(stdout ?? ''), String(stderr ?? '')),
  )
}

export type TmuxServerState = 'running' | 'absent'

/**
 * Whether the identifier's dedicated server is up (and so holds its session).
 * Synchronous: the PTY is spawned in a constructor and must know whether to
 * attach to the existing session (whatever it is named now — hooks may
 * rename it) or create one.
 *
 * Only tmux's own "no server" answer means 'absent'. Anything else (timeout,
 * tmux failing to start, another error) throws: creating a session then
 * would put a second session on a live server.
 */
export function checkTmuxServer(identifier: string): TmuxServerState {
  const argv = buildTmuxArgs(identifier, ['has-session'])
  const result = spawnSync('tmux', argv, {
    env: controlEnv(),
    encoding: 'utf-8',
    timeout: TMUX_HAS_SESSION_TIMEOUT_MS,
  })
  if (result.status === 0) return 'running'
  const stderr = String(result.stderr ?? '')
  if (!result.error && result.signal === null && NO_SERVER_PATTERN.test(stderr)) return 'absent'
  const reason = result.error
    ? getErrorMessage(result.error)
    : result.signal
      ? `killed by ${result.signal} (no answer within ${TMUX_HAS_SESSION_TIMEOUT_MS} ms)`
      : stderr.trim() || `exit status ${String(result.status)}`
  throw new Error(`Could not tell whether the tmux server for ${identifier} is running: ${reason}`)
}

function idFilePath(dir: string, identifier: string): string {
  return path.join(dir, `${socketName(identifier)}${ID_FILE_SUFFIX}`)
}

/**
 * Record the identifier next to its socket so listing finds it after a
 * restart. Every call writes a new generation token: opening a terminal
 * registers before it starts (or attaches to) the server, so a changed token
 * tells a pending cleanup that the registration is no longer the one it saw.
 */
export function registerTmuxIdentifier(identifier: string): void {
  assertValidIdentifier(identifier)
  const dir = ensureTmuxSocketDir()
  const file = idFilePath(dir, identifier)
  fs.writeFileSync(file, `${identifier}\n${randomUUID()}\n`, { mode: 0o600 })
  fs.chmodSync(file, 0o600)
}

/** [identifier, generation] of an identifier file, or null when it cannot be read. */
function readIdFile(file: string): [string, string] | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null
    const [identifier = '', generation = ''] = fs.readFileSync(file, 'utf-8').split('\n')
    return [identifier.trim(), generation.trim()]
  } catch {
    return null
  }
}

/** Forget the identifier and remove its socket file (both best effort). */
export function unregisterTmuxIdentifier(identifier: string): void {
  if (!isValidTmuxIdentifier(identifier)) return
  const dir = getTmuxSocketDir()
  for (const file of [idFilePath(dir, identifier), path.join(dir, socketName(identifier))]) {
    try {
      fs.rmSync(file, { force: true })
    } catch (err) {
      logger.debug(`[terminal] failed to remove ${file}: ${getErrorMessage(err)}`)
    }
  }
}

/** Which registration was in place when an operation on its server started. */
export interface TmuxRegistrationSnapshot {
  /** Generation token of the identifier file, or null when there was none. */
  generation: string | null
}

/** Record the identifier's registration, before an operation that may end the server. */
export function snapshotTmuxRegistration(identifier: string): TmuxRegistrationSnapshot {
  assertValidIdentifier(identifier)
  const entry = readIdFile(idFilePath(getTmuxSocketDir(), identifier))
  return { generation: entry ? entry[1] : null }
}

/**
 * unregisterTmuxIdentifier, but only while the registration is still the one
 * in `before`. The identifier is stable across reopenings, so by the time an
 * asynchronous kill-server answers, the terminal may have been opened again:
 * that re-registers (new generation) before its server starts, and its files
 * are left alone. Socket inodes are not compared: Linux reuses an inode
 * number right away, so a new socket can look like the old one.
 * Returns whether the files were removed.
 */
export function unregisterTmuxIdentifierIfUnchanged(
  identifier: string,
  before: TmuxRegistrationSnapshot,
): boolean {
  if (!isValidTmuxIdentifier(identifier)) return false
  const entry = readIdFile(idFilePath(getTmuxSocketDir(), identifier))
  const current = entry ? entry[1] : null
  if (current !== null && current !== before.generation) return false
  unregisterTmuxIdentifier(identifier)
  return true
}

/**
 * Identifiers recorded in the socket directory. Files whose content is not a
 * valid identifier, or whose name does not match the identifier's hash, are
 * ignored. Returns [] when the directory does not exist yet. Throws when the
 * directory exists but is unusable (another user's, a symlink, open to
 * others) or cannot be read: that is a failure, not "no sessions".
 */
export function listRegisteredTmuxIdentifiers(): string[] {
  if (!fs.existsSync(getTmuxSocketDir())) return []
  const dir = ensureTmuxSocketDir()
  const identifiers: string[] = []
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.endsWith(ID_FILE_SUFFIX)) continue
    const idEntry = readIdFile(path.join(dir, entry))
    if (!idEntry) continue
    const content = idEntry[0]
    if (!isValidTmuxIdentifier(content)) continue
    if (`${socketName(content)}${ID_FILE_SUFFIX}` !== entry) continue
    identifiers.push(content)
  }
  return identifiers.sort()
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file)
  } catch {
    return null
  }
}

/**
 * Remove the identifier file of a registration that has no socket (before
 * and after the probe) and is older than TMUX_ORPHAN_ID_GRACE_MS: its server
 * ended without unregistering (the CLI died first, or the socket was
 * removed). Left alone, every listing would probe it again.
 */
function removeOrphanIdFile(identifier: string): void {
  const dir = getTmuxSocketDir()
  if (lstatOrNull(path.join(dir, socketName(identifier)))) return
  const file = idFilePath(dir, identifier)
  const idStat = lstatOrNull(file)
  if (!idStat || Date.now() - idStat.mtimeMs < TMUX_ORPHAN_ID_GRACE_MS) return
  try {
    fs.rmSync(file, { force: true })
  } catch (err) {
    logger.debug(`[terminal] failed to remove ${file}: ${getErrorMessage(err)}`)
  }
}

/**
 * Remove the files of a server that died (crash / reboot), but only when it
 * is certainly dead and not being (re)created:
 * - the socket existed before the probe and is the same file now (a new
 *   server replaces it with a new one);
 * - no socket at all is handled by removeOrphanIdFile;
 * - neither the socket nor the identifier file is younger than the grace
 *   period;
 * - the identifier was not registered again meanwhile (same generation).
 */
function removeStaleTmuxFiles(
  identifier: string,
  before: fs.Stats | null,
  registration: TmuxRegistrationSnapshot,
): void {
  if (!before?.isSocket()) return
  const dir = getTmuxSocketDir()
  const after = lstatOrNull(path.join(dir, socketName(identifier)))
  if (!after || after.ino !== before.ino || after.dev !== before.dev) return
  const now = Date.now()
  if (now - after.mtimeMs < TMUX_STALE_GRACE_MS) return
  const idStat = lstatOrNull(idFilePath(dir, identifier))
  if (idStat && now - idStat.mtimeMs < TMUX_STALE_GRACE_MS) return
  unregisterTmuxIdentifierIfUnchanged(identifier, registration)
}

/**
 * Ask the identifier's server about its (only) session. Resolves null when
 * there is nothing to show. A socket nobody answers on is a leftover of a
 * server that died (crash / reboot): its files are removed here (see
 * removeStaleTmuxFiles for when that is safe).
 */
export function probeTmuxSession(identifier: string): Promise<TmuxSessionInfo | null> {
  return probeTmuxSessionDetailed(identifier).then((r) => (r.kind === 'session' ? r.session : null))
}

type ProbeResult =
  | { kind: 'session'; session: TmuxSessionInfo }
  | { kind: 'none' }
  | { kind: 'unreachable'; reason: string }

function probeTmuxSessionDetailed(identifier: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    try {
      const socketBefore = lstatOrNull(getTmuxSocketPath(identifier))
      const registration = snapshotTmuxRegistration(identifier)
      runTmux(
        identifier,
        ['list-sessions', '-F', LIST_FORMAT],
        (err, stdout, stderr) => {
          if (err) {
            if (isErrnoException(err, 'ENOENT')) {
              // tmux is not installed: nothing to list, nothing to clean up.
              resolve({ kind: 'none' })
              return
            }
            if (isTmuxNoServerError(err, stderr)) {
              if (socketBefore) {
                removeStaleTmuxFiles(identifier, socketBefore, registration)
              } else {
                removeOrphanIdFile(identifier)
              }
              resolve({ kind: 'none' })
              return
            }
            logger.warn(`[terminal] tmux list-sessions failed for ${identifier}: ${err.message}`)
            resolve({ kind: 'unreachable', reason: err.message })
            return
          }
          const line = stdout.split('\n').find((l) => l.trim().length > 0)
          if (!line) {
            resolve({ kind: 'none' })
            return
          }
          const [windows, attached, created, activity] = line.split('\t')
          resolve({
            kind: 'session',
            session: {
              name: identifier,
              windows: parseInt(windows, 10),
              attached: attached === '1',
              created: parseInt(created, 10),
              activity: parseInt(activity, 10),
            },
          })
        },
        { timeout: LIST_PROBE_TIMEOUT_MS },
      )
    } catch (err) {
      const reason = getErrorMessage(err)
      logger.warn(`[terminal] tmux list-sessions skipped for ${identifier}: ${reason}`)
      resolve({ kind: 'unreachable', reason })
    }
  })
}

/** Result of listing: the sessions found, and the identifiers whose server could not be asked. */
export interface TmuxSessionListing {
  sessions: TmuxSessionInfo[]
  /** Registered, but the server did not answer (timeout, unexpected error): state unknown. */
  unreachable: string[]
}

/**
 * Sessions whose identifier starts with `ownerPrefix`, found via the
 * identifier files. Probes at most LIST_PROBE_CONCURRENCY servers at a time.
 * A server that does not answer is reported in `unreachable` (not dropped
 * silently as if it did not exist). Rejects when the socket directory is
 * unusable (see listRegisteredTmuxIdentifiers).
 */
export async function listTmuxSessionsDetailed(ownerPrefix: string): Promise<TmuxSessionListing> {
  const identifiers = listRegisteredTmuxIdentifiers().filter((id) => id.startsWith(ownerPrefix))
  const notProbed: ProbeResult = { kind: 'unreachable', reason: 'not probed before the listing deadline' }
  const results: ProbeResult[] = new Array<ProbeResult>(identifiers.length).fill(notProbed)
  const deadline = Date.now() + LIST_DEADLINE_MS
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < identifiers.length && Date.now() < deadline) {
      const index = next++
      results[index] = await probeTmuxSessionDetailed(identifiers[index])
    }
  }
  const workers = Math.min(LIST_PROBE_CONCURRENCY, identifiers.length)
  await Promise.all(Array.from({ length: workers }, () => worker()))
  const sessions: TmuxSessionInfo[] = []
  const unreachable: string[] = []
  results.forEach((r, i) => {
    if (r.kind === 'session') sessions.push(r.session)
    else if (r.kind === 'unreachable') unreachable.push(identifiers[i])
  })
  return { sessions, unreachable }
}

/** The sessions of listTmuxSessionsDetailed only. */
export async function listTmuxSessions(ownerPrefix: string): Promise<TmuxSessionInfo[]> {
  return (await listTmuxSessionsDetailed(ownerPrefix)).sessions
}
