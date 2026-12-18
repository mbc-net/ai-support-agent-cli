/**
 * tmux 自動アタッチ機能のテスト。
 *
 * isTmuxAvailable() は fs.accessSync でバイナリパスを直接確認するため、
 * jest.mock('fs') で accessSync を差し替えてテスト間の tmux 有無を制御する。
 * spawnSync は PATH ベースのフォールバック検査にのみ使用される。
 * node-pty はモックしてリアル PTY を生成しない。
 *
 * tmux は端末のセッションごとの専用サーバー（-S <ソケット>。tmux-socket.ts）で
 * 動く。実際の tmux は起動せず、tmux に渡す引数と PTY に渡す環境を確かめる。
 * ソケットと識別子のファイルはテストごとの一時ディレクトリに置く。
 */
import * as childProcess from 'child_process'
import * as nodePty from 'node-pty'
import * as os from 'os'
import * as path from 'path'

// fs モック: accessSync を jest.fn() に差し替え、mkdtempSync は呼び出しを記録する
// （実装はそのまま）。他は実装を保持する
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs')
  return {
    ...actual,
    accessSync: jest.fn(),
    mkdtempSync: jest.fn((...args: Parameters<typeof actual.mkdtempSync>) => actual.mkdtempSync(...args)),
  }
})

// child_process モック（spawnSync: PATH フォールバック, execFile: tmux の操作）
// execFile は (cmd, args, options, callback)。callback は最後の引数。
jest.mock('child_process', () => ({
  spawnSync: jest.fn(),
  execFile: jest.fn((...callArgs: unknown[]) => {
    const cb = callArgs[callArgs.length - 1]
    if (typeof cb === 'function') cb(null, '', '')
    return {}
  }),
}))

// node-pty モック（リアルプロセスを生成しない）
class MockPty {
  pid = 99999
  onData = jest.fn()
  onExit = jest.fn()
  write = jest.fn()
  resize = jest.fn()
  kill = jest.fn()
}

let mockPtyInstance: MockPty
jest.mock('node-pty', () => ({
  spawn: jest.fn(() => {
    mockPtyInstance = new MockPty()
    return mockPtyInstance
  }),
}))

// モック後にインポート
import * as fs from 'fs'
import { TerminalSession } from '../../src/terminal/terminal-session'
import {
  _setTmuxSocketDirForTests,
  getTmuxSocketDir,
  getTmuxSocketPath,
  listRegisteredTmuxIdentifiers,
  registerTmuxIdentifier,
} from '../../src/terminal/tmux-socket'
import { logger } from '../../src/logger'

const mockAccessSync = fs.accessSync as jest.Mock
const ENOENT = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
const WORKLOG_MARKER = 'AI_SUPPORT_WORKLOG_DISABLED'

/** /usr/bin/tmux が実行可能なふりをする */
function setupTmuxAtStandardPath(): void {
  mockAccessSync.mockImplementation((p: fs.PathLike, mode?: number) => {
    if (p === '/usr/bin/tmux' && mode === fs.constants.X_OK) return
    throw ENOENT
  })
}

/** すべての標準パスに tmux が存在しないふりをする */
function setupTmuxNotFound(): void {
  mockAccessSync.mockImplementation(() => { throw ENOENT })
}

type ExecFileCall = [string, string[], { env?: NodeJS.ProcessEnv }, (...a: unknown[]) => void]

/**
 * spawnSync の応答を決める。`tmux -V`（PATH フォールバック）は versionOk、
 * `tmux -S … has-session`（専用サーバーの有無）は hasServer で返す。
 */
function mockSpawnSync(mock: jest.Mock, { versionOk, hasServer }: { versionOk: boolean; hasServer: boolean }): void {
  mock.mockImplementation((_cmd: string, args: string[]) => {
    if (args.includes('has-session')) {
      return hasServer
        ? { status: 0, signal: null, stdout: '', stderr: '' }
        : { status: 1, signal: null, stdout: '', stderr: `no server running on ${args[1]}` }
    }
    return versionOk ? { status: 0, stdout: 'tmux 3.3a' } : { status: null, error: new Error('ENOENT') }
  })
}

describe('tmux auto-attach', () => {
  const spawnSyncMock = childProcess.spawnSync as jest.Mock
  const execFileMock = childProcess.execFile as jest.Mock
  const ptySpawnMock = nodePty.spawn as jest.Mock
  let socketParent: string

  function tmuxCalls(subcommand: string): ExecFileCall[] {
    return (execFileMock.mock.calls as ExecFileCall[]).filter(
      ([cmd, args]) => cmd === 'tmux' && args.includes(subcommand),
    )
  }

  function spawnArgs(index = 0): string[] {
    return ptySpawnMock.mock.calls[index][1] as string[]
  }

  function spawnEnv(index = 0): Record<string, string> {
    return (ptySpawnMock.mock.calls[index][2] as { env: Record<string, string> }).env
  }

  beforeEach(() => {
    jest.clearAllMocks()
    socketParent = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-session-'))
    _setTmuxSocketDirForTests(path.join(socketParent, 'sockets'))
    // デフォルト: /usr/bin/tmux が存在する環境をシミュレート
    setupTmuxAtStandardPath()
    // PATH フォールバックは標準パス検出後は呼ばれないが念のため設定
    mockSpawnSync(spawnSyncMock, { versionOk: true, hasServer: false })
  })

  afterEach(() => {
    _setTmuxSocketDirForTests(null)
    fs.rmSync(socketParent, { recursive: true, force: true })
  })

  describe('tmux 利用可能時（/usr/bin/tmux 存在）', () => {
    it('pty.spawn を専用ソケットの tmux new-session -A で呼び出す', () => {
      const session = new TerminalSession('test-session-001')
      expect(ptySpawnMock).toHaveBeenCalledWith(
        'tmux',
        expect.arrayContaining(['new-session', '-A']),
        expect.any(Object),
      )
      expect(spawnArgs().slice(0, 2)).toEqual(['-S', getTmuxSocketPath('ais-test-session-001')])
      session.kill()
    })

    it('セッション名が ais-<sessionId> になる', () => {
      const sessionId = '879d99b5-dd61-49b5-b144-e5d4e9a2b4dc'
      const session = new TerminalSession(sessionId)
      const args = spawnArgs()
      const sIdx = args.indexOf('-s')
      expect(sIdx).toBeGreaterThan(-1)
      expect(args[sIdx + 1]).toBe(`ais-${sessionId}`)
      session.kill()
    })

    it('ソケットは /tmp の下の短いパス（識別子の SHA-256 の先頭 16 桁）で、104 バイトに収まる', () => {
      const longId = `ais-${'f'.repeat(16)}-${'a'.repeat(100)}`
      const name = path.basename(getTmuxSocketPath(longId))
      expect(name).toMatch(/^[0-9a-f]{16}$/)
      // 既定の置き場所（/tmp/ais-<uid>。ここでは作らない）に置いたときの長さ
      _setTmuxSocketDirForTests(null)
      const defaultDir = getTmuxSocketDir()
      expect(defaultDir).toBe(`/tmp/ais-${process.getuid!()}`)
      expect(Buffer.byteLength(path.join(defaultDir, name))).toBeLessThan(104)
    })

    it('TMUX_TMPDIR が呼び出しごとに違っても同じソケットを使う', () => {
      const original = process.env.TMUX_TMPDIR
      try {
        process.env.TMUX_TMPDIR = '/var/tmp/first'
        const first = new TerminalSession('sess-a', { tmuxSessionName: 'ais-0123456789ab-same' })
        first.kill()
        process.env.TMUX_TMPDIR = '/var/tmp/second'
        const second = new TerminalSession('sess-b', { tmuxSessionName: 'ais-0123456789ab-same' })
        second.resize(100, 30)
        second.kill()
        const sockets = [
          spawnArgs(0)[1],
          spawnArgs(1)[1],
          ...[...tmuxCalls('resize-window'), ...tmuxCalls('kill-server')].map(([, args]) => args[1]),
        ]
        expect(new Set(sockets)).toEqual(new Set([getTmuxSocketPath('ais-0123456789ab-same')]))
        // 操作の呼び出しにも TMUX_TMPDIR・TMUX を渡さない
        for (const [, , opts] of tmuxCalls('kill-server')) {
          expect(opts.env?.TMUX_TMPDIR).toBeUndefined()
          expect(opts.env?.TMUX).toBeUndefined()
        }
      } finally {
        if (original === undefined) delete process.env.TMUX_TMPDIR
        else process.env.TMUX_TMPDIR = original
      }
    })

    it('識別子のファイルを置き、一覧で引けるようにする', () => {
      const session = new TerminalSession('reg-test', { tmuxSessionName: 'ais-0123456789ab-reg' })
      expect(listRegisteredTmuxIdentifiers()).toEqual(['ais-0123456789ab-reg'])
      session.kill()
    })

    it('ペインの環境（tmux サーバーが引き継ぐ PTY の環境）に作業記録の印がある', () => {
      const original = process.env[WORKLOG_MARKER]
      delete process.env[WORKLOG_MARKER]
      try {
        const session = new TerminalSession('marker-test')
        expect(spawnEnv()[WORKLOG_MARKER]).toBe('1')
        session.kill()
      } finally {
        if (original !== undefined) process.env[WORKLOG_MARKER] = original
      }
    })

    it('2 つ目の端末のセッションは別のサーバーで、SHELL・ZDOTDIR・GIT_SSH_COMMAND・リモート端末の環境がそのセッションの値になる', () => {
      const first = new TerminalSession('sess-one', {
        tmuxSessionName: 'ais-0123456789ab-one',
        envVarsOverride: {
          GIT_SSH_KEY_CONTENT_BASE64: Buffer.from('fake-key-one').toString('base64'),
        },
        remoteShell: { script: '#!/bin/sh\nexit 0\n', files: [], env: { AWS_SESSION_TOKEN: 'fake-token-one' } },
      })
      const second = new TerminalSession('sess-two', {
        tmuxSessionName: 'ais-0123456789ab-two',
        envVarsOverride: {
          GIT_SSH_KEY_CONTENT_BASE64: Buffer.from('fake-key-two').toString('base64'),
        },
        remoteShell: { script: '#!/bin/sh\nexit 0\n', files: [], env: { AWS_SESSION_TOKEN: 'fake-token-two' } },
      })

      expect(spawnArgs(0)[1]).not.toBe(spawnArgs(1)[1])
      const [envOne, envTwo] = [spawnEnv(0), spawnEnv(1)]
      expect(envOne.AWS_SESSION_TOKEN).toBe('fake-token-one')
      expect(envTwo.AWS_SESSION_TOKEN).toBe('fake-token-two')
      expect(envOne.SHELL).not.toBe(envTwo.SHELL)
      expect(envOne.GIT_SSH_COMMAND).not.toBe(envTwo.GIT_SSH_COMMAND)
      if (envOne.ZDOTDIR || envTwo.ZDOTDIR) {
        expect(envOne.ZDOTDIR).not.toBe(envTwo.ZDOTDIR)
      }
      expect(envOne[WORKLOG_MARKER]).toBe('1')
      expect(envTwo[WORKLOG_MARKER]).toBe('1')
      first.kill()
      second.kill()
    })

    it('別の端末のセッション ID からの再接続は、同じ識別子の同じサーバーにアタッチする', () => {
      const identifier = 'ais-0123456789ab-reattach'
      const first = new TerminalSession('browser-session-1', { tmuxSessionName: identifier })
      const second = new TerminalSession('browser-session-2', { tmuxSessionName: identifier })
      expect(spawnArgs(0).slice(0, 4)).toEqual(spawnArgs(1).slice(0, 4))
      expect(spawnArgs(1)).toEqual(expect.arrayContaining(['new-session', '-A', '-s', identifier]))
      first.kill()
      second.kill()
    })

    it('cols/rows を -x/-y で tmux に渡す', () => {
      const session = new TerminalSession('dim-test', { cols: 120, rows: 40 })
      const args = spawnArgs()
      expect(args).toContain('-x')
      expect(args).toContain('120')
      expect(args).toContain('-y')
      expect(args).toContain('40')
      session.kill()
    })

    it('env.SHELL がシェルラッパーパスに設定される', () => {
      const session = new TerminalSession('shell-wrapper-test')
      expect(spawnEnv().SHELL).toMatch(/shell-wrapper$/)
      session.kill()
    })

    it('kill() 時に専用サーバーを kill-server で終え、識別子のファイルを消す', () => {
      const sessionId = 'kill-test-abc'
      const session = new TerminalSession(sessionId)
      session.kill()
      expect(tmuxCalls('kill-server').map(([, args]) => args)).toEqual([
        ['-S', getTmuxSocketPath(`ais-${sessionId}`), 'kill-server'],
      ])
      expect(tmuxCalls('kill-session')).toHaveLength(0)
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('kill() を 2 回呼んでも kill-server は 1 回だけ', () => {
      const session = new TerminalSession('double-kill-test')
      session.kill()
      session.kill()
      expect(tmuxCalls('kill-server')).toHaveLength(1)
    })

    it('PTY onExit 時に kill-server を呼び出す', () => {
      const sessionId = 'exit-test-xyz'
      new TerminalSession(sessionId)
      const onExitFn = mockPtyInstance.onExit.mock.calls[0][0] as (e: { exitCode: number }) => void
      onExitFn({ exitCode: 0 })
      expect(tmuxCalls('kill-server').map(([, args]) => args[1])).toEqual([
        getTmuxSocketPath(`ais-${sessionId}`),
      ])
    })

    it('kill() でソケットの置き場所が使えないときも例外にせず識別子を忘れる', () => {
      const session = new TerminalSession('dir-gone-test')
      const socketDir = path.join(socketParent, 'sockets')
      fs.rmSync(socketDir, { recursive: true, force: true })
      fs.writeFileSync(socketDir, '')
      expect(() => session.kill()).not.toThrow()
      expect(tmuxCalls('kill-server')).toHaveLength(0)
    })

    it('isTmuxAvailable は /usr/bin/tmux の accessSync をチェックする', () => {
      new TerminalSession('access-check-test').kill()
      expect(mockAccessSync).toHaveBeenCalledWith('/usr/bin/tmux', fs.constants.X_OK)
    })

    it('tmuxSessionName オプションを指定するとその識別子が使われる', () => {
      const customName = 'ais-existing-session'
      const session = new TerminalSession('new-session-id', { tmuxSessionName: customName })
      const args = spawnArgs()
      expect(args[args.indexOf('-s') + 1]).toBe(customName)
      expect(args[1]).toBe(getTmuxSocketPath(customName))
      session.kill()
    })

    it.each(['ais-bad_name', 'ais-bad.name', 'ais-bad:name', 'ais bad', '', `ais-${'a'.repeat(197)}`])(
      '不正な tmux のセッション名（%s）は PTY を作らずに拒否する',
      (name) => {
        ;(fs.mkdtempSync as jest.Mock).mockClear()
        expect(() => new TerminalSession('invalid-name', { tmuxSessionName: name })).toThrow(
          'Invalid tmux session name',
        )
        expect(ptySpawnMock).not.toHaveBeenCalled()
        // サンドボックスの一時ディレクトリを作る前に拒否する（残骸を残さない）
        expect(fs.mkdtempSync).not.toHaveBeenCalled()
        expect(listRegisteredTmuxIdentifiers()).toEqual([])
      },
    )

    it('ソケットの置き場所が使えない（他人の物・シンボリックリンク等）ときは、一時ディレクトリを作る前に失敗する', () => {
      const socketDir = path.join(socketParent, 'sockets')
      fs.symlinkSync(socketParent, socketDir)
      ;(fs.mkdtempSync as jest.Mock).mockClear()
      expect(() => new TerminalSession('unsafe-dir', {
        envVarsOverride: { GIT_SSH_KEY_CONTENT_BASE64: Buffer.from('fake-key').toString('base64') },
      })).toThrow('not a directory')
      expect(fs.mkdtempSync).not.toHaveBeenCalled()
      expect(ptySpawnMock).not.toHaveBeenCalled()
    })

    it('一時ディレクトリを作った後に失敗したら、一時ディレクトリ（秘密鍵を含む）と識別子のファイルを消してから投げる', () => {
      ;(fs.mkdtempSync as jest.Mock).mockClear()
      ptySpawnMock.mockImplementationOnce(() => {
        throw new Error('posix_spawnp failed')
      })
      expect(() => new TerminalSession('spawn-fails', {
        tmuxSessionName: 'ais-0123456789ab-fails',
        envVarsOverride: { GIT_SSH_KEY_CONTENT_BASE64: Buffer.from('fake-key').toString('base64') },
      })).toThrow('posix_spawnp failed')
      const tmpDir = (fs.mkdtempSync as jest.Mock).mock.results[0].value as string
      expect(fs.existsSync(tmpDir)).toBe(false)
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('専用サーバーが既にあれば、セッション名を指定せずに attach-session でアタッチする（改名後も同じ作業に戻る）', () => {
      mockSpawnSync(spawnSyncMock, { versionOk: true, hasServer: true })
      const id = 'ais-0123456789ab-renamed'
      const session = new TerminalSession('reattach-renamed', { tmuxSessionName: id })
      expect(spawnSyncMock).toHaveBeenCalledWith(
        'tmux',
        ['-S', getTmuxSocketPath(id), 'has-session'],
        expect.objectContaining({ timeout: expect.any(Number) }),
      )
      expect(spawnArgs()).toEqual(['-S', getTmuxSocketPath(id), 'attach-session'])
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
      session.kill()
    })

    it('専用サーバーの有無の確認には TMUX / TMUX_PANE / TMUX_TMPDIR を渡さない', () => {
      const saved = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
      process.env.TMUX = '/tmp/tmux-501/default,1,0'
      process.env.TMUX_PANE = '%1'
      process.env.TMUX_TMPDIR = '/tmp/elsewhere'
      try {
        new TerminalSession('has-session-env').kill()
        const call = spawnSyncMock.mock.calls.find(([, args]) => (args as string[]).includes('has-session'))
        const env = (call?.[2] as { env: NodeJS.ProcessEnv }).env
        expect(env.TMUX).toBeUndefined()
        expect(env.TMUX_PANE).toBeUndefined()
        expect(env.TMUX_TMPDIR).toBeUndefined()
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    })

    it('既存の専用サーバーへのアタッチで PTY の起動に失敗しても、生きているサーバーの登録とソケットは消さない', () => {
      const id = 'ais-0123456789ab-alive'
      registerTmuxIdentifier(id)
      const socket = getTmuxSocketPath(id)
      fs.writeFileSync(socket, '')
      mockSpawnSync(spawnSyncMock, { versionOk: true, hasServer: true })
      ;(fs.mkdtempSync as jest.Mock).mockClear()
      ptySpawnMock.mockImplementationOnce(() => {
        throw new Error('posix_spawnp failed')
      })
      expect(() => new TerminalSession('attach-fails', { tmuxSessionName: id })).toThrow('posix_spawnp failed')
      const tmpDir = (fs.mkdtempSync as jest.Mock).mock.results[0].value as string
      expect(fs.existsSync(tmpDir)).toBe(false)
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
      expect(fs.existsSync(socket)).toBe(true)
    })

    it('kill-server がサーバーの不在以外の理由で失敗したら、警告を出して登録を残す', () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const id = 'ais-0123456789ab-killfail'
      const session = new TerminalSession('kill-fails', { tmuxSessionName: id })
      execFileMock.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
        cb(Object.assign(new Error('Command failed: tmux kill-server'), { code: 1 }), '', 'fork failed: Resource temporarily unavailable')
      })
      session.kill()
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('keeping its registration'))
      warn.mockRestore()
    })

    it('kill-server が応答せずタイムアウトしたら登録を残す', () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const id = 'ais-0123456789ab-killtimeout'
      const session = new TerminalSession('kill-timeout', { tmuxSessionName: id })
      execFileMock.mockImplementationOnce((_cmd: string, _args: string[], opts: { timeout?: number }, cb: (...a: unknown[]) => void) => {
        expect(opts.timeout).toBeGreaterThan(0)
        cb(Object.assign(new Error('Command failed: no server running'), { killed: true, signal: 'SIGTERM' }), '', '')
      })
      session.kill()
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
      warn.mockRestore()
    })

    it('専用サーバーの有無が分からない（has-session が応答しない）ときは、新しいセッションを作らずに失敗する', () => {
      spawnSyncMock.mockImplementation((_cmd: string, args: string[]) =>
        args.includes('has-session')
          ? { status: null, signal: 'SIGTERM', stdout: '', stderr: '' }
          : { status: 0, stdout: 'tmux 3.3a' },
      )
      ;(fs.mkdtempSync as jest.Mock).mockClear()
      expect(() => new TerminalSession('unknown-server', { tmuxSessionName: 'ais-0123456789ab-unknown' })).toThrow(
        'Could not tell whether the tmux server',
      )
      expect(ptySpawnMock).not.toHaveBeenCalled()
      const tmpDir = (fs.mkdtempSync as jest.Mock).mock.results[0].value as string
      expect(fs.existsSync(tmpDir)).toBe(false)
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('kill-server の応答を待つ間に同じ識別子で開き直されたら、新しいサーバーの登録とソケットは消さない', () => {
      const id = 'ais-0123456789ab-reopened'
      const session = new TerminalSession('reopen-race', { tmuxSessionName: id })
      const socket = getTmuxSocketPath(id)
      fs.writeFileSync(socket, 'old server')
      let answer: ((...a: unknown[]) => void) | undefined
      execFileMock.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
        answer = cb
      })
      session.kill()
      // The old server is gone; a new one takes the same path and re-registers before the callback runs.
      fs.rmSync(socket)
      fs.writeFileSync(socket, 'new server')
      const idFile = `${socket}.id`
      const later = new Date(Date.now() + 5000)
      registerTmuxIdentifier(id)
      fs.utimesSync(idFile, later, later)
      answer?.(null, '', '')
      expect(listRegisteredTmuxIdentifiers()).toEqual([id])
      expect(fs.existsSync(socket)).toBe(true)
    })

    it('kill-server がサーバーの不在で失敗したときは登録を消す', () => {
      const id = 'ais-0123456789ab-killgone'
      const session = new TerminalSession('kill-gone', { tmuxSessionName: id })
      execFileMock.mockImplementationOnce((_cmd: string, _args: string[], _opts: unknown, cb: (...a: unknown[]) => void) => {
        cb(Object.assign(new Error('Command failed'), { code: 1 }), '', `no server running on ${getTmuxSocketPath(id)}`)
      })
      session.kill()
      expect(listRegisteredTmuxIdentifiers()).toEqual([])
    })

    it('識別子のファイルを書けないときも一時ディレクトリを残さない', () => {
      ;(fs.mkdtempSync as jest.Mock).mockClear()
      const socketDir = path.join(socketParent, 'sockets')
      fs.mkdirSync(socketDir, { mode: 0o700 })
      // 識別子のファイルの場所にディレクトリがあると書き込みが失敗する
      fs.mkdirSync(`${getTmuxSocketPath('ais-0123456789ab-blocked')}.id`)
      expect(() => new TerminalSession('register-fails', { tmuxSessionName: 'ais-0123456789ab-blocked' })).toThrow()
      const tmpDir = (fs.mkdtempSync as jest.Mock).mock.results[0].value as string
      expect(fs.existsSync(tmpDir)).toBe(false)
      expect(ptySpawnMock).not.toHaveBeenCalled()
    })

    it('resize() は専用サーバーに -t なしで resize-window を送る', () => {
      const sessionId = 'resize-test-abc'
      const session = new TerminalSession(sessionId, { cols: 80, rows: 24 })
      execFileMock.mockClear()
      session.resize(120, 40)
      expect(tmuxCalls('resize-window').map(([, args]) => args)).toEqual([
        ['-S', getTmuxSocketPath(`ais-${sessionId}`), 'resize-window', '-x', '120', '-y', '40'],
      ])
      session.kill()
    })

    it('resize() はソケットの置き場所が使えないとき warn に記録して続ける', () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const session = new TerminalSession('resize-dir-gone', { cols: 80, rows: 24 })
      const socketDir = path.join(socketParent, 'sockets')
      fs.rmSync(socketDir, { recursive: true, force: true })
      fs.writeFileSync(socketDir, '')
      expect(() => session.resize(100, 30)).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('resize-window skipped'))
      session.kill()
      warnSpy.mockRestore()
    })

    it('resize-window が ENOENT 系エラーを返した場合は logger.debug で記録する（握り潰さない）', () => {
      const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => undefined)
      execFileMock.mockImplementation((...callArgs: unknown[]) => {
        const args = callArgs[1] as string[]
        const cb = callArgs[callArgs.length - 1] as (err: unknown) => void
        cb(args.includes('resize-window') ? Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }) : null)
        return {}
      })
      const session = new TerminalSession('resize-enoent-test', { cols: 80, rows: 24 })
      session.resize(120, 40)
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('resize-window'))
      session.kill()
      debugSpy.mockRestore()
    })

    it.each(["can't find session: ais-foo", 'no server running on /tmp/ais-0/0123456789abcdef'])(
      'resize-window が "%s" を返した場合は無視する（debug にも出さない）',
      (message) => {
        const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => undefined)
        execFileMock.mockImplementation((...callArgs: unknown[]) => {
          const args = callArgs[1] as string[]
          const cb = callArgs[callArgs.length - 1] as (err: unknown) => void
          cb(args.includes('resize-window') ? new Error(message) : null)
          return {}
        })
        const session = new TerminalSession('resize-nosession-test', { cols: 80, rows: 24 })
        session.resize(120, 40)
        const resizeDebugCalls = debugSpy.mock.calls.filter(([m]) => String(m).includes('resize-window'))
        expect(resizeDebugCalls).toHaveLength(0)
        session.kill()
        debugSpy.mockRestore()
      },
    )

    it('/usr/bin/tmux が無くても /usr/local/bin/tmux で検出する', () => {
      mockAccessSync.mockImplementation((p: fs.PathLike, mode?: number) => {
        if (p === '/usr/local/bin/tmux' && mode === fs.constants.X_OK) return
        throw ENOENT
      })
      const session = new TerminalSession('local-bin-test')
      expect(ptySpawnMock).toHaveBeenCalledWith(
        'tmux',
        expect.arrayContaining(['new-session', '-A']),
        expect.any(Object),
      )
      session.kill()
    })
  })

  describe('tmux 未インストール時（フォールバック）', () => {
    beforeEach(() => {
      // 標準パスに tmux なし + PATH フォールバックも失敗
      setupTmuxNotFound()
      mockSpawnSync(spawnSyncMock, { versionOk: false, hasServer: false })
    })

    it('pty.spawn をシェルで呼び出す（tmux ではない）', () => {
      const shell = process.env.SHELL ?? '/bin/bash'
      const session = new TerminalSession('fallback-test')
      const [spawnedFile] = ptySpawnMock.mock.calls[0]
      expect(spawnedFile).toBe(shell)
      // シェルを直接起動するときも作業記録の印がある
      expect(spawnEnv()[WORKLOG_MARKER]).toBe('1')
      session.kill()
    })

    it('tmux を使わないときは識別子の形式を問わない（tmux に渡さないため）', () => {
      const session = new TerminalSession('fallback_with_underscore')
      expect(ptySpawnMock).toHaveBeenCalledTimes(1)
      session.kill()
    })

    it('kill() 時に tmux を呼び出さない', () => {
      const session = new TerminalSession('no-tmux-kill-test')
      session.kill()
      expect(execFileMock).not.toHaveBeenCalled()
    })

    it('resize() 時に tmux resize-window を呼ばない', () => {
      const session = new TerminalSession('no-tmux-resize-test')
      execFileMock.mockClear()
      session.resize(120, 40)
      expect(tmuxCalls('resize-window')).toHaveLength(0)
      session.kill()
    })

    it('PATH フォールバック (spawnSync) も試みる', () => {
      new TerminalSession('fallback-spawn-test').kill()
      expect(spawnSyncMock).toHaveBeenCalledWith('tmux', ['-V'], { encoding: 'utf-8' })
    })

    it('PATH フォールバックで検出した場合は tmux を起動する', () => {
      // 標準パスにはないが PATH には存在するケース（例: カスタムインストール）
      mockSpawnSync(spawnSyncMock, { versionOk: true, hasServer: false })
      const session = new TerminalSession('path-fallback-found-test')
      expect(ptySpawnMock).toHaveBeenCalledWith(
        'tmux',
        expect.arrayContaining(['new-session', '-A']),
        expect.any(Object),
      )
      session.kill()
    })
  })
})
