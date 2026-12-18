/**
 * Terminal tmux against a real tmux binary.
 *
 * node-pty is the repository-wide manual mock (`__mocks__/node-pty.ts`; the
 * native build is not available everywhere), so the PTY client is not real.
 * Instead each test takes the exact `tmux` command line and environment that
 * TerminalSession hands to node-pty and runs it with a real tmux, detached
 * (`new-session -d` instead of attaching). Everything after that — resize,
 * split, kill, list — goes through the agent's own code against the real
 * server.
 *
 * Sockets live in a temporary directory (useTmuxSocketSandbox). The "user's
 * default server" is simulated by a server on an explicit socket in the test's
 * temporary directory (`-S`). Every tmux command here names its socket with
 * `-S`: without it tmux falls back to /tmp/tmux-<uid>/default (also when
 * TMUX_TMPDIR names a directory that does not exist), and `kill-server` there
 * would end the real tmux of the person running the tests.
 *
 * Without tmux the suite is skipped, and says so on stderr.
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// A PTY client that records what it was asked to run (the real one is native).
jest.mock('node-pty', () => ({
  spawn: jest.fn(() => ({
    pid: 4242,
    onData: jest.fn(),
    onExit: jest.fn(),
    write: jest.fn(),
    resize: jest.fn(),
    kill: jest.fn(),
  })),
}))

import * as nodePty from 'node-pty'

import { TerminalSession } from '../../src/terminal/terminal-session'
import { TerminalWebSocket, type TerminalAgentMessage } from '../../src/terminal/terminal-websocket'
import {
  getTmuxSocketPath,
  listRegisteredTmuxIdentifiers,
  listTmuxSessions,
  unregisterTmuxIdentifier,
} from '../../src/terminal/tmux-socket'
import { useTmuxSocketSandbox } from '../helpers/tmux-socket-sandbox'

const MARKER = 'AI_SUPPORT_WORKLOG_DISABLED'
const OWNER = 'ais-0123456789ab-'

function tmuxAvailability(): { ok: true } | { ok: false; reason: string } {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore', timeout: 5000 })
    return { ok: true }
  } catch {
    return { ok: false, reason: 'tmux is not installed' }
  }
}

const availability = tmuxAvailability()
if (!availability.ok) {
  // Visible in the test output: a skipped suite must not read as a pass.
  process.stderr.write(
    `[terminal-tmux.integration] SKIPPED: ${availability.reason}. Terminal tmux was NOT checked against a real tmux.\n`,
  )
}
const describeWithTmux = availability.ok ? describe : describe.skip

useTmuxSocketSandbox()

// Real panes start the user's login shell, which can take seconds when the
// whole suite runs in parallel. Set the limit here: the integration project's
// `testTimeout` in jest.config.js does not apply when several projects run
// together (`npm test`), where tests fell back to Jest's 5 s default.
jest.setTimeout(30_000)

/**
 * Run tmux synchronously with an explicit environment (no TMUX of our own).
 * The socket must be given with `-S`, so the machine's real default server is
 * never reached.
 */
function tmux(args: string[], env: NodeJS.ProcessEnv = cleanEnv()): string {
  if (args[0] !== '-S' || !path.isAbsolute(args[1] ?? '')) {
    throw new Error(`tmux in this test must name its socket with -S: ${args.join(' ')}`)
  }
  return execFileSync('tmux', args, { env, encoding: 'utf-8', timeout: 10_000 })
}

/** Socket of the simulated "user's default server" for this test. */
function userSocket(work: string): string {
  return path.join(work, 'user.sock')
}

function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  delete env.TMUX
  delete env.TMUX_PANE
  return env
}

async function waitFor<T>(probe: () => T | undefined, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** Read the KEY=VALUE environment a pane wrote to `file`. */
async function readPaneEnv(file: string): Promise<Record<string, string>> {
  const text = await waitFor(() => {
    if (!fs.existsSync(file)) return undefined
    const content = fs.readFileSync(file, 'utf-8')
    return content.includes('__END__') ? content : undefined
  }, `pane output in ${file}`)
  const env: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return env
}

describeWithTmux('terminal tmux against a real tmux', () => {
  const spawnSpy = nodePty.spawn as unknown as jest.Mock
  let work: string
  let started: string[] = []
  let savedMarker: string | undefined
  let savedTmuxTmpdir: string | undefined

  beforeEach(() => {
    spawnSpy.mockClear()
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-int-'))
    started = []
    savedMarker = process.env[MARKER]
    savedTmuxTmpdir = process.env.TMUX_TMPDIR
    // The agent process may or may not carry the marker; the pane must get it either way.
    delete process.env[MARKER]
  })

  afterEach(() => {
    for (const id of started) {
      try {
        tmux(['-S', getTmuxSocketPath(id), 'kill-server'])
      } catch {
        // already gone
      }
      // Each test starts with no registered identifiers: later tests list them.
      unregisterTmuxIdentifier(id)
    }
    try {
      if (fs.existsSync(userSocket(work))) tmux(['-S', userSocket(work), 'kill-server'])
    } catch {
      // no simulated default server in this test
    }
    if (savedMarker === undefined) delete process.env[MARKER]
    else process.env[MARKER] = savedMarker
    if (savedTmuxTmpdir === undefined) delete process.env.TMUX_TMPDIR
    else process.env.TMUX_TMPDIR = savedTmuxTmpdir
    fs.rmSync(work, { recursive: true, force: true })
  })

  /**
   * Create a TerminalSession and start the very tmux command it asked node-pty
   * for, detached. Returns the session (its PTY is the mock).
   */
  function openSession(identifier: string, options: ConstructorParameters<typeof TerminalSession>[1] = {}): TerminalSession {
    const session = new TerminalSession(`browser-${identifier}`, { tmuxSessionName: identifier, cwd: work, ...options })
    const [file, args, opts] = spawnSpy.mock.calls[spawnSpy.mock.calls.length - 1] as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ]
    expect(file).toBe('tmux')
    const detached = [...args]
    detached.splice(detached.indexOf('new-session') + 1, 0, '-d')
    execFileSync('tmux', detached, { env: opts.env, cwd: work, timeout: 10_000 })
    started.push(identifier)
    return session
  }

  /** Have a new pane of the identifier's server dump its environment. */
  async function paneEnv(identifier: string, name: string): Promise<Record<string, string>> {
    const out = path.join(work, `${name}.env`)
    tmux(['-S', getTmuxSocketPath(identifier), 'split-window', '-d', `env > '${out}'; echo __END__ >> '${out}'`])
    return readPaneEnv(out)
  }

  function wsHandlers(): {
    sent: TerminalAgentMessage[]
    call: (method: string, msg: Record<string, unknown>) => Promise<void>
  } {
    const tws = new TerminalWebSocket('http://localhost:1', 'test-token', 'agent-1', work)
    const sent: TerminalAgentMessage[] = []
    const internals = tws as unknown as Record<string, unknown>
    internals.send = (m: TerminalAgentMessage) => sent.push(m)
    return {
      sent,
      call: async (method, msg) => {
        await (internals[method] as (m: unknown) => unknown).call(tws, msg)
        await waitFor(() => (sent.length > 0 ? true : undefined), `${method} reply`)
      },
    }
  }

  it('the pane sees the work-log marker, and the dedicated socket holds exactly that session', async () => {
    const id = `${OWNER}marker`
    openSession(id)

    const env = await paneEnv(id, 'marker')
    expect(env[MARKER]).toBe('1')
    expect(tmux(['-S', getTmuxSocketPath(id), 'list-sessions', '-F', '#{session_name}']).trim()).toBe(id)
  })

  it('does not leak into the user\'s default server, whether it started before or after the agent session', async () => {
    const userEnv = cleanEnv()
    delete userEnv[MARKER]
    const user = ['-S', userSocket(work)]

    // Existing default server first, then the agent session.
    tmux([...user, 'new-session', '-d', '-s', 'user-own'], userEnv)
    openSession(`${OWNER}leak-a`)
    // A second user session after the agent started.
    tmux([...user, 'new-session', '-d', '-s', 'user-later'], userEnv)
    openSession(`${OWNER}leak-b`)

    const userSessions = tmux([...user, 'list-sessions', '-F', '#{session_name}'], userEnv).trim().split('\n').sort()
    expect(userSessions).toEqual(['user-later', 'user-own'])
    const globalEnv = tmux([...user, 'show-environment', '-g'], userEnv)
    expect(globalEnv).not.toContain(MARKER)
    // A pane of the user's server does not see the marker either.
    const out = path.join(work, 'user.env')
    tmux([...user, 'split-window', '-d', '-t', 'user-own', `env > '${out}'; echo __END__ >> '${out}'`], userEnv)
    expect((await readPaneEnv(out))[MARKER]).toBeUndefined()
  })

  it('a second terminal session gets its own SHELL, ZDOTDIR, GIT_SSH_COMMAND, remote and Web environment', async () => {
    const one = `${OWNER}env-one`
    const two = `${OWNER}env-two`
    const options = (n: string) => ({
      envVarsOverride: {
        GIT_SSH_KEY_CONTENT_BASE64: Buffer.from(`fake-key-${n}`).toString('base64'),
        SAMPLE_WEB_SETTING: `web-${n}`,
      },
      remoteShell: { script: '#!/bin/sh\nexec sh\n', files: [], env: { SAMPLE_REMOTE_TOKEN: `remote-${n}` } },
    })
    openSession(one, options('one'))
    openSession(two, options('two'))

    const [envOne, envTwo] = [await paneEnv(one, 'one'), await paneEnv(two, 'two')]
    expect(envOne.SAMPLE_WEB_SETTING).toBe('web-one')
    expect(envTwo.SAMPLE_WEB_SETTING).toBe('web-two')
    expect(envOne.SAMPLE_REMOTE_TOKEN).toBe('remote-one')
    expect(envTwo.SAMPLE_REMOTE_TOKEN).toBe('remote-two')
    expect(envOne.GIT_SSH_COMMAND).toBeDefined()
    expect(envOne.GIT_SSH_COMMAND).not.toBe(envTwo.GIT_SSH_COMMAND)
    expect(envOne.SHELL).not.toBe(envTwo.SHELL)
    if (envOne.ZDOTDIR || envTwo.ZDOTDIR) expect(envOne.ZDOTDIR).not.toBe(envTwo.ZDOTDIR)
    expect(envTwo[MARKER]).toBe('1')
  })

  it('uses the same socket whatever TMUX_TMPDIR the calling process has', async () => {
    const id = `${OWNER}tmpdir`
    process.env.TMUX_TMPDIR = path.join(work, 'first')
    const session = openSession(id)
    process.env.TMUX_TMPDIR = path.join(work, 'second')

    expect((await listTmuxSessions(OWNER)).map((s) => s.name)).toEqual([id])
    session.resize(91, 27)
    await waitFor(() => {
      const size = tmux(['-S', getTmuxSocketPath(id), 'display-message', '-p', '#{window_width}x#{window_height}']).trim()
      return size === '91x27' ? size : undefined
    }, 'resize')
  })

  it('after a hook renames the tmux session, resize, split, list and kill still work', async () => {
    const id = `${OWNER}renamed`
    const session = openSession(id)
    const socket = getTmuxSocketPath(id)
    tmux(['-S', socket, 'rename-session', '-t', id, 'Fix the login page'])

    session.resize(101, 33)
    await waitFor(() => {
      const size = tmux(['-S', socket, 'display-message', '-p', '#{window_width}x#{window_height}']).trim()
      return size === '101x33' ? size : undefined
    }, 'resize after rename')

    const split = wsHandlers()
    await split.call('handleSplitPane', { type: 'split_pane', requestId: 'r1', sessionName: id, direction: 'vertical' })
    expect(split.sent[0]).toMatchObject({ type: 'tmux_pane_split', success: true })
    expect(tmux(['-S', socket, 'list-panes', '-F', '#{pane_id}']).trim().split('\n').length).toBeGreaterThanOrEqual(2)

    const list = wsHandlers()
    await list.call('handleTmuxListSessions', { type: 'tmux_list_sessions', requestId: 'r2', userHash: '0123456789ab' })
    expect(list.sent[0].sessions?.map((s) => s.name)).toEqual([id])

    const kill = wsHandlers()
    await kill.call('handleTmuxKillSession', { type: 'tmux_kill_session', requestId: 'r3', name: id, userHash: '0123456789ab' })
    expect(kill.sent[0]).toMatchObject({ type: 'tmux_session_killed', success: true })
    expect(() => tmux(['-S', socket, 'list-sessions'])).toThrow()
    expect(listRegisteredTmuxIdentifiers()).toEqual([])
  })

  it('after a CLI restart (no TerminalSession objects left), list, split and kill find the session from its files', async () => {
    const id = `${OWNER}restart`
    openSession(id) // the object is dropped: only the tmux server and the files remain

    const list = wsHandlers()
    await list.call('handleTmuxListSessions', { type: 'tmux_list_sessions', requestId: 'r1', userHash: '0123456789ab' })
    expect(list.sent[0].sessions).toEqual([
      expect.objectContaining({ name: id, windows: 1 }),
    ])

    const split = wsHandlers()
    await split.call('handleSplitPane', { type: 'split_pane', requestId: 'r2', sessionName: id })
    expect(split.sent[0]).toMatchObject({ success: true })

    const kill = wsHandlers()
    await kill.call('handleTmuxKillSession', { type: 'tmux_kill_session', requestId: 'r3', name: id })
    expect(kill.sent[0]).toMatchObject({ success: true })

    const after = wsHandlers()
    await after.call('handleTmuxListSessions', { type: 'tmux_list_sessions', requestId: 'r4', userHash: '0123456789ab' })
    expect(after.sent[0].sessions).toEqual([])
  })

  it('reattaching with another browser session id reuses the same server', async () => {
    const id = `${OWNER}reattach`
    openSession(id)
    // Second open for the same identifier: the server is up, so it attaches instead of creating.
    const again = new TerminalSession('browser-other', { tmuxSessionName: id, cwd: work })
    const [, args] = spawnSpy.mock.calls[spawnSpy.mock.calls.length - 1] as [string, string[], { env: NodeJS.ProcessEnv }]
    expect(args).toEqual(['-S', getTmuxSocketPath(id), 'attach-session'])
    expect(tmux(['-S', args[1], 'list-sessions', '-F', '#{session_name}']).trim()).toBe(id)
    void again
  })

  it('reopening after a hook renamed the session attaches to it instead of creating a second one', async () => {
    const id = `${OWNER}reopen-renamed`
    openSession(id)
    const socket = getTmuxSocketPath(id)
    tmux(['-S', socket, 'rename-session', '-t', id, 'Fix the login page'])

    const again = new TerminalSession('browser-reopen', { tmuxSessionName: id, cwd: work })
    const [, args, opts] = spawnSpy.mock.calls[spawnSpy.mock.calls.length - 1] as [string, string[], { env: NodeJS.ProcessEnv }]
    // No session name: tmux attaches to the server's only session, whatever it is called now.
    expect(args).toEqual(['-S', socket, 'attach-session'])
    // Attaching needs a terminal; run the same target resolution without one
    // (`display-message` with no -t picks the session attach-session would).
    expect(tmux(['-S', socket, 'display-message', '-p', '#{session_name}'], opts.env).trim()).toBe('Fix the login page')
    expect(tmux(['-S', socket, 'list-sessions', '-F', '#{session_name}']).trim().split('\n')).toEqual(['Fix the login page'])
    expect(listRegisteredTmuxIdentifiers()).toEqual([id])
    void again
  })
})
