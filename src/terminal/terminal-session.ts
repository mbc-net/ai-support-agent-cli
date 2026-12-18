import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawnSync } from 'child_process'

import { SSH_NO_HOST_CHECK_FLAGS } from '../constants'
import { filterEnvVarsOverride } from '../env-vars-filter'
import { logger } from '../logger'
import { buildSafeEnv } from '../security'
import { ensureClaudeJsonIntegrity } from '../utils/claude-config-validator'
import { ensureClaudeJsonOAuthAccount } from '../utils/claude-json-oauth-sync'
import { GENERAL_KNOWN_HOSTS_ID, resolveKnownHostsPath } from '../utils/known-hosts-store'
import { shellQuote } from '../utils/shell-quote'
import {
  materializeRemoteShell,
  type RemoteShellPlan,
} from './remote-shell'
import { decodeBase64Utf8, getErrorMessage, sweepStaleEntries } from '../utils'
import {
  SCROLLBACK_BUFFER_MAX_BYTES,
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_ROWS,
} from './constants'
import {
  buildSandboxInitScript,
  buildBashRcContent,
  buildZshRcContent,
  isZshShell,
} from './sandbox-init-script'
import {
  buildTmuxArgs,
  ensureTmuxSocketDir,
  checkTmuxServer,
  isTmuxNoServerError,
  isValidTmuxIdentifier,
  registerTmuxIdentifier,
  runTmux,
  snapshotTmuxRegistration,
  TMUX_COMMAND_TIMEOUT_MS,
  unregisterTmuxIdentifier,
  unregisterTmuxIdentifierIfUnchanged,
} from './tmux-socket'

/**
 * Minimal subset of node-pty's IPty interface used by TerminalSession.
 * Defined locally so that tsc does not require node-pty's type declarations
 * at compile time (node-pty is an optionalDependency whose native build may
 * be absent in CI or non-desktop environments).
 */
interface IPty {
  readonly pid: number
  readonly cols: number
  readonly rows: number
  onData: (listener: (data: string) => void) => void
  onExit: (listener: (e: { exitCode: number; signal?: number }) => void) => void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string
      cols?: number
      rows?: number
      cwd?: string
      env?: Record<string, string>
    },
  ): IPty
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pty: PtyModule | null = null
let ptyLoadError: string | null = null
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  pty = require('node-pty') as PtyModule
} catch (e: unknown) /* istanbul ignore next -- only when native build fails */ {
  ptyLoadError = getErrorMessage(e)
  logger.debug(`[terminal] node-pty is not available: ${ptyLoadError}`)
}

/**
 * node-pty が利用可能か確認する
 */
export function isNodePtyAvailable(): boolean {
  return pty !== null
}

/**
 * tmux バイナリが実行可能かを確認する。
 *
 * `spawnSync('tmux', ['-V'])` ではなく `fs.accessSync` でバイナリパスを
 * 直接チェックする。Docker コンテナ内の Node.js プロセスは shell init を経由せず
 * 起動するため、process.env.PATH がインタラクティブシェルの PATH と異なり
 * spawnSync がバイナリを見つけられないことがある。
 * 標準インストールパスを確認した後、PATH ベースの lookup をフォールバックとする。
 */
function isTmuxAvailable(): boolean {
  // Debian/Ubuntu (apt-get install tmux) → /usr/bin/tmux
  // Homebrew (macOS) / compiled → /usr/local/bin/tmux
  const candidates = ['/usr/bin/tmux', '/usr/local/bin/tmux', '/bin/tmux']
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return true
    } catch {
      // not at this path
    }
  }
  // PATH ベースのフォールバック（非標準インストール先向け）
  try {
    // `-V` (tmux has no `--version`: it exits 1 with "unknown option").
    const result = spawnSync('tmux', ['-V'], { encoding: 'utf-8' })
    return result.status === 0
  } catch {
    return false
  }
}

/**
 * Resume-validation metadata recorded at PTY creation time.
 *
 * The API includes `meta` in the `open` message; the session stores it and a
 * later resume `open` must present an EXACTLY matching meta to reattach to
 * this PTY (see TerminalSessionManager.resumeSession). This prevents an
 * API-restart resume from handing an existing PTY to a different tenant /
 * project / user.
 */
export interface TerminalSessionMeta {
  tenantCode: string
  projectCode: string
  userId: string
}

export interface TerminalSessionOptions {
  cols?: number
  rows?: number
  cwd?: string
  /**
   * Web 設定（CLAUDE_CODE# / ENV# 由来）から流れてくる env オーバーレイ。
   * PTY 環境に最後にマージされ、ユーザーが対話シェルから `claude` を起動した
   * 際にも Web の `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` /
   * `ANTHROPIC_MODEL` 等が効くようにする。
   * 含まれないキーは PTY が継承する process.env をそのまま残す。
   */
  envVarsOverride?: Record<string, string>
  /**
   * Resume 検証用メタ（tenantCode / projectCode / userId）。
   * open メッセージの meta をそのまま記録し、resume open の meta と完全一致
   * した場合のみ既存 PTY への再接続を許可する。
   */
  meta?: TerminalSessionMeta
  /**
   * 端末の識別子（API が渡す `ais-{userHash}-{sessionId}`。再接続の前後で変わらない）。
   * tmux の専用ソケット（terminal/tmux-socket.ts）はこの値から決まり、同じ値なら
   * 既存の tmux サーバーのセッションにアタッチする（セッション名は問わない）。
   * 省略時は ais-{sessionId} を使う。英数字と `-` 以外を含むと拒否する。
   */
  tmuxSessionName?: string
  /**
   * 登録済みホストへの対話接続の実行計画（`buildRemoteShellPlan` の結果）。
   *
   * 指定された場合、PTY はエージェント自身のシェルではなくこの計画のスクリプトを
   * 実行する。tmux の中で動かすため、ブラウザが切れても接続は生き、再接続で
   * そのまま resume できる（ローカルシェルと同じ 2 状態モデル）。
   *
   * 秘匿値はセッション専用の一時ディレクトリ（mkdtempSync = 0700）へ 0600 で
   * 書き出し、セッション終了時にディレクトリごと破棄する。
   */
  remoteShell?: RemoteShellPlan
}

export interface TerminalSessionInfo {
  sessionId: string
  pid: number
  cols: number
  rows: number
  cwd: string
  createdAt: number
  lastActivity: number
}

type DataCallback = (data: string) => void
type ExitCallback = (code: number | null) => void

/**
 * SSH キーの環境変数名
 *
 * API サーバーが base64 エンコードされた PEM 秘密鍵をこの変数名で送ってくる。
 * TerminalSession はこれを検出してファイルに書き出し、GIT_SSH_COMMAND を設定する。
 * この変数自体は PTY には渡さない（ファイルパスが GIT_SSH_COMMAND 経由で参照される）。
 */
export const GIT_SSH_KEY_ENV_NAME = 'GIT_SSH_KEY_CONTENT_BASE64'

export class TerminalSession {
  readonly sessionId: string
  readonly pid: number
  cols: number
  rows: number
  readonly cwd: string
  readonly createdAt: number
  private lastActivity: number
  private readonly ptyProcess: IPty
  private sandboxTmpDir: string | null = null
  private sshKeyFile: string | null = null
  /** Terminal identifier of the dedicated tmux server (null = no tmux / already killed). */
  private tmuxIdentifier: string | null = null
  private dataCallback: DataCallback | null = null
  private exitCallback: ExitCallback | null = null
  /**
   * Internal exit callback owned by the session manager for its own cleanup
   * (clear grace timer + remove from map). It is kept separate from the public
   * `exitCallback` so that a later `onExit()` registration by the websocket
   * handler (which sends the 'exit' frame) does NOT overwrite the manager's
   * cleanup. Both fire on PTY exit.
   */
  private internalExitCallback: ExitCallback | null = null
  private exited = false
  /** Resume-validation meta recorded at creation (null when the open had no meta). */
  private readonly meta: TerminalSessionMeta | null
  /**
   * Scrollback ring buffer: PTY output chunks appended alongside the live
   * stdout relay, capped at SCROLLBACK_BUFFER_MAX_BYTES by dropping the OLDEST
   * bytes. Replayed to the client on a successful resume.
   */
  private readonly scrollbackChunks: Buffer[] = []
  private scrollbackBytes = 0

  /**
   * 過去の terminal-sandbox-* ディレクトリを一括削除する。
   *
   * 通常は session 終了時 (kill / onExit) に `cleanupTmpDir` で削除されるが、
   * agent process が SIGKILL / クラッシュした場合は孤立した sandbox dir が
   * `/tmp` に残る。長期稼働で累積すると ENOSPC を引き起こすため、起動時に
   * クリーンアップする。
   *
   * デフォルトは 24 時間以上前の sandbox のみ削除。`maxAgeMs=0` で全削除。
   *
   * @param maxAgeMs 削除対象とする経過時間 (ms)。0 で全削除
   * @returns 削除した件数
   */
  static cleanupStaleSandboxes(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
    return sweepStaleEntries(os.tmpdir(), (name) => name.startsWith('terminal-sandbox-'), {
      maxAgeMs,
      recursive: true,
    })
  }

  constructor(sessionId: string, options: TerminalSessionOptions = {}) {
    /* istanbul ignore if -- only when native build fails */
    if (!pty) {
      throw new Error(
        `Terminal functionality is not available: node-pty failed to load. ${ptyLoadError ?? 'Unknown error'}`,
      )
    }

    this.sessionId = sessionId
    this.meta = options.meta ?? null
    this.cols = options.cols ?? TERMINAL_DEFAULT_COLS
    this.rows = options.rows ?? TERMINAL_DEFAULT_ROWS
    this.cwd = options.cwd ?? process.cwd()
    this.createdAt = Date.now()
    this.lastActivity = this.createdAt

    // Decide on tmux before creating anything on disk, so an invalid identifier
    // is rejected without leaving a sandbox directory behind.
    const useTmux = isTmuxAvailable()
    // Normally the API always supplies tmuxSessionName in the form
    // `ais-{userHash}-{sessionId}` (owner-partitioned). The `ais-${sessionId}`
    // default here is only a safety net for standalone agent startup without
    // the API; it has no owner partition and is intentionally excluded from
    // the owner-filtered tmux list.
    const tmuxIdentifier = options.tmuxSessionName ?? `ais-${sessionId}`
    if (useTmux && !isValidTmuxIdentifier(tmuxIdentifier)) {
      throw new Error('Invalid tmux session name')
    }
    // Fail on an unusable socket directory (another user's, a symlink, ...)
    // before the sandbox directory with secrets is created.
    if (useTmux) {
      ensureTmuxSocketDir()
    }

    const shell = process.env.SHELL ?? '/bin/bash'
    const safeEnv = buildSafeEnv()
    const env: Record<string, string> = {
      ...safeEnv,
      TERM: 'xterm-256color',
    }
    // node-pty requires PATH to locate spawn-helper
    if (!env.PATH) {
      env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
    }

    // From here on the session owns a sandbox directory (rc files, SSH key,
    // remote credentials). If anything fails before the PTY exists, the
    // constructor throws and kill()/onExit never run, so clean up here.
    // 起動に失敗したときに tmux の登録を消してよいか（この試行で新しくサーバーを作る場合だけ）。
    let createdTmuxServer = false
    try {
      // サンドボックス初期化スクリプトを一時ファイルに書き出す
      const sandboxScript = buildSandboxInitScript(path.resolve(this.cwd))
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-sandbox-'))
      this.sandboxTmpDir = tmpDir

      const shellArgs: string[] = []
      if (isZshShell(shell)) {
        fs.writeFileSync(path.join(tmpDir, '.zshrc'), buildZshRcContent(sandboxScript))
        env.ZDOTDIR = tmpDir
        shellArgs.push('--login')
      } else {
        fs.writeFileSync(path.join(tmpDir, '.bashrc'), buildBashRcContent(sandboxScript))
        shellArgs.push('--rcfile', path.join(tmpDir, '.bashrc'))
      }

      // Web 設定（CLAUDE_CODE# / ENV#）由来の env オーバーレイを最後にマージ。
      // 含まれないキーは safeEnv (= process.env から PATH/TERM 等を引き継いだもの) が残る。
      //
      // 二層防御: api 側 AgentEnvVarsService が既に denylist フィルタを通している
      // はずだが、agent 側でも filterEnvVarsOverride を通して PATH/ZDOTDIR 等の
      // sandbox 関連キーが上書きされないことを保証する。これにより api 側の
      // regression や別経路からの流入があっても sandbox を維持できる。
      //
      // GIT_SSH_KEY_CONTENT_BASE64 は特別扱い: フィルタに通す前に取り出し、
      // ファイルに書き出して GIT_SSH_COMMAND として設定する。
      const rawOverride = options.envVarsOverride ?? {}
      const sshKeyBase64 = rawOverride[GIT_SSH_KEY_ENV_NAME]
      const overrideWithoutSshKey: Record<string, string> = { ...rawOverride }
      delete overrideWithoutSshKey[GIT_SSH_KEY_ENV_NAME]

      if (sshKeyBase64) {
        try {
          const pemContent = decodeBase64Utf8(sshKeyBase64)
          // 秘密鍵はセッション専用の一時ディレクトリ（mkdtempSync = 0700、上で確保済み）
          // の中に置く。`/tmp/ssh-key-<sessionId>` は sessionId が秘密値ではないため
          // 完全に予測可能で、攻撃者が先にファイル（0666 やシンボリックリンク）を
          // 作っておくと writeFileSync の mode は新規作成時にしか効かないため、
          // 秘密鍵がそのモードで書かれる／リンク先へ書き出されてしまう。
          const sshKeyPath = path.join(tmpDir, 'ssh-key')
          fs.writeFileSync(sshKeyPath, pemContent, { mode: 0o600 })
          this.sshKeyFile = sshKeyPath
          const tenantCode = this.meta?.tenantCode
          let hostCheckFlags = SSH_NO_HOST_CHECK_FLAGS
          if (!tenantCode) {
            logger.warn(`[terminal:${sessionId}] tenantCode is unavailable (no meta on open); falling back to non-TOFU SSH host-key checking`)
          } else {
            try {
              hostCheckFlags = `-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="${resolveKnownHostsPath(tenantCode, GENERAL_KNOWN_HOSTS_ID)}"`
            } catch (knownHostsError) {
              logger.warn(`[terminal:${sessionId}] Failed to resolve known_hosts path; falling back to non-TOFU SSH host-key checking: ${getErrorMessage(knownHostsError)}`)
            }
          }
          env.GIT_SSH_COMMAND = `ssh -i "${sshKeyPath}" ${hostCheckFlags}`
          logger.debug(`[terminal:${sessionId}] SSH key configured for git operations`)
        } catch {
          logger.warn(`[terminal:${sessionId}] Failed to set up SSH key for git; continuing without SSH key`)
        }
      }

      const filteredOverride = filterEnvVarsOverride(overrideWithoutSshKey, {
        prefix: `[terminal:${sessionId}]`,
      })
      for (const [key, value] of Object.entries(filteredOverride)) {
        env[key] = value
      }

      // Claude Code 対話モードは ~/.claude.json の oauthAccount キーが
      // 存在しないと CLAUDE_CODE_OAUTH_TOKEN env を持っていても /login プロンプトを出す。
      // PTY 起動前に、(1) JSON 破損があれば backup から復元、(2) oauthAccount placeholder
      // を確保する。両者は ~/.claude.json を触るため順序が重要 (integrity 先 → oauth-sync 後)。
      ensureClaudeJsonIntegrity()
      ensureClaudeJsonOAuthAccount(filteredOverride, {
        prefix: `[terminal:${sessionId}]`,
      })

      // tmux 自動アタッチ: tmux が利用可能ならターミナルを tmux セッション内で起動する。
      // tmux が新規ウィンドウ/ペインを開く際に使うシェルを $SHELL で指定するため、
      // sandbox 制限付きのラッパースクリプトを生成して $SHELL に設定する。
      const shellQuoted = shellQuote(shell)
      const argsQuoted = shellArgs.map((a) => shellQuote(a)).join(' ')
      const wrapperPath = path.join(tmpDir, 'shell-wrapper')
      fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec ${shellQuoted} ${argsQuoted} "$@"\n`, {
        mode: 0o700,
      })

      // 登録済みホストへの対話接続。PTY が動かすのはシェルではなくこの計画の
      // スクリプト（ssh / aws ssm start-session）。tmux の中で動かすことで、
      // ローカルシェルと同じように再接続で resume できる。
      let remoteCommand: string | null = null
      if (options.remoteShell) {
        const materialized = materializeRemoteShell(options.remoteShell, tmpDir)
        remoteCommand = materialized.command
        // 秘匿値（AWS 一時資格情報等）は env で渡す。コマンドラインに載せると
        // 同じホストの全プロセスから `ps` で読める。
        Object.assign(env, materialized.env)
        logger.info(`[terminal:${sessionId}] remote session command prepared`)
      }

      let spawnFile: string
      let spawnArgs: string[]
      if (useTmux) {
        // 端末のセッションごとの専用の tmux サーバー（-S の絶対パス）で起動する。
        // tmux のサーバーは最初のクライアントの環境を引き継ぐので、ここで作った env
        // （SHELL のラッパー・ZDOTDIR・GIT_SSH_COMMAND・作業記録の印など）が
        // このセッションのペインに届き、利用者の既定のサーバーにも漏れない。
        // `new-session -e` は使わない（tmux 3.2 未満でも動くように）。
        //
        // サーバーが既にあれば、そのただ 1 つのセッションに -t なしでアタッチする。
        // フックがセッション名を変えていても、名前で探さないので同じ作業に戻れる
        // （`new-session -A -s <識別子>` だと改名後は 2 つ目のセッションができる）。
        // サーバーの有無が分からない（応答しない等）ときは checkTmuxServer が投げ、
        // 端末を開かずに失敗させる（生きているサーバーに 2 つ目のセッションを作らない）。
        spawnFile = 'tmux'
        if (checkTmuxServer(tmuxIdentifier) === 'running') {
          spawnArgs = buildTmuxArgs(tmuxIdentifier, ['attach-session'])
        } else {
          createdTmuxServer = true
          spawnArgs = buildTmuxArgs(tmuxIdentifier, [
            'new-session',
            '-A',
            '-s', tmuxIdentifier,
            '-x', String(this.cols),
            '-y', String(this.rows),
            // リモート接続では tmux のウィンドウでシェルではなく接続コマンドを動かす。
            // 接続が終われば tmux セッションも終わり、PTY が閉じる。
            ...(remoteCommand ? [remoteCommand] : []),
          ])
        }
        registerTmuxIdentifier(tmuxIdentifier)
        this.tmuxIdentifier = tmuxIdentifier
        env.SHELL = wrapperPath
        logger.debug(`[terminal:${sessionId}] tmux session: ${tmuxIdentifier}`)
      } else if (remoteCommand) {
        // tmux が無い環境では resume はできないが、接続自体は成立させる
        // （ローカルシェルの既存挙動と同じ扱い）。
        logger.warn(`[terminal:${sessionId}] tmux not found; starting the remote session without resume support`)
        spawnFile = remoteCommand
        spawnArgs = []
      } else {
        logger.warn(`[terminal:${sessionId}] tmux not found; starting shell directly`)
        spawnFile = shell
        spawnArgs = shellArgs
      }

      this.ptyProcess = pty.spawn(spawnFile, spawnArgs, {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd: this.cwd,
        env,
      })
    } catch (err) {
      this.cleanupTmpDir()
      if (this.tmuxIdentifier) {
        // 既存のサーバーにアタッチしようとして失敗した場合は、そのサーバーは生きて
        // いるので登録とソケットを残す（消すと一覧・再接続・終了から届かなくなる）。
        if (createdTmuxServer) {
          unregisterTmuxIdentifier(this.tmuxIdentifier)
        }
        this.tmuxIdentifier = null
      }
      throw err
    }

    this.pid = this.ptyProcess.pid

    this.ptyProcess.onData((data: string) => {
      this.touchActivity()
      // Append to the scrollback ring buffer alongside the live relay so a
      // later resume can replay output produced while the WS was down.
      this.appendScrollback(data)
      if (this.dataCallback) {
        this.dataCallback(data)
      }
    })

    this.ptyProcess.onExit(({ exitCode }: { exitCode: number }) => {
      this.exited = true
      this.cleanupTmpDir()
      this.killTmuxSession()
      // Manager cleanup runs first and unconditionally, then the public
      // (websocket) listener. The internal slot cannot be overwritten by a
      // later onExit() call, so map/grace-timer cleanup always happens.
      if (this.internalExitCallback) {
        this.internalExitCallback(exitCode)
      }
      if (this.exitCallback) {
        this.exitCallback(exitCode)
      }
    })
  }

  /**
   * Register the (single) live data relay callback. Registration REPLACES any
   * previous callback — it does not add a listener — so re-registering on a
   * resume cannot double-send stdout.
   */
  onData(callback: DataCallback): void {
    this.dataCallback = callback
  }

  /** Resume-validation meta recorded at creation, or null if none was given. */
  getMeta(): TerminalSessionMeta | null {
    return this.meta
  }

  /**
   * Snapshot of the scrollback ring buffer (oldest → newest), at most
   * SCROLLBACK_BUFFER_MAX_BYTES bytes. Returns an empty Buffer when no output
   * has been produced yet.
   */
  getScrollbackBuffer(): Buffer {
    return Buffer.concat(this.scrollbackChunks)
  }

  /**
   * Append PTY output to the ring buffer, evicting the OLDEST bytes once the
   * total exceeds SCROLLBACK_BUFFER_MAX_BYTES. Eviction may slice a chunk in
   * the middle; the cut is then advanced to the next UTF-8 character boundary
   * (a buffer starting mid-sequence would replay as U+FFFD mojibake at the
   * top of the restored scrollback), so the kept total may fall a few bytes
   * under the cap.
   */
  private appendScrollback(data: string): void {
    let chunk = Buffer.from(data, 'utf-8')
    // A single chunk larger than the cap: keep only its newest tail.
    if (chunk.byteLength > SCROLLBACK_BUFFER_MAX_BYTES) {
      chunk = chunk.subarray(
        alignToUtf8Boundary(chunk, chunk.byteLength - SCROLLBACK_BUFFER_MAX_BYTES),
      )
    }
    this.scrollbackChunks.push(chunk)
    this.scrollbackBytes += chunk.byteLength
    while (this.scrollbackBytes > SCROLLBACK_BUFFER_MAX_BYTES) {
      const oldest = this.scrollbackChunks[0]
      const excess = this.scrollbackBytes - SCROLLBACK_BUFFER_MAX_BYTES
      const cut =
        excess >= oldest.byteLength ? oldest.byteLength : alignToUtf8Boundary(oldest, excess)
      if (cut >= oldest.byteLength) {
        // Drop the whole oldest chunk.
        this.scrollbackChunks.shift()
        this.scrollbackBytes -= oldest.byteLength
      } else {
        // Trim only the leading bytes of the oldest chunk.
        this.scrollbackChunks[0] = oldest.subarray(cut)
        this.scrollbackBytes -= cut
      }
    }
  }

  onExit(callback: ExitCallback): void {
    this.exitCallback = callback
  }

  /**
   * Register the manager-owned exit cleanup. Separate from the public onExit so
   * it survives the websocket handler re-registering onExit on open/resume.
   */
  setOnExitInternal(callback: () => void): void {
    this.internalExitCallback = callback
  }

  write(data: string): void {
    if (this.exited) return
    this.touchActivity()
    this.ptyProcess.write(data)
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return
    this.cols = cols
    this.rows = rows
    this.ptyProcess.resize(cols, rows)
    // tmux new-session -A で既存セッションにアタッチした場合、起動時の -x/-y は
    // 無視され古いウィンドウサイズが残る（周囲がドットで埋まる崩れの原因）。
    // resize ごとに resize-window を明示的に呼んでウィンドウサイズを追従させる。
    // （resize-window は window-size を manual にする副作用があるが、毎回呼ぶため問題ない）
    // 専用のサーバーにはセッションが 1 つだけなので -t は付けない（tmux の
    // セッション名はフックが変えることがあり、名前で指すと外れる）。
    if (this.tmuxIdentifier) {
      try {
        runTmux(
          this.tmuxIdentifier,
          ['resize-window', '-x', String(cols), '-y', String(rows)],
          (err) => {
            if (!err) return
            // 「セッション・サーバーが既に消えている」系は正常な競合なので無視する。
            const message = getErrorMessage(err)
            if (/can't find session|no such session|session not found|no server running|error connecting to/i.test(message)) {
              return
            }
            // それ以外（tmux バイナリ不在 ENOENT・権限エラー等の恒常的失敗）は
            // デバッグ困難になるため記録する。resize は高頻度なので debug レベルに留める。
            logger.debug(`[terminal:${this.sessionId}] tmux resize-window failed: ${message}`)
          },
        )
      } catch (err) {
        // ソケットの置き場所が使えなくなった（所有者・種類の確認に失敗）等。
        logger.warn(`[terminal:${this.sessionId}] tmux resize-window skipped: ${getErrorMessage(err)}`)
      }
    }
    this.touchActivity()
  }

  kill(): void {
    if (this.exited) return
    this.ptyProcess.kill()
    this.cleanupTmpDir()
    this.killTmuxSession()
  }

  private cleanupTmpDir(): void {
    if (this.sandboxTmpDir) {
      try {
        fs.rmSync(this.sandboxTmpDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup errors
      }
      this.sandboxTmpDir = null
    }
    if (this.sshKeyFile) {
      try {
        fs.rmSync(this.sshKeyFile, { force: true })
      } catch {
        // ignore cleanup errors
      }
      this.sshKeyFile = null
    }
  }

  /**
   * このセッションの専用の tmux サーバーを終了する（fire-and-forget）。
   * サーバーにはこのセッションしか無いので kill-server で終える。終了できた（または
   * サーバーが既に無い）ときだけ識別子のファイルとソケットを消し、一覧に残らない
   * ようにする。それ以外の失敗では登録を残し、一覧や Web からの終了で後から拾える
   * ようにする。tmuxIdentifier を null にして二重実行を防ぐ。
   */
  private killTmuxSession(): void {
    if (!this.tmuxIdentifier) return
    const identifier = this.tmuxIdentifier
    this.tmuxIdentifier = null
    try {
      // 終了を待つ間に同じ識別子で開き直されると、新しいサーバーが同じパスに
      // ソケットと登録を作る。終了前の状態を控え、それが変わっていなければ消す。
      const before = snapshotTmuxRegistration(identifier)
      runTmux(
        identifier,
        ['kill-server'],
        (err, _stdout, stderr) => {
          if (err && !isTmuxNoServerError(err, stderr)) {
            logger.warn(
              `[terminal:${this.sessionId}] tmux kill-server failed for ${identifier}; keeping its registration: ${err.message}`,
            )
            return
          }
          unregisterTmuxIdentifierIfUnchanged(identifier, before)
        },
        { timeout: TMUX_COMMAND_TIMEOUT_MS },
      )
    } catch (err) {
      logger.debug(`[terminal:${this.sessionId}] tmux kill-server skipped: ${getErrorMessage(err)}`)
      unregisterTmuxIdentifier(identifier)
    }
  }

  isAlive(): boolean {
    return !this.exited
  }

  getInfo(): TerminalSessionInfo {
    return {
      sessionId: this.sessionId,
      pid: this.pid,
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      createdAt: this.createdAt,
      lastActivity: this.lastActivity,
    }
  }

  // Diagnostics only — lastActivity is exposed via getInfo() for monitoring.
  // It does NOT drive any eviction or timer; do not add idle-kill logic here.
  private touchActivity(): void {
    this.lastActivity = Date.now()
  }
}

/**
 * Advance `pos` past UTF-8 continuation bytes (0b10xxxxxx) so a leading cut
 * lands on a character boundary. Cutting mid-sequence would leave orphaned
 * continuation bytes that decode to U+FFFD on replay.
 */
function alignToUtf8Boundary(buf: Buffer, pos: number): number {
  while (pos < buf.byteLength && (buf[pos] & 0xc0) === 0x80) {
    pos++
  }
  return pos
}
