/**
 * Tests for tmux session management messages in TerminalWebSocket.
 *
 * Uses a real WebSocket server (same pattern as terminal-websocket.spec.ts).
 * child_process is mocked at module level to avoid actually running tmux;
 * the tests check the arguments each tmux call receives. Every terminal
 * session has its own tmux server (`-S <socket>`, see tmux-socket.ts), and
 * sockets / identifier files go to a per-test temporary directory.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import WebSocket from 'ws'

// Mock child_process at module level (execFile property is non-configurable in Node.js)
jest.mock('child_process', () => ({
  execFile: jest.fn(),
}))

import * as childProcess from 'child_process'
import { TerminalWebSocket } from '../../src/terminal/terminal-websocket'
import type { TerminalAgentMessage, TerminalServerMessage } from '../../src/terminal/terminal-websocket'
import { logger } from '../../src/logger'
import * as tmuxSocket from '../../src/terminal/tmux-socket'
import { closeSocket, listenOnSocket } from '../helpers/tmux-socket-sandbox'
import {
  TMUX_STALE_GRACE_MS,
  _setTmuxSocketDirForTests,
  getTmuxSocketPath,
  listRegisteredTmuxIdentifiers,
  registerTmuxIdentifier,
} from '../../src/terminal/tmux-socket'

const execFileMock = childProcess.execFile as jest.Mock

type TmuxReply = [Error | null, string, string]

/** Answer every tmux call with `reply(args)`. Callback is the last argument. */
function mockTmux(reply: (args: string[]) => TmuxReply): void {
  execFileMock.mockImplementation((_cmd: string, args: string[], ...rest: unknown[]) => {
    const callback = rest[rest.length - 1] as (err: Error | null, stdout: string, stderr: string) => void
    const [err, stdout, stderr] = reply(args)
    callback(err, stdout, stderr)
    return {}
  })
}

function tmuxCalls(subcommand: string): string[][] {
  return execFileMock.mock.calls
    .map((c) => c[1] as string[])
    .filter((args) => args.includes(subcommand))
}

describe('TerminalWebSocket — tmux session management', () => {
  let server: WebSocket.Server
  let serverPort: number
  let terminalWs: TerminalWebSocket
  let exitSpy: jest.SpyInstance
  let socketDir: string

  beforeEach((done) => {
    jest.clearAllMocks()
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-ws-'))
    socketDir = path.join(parent, 'sockets')
    _setTmuxSocketDirForTests(socketDir)

    server = new WebSocket.Server({ port: 0 }, () => {
      const addr = server.address()
      serverPort = typeof addr === 'object' && addr !== null ? addr.port : 0
      ;(server as unknown as { _server: { unref(): void } })._server?.unref()
      done()
    })
  })

  afterEach((done) => {
    exitSpy.mockRestore()
    if (terminalWs) terminalWs.disconnect()
    _setTmuxSocketDirForTests(null)
    fs.rmSync(path.dirname(socketDir), { recursive: true, force: true })
    server.close(() => done())
  })

  function createTerminalWs(): TerminalWebSocket {
    return new TerminalWebSocket(
      `http://localhost:${serverPort}`,
      'test-token',
      'agent-1',
      '/tmp',
    )
  }

  /** Send `msg` once connected and resolve with the first reply of `type`. */
  function request(
    msg: TerminalServerMessage | Record<string, unknown>,
    type: TerminalAgentMessage['type'],
  ): Promise<TerminalAgentMessage> {
    return new Promise((resolve) => {
      server.on('connection', (ws) => {
        ws.on('message', (data) => {
          const reply = JSON.parse(data.toString()) as TerminalAgentMessage
          if (reply.type === type) resolve(reply)
        })
        ws.send(JSON.stringify(msg))
      })
      terminalWs = createTerminalWs()
      void terminalWs.connect()
    })
  }

  describe('open — terminal identifier (tmuxSessionName)', () => {
    it('rejects an identifier outside letters, digits and hyphen before creating a PTY', async () => {
      const promise = request(
        { type: 'open', sessionId: 'open-bad-identifier', tmuxSessionName: 'ais-abc_def.1' },
        'error',
      )
      const msg = await promise
      expect(msg).toMatchObject({ sessionId: 'open-bad-identifier', error: 'Invalid tmux session name' })
      expect((terminalWs as unknown as { manager: { size: number } }).manager.size).toBe(0)
    })

    it('returns an error (instead of crashing the agent) when the session cannot be created', async () => {
      const replies: TerminalAgentMessage[] = []
      const done = new Promise<void>((resolve) => {
        server.on('connection', (ws) => {
          ws.on('message', (data) => {
            const reply = JSON.parse(data.toString()) as TerminalAgentMessage
            replies.push(reply)
            if (reply.type === 'error') resolve()
          })
          const manager = (terminalWs as unknown as {
            manager: { createSessionWithId: (...args: unknown[]) => unknown }
          }).manager
          manager.createSessionWithId = () => {
            throw new Error('tmux socket directory is owned by another user: /tmp/ais-0')
          }
          ws.send(JSON.stringify({ type: 'open', sessionId: 'open-throws', tmuxSessionName: 'ais-abc123-open' }))
        })
      })
      terminalWs = createTerminalWs()
      void terminalWs.connect()
      await done

      expect(replies.find((r) => r.type === 'error')).toMatchObject({
        sessionId: 'open-throws',
        error: expect.stringContaining('owned by another user'),
      })
      expect(exitSpy).not.toHaveBeenCalled()
    })
  })

  describe('tmux_list_sessions', () => {
    const USER_HASH = 'abc123def456'

    it('lists the registered identifiers, asking each one\'s own server', async () => {
      const first = `ais-${USER_HASH}-abc123`
      const second = `ais-${USER_HASH}-def456`
      registerTmuxIdentifier(first)
      registerTmuxIdentifier(second)
      const firstSocket = getTmuxSocketPath(first)
      mockTmux((args) =>
        args[1] === firstSocket
          ? [null, '2\t1\t1700000000\t1700000100\n', '']
          : [null, '1\t0\t1700001000\t1700001200\n', ''],
      )

      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-001', userHash: USER_HASH },
        'tmux_sessions',
      )

      expect(msg.requestId).toBe('req-001')
      expect(msg.sessions).toEqual([
        { name: first, windows: 2, attached: true, created: 1700000000, activity: 1700000100 },
        { name: second, windows: 1, attached: false, created: 1700001000, activity: 1700001200 },
      ])
      // Each probe targets that session's dedicated socket.
      const probes = tmuxCalls('list-sessions')
      expect(probes.map((a) => a.slice(0, 2))).toEqual(
        expect.arrayContaining([
          ['-S', getTmuxSocketPath(first)],
          ['-S', getTmuxSocketPath(second)],
        ]),
      )
    })

    it('returns the identifier even after a hook renamed the tmux session', async () => {
      const id = `ais-${USER_HASH}-renamed`
      registerTmuxIdentifier(id)
      // The format no longer asks tmux for the session name at all.
      mockTmux(() => [null, '1\t0\t1700000000\t1700000100\n', ''])

      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-renamed', userHash: USER_HASH },
        'tmux_sessions',
      )

      expect(msg.sessions?.map((s) => s.name)).toEqual([id])
      expect(tmuxCalls('list-sessions')[0].join(' ')).not.toContain('session_name')
    })

    it('finds sessions registered before a restart (fresh connection, same files)', async () => {
      const id = `ais-${USER_HASH}-survivor`
      registerTmuxIdentifier(id)
      mockTmux(() => [null, '1\t0\t1\t2\n', ''])

      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-restart', userHash: USER_HASH },
        'tmux_sessions',
      )

      expect(msg.sessions?.map((s) => s.name)).toEqual([id])
    })

    it('removes the files of a socket no server answers on (stale) and omits it', async () => {
      const id = `ais-${USER_HASH}-stale`
      registerTmuxIdentifier(id)
      const socket = getTmuxSocketPath(id)
      const socketServer = await listenOnSocket(socket)
      // Long after the server died.
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + TMUX_STALE_GRACE_MS + 1000)
      mockTmux(() => [Object.assign(new Error('Command failed'), { code: 1 }), '', `no server running on ${socket}`])

      try {
        const msg = await request(
          { type: 'tmux_list_sessions', requestId: 'req-002', userHash: USER_HASH },
          'tmux_sessions',
        )

        expect(msg.sessions).toEqual([])
        expect(listRegisteredTmuxIdentifiers()).toEqual([])
        expect(fs.existsSync(socket)).toBe(false)
      } finally {
        jest.restoreAllMocks()
        await closeSocket(socketServer)
      }
    })

    it('does not remove a session that is being created (listed right after registration)', async () => {
      const id = `ais-${USER_HASH}-starting`
      registerTmuxIdentifier(id)
      mockTmux(() => [Object.assign(new Error('Command failed'), { code: 1 }), '', 'no server running on x'])

      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-starting', userHash: USER_HASH },
        'tmux_sessions',
      )

      expect(msg.sessions).toEqual([])
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
    })

    it('returns an empty array and keeps the files when tmux is not installed (ENOENT)', async () => {
      const id = `ais-${USER_HASH}-noenoent`
      registerTmuxIdentifier(id)
      mockTmux(() => [Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }), '', ''])

      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-003', userHash: USER_HASH },
        'tmux_sessions',
      )

      expect(msg.sessions).toEqual([])
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
    })

    it('returns an empty array with an error and warns when listing fails (e.g. unreadable directory)', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const listSpy = jest
        .spyOn(tmuxSocket, 'listTmuxSessionsDetailed')
        .mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
      try {
        const msg = await request(
          { type: 'tmux_list_sessions', requestId: 'req-unreadable', userHash: USER_HASH },
          'tmux_sessions',
        )
        expect(msg.sessions).toEqual([])
        expect(msg.error).toContain('EACCES')
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('EACCES'))
      } finally {
        listSpy.mockRestore()
        warn.mockRestore()
      }
    })

    it('returns an error (not just "no sessions") when the socket directory became unsafe', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      try {
        registerTmuxIdentifier(`ais-${USER_HASH}-running`)
        fs.chmodSync(socketDir, 0o777)
        const msg = await request(
          { type: 'tmux_list_sessions', requestId: 'req-unsafe', userHash: USER_HASH },
          'tmux_sessions',
        )
        expect(msg.sessions).toEqual([])
        expect(msg.error).toContain('accessible by other users')
        expect(execFileMock).not.toHaveBeenCalled()
      } finally {
        fs.chmodSync(socketDir, 0o700)
        warn.mockRestore()
      }
    })

    it('says the list is incomplete when a server does not answer (instead of dropping it silently)', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      try {
        const live = `ais-${USER_HASH}-live`
        const slow = `ais-${USER_HASH}-slow`
        registerTmuxIdentifier(live)
        registerTmuxIdentifier(slow)
        const slowSocket = tmuxSocket.getTmuxSocketPath(slow)
        mockTmux((args) =>
          args[1] === slowSocket
            ? [Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', '']
            : [null, '1\t0\t1\t2\n', ''],
        )

        const msg = await request(
          { type: 'tmux_list_sessions', requestId: 'req-incomplete', userHash: USER_HASH },
          'tmux_sessions',
        )

        expect(msg.sessions?.map((s) => s.name)).toEqual([live])
        expect(msg.error).toContain(slow)
        expect(listRegisteredTmuxIdentifiers()).toEqual([live, slow])
      } finally {
        warn.mockRestore()
      }
    })

    it('returns an empty array when nothing has been registered yet', async () => {
      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-empty', userHash: USER_HASH },
        'tmux_sessions',
      )
      expect(msg.sessions).toEqual([])
      expect(execFileMock).not.toHaveBeenCalled()
    })
  })

  describe('tmux_list_sessions — userHash owner filter', () => {
    const OWNER_HASH = 'abc123def456'
    const OTHER_HASH = '0123456789ab'

    beforeEach(() => {
      // Mixed ownership: owner sessions, another user's session, and a legacy
      // unpartitioned name (ais-{sessionId}) that must be excluded.
      for (const id of [
        `ais-${OWNER_HASH}-sess1`,
        `ais-${OWNER_HASH}-sess2`,
        `ais-${OTHER_HASH}-sess3`,
        'ais-legacysession',
      ]) {
        registerTmuxIdentifier(id)
      }
      mockTmux(() => [null, '1\t0\t1700000000\t1700000100\n', ''])
    })

    it('returns only the requester-owned ais-{userHash}-* sessions', async () => {
      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-owner', userHash: OWNER_HASH },
        'tmux_sessions',
      )
      const names = (msg.sessions ?? []).map((s) => s.name)
      expect(names).toEqual([`ais-${OWNER_HASH}-sess1`, `ais-${OWNER_HASH}-sess2`])
      // Other owners' servers are not even probed.
      expect(tmuxCalls('list-sessions')).toHaveLength(2)
    })

    it('returns an empty array when userHash is missing (no-fallback / fail-safe)', async () => {
      const msg = await request({ type: 'tmux_list_sessions', requestId: 'req-no-hash' }, 'tmux_sessions')
      expect(msg.sessions).toHaveLength(0)
      expect(execFileMock).not.toHaveBeenCalled()
    })

    it('returns an empty array when no session matches the userHash', async () => {
      const msg = await request(
        { type: 'tmux_list_sessions', requestId: 'req-nomatch', userHash: 'ffffffffffff' },
        'tmux_sessions',
      )
      expect(msg.sessions).toHaveLength(0)
    })
  })

  describe('tmux_kill_session', () => {
    it('kills the identifier\'s dedicated server and forgets the identifier', async () => {
      registerTmuxIdentifier('ais-abc123')
      mockTmux(() => [null, '', ''])

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-001', name: 'ais-abc123' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ requestId: 'req-kill-001', name: 'ais-abc123', success: true })
      expect(msg.error).toBeUndefined()
      expect(tmuxCalls('kill-server')).toEqual([['-S', getTmuxSocketPath('ais-abc123'), 'kill-server']])
      expect(tmuxCalls('kill-session')).toEqual([])
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('treats a server that is already gone as killed and forgets its registration', async () => {
      registerTmuxIdentifier('ais-nonexistent')
      mockTmux(() => [Object.assign(new Error('Command failed'), { code: 1 }), '', 'no server running on /tmp/x'])

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-002', name: 'ais-nonexistent' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ requestId: 'req-kill-002', name: 'ais-nonexistent', success: true })
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('sends success=false and keeps the registration when kill-server fails for another reason', async () => {
      registerTmuxIdentifier('ais-0123456789ab-denied')
      mockTmux(() => [Object.assign(new Error('Command failed'), { code: 1 }), '', 'error connecting to /tmp/x (Permission denied)'])

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-denied', name: 'ais-0123456789ab-denied' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ success: false })
      expect(msg.error).toBeTruthy()
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-0123456789ab-denied'])
    })

    it('passes a timeout to kill-server, reports a server that does not respond, and keeps its files', async () => {
      const id = 'ais-0123456789ab-slow'
      registerTmuxIdentifier(id)
      execFileMock.mockImplementation((_cmd: string, _args: string[], opts: { timeout?: number }, cb: (...a: unknown[]) => void) => {
        expect(opts.timeout).toBeGreaterThan(0)
        cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', '')
      })

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-timeout', name: id },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ success: false })
      expect(msg.error).toMatch(/did not respond/)
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
    })

    it('rejects an identifier outside letters, digits and hyphen without running tmux', async () => {
      mockTmux(() => [null, '', ''])

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-bad', name: 'ais-bad;name' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ success: false, error: 'Invalid session name' })
      expect(execFileMock).not.toHaveBeenCalled()
    })

    it('rejects kill with access denied when userHash is set but name prefix mismatches (no execFile)', async () => {
      // C3: second-layer defense. When the API forwards a userHash (USER role,
      // self-kill path) but the target name does not start with ais-{userHash}-,
      // the agent must refuse and NEVER invoke tmux.
      mockTmux(() => [null, '', ''])

      const msg = await request(
        {
          type: 'tmux_kill_session',
          requestId: 'req-kill-denied',
          name: 'ais-ffffffffffff-victim',
          userHash: 'abc123def456',
        },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ name: 'ais-ffffffffffff-victim', success: false, error: 'access denied' })
      expect(execFileMock).not.toHaveBeenCalled()
    })

    it('executes kill when userHash matches the name prefix', async () => {
      const USER_HASH = 'abc123def456'
      mockTmux(() => [null, '', ''])

      const msg = await request(
        {
          type: 'tmux_kill_session',
          requestId: 'req-kill-match',
          name: `ais-${USER_HASH}-mine`,
          userHash: USER_HASH,
        },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ name: `ais-${USER_HASH}-mine`, success: true })
      expect(tmuxCalls('kill-server')).toHaveLength(1)
    })

    it('executes kill when userHash is absent (admin bypass / legacy path)', async () => {
      // When the API omits userHash (admin/system_admin bypass), the agent runs
      // the kill as before (API has already authorized).
      mockTmux(() => [null, '', ''])

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-nohash', name: 'ais-ffffffffffff-victim' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ name: 'ais-ffffffffffff-victim', success: true })
      expect(tmuxCalls('kill-server')).toHaveLength(1)
    })

    it('sends success=false and error="tmux not found" when ENOENT', async () => {
      mockTmux(() => [Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), '', ''])

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-enoent', name: 'ais-abc123' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ name: 'ais-abc123', success: false, error: 'tmux not found' })
    })

    it('sends success=false when the socket directory is unusable', async () => {
      // A file where the directory should be: ownership / type check fails.
      fs.writeFileSync(socketDir, '')

      const msg = await request(
        { type: 'tmux_kill_session', requestId: 'req-kill-dir', name: 'ais-abc123' },
        'tmux_session_killed',
      )

      expect(msg).toMatchObject({ success: false })
      expect(msg.error).toContain('not a directory')
      expect(execFileMock).not.toHaveBeenCalled()
    })
  })
})
