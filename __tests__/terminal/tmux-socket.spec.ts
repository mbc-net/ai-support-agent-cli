/**
 * Tests for src/terminal/tmux-socket.ts (per-terminal-session tmux servers).
 *
 * tmux itself is not started: child_process.execFile is mocked and the tests
 * check the arguments / environment each call receives. The socket directory
 * is redirected to a per-test temporary directory.
 */
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'

jest.mock('child_process', () => ({
  execFile: jest.fn(),
  spawnSync: jest.fn(),
}))

// lstatSync is wrapped so a test can pretend the directory belongs to someone else.
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs')
  return {
    ...actual,
    lstatSync: jest.fn((...args: Parameters<typeof actual.lstatSync>) => actual.lstatSync(...args)),
  }
})

import * as childProcess from 'child_process'
import * as fs from 'fs'

import { logger } from '../../src/logger'
import { closeSocket, listenOnSocket } from '../helpers/tmux-socket-sandbox'
import {
  LIST_DEADLINE_MS,
  LIST_PROBE_CONCURRENCY,
  LIST_PROBE_TIMEOUT_MS,
  TMUX_IDENTIFIER_MAX_LENGTH,
  TMUX_ORPHAN_ID_GRACE_MS,
  TMUX_STALE_GRACE_MS,
  _setTmuxSocketDirForTests,
  buildTmuxArgs,
  ensureTmuxSocketDir,
  getTmuxSocketDir,
  getTmuxSocketPath,
  checkTmuxServer,
  listTmuxSessionsDetailed,
  snapshotTmuxRegistration,
  unregisterTmuxIdentifierIfUnchanged,
  isTmuxNoServerError,
  isValidTmuxIdentifier,
  listRegisteredTmuxIdentifiers,
  listTmuxSessions,
  probeTmuxSession,
  registerTmuxIdentifier,
  runTmux,
  unregisterTmuxIdentifier,
} from '../../src/terminal/tmux-socket'

const execFileMock = childProcess.execFile as unknown as jest.Mock
const spawnSyncMock = childProcess.spawnSync as unknown as jest.Mock
const lstatMock = fs.lstatSync as unknown as jest.Mock

type Reply = [Error | null, string | undefined, string | undefined]

function mockTmux(reply: (args: string[]) => Reply): void {
  execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
    const [err, stdout, stderr] = reply(args)
    cb(err, stdout, stderr)
    return {}
  })
}

describe('tmux-socket', () => {
  let parent: string
  let socketDir: string

  beforeEach(() => {
    jest.clearAllMocks()
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-socket-'))
    socketDir = path.join(parent, 'sockets')
    _setTmuxSocketDirForTests(socketDir)
  })

  afterEach(() => {
    _setTmuxSocketDirForTests(null)
    fs.rmSync(parent, { recursive: true, force: true })
    jest.restoreAllMocks()
  })

  describe('isValidTmuxIdentifier', () => {
    it.each(['ais-0123456789ab-5f0c9a2e-1b2c-4d3e-8f9a-0b1c2d3e4f5a', 'ais-x', 'A-1'])('accepts %s', (id) => {
      expect(isValidTmuxIdentifier(id)).toBe(true)
    })

    it.each([
      '',
      'ais_x',
      'ais.x',
      'ais:x',
      'ais x',
      'ais-x;rm',
      '../ais-x',
      'a'.repeat(TMUX_IDENTIFIER_MAX_LENGTH + 1),
    ])('rejects %j', (id) => {
      expect(isValidTmuxIdentifier(id)).toBe(false)
    })

    it('rejects non-strings', () => {
      expect(isValidTmuxIdentifier(undefined)).toBe(false)
      expect(isValidTmuxIdentifier(42)).toBe(false)
    })

    it('accepts exactly the maximum length', () => {
      expect(isValidTmuxIdentifier('a'.repeat(TMUX_IDENTIFIER_MAX_LENGTH))).toBe(true)
    })
  })

  describe('socket directory', () => {
    it('defaults to /tmp/ais-<uid> (fixed and short, not os.tmpdir() or TMUX_TMPDIR)', () => {
      _setTmuxSocketDirForTests(null)
      const original = process.env.TMUX_TMPDIR
      process.env.TMUX_TMPDIR = '/var/tmp/somewhere-else'
      try {
        expect(getTmuxSocketDir()).toBe(`/tmp/ais-${process.getuid!()}`)
      } finally {
        if (original === undefined) delete process.env.TMUX_TMPDIR
        else process.env.TMUX_TMPDIR = original
      }
    })

    it('creates the directory with mode 0700', () => {
      expect(ensureTmuxSocketDir()).toBe(socketDir)
      const st = fs.statSync(socketDir)
      expect(st.isDirectory()).toBe(true)
      expect(st.mode & 0o777).toBe(0o700)
    })

    it('reuses an existing safe directory', () => {
      fs.mkdirSync(socketDir, { mode: 0o700 })
      expect(ensureTmuxSocketDir()).toBe(socketDir)
    })

    it('rejects a symlink in place of the directory', () => {
      const real = path.join(parent, 'real')
      fs.mkdirSync(real, { mode: 0o700 })
      fs.symlinkSync(real, socketDir)
      expect(() => ensureTmuxSocketDir()).toThrow('not a directory')
    })

    it('rejects a regular file in place of the directory', () => {
      fs.writeFileSync(socketDir, '')
      expect(() => ensureTmuxSocketDir()).toThrow('not a directory')
    })

    it('rejects a directory owned by another user', () => {
      fs.mkdirSync(socketDir, { mode: 0o700 })
      const actual = jest.requireActual<typeof import('fs')>('fs')
      lstatMock.mockImplementationOnce((p: fs.PathLike) => {
        const st = actual.lstatSync(p)
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: process.getuid!() + 1 })
      })
      expect(() => ensureTmuxSocketDir()).toThrow('owned by another user')
    })

    it('rejects a directory other users can access', () => {
      fs.mkdirSync(socketDir, { mode: 0o700 })
      fs.chmodSync(socketDir, 0o755)
      expect(() => ensureTmuxSocketDir()).toThrow('accessible by other users')
    })

    it('propagates mkdir errors other than EEXIST', () => {
      _setTmuxSocketDirForTests(path.join(parent, 'missing-parent', 'sockets'))
      expect(() => ensureTmuxSocketDir()).toThrow(/ENOENT/)
    })
  })

  describe('socket path and arguments', () => {
    it('names the socket after the first 16 hex chars of the identifier\'s SHA-256', () => {
      const socket = getTmuxSocketPath('ais-0123456789ab-one')
      expect(path.dirname(socket)).toBe(socketDir)
      expect(path.basename(socket)).toMatch(/^[0-9a-f]{16}$/)
      expect(getTmuxSocketPath('ais-0123456789ab-one')).toBe(socket)
      expect(getTmuxSocketPath('ais-0123456789ab-two')).not.toBe(socket)
    })

    it('throws for an invalid identifier', () => {
      expect(() => getTmuxSocketPath('ais_bad')).toThrow('Invalid terminal identifier')
    })

    it('puts -S <socket> before the tmux command', () => {
      expect(buildTmuxArgs('ais-x', ['kill-server'])).toEqual(['-S', getTmuxSocketPath('ais-x'), 'kill-server'])
    })
  })

  describe('runTmux', () => {
    it('runs tmux without TMUX / TMUX_PANE / TMUX_TMPDIR in its environment', () => {
      const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
      Object.assign(process.env, { TMUX: '/tmp/tmux-0/default,1,0', TMUX_PANE: '%3', TMUX_TMPDIR: '/var/tmp/x' })
      try {
        mockTmux(() => [null, 'out', 'err'])
        const cb = jest.fn()
        runTmux('ais-x', ['resize-window', '-x', '1', '-y', '1'], cb)
        const [cmd, args, opts] = execFileMock.mock.calls[0]
        expect(cmd).toBe('tmux')
        expect(args).toEqual(['-S', getTmuxSocketPath('ais-x'), 'resize-window', '-x', '1', '-y', '1'])
        expect(opts.env.TMUX).toBeUndefined()
        expect(opts.env.TMUX_PANE).toBeUndefined()
        expect(opts.env.TMUX_TMPDIR).toBeUndefined()
        expect(opts.env.PATH).toBe(process.env.PATH)
        expect(opts).not.toHaveProperty('timeout')
        expect(cb).toHaveBeenCalledWith(null, 'out', 'err')
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    })

    it('passes a timeout when given and normalizes missing output to empty strings', () => {
      mockTmux(() => [null, undefined, undefined])
      const cb = jest.fn()
      runTmux('ais-x', ['list-sessions'], cb, { timeout: 1234 })
      expect(execFileMock.mock.calls[0][2]).toMatchObject({ timeout: 1234 })
      expect(cb).toHaveBeenCalledWith(null, '', '')
    })

    it('throws synchronously (without running tmux) for an invalid identifier', () => {
      expect(() => runTmux('bad id', ['kill-server'], jest.fn())).toThrow()
      expect(execFileMock).not.toHaveBeenCalled()
    })
  })

  describe('identifier files', () => {
    it('registers the identifier in a 0600 file next to the socket and lists it', () => {
      registerTmuxIdentifier('ais-0123456789ab-one')
      const socket = getTmuxSocketPath('ais-0123456789ab-one')
      const st = fs.statSync(`${socket}.id`)
      expect(st.mode & 0o777).toBe(0o600)
      const [identifier, generation] = fs.readFileSync(`${socket}.id`, 'utf-8').split('\n')
      expect(identifier).toBe('ais-0123456789ab-one')
      expect(generation).toMatch(/^[0-9a-f-]{36}$/)
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-0123456789ab-one'])
    })

    it('refuses to register an invalid identifier', () => {
      expect(() => registerTmuxIdentifier('ais.bad')).toThrow('Invalid terminal identifier')
    })

    it('returns [] when the directory does not exist yet (and does not create it)', () => {
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
      expect(fs.existsSync(socketDir)).toBe(false)
    })

    it('throws (instead of reporting "no sessions") when the directory is unsafe', () => {
      fs.mkdirSync(socketDir, { mode: 0o700 })
      fs.chmodSync(socketDir, 0o777)
      expect(() => listRegisteredTmuxIdentifiers()).toThrow('accessible by other users')
    })

    it('ignores other files, invalid contents, names that do not match the hash, and directories', () => {
      registerTmuxIdentifier('ais-0123456789ab-good')
      const goodSocket = getTmuxSocketPath('ais-0123456789ab-good')
      fs.writeFileSync(goodSocket, '') // the socket itself (no .id suffix)
      fs.writeFileSync(path.join(socketDir, 'notes.txt'), 'ais-0123456789ab-x')
      fs.writeFileSync(path.join(socketDir, 'ffffffffffffffff.id'), 'ais-0123456789ab-mismatch')
      const badContent = getTmuxSocketPath('ais-0123456789ab-bad')
      fs.writeFileSync(`${badContent}.id`, 'ais bad; rm')
      const dirEntry = getTmuxSocketPath('ais-0123456789ab-dir')
      fs.mkdirSync(`${dirEntry}.id`)
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-0123456789ab-good'])
    })

    it('skips an entry that disappears while listing', () => {
      registerTmuxIdentifier('ais-0123456789ab-gone')
      const actual = jest.requireActual<typeof import('fs')>('fs')
      lstatMock.mockImplementation((p: fs.PathLike) => {
        if (String(p).endsWith('.id')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        return actual.lstatSync(p)
      })
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
      lstatMock.mockImplementation((...args: Parameters<typeof actual.lstatSync>) => actual.lstatSync(...args))
    })

    it('unregister removes the identifier file and the socket file', () => {
      registerTmuxIdentifier('ais-0123456789ab-one')
      const socket = getTmuxSocketPath('ais-0123456789ab-one')
      fs.writeFileSync(socket, '')
      unregisterTmuxIdentifier('ais-0123456789ab-one')
      expect(fs.existsSync(socket)).toBe(false)
      expect(fs.existsSync(`${socket}.id`)).toBe(false)
    })

    it('unregister ignores invalid identifiers and logs removal failures at debug', () => {
      const debug = jest.spyOn(logger, 'debug').mockImplementation(() => undefined)
      unregisterTmuxIdentifier('../etc')
      expect(debug).not.toHaveBeenCalled()
      const socket = getTmuxSocketPath('ais-0123456789ab-one')
      fs.mkdirSync(socket) // a directory cannot be removed without recursive
      fs.writeFileSync(path.join(socket, 'x'), '')
      unregisterTmuxIdentifier('ais-0123456789ab-one')
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('failed to remove'))
    })
  })

  describe('isTmuxNoServerError', () => {
    it.each([
      [new Error('Command failed'), 'no server running on /tmp/ais-0/abc', true],
      [new Error('Command failed'), 'error connecting to /tmp/ais-0/abc (Connection refused)', true],
      [new Error('Command failed'), 'error connecting to /tmp/ais-0/abc (No such file or directory)', true],
      [new Error('Command failed'), 'error connecting to /tmp/ais-0/abc (Permission denied)', false],
      [new Error('Command failed'), 'error connecting to /tmp/ais-0/abc (Too many open files)', false],
      [new Error('Command failed: server exited unexpectedly'), '', true],
      [new Error('Command failed'), 'fork failed: Resource temporarily unavailable', false],
      [Object.assign(new Error('Command failed: no server running'), { killed: true }), '', false],
    ])('%#: classifies the failure', (err, stderr, expected) => {
      expect(isTmuxNoServerError(err, stderr)).toBe(expected)
    })
  })

  describe('checkTmuxServer', () => {
    it('is running when has-session succeeds (asked on the dedicated socket, with a timeout)', () => {
      spawnSyncMock.mockReturnValueOnce({ status: 0, signal: null, stdout: '', stderr: '' })
      expect(checkTmuxServer('ais-0123456789ab-one')).toBe('running')
      const [cmd, args, opts] = spawnSyncMock.mock.calls[0]
      expect(cmd).toBe('tmux')
      expect(args).toEqual(['-S', getTmuxSocketPath('ais-0123456789ab-one'), 'has-session'])
      expect(opts.timeout).toBeGreaterThan(0)
    })

    it.each([
      'no server running on /tmp/ais-0/abc',
      'error connecting to /tmp/ais-0/abc (No such file or directory)',
      'error connecting to /tmp/ais-0/abc (Connection refused)',
    ])('is absent only on tmux\'s "no server" answer (%s)', (stderr) => {
      spawnSyncMock.mockReturnValueOnce({ status: 1, signal: null, stdout: '', stderr })
      expect(checkTmuxServer('ais-0123456789ab-one')).toBe('absent')
    })

    it.each([
      ['a timeout', { status: null, signal: 'SIGTERM', stdout: '', stderr: '' }, 'no answer'],
      ['tmux failing to start', { status: null, signal: null, error: new Error('spawnSync tmux ENOENT') }, 'ENOENT'],
      ['a permission error', { status: 1, signal: null, stdout: '', stderr: 'error connecting to /tmp/ais-0/abc (Permission denied)' }, 'Permission denied'],
      ['another exit status', { status: 2, signal: null, stdout: '', stderr: '' }, 'exit status 2'],
    ])('throws (instead of answering "absent") on %s', (_what, result, reason) => {
      spawnSyncMock.mockReturnValueOnce(result)
      expect(() => checkTmuxServer('ais-0123456789ab-one')).toThrow(reason)
    })
  })

  describe('unregisterTmuxIdentifierIfUnchanged', () => {
    const ID = 'ais-0123456789ab-gen'

    it('removes the files while the registration is the one snapshotted', () => {
      registerTmuxIdentifier(ID)
      fs.writeFileSync(getTmuxSocketPath(ID), '')
      const before = snapshotTmuxRegistration(ID)
      expect(unregisterTmuxIdentifierIfUnchanged(ID, before)).toBe(true)
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
      expect(fs.existsSync(getTmuxSocketPath(ID))).toBe(false)
    })

    it('removes the identifier file when the old socket is already gone', () => {
      registerTmuxIdentifier(ID)
      fs.writeFileSync(getTmuxSocketPath(ID), '')
      const before = snapshotTmuxRegistration(ID)
      fs.rmSync(getTmuxSocketPath(ID))
      expect(unregisterTmuxIdentifierIfUnchanged(ID, before)).toBe(true)
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('keeps the files of a reopened terminal (re-registered, new socket at the same path — even with a reused inode)', () => {
      registerTmuxIdentifier(ID)
      fs.writeFileSync(getTmuxSocketPath(ID), '')
      const before = snapshotTmuxRegistration(ID)
      // The old server is gone; reopening re-registers, then the new server creates its socket.
      fs.rmSync(getTmuxSocketPath(ID))
      registerTmuxIdentifier(ID)
      fs.writeFileSync(getTmuxSocketPath(ID), 'new')
      expect(unregisterTmuxIdentifierIfUnchanged(ID, before)).toBe(false)
      expect(fs.existsSync(getTmuxSocketPath(ID))).toBe(true)
      expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
    })

    it('keeps a registration written again after the snapshot even within the same millisecond', () => {
      registerTmuxIdentifier(ID)
      const before = snapshotTmuxRegistration(ID)
      registerTmuxIdentifier(ID)
      expect(unregisterTmuxIdentifierIfUnchanged(ID, before)).toBe(false)
      expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
    })

    it('keeps files that appeared although there were none at the snapshot', () => {
      ensureTmuxSocketDir()
      const before = snapshotTmuxRegistration(ID)
      expect(before.generation).toBeNull()
      registerTmuxIdentifier(ID)
      fs.writeFileSync(getTmuxSocketPath(ID), '')
      expect(unregisterTmuxIdentifierIfUnchanged(ID, before)).toBe(false)
      expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
    })

    it('still lists an identifier file written by an earlier version (identifier only)', () => {
      ensureTmuxSocketDir()
      fs.writeFileSync(`${getTmuxSocketPath(ID)}.id`, ID, { mode: 0o600 })
      expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
    })

    it('does nothing for an invalid identifier', () => {
      expect(unregisterTmuxIdentifierIfUnchanged('ais bad', { generation: null })).toBe(false)
    })
  })

  describe('probeTmuxSession / listTmuxSessions', () => {
    it(`probes at most ${LIST_PROBE_CONCURRENCY} servers at a time`, async () => {
      const ids = Array.from({ length: LIST_PROBE_CONCURRENCY * 2 + 3 }, (_, i) => `ais-aaaaaaaaaaaa-n${i}`)
      for (const id of ids) registerTmuxIdentifier(id)
      let running = 0
      let peak = 0
      execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
        running++
        peak = Math.max(peak, running)
        setImmediate(() => {
          running--
          cb(null, '1\t0\t1\t2\n', '')
        })
      })
      const sessions = await listTmuxSessions('ais-aaaaaaaaaaaa-')
      expect(sessions.map((s) => s.name)).toEqual([...ids].sort())
      expect(execFileMock).toHaveBeenCalledTimes(ids.length)
      expect(peak).toBe(LIST_PROBE_CONCURRENCY)
    })

    it('reports servers that did not answer as unreachable, not as missing', async () => {
      jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      registerTmuxIdentifier('ais-aaaaaaaaaaaa-live')
      registerTmuxIdentifier('ais-aaaaaaaaaaaa-slow')
      const slow = getTmuxSocketPath('ais-aaaaaaaaaaaa-slow')
      mockTmux((args) =>
        args[1] === slow
          ? [Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', '']
          : [null, '1\t0\t1\t2\n', ''],
      )
      const listing = await listTmuxSessionsDetailed('ais-aaaaaaaaaaaa-')
      expect(listing.sessions.map((s) => s.name)).toEqual(['ais-aaaaaaaaaaaa-live'])
      expect(listing.unreachable).toEqual(['ais-aaaaaaaaaaaa-slow'])
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-aaaaaaaaaaaa-live', 'ais-aaaaaaaaaaaa-slow'])
    })

    it('stops starting probes at the listing deadline and reports the rest as unreachable', async () => {
      const ids = Array.from({ length: LIST_PROBE_CONCURRENCY + 4 }, (_, i) => `ais-aaaaaaaaaaaa-d${String(i).padStart(2, '0')}`)
      for (const id of ids) registerTmuxIdentifier(id)
      const start = Date.now()
      const now = jest.spyOn(Date, 'now').mockReturnValue(start)
      execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
        // Every probe answers only after the listing deadline has passed.
        now.mockReturnValue(start + LIST_DEADLINE_MS + 1)
        cb(null, '1\t0\t1\t2\n', '')
      })
      const listing = await listTmuxSessionsDetailed('ais-aaaaaaaaaaaa-')
      const probed = execFileMock.mock.calls.length
      expect(probed).toBeGreaterThan(0)
      expect(probed).toBeLessThan(ids.length)
      expect(listing.sessions).toHaveLength(probed)
      expect(listing.unreachable).toHaveLength(ids.length - probed)
      expect([...listing.sessions.map((x) => x.name), ...listing.unreachable].sort()).toEqual(ids)
      // A listing answers well before the Web stops waiting (10 s).
      expect(LIST_DEADLINE_MS + LIST_PROBE_TIMEOUT_MS).toBeLessThan(10_000)
    })

    it('rejects when the socket directory is unsafe', async () => {
      registerTmuxIdentifier('ais-aaaaaaaaaaaa-one')
      fs.chmodSync(socketDir, 0o777)
      await expect(listTmuxSessions('ais-aaaaaaaaaaaa-')).rejects.toThrow('accessible by other users')
      expect(execFileMock).not.toHaveBeenCalled()
    })

    it('reports the only session of the server under the identifier', async () => {
      mockTmux(() => [null, '3\t1\t1700000000\t1700000100\n', ''])
      await expect(probeTmuxSession('ais-0123456789ab-one')).resolves.toEqual({
        name: 'ais-0123456789ab-one',
        windows: 3,
        attached: true,
        created: 1700000000,
        activity: 1700000100,
      })
      const [, args, opts] = execFileMock.mock.calls[0]
      expect(args.slice(0, 3)).toEqual(['-S', getTmuxSocketPath('ais-0123456789ab-one'), 'list-sessions'])
      expect(opts.timeout).toBeGreaterThan(0)
    })

    it('resolves null for empty output', async () => {
      mockTmux(() => [null, '\n', ''])
      await expect(probeTmuxSession('ais-x')).resolves.toBeNull()
    })

    describe('stale cleanup', () => {
      const ID = 'ais-0123456789ab-stale'
      let socketServer: net.Server | null = null

      afterEach(async () => {
        if (socketServer) await closeSocket(socketServer)
        socketServer = null
      })

      /** Pretend `ms` have passed since the files were created. */
      function advanceClock(ms: number): void {
        const now = Date.now()
        jest.spyOn(Date, 'now').mockReturnValue(now + ms)
      }

      it.each([
        ['no server running on /tmp/ais-0/abc', ''],
        ['', 'error connecting to /tmp/ais-0/abc (Connection refused)'],
      ])('removes an old socket nobody answers on (stderr=%j, message=%j)', async (stderr, message) => {
        registerTmuxIdentifier(ID)
        socketServer = await listenOnSocket(getTmuxSocketPath(ID))
        advanceClock(TMUX_STALE_GRACE_MS + 1000)
        mockTmux(() => [new Error(message || 'Command failed'), '', stderr])
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([])
        expect(fs.existsSync(getTmuxSocketPath(ID))).toBe(false)
      })

      it('keeps a session that is still being created (identifier file, no socket yet)', async () => {
        registerTmuxIdentifier(ID)
        advanceClock(TMUX_ORPHAN_ID_GRACE_MS - 1000)
        mockTmux(() => [new Error('Command failed'), '', 'no server running on x'])
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
      })

      it('removes an old identifier file whose socket is gone (server ended without unregistering)', async () => {
        registerTmuxIdentifier(ID)
        advanceClock(TMUX_ORPHAN_ID_GRACE_MS + 1000)
        mockTmux(() => [new Error('Command failed'), '', 'error connecting to x (No such file or directory)'])
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([])
      })

      it('keeps an old identifier file when a socket appeared during the probe', async () => {
        registerTmuxIdentifier(ID)
        advanceClock(TMUX_ORPHAN_ID_GRACE_MS + 1000)
        mockTmux(() => {
          fs.writeFileSync(getTmuxSocketPath(ID), '')
          return [new Error('Command failed'), '', 'no server running on x']
        })
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
      })

      it('keeps an old identifier file without a socket when the probe timed out', async () => {
        jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
        registerTmuxIdentifier(ID)
        advanceClock(TMUX_ORPHAN_ID_GRACE_MS + 1000)
        mockTmux(() => [Object.assign(new Error('Command failed: no server running'), { killed: true }), '', ''])
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
      })

      it('keeps a socket or identifier file younger than the grace period', async () => {
        registerTmuxIdentifier(ID)
        socketServer = await listenOnSocket(getTmuxSocketPath(ID))
        mockTmux(() => [new Error('Command failed'), '', 'no server running on x'])
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
        expect(fs.existsSync(getTmuxSocketPath(ID))).toBe(true)
      })

      it('keeps the files when the identifier was re-registered recently (reattach)', async () => {
        registerTmuxIdentifier(ID)
        socketServer = await listenOnSocket(getTmuxSocketPath(ID))
        const actual = jest.requireActual<typeof import('fs')>('fs')
        // Socket is old, identifier file was just rewritten.
        lstatMock.mockImplementation((p: fs.PathLike) => {
          const st = actual.lstatSync(p)
          if (String(p).endsWith('.id')) return st
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mtimeMs: st.mtimeMs - TMUX_STALE_GRACE_MS * 2 })
        })
        mockTmux(() => [new Error('Command failed'), '', 'no server running on x'])
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
        lstatMock.mockImplementation((...args: Parameters<typeof actual.lstatSync>) => actual.lstatSync(...args))
      })

      it('keeps a socket that a new server put in place during the probe', async () => {
        registerTmuxIdentifier(ID)
        const socket = getTmuxSocketPath(ID)
        socketServer = await listenOnSocket(socket)
        advanceClock(TMUX_STALE_GRACE_MS + 1000)
        const replacement = path.join(parent, 'replacement')
        const replacementServer = await listenOnSocket(replacement)
        mockTmux(() => {
          // A new server replaces the dead one's socket (new inode) while we probe.
          fs.renameSync(replacement, socket)
          return [new Error('Command failed'), '', 'no server running on x']
        })
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
        expect(fs.existsSync(socket)).toBe(true)
        await closeSocket(replacementServer)
      })

      it('keeps the files when the terminal was opened again during the probe (new generation)', async () => {
        registerTmuxIdentifier(ID)
        socketServer = await listenOnSocket(getTmuxSocketPath(ID))
        advanceClock(TMUX_STALE_GRACE_MS + 1000)
        mockTmux(() => {
          registerTmuxIdentifier(ID)
          // Pretend the new registration is old enough to pass the grace check.
          const old = new Date(Date.now() - TMUX_STALE_GRACE_MS * 2)
          fs.utimesSync(`${getTmuxSocketPath(ID)}.id`, old, old)
          return [new Error('Command failed'), '', 'no server running on x']
        })
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
        expect(fs.existsSync(getTmuxSocketPath(ID))).toBe(true)
      })

      it('keeps the identifier when the socket vanished during the probe', async () => {
        registerTmuxIdentifier(ID)
        const socket = getTmuxSocketPath(ID)
        socketServer = await listenOnSocket(socket)
        advanceClock(TMUX_STALE_GRACE_MS + 1000)
        mockTmux(() => {
          fs.rmSync(socket)
          return [new Error('Command failed'), '', 'no server running on x']
        })
        await expect(probeTmuxSession(ID)).resolves.toBeNull()
        expect(listRegisteredTmuxIdentifiers()).toEqual([ID])
      })
    })

    it('keeps the files and warns on other errors (e.g. timeout of a busy server)', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      registerTmuxIdentifier('ais-0123456789ab-busy')
      mockTmux(() => [Object.assign(new Error('Command failed: timed out'), { killed: true, signal: 'SIGTERM' }), '', ''])
      await expect(probeTmuxSession('ais-0123456789ab-busy')).resolves.toBeNull()
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-0123456789ab-busy'])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('list-sessions failed'))
    })

    it('keeps the files when tmux is not installed', async () => {
      registerTmuxIdentifier('ais-0123456789ab-one')
      mockTmux(() => [Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }), '', ''])
      await expect(probeTmuxSession('ais-0123456789ab-one')).resolves.toBeNull()
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-0123456789ab-one'])
    })

    it('resolves null and warns when the directory is unusable', async () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      fs.writeFileSync(socketDir, '')
      await expect(probeTmuxSession('ais-x')).resolves.toBeNull()
      expect(execFileMock).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('skipped'))
    })

    it('lists only identifiers with the owner prefix, dropping servers that are gone', async () => {
      registerTmuxIdentifier('ais-aaaaaaaaaaaa-live')
      registerTmuxIdentifier('ais-aaaaaaaaaaaa-dead')
      registerTmuxIdentifier('ais-bbbbbbbbbbbb-other')
      const dead = getTmuxSocketPath('ais-aaaaaaaaaaaa-dead')
      const deadServer = await listenOnSocket(dead)
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + TMUX_STALE_GRACE_MS + 1000)
      mockTmux((args) =>
        args[1] === dead ? [new Error('failed'), '', 'no server running'] : [null, '1\t0\t1\t2\n', ''],
      )
      const sessions = await listTmuxSessions('ais-aaaaaaaaaaaa-')
      expect(sessions.map((s) => s.name)).toEqual(['ais-aaaaaaaaaaaa-live'])
      expect(execFileMock).toHaveBeenCalledTimes(2)
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-aaaaaaaaaaaa-live', 'ais-bbbbbbbbbbbb-other'])
      await closeSocket(deadServer)
    })
  })
})
