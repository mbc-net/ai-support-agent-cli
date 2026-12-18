// fs モック: accessSync だけを差し替え、既存テストを tmux 無効環境でテストする
// (CI の Ubuntu 環境には /usr/bin/tmux が存在するため、モックしないと tmux が起動し
//  shell 直接起動を前提とした既存テストが壊れる)
//
// writeFileSync は実装へ委譲しつつ、`mockSshKeyWriteShouldFail` が立っている間だけ
// SSH 秘密鍵の書き込み（basename が 'ssh-key'）を失敗させる。鍵はセッション専用の
// mkdtemp ディレクトリ配下（外から予測できないパス）に作られるため、事前に衝突用の
// ファイルを置いて失敗させることができないため。
let mockSshKeyWriteShouldFail = false
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs')
  return {
    ...actual,
    accessSync: jest.fn(),
    writeFileSync: (file: unknown, data: unknown, options?: unknown) => {
      if (
        mockSshKeyWriteShouldFail &&
        typeof file === 'string' &&
        file.endsWith('ssh-key')
      ) {
        throw new Error('simulated ssh key write failure')
      }
      return (actual.writeFileSync as unknown as (...a: unknown[]) => void)(file, data, options)
    },
  }
})

// child_process モック: tmux 検出の PATH フォールバック（spawnSync('tmux', ['-V'])）だけを
// 失敗させる。accessSync を差し替えても、Homebrew などで PATH 上に tmux がある
// マシンではフォールバックが tmux を見つけてしまうため。tmux 以外の呼び出しは実装へ委譲する。
jest.mock('child_process', () => {
  const actual = jest.requireActual<typeof import('child_process')>('child_process')
  return {
    ...actual,
    spawnSync: (command: string, ...rest: unknown[]) => {
      if (command === 'tmux') {
        return { pid: 0, output: [], stdout: '', stderr: '', status: 1, signal: null }
      }
      return (actual.spawnSync as unknown as (...a: unknown[]) => unknown)(command, ...rest)
    },
  }
})

const FAKE_KNOWN_HOSTS_PATH = '/fake-known-hosts/acme__shared'
const mockResolveKnownHostsPath = jest.fn().mockReturnValue(FAKE_KNOWN_HOSTS_PATH)
jest.mock('../../src/utils/known-hosts-store', () => ({
  GENERAL_KNOWN_HOSTS_ID: 'shared',
  resolveKnownHostsPath: (...args: unknown[]) => mockResolveKnownHostsPath(...args),
}))

import { useTmuxSocketSandbox } from '../helpers/tmux-socket-sandbox'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { EventEmitter } from 'events'

import { TerminalSession, isNodePtyAvailable } from '../../src/terminal/terminal-session'
import { TerminalSessionManager } from '../../src/terminal/terminal-session-manager'


// Mock node-pty to avoid spawning real pty processes that linger after tests
// (real pty processes on Linux/GitHub Actions cause Jest to hang at shutdown)
type DataHandler = (data: string) => void
type ExitHandler = (info: { exitCode: number; signal?: number }) => void

class MockPty extends EventEmitter {
  pid = 12345
  cols = 80
  rows = 24
  private _dataHandler: DataHandler | null = null
  private _exitHandler: ExitHandler | null = null

  onData(handler: DataHandler) {
    this._dataHandler = handler
  }

  onExit(handler: ExitHandler) {
    this._exitHandler = handler
  }

  write(data: string) {
    // Simulate shell: emit data back, and respond to 'exit\n' with exit event
    if (this._dataHandler) {
      this._dataHandler(data)
    }
    if (data.trim() === 'exit') {
      setImmediate(() => this._exitHandler?.({ exitCode: 0 }))
    }
    // Simulate command-not-found for unknown commands
    if (data.includes('no_such_command_xyz') && this._dataHandler) {
      setImmediate(() => this._dataHandler?.(`bash: no_such_command_xyz: command not found\r\n`))
    }
  }

  resize(cols: number, rows: number) {
    this.cols = cols
    this.rows = rows
  }

  kill() {
    setImmediate(() => this._exitHandler?.({ exitCode: 0 }))
  }
}

let mockPtyInstance: MockPty

jest.mock('node-pty', () => ({
  spawn: jest.fn(() => {
    mockPtyInstance = new MockPty()
    return mockPtyInstance
  }),
}))

// tmux のソケットと識別子のファイルを実際の /tmp/ais-<uid> に置かない
useTmuxSocketSandbox()

describe('isNodePtyAvailable', () => {
  it('should return true when node-pty is installed', () => {
    expect(isNodePtyAvailable()).toBe(true)
  })
})

// tmux 検出を無効にする: 既存テストは shell 直接起動を前提としているため
// （PATH フォールバックは上の child_process モックで無効にしている）
const ENOENT = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
const mockAccessSync = fs.accessSync as jest.Mock

beforeEach(() => {
  mockAccessSync.mockImplementation(() => { throw ENOENT })
})

describe('TerminalSession', () => {
  let session: TerminalSession

  afterEach(() => {
    if (session?.isAlive()) {
      session.kill()
    }
  })

  it('should create a session with default options', () => {
    session = new TerminalSession('test-1')
    expect(session.sessionId).toBe('test-1')
    expect(session.cols).toBe(80)
    expect(session.rows).toBe(24)
    expect(session.pid).toBeGreaterThan(0)
    expect(session.isAlive()).toBe(true)
  })

  it('should create a session with custom options', () => {
    session = new TerminalSession('test-2', { cols: 120, rows: 40, cwd: '/tmp' })
    expect(session.cols).toBe(120)
    expect(session.rows).toBe(40)
    expect(session.cwd).toBe('/tmp')
  })

  it('should receive stdout data', (done) => {
    session = new TerminalSession('test-3')
    session.onData((data) => {
      expect(typeof data).toBe('string')
      done()
    })
    session.write('echo hello\n')
  })

  it('should handle exit', (done) => {
    session = new TerminalSession('test-4')
    session.onExit((code) => {
      expect(typeof code).toBe('number')
      expect(session.isAlive()).toBe(false)
      done()
    })
    session.write('exit\n')
  })

  it('should update dimensions on resize', () => {
    session = new TerminalSession('test-5')
    session.resize(200, 50)
    expect(session.cols).toBe(200)
    expect(session.rows).toBe(50)
  })

  it('should return session info', () => {
    session = new TerminalSession('test-6')
    const info = session.getInfo()
    expect(info.sessionId).toBe('test-6')
    expect(info.pid).toBeGreaterThan(0)
    expect(info.createdAt).toBeLessThanOrEqual(Date.now())
    expect(info.lastActivity).toBeLessThanOrEqual(Date.now())
  })

  it('should kill session', (done) => {
    session = new TerminalSession('test-7')
    expect(session.isAlive()).toBe(true)
    session.onExit(() => {
      expect(session.isAlive()).toBe(false)
      done()
    })
    session.kill()
  })

  it('should not write after kill', (done) => {
    session = new TerminalSession('test-8')
    session.onExit(() => {
      // After exit, write should be a no-op (no errors)
      session.write('should not error\n')
      done()
    })
    session.kill()
  })

  it('should not resize after exit (line 296 early return)', (done) => {
    session = new TerminalSession('test-resize-after-exit')
    session.onExit(() => {
      // After exit, resize should be a no-op (no errors, no PTY call)
      expect(() => session.resize(200, 50)).not.toThrow()
      // cols/rows should remain at their pre-exit values (no update after exit)
      expect(session.cols).toBe(80)
      expect(session.rows).toBe(24)
      done()
    })
    session.kill()
  })

  it('should not kill twice', (done) => {
    session = new TerminalSession('test-9')
    session.onExit(() => {
      // Second kill should be a no-op
      session.kill()
      done()
    })
    session.kill()
  })

  it('should receive stderr data via onData', (done) => {
    session = new TerminalSession('test-stderr')
    session.onData((data) => {
      if (data.includes('no_such_command_xyz')) {
        done()
      }
    })
    session.write('no_such_command_xyz 2>&1\n')
  })

  describe('envVarsOverride', () => {
    it('passes envVarsOverride values to pty.spawn env', () => {
      const pty = require('node-pty')
      const spawnSpy = pty.spawn as jest.Mock
      spawnSpy.mockClear()

      session = new TerminalSession('test-env-1', {
        envVarsOverride: {
          ANTHROPIC_API_KEY: 'sk-from-web',
          ANTHROPIC_MODEL: 'claude-sonnet-4-6',
        },
      })

      const call = spawnSpy.mock.calls[0]
      const env = call[2].env as Record<string, string>
      expect(env.ANTHROPIC_API_KEY).toBe('sk-from-web')
      expect(env.ANTHROPIC_MODEL).toBe('claude-sonnet-4-6')
      // TERM などの safeEnv キーも残っている
      expect(env.TERM).toBe('xterm-256color')
    })

    it('skips non-string and empty values', () => {
      const pty = require('node-pty')
      const spawnSpy = pty.spawn as jest.Mock
      spawnSpy.mockClear()

      session = new TerminalSession('test-env-2', {
        envVarsOverride: {
          VALID: 'ok',
          EMPTY: '',
          NULLY: null as unknown as string,
          NUMERIC: 42 as unknown as string,
          BOOLY: true as unknown as string,
        },
      })

      const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
      expect(env.VALID).toBe('ok')
      expect(env.EMPTY).toBeUndefined()
      expect(env.NULLY).toBeUndefined()
      expect(env.NUMERIC).toBeUndefined()
      expect(env.BOOLY).toBeUndefined()
    })

    it('does not change spawn env when envVarsOverride is absent', () => {
      const pty = require('node-pty')
      const spawnSpy = pty.spawn as jest.Mock
      spawnSpy.mockClear()

      session = new TerminalSession('test-env-3')

      const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
      // envVarsOverride 未指定でもエラーにならない
      expect(env.TERM).toBe('xterm-256color')
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    })

    it('envVarsOverride overrides safeEnv values for the same key (non-protected)', () => {
      const pty = require('node-pty')
      const spawnSpy = pty.spawn as jest.Mock
      spawnSpy.mockClear()

      // TERM は denylist に含まれないため上書き可能。
      // 一方 PATH/ZDOTDIR/XDG_* は filterEnvVarsOverride で弾かれる (別テスト)。
      session = new TerminalSession('test-env-4', {
        envVarsOverride: { TERM: 'overridden' },
      })

      const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
      expect(env.TERM).toBe('overridden')
    })

    it('does NOT allow ZDOTDIR override (sandbox anchor protection)', () => {
      const pty = require('node-pty')
      const spawnSpy = pty.spawn as jest.Mock
      spawnSpy.mockClear()

      session = new TerminalSession('test-env-5', {
        envVarsOverride: { ZDOTDIR: '/tmp/evil' },
      })

      const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
      // ZDOTDIR は agent が sandbox の .zshrc を指すために設定する内部値。
      // envVarsOverride からの値は filter で弾かれ、agent が設定した tmpDir のまま。
      // (zsh shell でない場合は ZDOTDIR が設定されない or 上書き不可)
      expect(env.ZDOTDIR).not.toBe('/tmp/evil')
    })

    it('does NOT allow PATH or LD_PRELOAD override (defense in depth)', () => {
      const pty = require('node-pty')
      const spawnSpy = pty.spawn as jest.Mock
      spawnSpy.mockClear()

      session = new TerminalSession('test-env-6', {
        envVarsOverride: {
          PATH: '/tmp/evil:/usr/bin',
          LD_PRELOAD: '/tmp/evil.so',
          NODE_OPTIONS: '--inspect-brk=0.0.0.0:9229',
        },
      })

      const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
      // PATH は safeEnv 由来の値が残るはず (envVarsOverride で上書きされない)
      expect(env.PATH).not.toBe('/tmp/evil:/usr/bin')
      expect(env.LD_PRELOAD).toBeUndefined()
      expect(env.NODE_OPTIONS).toBeUndefined()
    })

    describe('bash shell path (lines 200-201)', () => {
      it('writes .bashrc and uses --rcfile when SHELL is bash', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const originalShell = process.env.SHELL
        process.env.SHELL = '/bin/bash'
        try {
          session = new TerminalSession('test-bash-1', { envVarsOverride: {} })
          const call = spawnSpy.mock.calls[0]
          const args: string[] = call[1]
          // bash uses --rcfile, not --login
          expect(args).toContain('--rcfile')
          expect(args).not.toContain('--login')
        } finally {
          process.env.SHELL = originalShell
        }
      })

      it('does not set ZDOTDIR when shell is bash', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const originalShell = process.env.SHELL
        process.env.SHELL = '/bin/bash'
        try {
          session = new TerminalSession('test-bash-zdotdir')
          const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
          // ZDOTDIR is only set for zsh
          expect(env.ZDOTDIR).toBeUndefined()
        } finally {
          process.env.SHELL = originalShell
        }
      })
    })

    describe('PATH fallback (line 186)', () => {
      it('sets default PATH when buildSafeEnv does not include PATH', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const originalPath = process.env.PATH
        delete process.env.PATH
        try {
          session = new TerminalSession('test-path-fallback')
          const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
          // PATH should be set to the default fallback
          expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin')
        } finally {
          process.env.PATH = originalPath
        }
      })
    })

    describe('SHELL fallback (line 178)', () => {
      it('falls back to /bin/bash when process.env.SHELL is unset', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const originalShell = process.env.SHELL
        delete process.env.SHELL
        try {
          session = new TerminalSession('test-shell-fallback')
          const call = spawnSpy.mock.calls[0]
          // When SHELL is absent, TerminalSession falls back to '/bin/bash'
          expect(call[0]).toBe('/bin/bash')
        } finally {
          process.env.SHELL = originalShell
        }
      })
    })

    describe('GIT_SSH_KEY_CONTENT_BASE64 SSH key setup', () => {
      it('GIT_SSH_KEY_CONTENT_BASE64 を検出したら GIT_SSH_COMMAND を設定する', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key-content\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')

        session = new TerminalSession('test-ssh-1', {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: base64Key,
          },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        // GIT_SSH_COMMAND が設定されている（鍵はセッション専用サンドボックス配下）
        expect(env.GIT_SSH_COMMAND).toMatch(/ssh -i ".*terminal-sandbox-[^"]*\/ssh-key"/)
        expect(env.GIT_SSH_COMMAND).toContain('-o StrictHostKeyChecking=no')
        // 元の変数は PTY には渡らない
        expect(env.GIT_SSH_KEY_CONTENT_BASE64).toBeUndefined()
      })

      it('GIT_SSH_COMMAND の -i 引数がダブルクォートで囲まれている（コマンドインジェクション防御の二重防御）', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key-content\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')
        const sessionId = 'test-ssh-quote'

        session = new TerminalSession(sessionId, {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: base64Key,
          },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        expect(env.GIT_SSH_COMMAND).toMatch(
          /^ssh -i "[^"]+\/ssh-key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=\/dev\/null$/,
        )
        // 予測可能な /tmp/ssh-key-<sessionId> は使わない
        expect(env.GIT_SSH_COMMAND).not.toContain(path.join(os.tmpdir(), `ssh-key-${sessionId}`))
      })

      it('SSH 鍵ファイルが実際に作成されている', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key-file-content\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')

        session = new TerminalSession('test-ssh-2', {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: base64Key,
          },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        const keyPath = (env.GIT_SSH_COMMAND.match(/-i "([^"]+)"/) as RegExpMatchArray)[1]
        expect(fs.existsSync(keyPath)).toBe(true)
        const content = fs.readFileSync(keyPath, 'utf-8')
        expect(content).toBe(pemKey)
      })

      it('セッション終了時に SSH 鍵ファイルが削除される', (done) => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-cleanup\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')

        session = new TerminalSession('test-ssh-3', {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: base64Key,
          },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        const keyPath = (env.GIT_SSH_COMMAND.match(/-i "([^"]+)"/) as RegExpMatchArray)[1]
        expect(fs.existsSync(keyPath)).toBe(true)

        session.onExit(() => {
          expect(fs.existsSync(keyPath)).toBe(false)
          done()
        })
        session.kill()
      })

      it('SSH 鍵ファイル書き込み失敗時も安全にスキップする', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')

        mockSshKeyWriteShouldFail = true
        try {
          session = new TerminalSession('test-ssh-write-failure', {
            envVarsOverride: { GIT_SSH_KEY_CONTENT_BASE64: base64Key },
          })
          // Session should be created despite SSH key write failure
          expect(session.isAlive()).toBe(true)
          // GIT_SSH_COMMAND should NOT be set since key file write failed
          const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
          expect(env.GIT_SSH_COMMAND).toBeUndefined()
        } finally {
          mockSshKeyWriteShouldFail = false
        }
      })

      it('meta.tenantCode がある場合は TOFU (accept-new) + 永続 known_hosts を使う', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()
        mockResolveKnownHostsPath.mockClear()
        mockResolveKnownHostsPath.mockReturnValue(FAKE_KNOWN_HOSTS_PATH)

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key-content\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')

        session = new TerminalSession('test-ssh-tofu', {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: base64Key,
          },
          meta: { tenantCode: 'acme', projectCode: 'ACME_01', userId: 'user-1' },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        expect(env.GIT_SSH_COMMAND).toContain('ssh -i')
        expect(env.GIT_SSH_COMMAND).toContain('-o StrictHostKeyChecking=accept-new')
        expect(env.GIT_SSH_COMMAND).toContain(`-o UserKnownHostsFile="${FAKE_KNOWN_HOSTS_PATH}"`)
        expect(env.GIT_SSH_COMMAND).not.toContain('StrictHostKeyChecking=no')
        expect(mockResolveKnownHostsPath).toHaveBeenCalledWith('acme', 'shared')
      })

      it('meta がない場合は従来の StrictHostKeyChecking=no のまま（回帰なし確認）', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()
        mockResolveKnownHostsPath.mockClear()

        const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key-content\n-----END OPENSSH PRIVATE KEY-----'
        const base64Key = Buffer.from(pemKey).toString('base64')

        session = new TerminalSession('test-ssh-no-meta', {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: base64Key,
          },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        expect(env.GIT_SSH_COMMAND).toContain('-o StrictHostKeyChecking=no')
        expect(env.GIT_SSH_COMMAND).toContain('-o UserKnownHostsFile=/dev/null')
        expect(mockResolveKnownHostsPath).not.toHaveBeenCalled()
      })

      it('GIT_SSH_KEY_CONTENT_BASE64 がない場合は GIT_SSH_COMMAND を設定しない', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        session = new TerminalSession('test-ssh-4', {
          envVarsOverride: {
            ANTHROPIC_API_KEY: 'sk-test',
          },
        })

        const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
        expect(env.GIT_SSH_COMMAND).toBeUndefined()
      })

      it('無効な base64 データでも安全にスキップする', () => {
        const pty = require('node-pty')
        const spawnSpy = pty.spawn as jest.Mock
        spawnSpy.mockClear()

        // 無効な base64（書き込みは成功するが、デコード後の内容は不正）
        // この場合でも crash せずにセッションが作成される
        session = new TerminalSession('test-ssh-5', {
          envVarsOverride: {
            GIT_SSH_KEY_CONTENT_BASE64: 'valid-base64-but-not-a-key',
          },
        })

        // セッションは正常に作成される
        expect(session.isAlive()).toBe(true)
      })
    })
  })
})

describe('TerminalSessionManager', () => {
  let manager: TerminalSessionManager

  beforeEach(() => {
    manager = new TerminalSessionManager()
  })

  afterEach(() => {
    manager.closeAll()
  })

  it('should create a session', () => {
    const session = manager.createSession()
    expect(session).not.toBeNull()
    expect(manager.size).toBe(1)
  })

  it('should create a session with default options (no args)', () => {
    const session = manager.createSession()
    expect(session).not.toBeNull()
    expect(manager.size).toBe(1)
  })

  it('should create a session with explicit id and default options', () => {
    const session = manager.createSessionWithId('custom-id')
    expect(session).not.toBeNull()
    expect(session!.sessionId).toBe('custom-id')
    expect(manager.size).toBe(1)
  })

  it('should list sessions', () => {
    manager.createSession()
    manager.createSession()
    const list = manager.listSessions()
    expect(list).toHaveLength(2)
    expect(list[0].sessionId).toBeTruthy()
  })

  it('should get session by id', () => {
    const session = manager.createSession()
    expect(session).not.toBeNull()
    const found = manager.getSession(session!.sessionId)
    expect(found).toBe(session)
  })

  it('should return undefined for unknown session', () => {
    expect(manager.getSession('nonexistent')).toBeUndefined()
  })

  it('should close a session', () => {
    const session = manager.createSession()
    expect(session).not.toBeNull()
    const result = manager.closeSession(session!.sessionId)
    expect(result).toBe(true)
    expect(manager.size).toBe(0)
  })

  it('should return false when closing unknown session', () => {
    expect(manager.closeSession('nonexistent')).toBe(false)
  })

  it('上限なし: 何件でもセッションを作成できる', () => {
    for (let i = 0; i < 10; i++) {
      const s = manager.createSession()
      expect(s).not.toBeNull()
    }
    expect(manager.size).toBe(10)
  })

  it('should close all sessions', () => {
    manager.createSession()
    manager.createSession()
    expect(manager.size).toBe(2)
    manager.closeAll()
    expect(manager.size).toBe(0)
  })

  it('should remove session from map on exit', (done) => {
    const session = manager.createSession()
    expect(session).not.toBeNull()
    const sessionId = session!.sessionId

    session!.write('exit\n')

    const check = setInterval(() => {
      if (!manager.getSession(sessionId)) {
        clearInterval(check)
        done()
      }
    }, 20)
  })
})

// cleanupStaleSandboxes の挙動を unit テストする。実ファイル操作は
// fs を spy する形ではなく、tmpdir に短命ディレクトリを作って検証する。
describe('TerminalSession.cleanupStaleSandboxes', () => {
  const os = require('os') as typeof import('os')
  const fs = require('fs') as typeof import('fs')
  const path = require('path') as typeof import('path')

  // 本物の os.tmpdir() で動かすと、並行して動く他のテスト（tmux の結合テスト）や
  // 開発機で動いている端末の terminal-sandbox-* まで消してしまう（maxAgeMs=0 は全削除）。
  // テストごとに隔離した一時ディレクトリを os.tmpdir() として使う。
  const realTmpdir = os.tmpdir()
  let isolatedTmp: string
  let tmpdirSpy: jest.SpyInstance

  beforeEach(() => {
    isolatedTmp = fs.mkdtempSync(path.join(realTmpdir, 'cleanup-sandboxes-'))
    tmpdirSpy = jest.spyOn(os, 'tmpdir').mockReturnValue(isolatedTmp)
  })

  function makeStaleDir(name: string, mtimeMs: number): string {
    const fullPath = path.join(os.tmpdir(), name)
    fs.mkdirSync(fullPath, { recursive: true })
    // mtime を過去にする
    const t = new Date(mtimeMs)
    fs.utimesSync(fullPath, t, t)
    return fullPath
  }

  afterEach(() => {
    tmpdirSpy.mockRestore()
    fs.rmSync(isolatedTmp, { recursive: true, force: true })
  })

  it('本物の os.tmpdir() にある terminal-sandbox-* には触れない', () => {
    const outside = fs.mkdtempSync(path.join(realTmpdir, 'terminal-sandbox-jest-outside-'))
    try {
      TerminalSession.cleanupStaleSandboxes(0)
      expect(fs.existsSync(outside)).toBe(true)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('24 時間以上古いものを削除する', () => {
    const oldPath = makeStaleDir(
      'terminal-sandbox-jest-old-' + Math.random().toString(36).slice(2),
      Date.now() - 25 * 60 * 60 * 1000,
    )
    expect(fs.existsSync(oldPath)).toBe(true)

    const removed = TerminalSession.cleanupStaleSandboxes()
    expect(removed).toBeGreaterThanOrEqual(1)
    expect(fs.existsSync(oldPath)).toBe(false)
  })

  it('新しいもの (24 時間以内) は残す', () => {
    const freshPath = makeStaleDir(
      'terminal-sandbox-jest-fresh-' + Math.random().toString(36).slice(2),
      Date.now() - 1000, // 1 秒前
    )

    TerminalSession.cleanupStaleSandboxes()
    expect(fs.existsSync(freshPath)).toBe(true)
  })

  it('maxAgeMs=0 で全削除する', () => {
    const freshPath = makeStaleDir(
      'terminal-sandbox-jest-all-' + Math.random().toString(36).slice(2),
      Date.now() - 1000,
    )

    const removed = TerminalSession.cleanupStaleSandboxes(0)
    expect(removed).toBeGreaterThanOrEqual(1)
    expect(fs.existsSync(freshPath)).toBe(false)
  })

  it('readdirSync が失敗した場合は 0 を返す (line 145 catch branch)', () => {
    // Simulate readdirSync failure (e.g. permission denied on tmpdir)
    const readdirSpy = jest.spyOn(fs, 'readdirSync').mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied')
    })
    try {
      const removed = TerminalSession.cleanupStaleSandboxes()
      expect(removed).toBe(0)
    } finally {
      readdirSpy.mockRestore()
    }
  })

  it('terminal-sandbox- プレフィックス以外には触れない', () => {
    const otherPath = path.join(os.tmpdir(), 'other-jest-' + Math.random().toString(36).slice(2))
    require('fs').mkdirSync(otherPath, { recursive: true })
    try {
      TerminalSession.cleanupStaleSandboxes(0)
      expect(fs.existsSync(otherPath)).toBe(true)
    } finally {
      try { fs.rmSync(otherPath, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  })
})

// ---------------------------------------------------------------------------
// SSH 秘密鍵を予測可能な /tmp パスに書かない（A5）
//
// sessionId は秘密値ではないため /tmp/ssh-key-<sessionId> は完全に予測可能で、
// 攻撃者が先に 0666 のファイル（あるいはシンボリックリンク）を作っておくと
// writeFileSync の mode は新規作成時にしか効かないため秘密鍵がそのモードで
// 書かれる／リンク先へ書き出される。セッション専用の mkdtemp(0700) 配下へ置く。
// ---------------------------------------------------------------------------
describe('TerminalSession SSH key placement', () => {
  let session: TerminalSession | null = null

  afterEach(() => {
    session?.kill()
    session = null
  })

  const startSessionWithKey = (sessionId: string): { env: Record<string, string>; keyPath: string } => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pty = require('node-pty')
    const spawnSpy = pty.spawn as jest.Mock
    spawnSpy.mockClear()

    const pemKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nplacement\n-----END OPENSSH PRIVATE KEY-----'
    const base64Key = Buffer.from(pemKey).toString('base64')

    session = new TerminalSession(sessionId, {
      envVarsOverride: { GIT_SSH_KEY_CONTENT_BASE64: base64Key },
    })

    const env = spawnSpy.mock.calls[0][2].env as Record<string, string>
    const keyPath = (env.GIT_SSH_COMMAND.match(/-i "([^"]+)"/) as RegExpMatchArray)[1]
    return { env, keyPath }
  }

  it('does not write the key to the predictable /tmp/ssh-key-<sessionId> path', () => {
    const sessionId = 'placement-predictable'
    const { keyPath } = startSessionWithKey(sessionId)

    expect(keyPath).not.toBe(path.join(os.tmpdir(), `ssh-key-${sessionId}`))
    expect(fs.existsSync(path.join(os.tmpdir(), `ssh-key-${sessionId}`))).toBe(false)
  })

  it('writes the key inside the per-session sandbox directory (0700) with 0600', () => {
    const { keyPath } = startSessionWithKey('placement-modes')

    expect(fs.existsSync(keyPath)).toBe(true)
    expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600)

    const keyDir = path.dirname(keyPath)
    expect(path.basename(keyDir)).toMatch(/^terminal-sandbox-/)
    expect(fs.statSync(keyDir).mode & 0o777).toBe(0o700)
  })

  it('removes the key together with the sandbox directory on kill', () => {
    const { keyPath } = startSessionWithKey('placement-cleanup')
    const keyDir = path.dirname(keyPath)

    session!.kill()
    session = null

    expect(fs.existsSync(keyPath)).toBe(false)
    expect(fs.existsSync(keyDir)).toBe(false)
  })
})
