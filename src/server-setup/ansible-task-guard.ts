import { DEFAULT_SCHEMA, load } from 'js-yaml'

import { toErrorMessage } from '../utils'
import { isPlainObject } from '../utils/is-plain-object'

import windowsGuardJson from './windows-guard.json'

/**
 * サーバーセットアップレシピ本体（`body` = Ansible タスク列 YAML）の静的検証ガード。
 *
 * **セキュリティ上重要**: このロジックは実行環境（agentホスト / 当社 ECS）への攻撃経路
 * （任意コマンド実行・他ホストへの委譲・秘密情報の平文ログ出力・危険な
 * lookup/queryプラグイン経由のファイル読み取り等）を塞ぐための唯一の防御線。
 * allowlist に無いモジュール・危険なタスクキーは一律拒否し、フォールバックは
 * 行わない（CLAUDE.md フォールバック禁止ルール）。
 *
 * ## 経路別モード（`mode`）
 * - `ecs`: 当社基盤（ECS oneshot）で実行。厳格 allowlist を維持する。
 * - `resident`: 顧客の閉域ネットワーク内の常駐エージェントで実行。モジュール allowlist を
 *   寛容化する（追加モジュールを許可）。**ただし** denylist（危険タスクキー）・lookup 拒否・
 *   copy/template の src 拒否・`ansible_*`/magic 変数拒否は両モードで維持する。
 *
 * API 保存時（レシピ作成/更新）は安全側に倒し `mode: 'ecs'`（厳格側）で検証してよい
 * （早期 UX フィードバック）。権威判定は agent 実行時に `dispatchMode` に応じたモードで行う。
 *
 * ## 本ファイル中の「ansible-core 2.17 で実測」について
 * 以下のコメントにある挙動の実測は、エージェントイメージが ansible-core 2.17（2.17.14）を
 * 同梱していた時期のもの。現在のイメージ・CI は ansible-core 2.20 で、2.19 以降は data tagging
 * により信頼されていない文字列はテンプレート展開されないなど、テンプレート処理が変わっている。
 * **2.20 で同じ挙動を再実測したわけではない。** ただしここでの拒否はいずれも「その挙動が起こり
 * 得る」ことを根拠にした fail-closed の判定で、2.20 で挙動が起こらなくなっても拒否が誤りになる
 * ことはない（正当なレシピの書き方を狭めるだけ）。拒否を緩める変更をするときは、その時点の
 * ansible-core で挙動を再実測してから行うこと。
 *
 * ## `include_role` スニペット（組み込みステップ）
 * 組み込みステップ（os_init/ssh_key/docker/nvm/claude_cli/codex/ai_support_agent/
 * ai_support_agent_k8s/web_server/database/dns_tls/gitlab_runner/github_runner/
 * gitlab_runner_k8s/github_runner_k8s/e2e_runner_k8s/k3s/
 * tailscale）は、bundled role を呼ぶ
 * `include_role` タスクとして表現する。`include_role` は下記 allowlist のロールのみ
 * 許可し、role 名と
 * 許可 param キーを専用バリデータで個別検査する。ロール変数は **task レベルの `vars:`**
 * （`include_role:` と同じインデントの兄弟キー）で渡す。`ansible.builtin.include_role`
 * モジュールに `vars` というパラメータは存在しない（モジュール引数内にネストすると実機の
 * `ansible-playbook` が `Invalid options for ansible.builtin.include_role: vars` で拒否する
 * ため、そちらは許可しない）。include_role タスクに限り task レベルの `vars` を
 * `FORBIDDEN_TASK_KEYS` の対象から除外し、中身は他タスクの `vars`（禁止のまま）と同じ
 * 予約語・マジック変数名チェックを適用する。
 *
 * ## 対象 OS（`targetOs`）
 * - `linux`: 上記の allowlist（`MODULE_ALLOWLIST` 等）で検証する。Windows のモジュールは
 *   allowlist に無いので拒否される。
 * - `windows`: モジュールの allowlist を `windows-guard.json` の Windows 用に切り替え、
 *   さらにモジュールごとの**引数の allowlist** と値の制約で検査する
 *   （{@link validateWindowsModuleArgs}）。`ecs` / `resident` で差は設けない。
 * - `include_role` は両 OS とも、ロールと OS の対応表（{@link ROLE_TARGET_OS}）で OS が
 *   一致するロールだけを許可する。
 * - denylist・lookup 拒否・`ansible_*` 予約・`become*` の扱いは OS に関係なく同じ。
 *
 * 設計: admin-docs/docs/specifications/git-artifact-platform.md /
 * admin-docs/docs/specifications/server-setup-windows-openssh.md §6
 */

export type AnsibleTaskRouteMode = 'resident' | 'ecs'

/** レシピの対象 OS。 */
export type AnsibleTargetOs = 'linux' | 'windows'

export interface ValidateAnsibleTasksOptions {
  /** 実行経路。`ecs`=厳格、`resident`=モジュール allowlist 寛容化。 */
  mode: AnsibleTaskRouteMode
  /**
   * レシピの対象 OS。モジュールの allowlist と include_role できるロールを選ぶ。
   * **必須**（省略可能にすると、呼び出し元の渡し忘れが Linux 扱いで黙って通るため。
   * 渡し忘れはコンパイルで検出し、実行時に不正な値が来たら全体を拒否する）。
   */
  targetOs: AnsibleTargetOs
  /**
   * この検証呼び出し時点で「secretとして扱うべき」変数名の集合
   * （api保存時は空集合でよい。no_log付与はagent実行時に行う）。
   */
  secretVarNames?: ReadonlySet<string>
}

export interface AnsibleTaskViolation {
  taskIndex: number
  key: string
  reason: string
}

export interface AnsibleTaskValidationResult {
  ok: boolean
  violations: AnsibleTaskViolation[]
  normalizedTasks?: Record<string, unknown>[]
}

/**
 * タスクの実行環境に影響を与える・実行先を変える・秘密情報を露出させる
 * リスクのあるキー（完全一致）。1つでも存在すれば当該タスクを拒否する。
 * 両モード（resident/ecs）で維持する。
 */
const FORBIDDEN_TASK_KEYS: ReadonlySet<string> = new Set([
  'delegate_to',
  'delegate_facts',
  'local_action',
  'connection',
  'become_method',
  'become_exe',
  'become_flags',
  'become_user',
  'vars',
  'environment',
  'notify',
  'listen',
  'hosts',
  'import_playbook',
])

/**
 * play形式（`hosts`/`roles`/`vars_files` を持つトップレベル要素）の検出に使うキー。
 * これらを持つ要素が1つでもあれば YAML 全体を拒否する（タスクのリストのみ許可）。
 */
const PLAY_FORMAT_KEYS: readonly string[] = ['hosts', 'roles', 'vars_files']

/**
 * モジュールキー判定から除外する「タスク制御キー」。
 * これら以外の残りのキーが、実際にモジュールを指定しているキーとみなされる。
 */
const CONTROL_KEYS: ReadonlySet<string> = new Set([
  'name',
  'tags',
  'register',
  'when',
  'no_log',
  'ignore_errors',
  'loop',
  'with_items',
  'until',
  'retries',
  'delay',
])

/**
 * `ansible.builtin.` を省略した短縮形での指定を許可するモジュール名（厳格=ecs）。
 *
 * **CRITICAL**: `template` はここから完全に除外している。`ansible.builtin.template`
 * は `src` が常に Ansible コントローラ側のローカルファイルパスとして解決される仕様で、
 * 安全に使える代替パラメータが無いため allowlist から除外する
 * （`copy` の `content` パラメータで代替可能）。
 */
const BUILTIN_SHORT_NAMES: ReadonlySet<string> = new Set([
  'apt',
  'apt_key',
  'apt_repository',
  'copy',
  'file',
  'user',
  'group',
  'service',
  'systemd',
  'lineinfile',
  'blockinfile',
  'replace',
  'stat',
  'get_url',
  'command',
  'shell',
  'debug',
  'assert',
  'set_fact',
  'wait_for',
])

/**
 * カスタム Ansible タスクで使用を許可するモジュール（フルネーム）の allowlist（厳格=ecs）。
 */
export const MODULE_ALLOWLIST: ReadonlySet<string> = new Set([
  'ansible.builtin.apt',
  'ansible.builtin.apt_key',
  'ansible.builtin.apt_repository',
  'ansible.builtin.copy',
  'ansible.builtin.file',
  'ansible.builtin.user',
  'ansible.builtin.group',
  'ansible.builtin.service',
  'ansible.builtin.systemd',
  'ansible.builtin.lineinfile',
  'ansible.builtin.blockinfile',
  'ansible.builtin.replace',
  'ansible.builtin.stat',
  'ansible.builtin.get_url',
  'ansible.builtin.command',
  'ansible.builtin.shell',
  'ansible.builtin.debug',
  'ansible.builtin.assert',
  'ansible.builtin.set_fact',
  'ansible.builtin.wait_for',
  'ansible.mysql.mysql_user',
  'community.postgresql.postgresql_user',
  // Not resident-specific: SSH key management is an operation on the *target*
  // server, not a controller-host attack surface (unlike lookup/copy-src),
  // so it belongs in the base allowlist alongside the ssh_key bundled role.
  'ansible.posix.authorized_key',
])

/**
 * `resident_agent`（顧客の閉域）経路で追加で許可するモジュール（フルネーム）。
 *
 * 顧客自機・閉域内の実行のため、当社基盤より広いモジュールを許容する。
 * ただし denylist（危険タスクキー）・lookup 拒否・copy/template src 拒否・
 * `ansible_*` 拒否は resident でも維持する（緩和はモジュール allowlist に限定）。
 */
export const RESIDENT_EXTRA_MODULE_ALLOWLIST: ReadonlySet<string> = new Set([
  'ansible.builtin.uri',
  'ansible.builtin.git',
  'ansible.builtin.unarchive',
  'ansible.builtin.pip',
  'ansible.builtin.cron',
  'ansible.builtin.hostname',
  'ansible.builtin.mount',
  'ansible.posix.mount',
  'ansible.posix.sysctl',
  'community.general.timezone',
  'community.docker.docker_container',
  'community.docker.docker_image',
  'community.docker.docker_network',
])

/** resident 経路で追加許可する短縮形。 */
const RESIDENT_EXTRA_SHORT_NAMES: ReadonlySet<string> = new Set([
  'uri',
  'git',
  'unarchive',
  'pip',
  'cron',
  'hostname',
  'mount',
])

/** `copy` モジュールの正規化後キー名（`src` パラメータ拒否チェックに使用）。 */
const COPY_MODULE_KEY = 'ansible.builtin.copy'

/**
 * モジュール引数を文字列（free-form）形式で書くことを許可するモジュール（正規化後キー名）。
 *
 * Ansible（`ModuleArgsParser`）はモジュール引数が文字列のとき `parse_kv` で
 * `k=v k2=v2` をマッピングへ展開して実行する（文字列全体が `"{{ x }}"` なら
 * `_variable_params` として実行時に変数の中身をマッピングとして使う）。つまり
 * `copy: src=/path dest=/x` は `copy: { src: /path, dest: /x }` と同じ動作をするのに、
 * このガードのマッピング前提の検査（copy の `src` 拒否、unarchive/uri の `remote_src`
 * 要求、`debug.var` / `assert.that` の素の式に対する no_log 付与など）は一度も走らない。
 * 文字列形式が本来の書き方である command / shell（`check_raw` でコマンド文字列として
 * 扱われる）だけを許可し、それ以外は形式ごと拒否する。
 */
const FREE_FORM_ARGS_MODULE_KEYS: ReadonlySet<string> = new Set([
  'ansible.builtin.command',
  'ansible.builtin.shell',
])

/**
 * モジュール引数のマッピングに書いた Ansible の内部引数（`_` で始まるキー）を拒否すべきか。
 *
 * ansible-core 2.17 の `parsing/mod_args.py`（`ModuleArgsParser.parse`）は、モジュール引数が
 * マッピングでも `_raw_params` があり、モジュールが raw-param モジュール（command / shell /
 * set_fact / include_* など）でなく、値がテンプレートなら、それを `_variable_params` に移す。
 * `playbook/task.py` の `_post_validate_args` は `_variable_params` を実行時に辞書へ展開して
 * 引数へマージする。つまり
 *
 *   ansible.builtin.copy: { dest: /tmp/x, _raw_params: "{{ {'src': '/path/on/controller'} }}" }
 *
 * は実行時にコントローラ側の `src` を持つ copy になる（2.17.14 で実測。`_variable_params` を
 * 直接書いても同じ）。copy の `src` 拒否・unarchive/uri の `remote_src` 要求・`debug.var` の
 * 走査など、マッピングのキーを見る静的な検査がすべて素通りする。`_ansible_*` 等の他の内部引数も
 * レシピから書く正当な用途は無いので、`_` で始まるキーはまとめて拒否する。
 *
 * 例外は文字列形式を許可するモジュール（`freeFormModuleKeys`。Linux は command / shell、
 * Windows は win_command / win_shell。{@link freeFormArgsModuleKeysFor} 参照）の `_raw_params`
 * だけ（文字列形式の本来の展開先で、コマンド文字列として扱われる）。Windows の 2 つは
 * `windows-guard.json` の引数 allowlist にも `_raw_params` を持つので、両方の検査で同じ扱いになる。
 * set_fact は raw-param モジュールなので `_raw_params` は移されないが、
 * `_variable_params` は同じくマージされ、予約名・ロール名前空間の検査を経ずに任意の変数を
 * 書ける（2.17.14 で実測）。set_fact では変数名として `_` 始まりを使い得るので、
 * {@link isAnsibleInternalArgName} の内部引数名だけを拒否する。
 */
function isForbiddenInternalModuleArgKey(
  normalizedModule: string,
  argKey: string,
  freeFormModuleKeys: ReadonlySet<string>,
): boolean {
  if (!argKey.startsWith('_')) return false
  return !(argKey === '_raw_params' && freeFormModuleKeys.has(normalizedModule))
}

/** Ansible がモジュール引数として内部で扱う名前（set_fact の変数名として拒否する対象）。 */
function isAnsibleInternalArgName(name: string): boolean {
  return (
    name === '_raw_params' ||
    name === '_variable_params' ||
    name === '_uses_shell' ||
    name.startsWith('_ansible_')
  )
}

/**
 * `src` を Ansible コントローラ側のローカルファイルとして読むモジュール（正規化後キー名）。
 *
 * どちらも既定では `src` をコントローラ（常駐 agent ホスト）上のパスとして解決し、
 * 対象ホストへ転送する（unarchive は展開、uri は `src` をリクエストボディとして送信）。
 * `remote_src: true` のときだけ対象ホスト側のファイルを読む。コントローラ上のファイルを
 * レシピ経由で持ち出せないよう、`src` を使うなら `remote_src: true` を必須にする。
 * uri は `src` が無くても form-multipart の `body` の `filename` をコントローラから読むので、
 * その経路も `remote_src: true` を必須にする（{@link uriBodyFormatMayBeMultipart} 参照）。
 */
const CONTROLLER_SRC_MODULE_KEYS: ReadonlySet<string> = new Set([
  'ansible.builtin.unarchive',
  'ansible.builtin.uri',
])

/** `ansible.builtin.uri` の正規化後キー名（form-multipart 経路の検査に使用）。 */
const URI_MODULE_KEY = 'ansible.builtin.uri'

/**
 * `remote_src` 違反の理由に付ける共通の指示。`yes` や `"true"` は Ansible では真になり得るが、
 * 判定を Ansible の真偽値変換規則に依存させないため、ガードは YAML の真偽値 `true` だけを認める。
 */
const REMOTE_SRC_TRUE_HINT =
  'set remote_src to the boolean true (yes or "true" are not accepted)'

/**
 * 文字列が Jinja のテンプレート区切り（`{{` / `{%` / `{#`）を含むか。
 *
 * Ansible の `is_possibly_template` が見るのは `variable_start_string`（`{{`）・
 * `block_start_string`（`{%`）・`comment_start_string`（`{#`）の 3 種類で、どれか 1 つでも
 * 含めば値はテンプレート展開される。コメント区切りも素通りの文字列ではない: コメントは
 * 実行時に除去されるので、`"form-{# c #}multipart"` は `form-multipart` に、
 * `"s{# x #}rc"` は `src` になる（ansible-core 2.17 の `Templar.template` で実測）。
 * `{#` を見落とすと、静的な値の比較（form-multipart 判定・キー名・`..` 検査）をすり抜ける。
 */
function containsJinjaDelimiter(value: string): boolean {
  return value.includes('{{') || value.includes('{%') || value.includes('{#')
}

/**
 * uri の `body_format` が、コントローラ側ファイルを読む form-multipart 経路に
 * なり得るかを判定する。
 *
 * ansible-core 2.17 の uri action plugin は `remote_src` が真でないとき、`src` が無くても
 * `body_format == 'form-multipart'` なら `body` の各フィールドの `filename` を
 * コントローラ上のパスとして読み、対象ホストへ転送する。モジュール引数の値は実行前に
 * テンプレート展開されるので、Jinja を含む値は実行時に form-multipart になり得る。
 * 安全と静的に言えるのは「Jinja を含まない、form-multipart 以外の文字列」だけで、
 * それ以外（form-multipart そのもの・Jinja を含む・null 以外の非文字列）はすべて危険側に倒す。
 * `body_format` が無い場合の既定値は `raw` なので安全。値が null（YAML の `body_format:` /
 * `body_format: null`）も安全: action plugin は `self._task.args.get('body_format', 'raw')` で
 * 取って `== 'form-multipart'` と比べるだけなので、None は multipart 経路に入らない。
 */
function uriBodyFormatMayBeMultipart(moduleArgs: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(moduleArgs, 'body_format')) return false
  const bodyFormat = moduleArgs.body_format
  if (bodyFormat === null) return false
  if (typeof bodyFormat !== 'string') return true
  if (containsJinjaDelimiter(bodyFormat)) return true
  return bodyFormat === 'form-multipart'
}

/** `include_role` の正規化後キー名の集合。 */
const INCLUDE_ROLE_MODULE_KEYS: ReadonlySet<string> = new Set([
  'include_role',
  'ansible.builtin.include_role',
])

/**
 * `include_role` で呼び出しを許可する bundled role の集合。
 * 組み込みステップ（スニペット）に 1:1 対応し、`ansible/roles/` 配下の実ディレクトリと
 * 1:1 で一致すること（追加漏れ・非対称は spec で検出する）。
 *
 * `claude_cli`/`codex`/`ai_support_agent` は `nvm` ロールで導入した Node.js/npm に
 * 依存する。`gitlab_runner`/`github_runner`（CI ランナー登録）で executor=docker を
 * 使う場合は `docker` ロールに依存する。ロール間の自動依存機構は無いため、レシピ
 * 作成者が依存ロールを先に include する運用とし、各ロールは前提を `assert` で検証する。
 *
 * `k3s` は単一ロールで OS 前提整備・ephemeral ディスク・k3s(HA/単一)・gVisor を
 * トグル変数で制御する重量ロール。破壊的なディスク操作・秘匿トークンを扱うため、
 * ロール内部で by-id/UUID 強制・冪等ガード・no_log を徹底する（roles/k3s 参照）。
 *
 * `tailscale` は Tailscale（WireGuard メッシュVPN）へ auth key で非対話参加する単一
 * ロール。秘匿の auth key を 0600 一時ファイル＋`--auth-key=file:` で扱い argv に
 * 載せない（roles/tailscale 参照）。
 *
 * `ai_support_agent_k8s` は kubectl/kubeconfig を持つノード上で動き、エージェントを
 * StatefulSet としてクラスタへ配置する。ホスト常駐の `ai_support_agent` とは配送経路が
 * 異なり、対象ホストに Node.js を導入しないため `nvm` には依存しない。エージェント
 * トークンは 0600 一時ファイル経由で `kubectl create secret --from-file=` に渡し、argv・
 * `environment:`・生成マニフェストのいずれにも載せない（roles/ai_support_agent_k8s 参照）。
 *
 * `rsyslog_server`/`rsyslog_forward` は syslog の集約基盤。`rsyslog_server` は受信側で、送信元制限が
 * 未指定なら**実行を失敗させる**（fail-closed）——`$AllowedSender` 無しの rsyslog は全世界から
 * ログを受け付け、ログ偽造とディスク枯渇の入口になるため。`rsyslog_forward` は送信側で、ディスク
 * アシストキューを既定で有効にする（転送先ダウン中のログが黙って消えるのを防ぐ）。どちらも設定を
 * 配置したあと `rsyslogd -N1` で**統合後の設定**を検証し、失敗したらバックアップから復元する
 * （roles/rsyslog_server・roles/rsyslog_forward 参照）。
 *
 * `zabbix_agent` は監視対象ホストへの Zabbix Agent 導入・設定。**Zabbix サーバー側へのホスト登録は
 * 含まない**（登録が無いと、エージェントが正常稼働していても監視項目は 1 つも収集されない）。
 * PSK は 0600 で配置し、暗号化を無効に戻したときは鍵ファイルを削除する。コンテナ化すると `/proc` が
 * コンテナのものになり「別のマシンを監視している」状態になるため、docker 経路は提供しない
 * （roles/zabbix_agent 参照）。
 *
 * `gitlab_runner_k8s`/`github_runner_k8s` は CI ランナーを**ホストではなくクラスタ上**へ
 * 配置する。`ai_support_agent_k8s` と同じく kubectl/kubeconfig を持つノードで動き、
 * トークン Secret を 0600 一時ファイル経由で作ったうえで、HelmChart CR には
 * 「既存 Secret の名前」だけを書く（秘匿値は生成マニフェストに載らない）。チャートの
 * 取得元（repo / OCI 参照 / チャート名）はロール内のインラインリテラルであり、レシピ側の
 * task-level vars から差し替えできない。ジョブは非特権に固定し、privileged / dind を
 * 有効化する変数は提供しない（roles/gitlab_runner_k8s・roles/github_runner_k8s 参照）。
 *
 * `e2e_runner_k8s` は他のロールに無いパターンを持つ: E2E(Playwright)ジョブをオンデマンド
 * 投入できるように、専用 namespace（`e2e` prefix のインラインリテラル allowlist）・
 * namespace 限定 Role/RoleBinding・ResourceQuota・Pod Security `baseline` ラベルを用意した
 * うえで、長期有効な ServiceAccount トークン Secret を発行し、そこから**クラスタ管理者
 * kubeconfig とは別の低権限 kubeconfig を生成する**。トークンの取得・decode・埋め込みは
 * 1 回の remote shell 実行（heredoc 直接書き出し）内で完結させ、Ansible の register/
 * set_fact にも `kubectl config set-credentials --token=` の argv にも載せない。生成先の
 * パスは `/etc/e2e-runner/` 配下に固定し、TOCTOU 対策として既存シンボリックリンクの
 * 存在を作成前に検知して fail する（roles/e2e_runner_k8s 参照）。
 */
export const INCLUDE_ROLE_ALLOWED_ROLES: ReadonlySet<string> = new Set([
  'cloudfront_sync',
  'sentry',
  'os_init',
  'ssh_key',
  'docker',
  'nvm',
  'claude_cli',
  'codex',
  'ai_support_agent',
  'ai_support_agent_k8s',
  'web_server',
  'haproxy',
  'database',
  'dns_tls',
  'gitlab_runner',
  'github_runner',
  'gitlab_runner_k8s',
  'github_runner_k8s',
  'e2e_runner_k8s',
  'k3s',
  'tailscale',
  'shared_file',
  'rsyslog_server',
  'rsyslog_forward',
  'zabbix_agent',
  'keycloak',
  'zabbix_server',
  'zabbix_web',
  'zabbix_webhook_relay',
  // Windows（targetOs: 'windows'）専用。OS の対応は windows-guard.json の roleTargetOs。
  'win_ssh_key',
  'win_os_init',
  'win_updates',
])

/**
 * `include_role` の task レベル `vars:` でレシピが渡してよい変数名を、ロールごとに列挙したもの。
 *
 * **なぜ「名前が予約語でない」だけでは足りないのか。**
 * Ansible の変数優先順位では、`include_role` に付けた task レベルの `vars:` は "include params"
 * として扱われ、**ロール内部の `set_fact` にも `register` の結果にも勝つ**（ansible-core 2.17 で実測:
 * ロールが実際にコマンドを実行して `register` した変数を参照しても、呼び出し側が同名を渡すと
 * そちらの値が読まれる）。
 *
 * つまり allowlist が無いと、レシピはロールが計算した中間状態を丸ごと差し替えられる。実害の例:
 *
 * - `k3s_ephemeral_device` は by-id パスから組み立てられて `parted` / `mkfs.ext4` へ渡る。直接渡せば
 *   ロールが安全装置としている by-id 強制を迂回して任意のブロックデバイスを破壊できる
 * - `k3s_ephemeral_needs_setup: true` を渡せば、既存ファイルシステムがあってもパーティション操作が走る
 * - `rsyslog_server_ufw_stale` を渡せば `ufw --force delete` の対象を指定できる（SSH ルールの削除）
 * - ヘルスチェックが参照する `register` 結果を渡せば、実際には失敗している検証を成功に見せられる
 *
 * ロール側では防げない（呼び出し側が必ず勝つ）ため、ガードで名前を絞るのが唯一の対策である。
 *
 * **このリストの作り方。** 各ロールの `defaults/main.yml` のキーと、tasks/templates が参照する
 * ロール接頭辞付きの変数の和集合から、**`set_fact` のキー・`register` 名・task レベル `vars:` で
 * 計算される名前を除いたもの**。除外が要点であり、内部変数がここに混ざると防御が無効になる。
 * agent 側のテストが実ロールから同じ手順で再計算して突き合わせるため、ロールを変更すると差分が出る。
 *
 * 空集合（`docker`）は「レシピから渡せる変数が無い」という意味であり、誤りではない。
 */
export const INCLUDE_ROLE_ALLOWED_VARS: Readonly<Record<string, ReadonlySet<string>>> = {
  cloudfront_sync: new Set([
    'cloudfront_sync_host_address',
    'cloudfront_sync_firewall_backend',
    'cloudfront_sync_ports',
    'cloudfront_sync_nginx_enabled',
    'cloudfront_sync_nginx_shared_dir',
    'cloudfront_sync_nginx_bundles',
    'cloudfront_sync_max_changes',
    'cloudfront_sync_min_ratio',
    'cloudfront_sync_notify_unit',
    'cloudfront_sync_timer_enabled',
    'cloudfront_sync_approve_token',
  ]),
  keycloak: new Set([
    'keycloak_version',
    'keycloak_postgres_version',
    'keycloak_hostname',
    'keycloak_http_port',
    'keycloak_proxy_headers',
    'keycloak_proxy_trusted_addresses',
    'keycloak_admin_username',
    'keycloak_admin_password',
    'keycloak_db_password',
    'keycloak_start_timeout',
  ]),
  sentry: new Set(['sentry_operation', 'sentry_target_version', 'sentry_restore_backup', 'sentry_profile',
    'sentry_domain', 'sentry_proxy_mode', 'sentry_admin_email', 'sentry_admin_password', 'sentry_retention_days',
    'sentry_acme_email', 'sentry_smtp_host', 'sentry_smtp_port', 'sentry_smtp_user', 'sentry_smtp_password',
    'sentry_smtp_tls', 'sentry_mail_from', 'sentry_oidc_enabled', 'sentry_oidc_client_id',
    'sentry_oidc_client_secret', 'sentry_oidc_authorization_endpoint', 'sentry_oidc_token_endpoint',
    'sentry_oidc_userinfo_endpoint', 'sentry_oidc_issuer', 'sentry_oidc_scope']),
  ai_support_agent: new Set([
    'ai_support_agent_api_url',
    'ai_support_agent_package',
    'ai_support_agent_project_code',
    'ai_support_agent_token',
    'ai_support_agent_tokens',
    'ai_support_agent_user',
  ]),
  ai_support_agent_k8s: new Set([
    'ai_support_agent_k8s_api_url',
    'ai_support_agent_k8s_data_dir',
    'ai_support_agent_k8s_guacd_image',
    'ai_support_agent_k8s_image',
    'ai_support_agent_k8s_kubeconfig',
    'ai_support_agent_k8s_kubectl',
    'ai_support_agent_k8s_manifest_dir',
    'ai_support_agent_k8s_name',
    'ai_support_agent_k8s_namespace',
    'ai_support_agent_k8s_persistence',
    'ai_support_agent_k8s_project',
    'ai_support_agent_k8s_projects',
    'ai_support_agent_k8s_rdp',
    'ai_support_agent_k8s_replicas',
    'ai_support_agent_k8s_self_instance_id',
    'ai_support_agent_k8s_self_restart_ack_file',
    'ai_support_agent_k8s_self_restart_ack_timeout_seconds',
    'ai_support_agent_k8s_self_restart_marker_file',
    'ai_support_agent_k8s_storage_class',
    'ai_support_agent_k8s_storage_size',
    'ai_support_agent_k8s_termination_grace_period_seconds',
    'ai_support_agent_k8s_token',
  ]),
  claude_cli: new Set([
    // ロール接頭辞を持たないが、ロールが実際に読む公開パラメータ
    // （`tasks/main.yml` が `ANTHROPIC_API_KEY is defined` で分岐し、
    //  systemd --user 用の environment ファイルへ書き出す）。組み込みスニペットも
    // コメントで案内している。allowlist から漏れていたため、これを指定した
    // レシピは保存時にも実行時にも拒否されていた。
    'ANTHROPIC_API_KEY',
    'claude_cli_oauth_token',
    'claude_cli_package',
    'claude_cli_user',
  ]),
  codex: new Set([
    'codex_api_key',
    'codex_oauth_token',
    'codex_package',
    'codex_user',
  ]),
  database: new Set([
    'db_root_password',
    'db_type',
  ]),
  dns_tls: new Set([
    'acme_email',
    'domain',
  ]),
  docker: new Set<string>(),
  e2e_runner_k8s: new Set([
    'e2e_runner_k8s_cluster_server_url',
    'e2e_runner_k8s_git_deploy_token',
    'e2e_runner_k8s_kubeconfig',
    'e2e_runner_k8s_kubectl',
    'e2e_runner_k8s_manifest_dir',
    'e2e_runner_k8s_namespace',
    'e2e_runner_k8s_output_kubeconfig_path',
    'e2e_runner_k8s_quota_cpu_limits',
    'e2e_runner_k8s_quota_cpu_requests',
    'e2e_runner_k8s_quota_memory_limits',
    'e2e_runner_k8s_quota_memory_requests',
    'e2e_runner_k8s_quota_pods',
    'e2e_runner_k8s_role_binding_name',
    'e2e_runner_k8s_role_name',
    'e2e_runner_k8s_service_account_name',
    'e2e_runner_k8s_token_secret_delay_seconds',
    'e2e_runner_k8s_token_secret_retries',
  ]),
  github_runner: new Set([
    'github_runner_dir',
    'github_runner_ephemeral',
    'github_runner_group',
    'github_runner_labels',
    'github_runner_name',
    'github_runner_pat',
    'github_runner_registration_token',
    'github_runner_replace',
    'github_runner_scope',
    'github_runner_url',
    'github_runner_user',
    'github_runner_version',
    'github_runner_work',
  ]),
  github_runner_k8s: new Set([
    'github_runner_k8s_chart_version',
    'github_runner_k8s_controller_enabled',
    'github_runner_k8s_controller_namespace',
    'github_runner_k8s_kubeconfig',
    'github_runner_k8s_kubectl',
    'github_runner_k8s_manifest_dir',
    'github_runner_k8s_max_runners',
    'github_runner_k8s_min_runners',
    'github_runner_k8s_name',
    'github_runner_k8s_namespace',
    'github_runner_k8s_pat',
    'github_runner_k8s_url',
  ]),
  gitlab_runner: new Set([
    'gitlab_runner_auth_token',
    'gitlab_runner_description',
    'gitlab_runner_docker_image',
    'gitlab_runner_executor',
    'gitlab_runner_locked',
    'gitlab_runner_registration_token',
    'gitlab_runner_run_untagged',
    'gitlab_runner_tag_list',
    'gitlab_runner_url',
  ]),
  gitlab_runner_k8s: new Set([
    'gitlab_runner_k8s_auth_token',
    'gitlab_runner_k8s_cache_s3_access_key',
    'gitlab_runner_k8s_cache_s3_bucket_location',
    'gitlab_runner_k8s_cache_s3_bucket_name',
    'gitlab_runner_k8s_cache_s3_insecure',
    'gitlab_runner_k8s_cache_s3_secret_key',
    'gitlab_runner_k8s_cache_s3_server_address',
    'gitlab_runner_k8s_cache_shared',
    'gitlab_runner_k8s_cache_type',
    'gitlab_runner_k8s_chart_version',
    'gitlab_runner_k8s_concurrent',
    'gitlab_runner_k8s_cpu_limit',
    'gitlab_runner_k8s_cpu_request',
    'gitlab_runner_k8s_job_image',
    'gitlab_runner_k8s_kubeconfig',
    'gitlab_runner_k8s_kubectl',
    'gitlab_runner_k8s_locked',
    'gitlab_runner_k8s_manifest_dir',
    'gitlab_runner_k8s_memory_limit',
    'gitlab_runner_k8s_memory_request',
    'gitlab_runner_k8s_name',
    'gitlab_runner_k8s_namespace',
    'gitlab_runner_k8s_pull_policy',
    'gitlab_runner_k8s_registration_token',
    'gitlab_runner_k8s_replicas',
    'gitlab_runner_k8s_run_untagged',
    'gitlab_runner_k8s_tags',
    'gitlab_runner_k8s_url',
  ]),
  k3s: new Set([
    'gvisor_enabled',
    'k3s_bind_mounts',
    'k3s_bootstrap',
    'k3s_cluster_source_cidr',
    'k3s_containerd_template_name',
    'k3s_disable',
    'k3s_disable_swap',
    'k3s_enable_iscsid',
    'k3s_ephemeral_disk_id',
    'k3s_ephemeral_fs_label',
    'k3s_ephemeral_mount',
    'k3s_ephemeral_mount_opts',
    'k3s_etcd_s3_access_key',
    'k3s_etcd_s3_bucket',
    'k3s_etcd_s3_enabled',
    'k3s_etcd_s3_endpoint',
    'k3s_etcd_s3_folder',
    'k3s_etcd_s3_region',
    'k3s_etcd_s3_secret_key',
    'k3s_etcd_snapshot_retention',
    'k3s_etcd_snapshot_schedule_cron',
    'k3s_extra_server_args',
    'k3s_gvisor_apply_runtimeclass',
    'k3s_gvisor_base_url',
    'k3s_gvisor_release',
    'k3s_install_url',
    'k3s_kernel_modules',
    'k3s_kubeconfig_mode',
    'k3s_longhorn_path',
    'k3s_manage_ufw',
    'k3s_node_ip',
    'k3s_node_taints',
    'k3s_packages',
    'k3s_pod_cidr',
    'k3s_ready_delay',
    'k3s_ready_retries',
    'k3s_server_url',
    'k3s_setup_cluster',
    'k3s_setup_common',
    'k3s_setup_disk',
    'k3s_sysctl',
    'k3s_time_sync_service',
    'k3s_token',
    'k3s_version',
  ]),
  nvm: new Set([
    'node_version',
    'nvm_user',
    'nvm_version',
  ]),
  os_init: new Set([
    'os_init_user',
  ]),
  rsyslog_forward: new Set([
    'rsyslog_forward_journal_verify_seconds',
    'rsyslog_forward_protocol',
    'rsyslog_forward_queue_enabled',
    'rsyslog_forward_queue_max_disk_space',
    'rsyslog_forward_queue_save_on_shutdown',
    'rsyslog_forward_queue_spool_directory',
    'rsyslog_forward_resume_retry_count',
    'rsyslog_forward_selector',
    'rsyslog_forward_target_host',
    'rsyslog_forward_target_port',
  ]),
  rsyslog_server: new Set([
    'rsyslog_server_allow_all_senders',
    'rsyslog_server_allowed_senders',
    'rsyslog_server_bind_address',
    'rsyslog_server_log_root',
    'rsyslog_server_logrotate_compress',
    'rsyslog_server_logrotate_days',
    'rsyslog_server_port',
    'rsyslog_server_tcp_enabled',
    'rsyslog_server_udp_enabled',
    'rsyslog_server_ufw_manage',
  ]),
  shared_file: new Set([
    'shared_file_dest',
    'shared_file_directory_mode',
    'shared_file_group',
    'shared_file_mode',
    'shared_file_owner',
    'shared_file_src',
    'shared_file_staging_dir',
  ]),
  ssh_key: new Set([
    'ssh_key_public_key',
    'ssh_key_user',
  ]),
  tailscale: new Set([
    'tailscale_accept_routes',
    'tailscale_advertise_exit_node',
    'tailscale_advertise_routes',
    'tailscale_advertise_tags',
    'tailscale_authkey',
    'tailscale_hostname',
    'tailscale_install_url',
    'tailscale_ssh',
    'tailscale_up_timeout',
  ]),
  haproxy: new Set([
    'haproxy_mode',
    'haproxy_bind_address',
    'haproxy_bind_port',
    'haproxy_backends',
  ]),
  web_server: new Set([
    'web_server_type',
  ]),
  win_os_init: new Set([
    'win_os_init_firewall_enabled',
    'win_os_init_firewall_rules',
    'win_os_init_hostname',
    'win_os_init_hostname_enabled',
    'win_os_init_timezone',
    'win_os_init_timezone_enabled',
  ]),
  win_ssh_key: new Set([
    'win_ssh_key_public_keys',
  ]),
  win_updates: new Set([
    'win_updates_category_names',
    'win_updates_reboot',
  ]),
  zabbix_server: new Set([
    'zabbix_server_allow_no_sources',
    'zabbix_server_allowed_sources',
    'zabbix_server_db_host',
    'zabbix_server_db_mode',
    'zabbix_server_db_name',
    'zabbix_server_db_password',
    'zabbix_server_db_port',
    'zabbix_server_db_timescaledb',
    'zabbix_server_db_type',
    'zabbix_server_db_user',
    'zabbix_server_install_method',
    'zabbix_server_listen_port',
    'zabbix_server_ufw_manage',
    'zabbix_server_version',
  ]),
  zabbix_web: new Set([
    'zabbix_web_admin_lockdown',
    'zabbix_web_admin_lockdown_delete_tokens',
    'zabbix_web_admin_password',
    'zabbix_web_admin_previous_password',
    'zabbix_web_allow_no_sources',
    'zabbix_web_allowed_sources',
    'zabbix_web_api_token',
    'zabbix_web_db_host',
    'zabbix_web_db_name',
    'zabbix_web_db_password',
    'zabbix_web_db_port',
    'zabbix_web_db_type',
    'zabbix_web_db_user',
    'zabbix_web_housekeeping',
    'zabbix_web_install_method',
    'zabbix_web_listen_address',
    'zabbix_web_listen_port',
    'zabbix_web_php_timezone',
    'zabbix_web_locales',
    'zabbix_web_mbc_pull',
    'zabbix_web_mbc_pull_key',
    'zabbix_web_saml_allow_legacy_users',
    'zabbix_web_saml_autologout',
    'zabbix_web_saml_case_sensitive',
    'zabbix_web_saml_enabled',
    'zabbix_web_saml_idp_certificates',
    'zabbix_web_saml_idp_entityid',
    'zabbix_web_saml_jit',
    'zabbix_web_saml_local_users',
    'zabbix_web_saml_nameid_format',
    'zabbix_web_saml_public_url',
    'zabbix_web_saml_sign',
    'zabbix_web_saml_slo_url',
    'zabbix_web_saml_sp_certificate',
    'zabbix_web_saml_sp_entityid',
    'zabbix_web_saml_sp_private_key',
    'zabbix_web_saml_sso_url',
    'zabbix_web_saml_user_groups',
    'zabbix_web_saml_username_attribute',
    'zabbix_web_server_name',
    'zabbix_web_type',
    'zabbix_web_ufw_manage',
    'zabbix_web_version',
    'zabbix_web_zbx_server_host',
    'zabbix_web_zbx_server_port',
  ]),
  zabbix_webhook_relay: new Set([
    'zabbix_webhook_relay_listen_port',
    'zabbix_webhook_relay_upstream_host',
    'zabbix_webhook_relay_upstream_port',
  ]),
  zabbix_agent: new Set([
    'zabbix_agent_active_check_verify_seconds',
    'zabbix_agent_allow_no_sources',
    'zabbix_agent_allowed_sources',
    'zabbix_agent_hostname',
    'zabbix_agent_listen_port',
    'zabbix_agent_manage_packages',
    'zabbix_agent_psk',
    'zabbix_agent_psk_identity',
    'zabbix_agent_server',
    'zabbix_agent_server_active',
    'zabbix_agent_tls_accept',
    'zabbix_agent_tls_connect',
    'zabbix_agent_ufw_manage',
    'zabbix_agent_variant',
    'zabbix_agent_version',
  ]),
}

/**
 * `include_role` のモジュール引数マッピングで許可する param キー。
 *
 * **`name` だけ**である。`tasks_from` と `public` はかつて許可していたが、どちらも
 * ロール内部の検証や秘匿処理を迂回する入口になるため取り下げた（直後のブロックコメント参照）。
 *
 * なお `vars` はここには含まれない。`vars` は `include_role` の**モジュール引数ではなく
 * タスクの兄弟キー**であり（モジュール引数にネストすると実機の ansible-playbook が
 * `Invalid options for ansible.builtin.include_role: vars` で落ちる）、
 * {@link validateIncludeRoleTaskVars} が別途検査する。
 */
const INCLUDE_ROLE_ALLOWED_PARAM_KEYS: ReadonlySet<string> = new Set(['name'])

/*
 * `tasks_from` と `public` はレシピから使えない。どちらもかつては許可していたが、
 * ロール内部の検証や秘匿処理を迂回する入口になるため取り下げた。
 * 組み込みスニペットはどちらも使っていない（使用箇所ゼロ）。
 *
 * **`tasks_from`**: ロール内の別タスクファイルを直接実行できてしまう。ロールは
 * 「main.yml が入力を検証し、その後で内部ファイルを include する」構成になっている
 * ので、これは検証の迂回そのものになる。実例:
 *
 *   include_role: { name: zabbix_agent, tasks_from: ufw }
 *     → main.yml の CIDR 書式検証・`0.0.0.0/0` 拒否を飛ばして ufw.yml だけを実行できる
 *   include_role: { name: k3s, tasks_from: disk }
 *     → 破壊的なディスク操作を、main.yml の前提チェックなしで直接呼べる
 *
 * ロール側で各ファイルが独立に再検証する手もあるが、ファイルを増やすたびに
 * 検証の複製が要る設計になり、抜けたときに気づけない。入口を閉じる方が確実である。
 *
 * **`public`**: include したロールの変数を後続タスクへ公開する。ロールの内部派生値
 * （`ai_support_agent_k8s_project_specs` はトークンを含む）が後続から参照できるようになり、
 * `referencesSecretVar` は元の秘匿変数名しか追跡しないので派生名の参照には `no_log` が
 * 付かない。秘匿値が実行ログや `stepResults[].message` に出る経路になる。
 */

/**
 * bundled role が内部で使う名前かどうか（`set_fact` / `register` の書き込み先の判定）。
 *
 * `include_role` の `vars:` は {@link INCLUDE_ROLE_ALLOWED_VARS} で絞ったが、レシピ本体には
 * `set_fact` タスクも書ける。そちらを素通りさせると、同じ変数へ別の入口から到達できてしまう:
 *
 *   - name: rsyslog_forward を include
 *   - name: ロールが立てた実行済みフラグを戻す
 *     ansible.builtin.set_fact: { rsyslog_forward_already_configured: false }
 *   - name: もう一度 include   ← 二重 include の検出をすり抜ける
 *
 * **判定は接頭辞（`<ロール名>_*`）ではなく実名リストで行う。** ロール名には `docker` /
 * `database` / `nvm` / `codex` / `k3s` / `web_server` のような一般的な語が並ぶので、
 * 接頭辞で弾くと `set_fact: { docker_image: nginx }` / `set_fact: { database_url: … }` /
 * `register: docker_ps` といった、ロールと無関係なごく普通のレシピまで拒否される。
 * ガードは保存時だけでなく実行時にも走るため、既存レシピが agent の再配布と同時に
 * 落ち始める。読み取り側（§6.3.1）は最初からこの理由で実名リストを使っており、
 * 書き込み側だけが接頭辞との OR になっていた。
 *
 * 実名リストは実ロールから機械的に導出し、構造テストが一致（載せ忘れ・残骸の両方向）を
 * 検査するので、接頭辞を落としても取りこぼしは増えない。
 */
// CloudFront is a new dedicated private namespace: unlike legacy public role
// prefixes, `_cloudfront_sync_` has never been a recipe input namespace. Reserve
// all future internal names as well, without changing legacy-prefix behavior.
function isBundledRoleInternalName(name: string): boolean {
  return name.startsWith('_cloudfront_sync_') || name === 'sentry_execution_id' || BUNDLED_ROLE_INTERNAL_VARS.has(name)
}

/**
 * 同梱ロールが内部計算に使う変数名（`set_fact` の定義名と `register` の登録名）。
 * `ansible/roles/**\/{tasks,handlers}/*.yml` から機械的に収集したもので、
 * agent 側の構造テストが実ロールとの一致を検査する（新しい内部変数を足したのに
 * ここへ載せ忘れると CI が赤くなる = fail-closed）。
 *
 * **なぜ「書き込み禁止」だけでなく「参照禁止」も要るのか。**
 * `include_role` の `public` を禁止したので、ロール内部の値はレシピから見えない——
 * と考えていたが、実測ではそうならない。`register` の結果と `set_fact` の値は
 * ロールスコープではなくホストの変数なので、`public` を指定しなくても include の
 * あとのタスクから読める（ansible-core 2.21 で確認: ロール内で `no_log: true` を
 * 付けて register した値を、後続の `debug` がそのまま出力した）。
 *
 * これが効くのは秘匿値である。例えば `github_runner` ロールは runner 登録トークンを
 * `github_runner_regtoken_resp` に register する。レシピが
 * `{{ github_runner_regtoken_resp.json.token }}` を出力するタスクを書いても、
 * `referencesSecretVar` はテナントの秘匿変数名しか見ていないので `no_log` が付かず、
 * トークンが実行ログと `stepResults[].message` に平文で残る。
 *
 * 参照禁止も書き込み禁止も**この実名リスト**で行い、接頭辞では行わない。接頭辞で禁止すると
 * `database_url` のような、たまたまロール名で始まるだけのテナント変数まで巻き添えで
 * 拒否してしまうため。**書き込み側もかつては接頭辞との OR だったが、同じ理由で
 * 実名リストへ揃えた**（{@link isBundledRoleInternalName} 参照）。
 */
export const BUNDLED_ROLE_INTERNAL_VARS: ReadonlySet<string> = new Set([
  '_cloudfront_sync_parameters',
  '_cloudfront_sync_install_result',
  // keycloak
  'keycloak_config_result',
  'keycloak_db_start_result',
  'keycloak_db_auth_result',
  'keycloak_compose_result',
  'keycloak_public_result',
  // haproxy transaction
  'haproxy_parameters',
  'haproxy_apply_result',
  'sentry_poll',
  // ai_support_agent
  'ai_support_agent_configure_items',
  'ai_support_agent_configure_results',
  'ai_support_agent_empty_token_entries',
  'ai_support_agent_install_result',
  'ai_support_agent_linger_status',
  'ai_support_agent_nvm_check',
  'ai_support_agent_token_tempfiles',
  'ai_support_agent_token_writes',
  'ai_support_agent_uid',
  // ai_support_agent_k8s
  'ai_support_agent_k8s_apply',
  'ai_support_agent_k8s_kubeconfig_stat',
  'ai_support_agent_k8s_kubectl_stat',
  'ai_support_agent_k8s_manifest',
  'ai_support_agent_k8s_namespace_apply',
  'ai_support_agent_k8s_pending_self_targets',
  'ai_support_agent_k8s_rollout',
  'ai_support_agent_k8s_secret_apply',
  'ai_support_agent_k8s_secret_current',
  'ai_support_agent_k8s_self_apply',
  'ai_support_agent_k8s_self_restart_ack',
  'ai_support_agent_k8s_self_restart_ack_content',
  'ai_support_agent_k8s_self_restart_marker',
  'ai_support_agent_k8s_token_tempfile',
  // claude_cli
  'claude_cli_install_result',
  'claude_cli_nvm_check',
  // codex
  'codex_api_key_login_result',
  'codex_api_key_tempfile',
  'codex_install_result',
  'codex_nvm_check',
  'codex_oauth_login_result',
  'codex_oauth_token_tempfile',
  // database
  'db_mysql_root_password_result',
  'db_postgres_password_result',
  // dns_tls
  'dns_tls_caddyfile',
  // e2e_runner_k8s
  'e2e_runner_k8s_ca_stat',
  'e2e_runner_k8s_git_secret_apply',
  'e2e_runner_k8s_git_secret_name',
  'e2e_runner_k8s_git_token_tempfile',
  'e2e_runner_k8s_kubeconfig_stat',
  'e2e_runner_k8s_kubectl_stat',
  'e2e_runner_k8s_manifest_dir_lstat',
  'e2e_runner_k8s_namespace_apply',
  'e2e_runner_k8s_output_dir_lstat',
  'e2e_runner_k8s_output_file_lstat',
  'e2e_runner_k8s_quota_apply',
  'e2e_runner_k8s_quota_manifest',
  'e2e_runner_k8s_rbac_apply',
  'e2e_runner_k8s_rbac_manifest',
  'e2e_runner_k8s_sa_apply',
  'e2e_runner_k8s_sa_token_apply',
  'e2e_runner_k8s_sa_token_manifest',
  'e2e_runner_k8s_sa_token_secret_name',
  'e2e_runner_k8s_token_len',
  // github_runner
  'github_runner_api_url',
  'github_runner_arch',
  'github_runner_config_result',
  'github_runner_dir_effective',
  'github_runner_has_pat',
  'github_runner_has_regtoken',
  'github_runner_latest_release',
  'github_runner_regtoken_resp',
  'github_runner_regtoken_tempfile',
  'github_runner_svc_marker',
  'github_runner_user_check',
  'github_runner_version_resolved',
  // github_runner_k8s
  'github_runner_k8s_apply',
  'github_runner_k8s_arc_crd',
  'github_runner_k8s_controller_apply',
  'github_runner_k8s_controller_wait',
  'github_runner_k8s_helm_crd',
  'github_runner_k8s_kubeconfig_stat',
  'github_runner_k8s_kubectl_stat',
  'github_runner_k8s_listener_wait',
  'github_runner_k8s_manifest',
  'github_runner_k8s_namespace_apply',
  'github_runner_k8s_pat_tempfile',
  'github_runner_k8s_secret_apply',
  // gitlab_runner
  'gitlab_runner_docker_check',
  'gitlab_runner_has_auth',
  'gitlab_runner_has_reg',
  'gitlab_runner_register_auth',
  'gitlab_runner_register_legacy',
  'gitlab_runner_token_tempfile',
  // gitlab_runner_k8s
  'gitlab_runner_k8s_apply',
  'gitlab_runner_k8s_cache_access_key_tempfile',
  'gitlab_runner_k8s_cache_secret_apply',
  'gitlab_runner_k8s_cache_secret_key_tempfile',
  'gitlab_runner_k8s_empty_tempfile',
  'gitlab_runner_k8s_has_auth',
  'gitlab_runner_k8s_has_cache_access_key',
  'gitlab_runner_k8s_has_cache_secret_key',
  'gitlab_runner_k8s_has_reg',
  'gitlab_runner_k8s_helm_crd',
  'gitlab_runner_k8s_kubeconfig_stat',
  'gitlab_runner_k8s_kubectl_stat',
  'gitlab_runner_k8s_manifest',
  'gitlab_runner_k8s_namespace_apply',
  'gitlab_runner_k8s_rollout',
  'gitlab_runner_k8s_secret_apply_auth',
  'gitlab_runner_k8s_secret_apply_legacy',
  'gitlab_runner_k8s_token_tempfile',
  'gitlab_runner_k8s_verify',
  // k3s
  'k3s_binary_for_gvisor',
  'k3s_effective_cluster_source_cidr',
  'k3s_ephemeral_device',
  'k3s_ephemeral_label_device',
  'k3s_ephemeral_label_lookup',
  'k3s_ephemeral_mountpoints',
  'k3s_ephemeral_needs_setup',
  'k3s_ephemeral_partition',
  'k3s_ephemeral_stat',
  'k3s_ephemeral_uuid_lookup',
  'k3s_gvisor_url_base',
  'k3s_install_result',
  'k3s_join_ready',
  'k3s_join_server_host',
  'k3s_lsmod',
  'k3s_needs_install',
  'k3s_nodes_ready',
  'k3s_time_sync_load_states',
  'k3s_time_sync_resolved',
  'k3s_time_sync_unit_states',
  'k3s_ufw_enable',
  'k3s_ufw_flannel',
  'k3s_ufw_pods',
  'k3s_ufw_ssh',
  'k3s_ufw_status',
  'k3s_ufw_tcp',
  'k3s_version_check',
  // nvm
  'nvm_install_node_result',
  'nvm_resolved_dir',
  // os_init
  'os_init_ufw_allow_ssh',
  'os_init_ufw_enable',
  'os_init_ufw_status',
  // rsyslog_forward
  'rsyslog_forward_already_configured',
  'rsyslog_forward_conf_before',
  'rsyslog_forward_conf_result',
  'rsyslog_forward_invocation',
  'rsyslog_forward_is_active',
  'rsyslog_forward_journal',
  'rsyslog_forward_revalidate',
  'rsyslog_forward_spool_writable',
  'rsyslog_forward_validate',
  // rsyslog_server
  'rsyslog_server_conf_before',
  'rsyslog_server_conf_result',
  'rsyslog_server_is_active',
  'rsyslog_server_listen_sockets',
  'rsyslog_server_main_pid',
  'rsyslog_server_revalidate',
  'rsyslog_server_ufw_add',
  'rsyslog_server_ufw_added',
  'rsyslog_server_ufw_after_add',
  'rsyslog_server_ufw_delete',
  'rsyslog_server_ufw_desired',
  'rsyslog_server_ufw_desired_patterns',
  'rsyslog_server_ufw_stale',
  'rsyslog_server_validate',
  // shared_file
  'shared_file_dest_dir',
  'shared_file_dest_dir_stat',
  'shared_file_staged',
  // tailscale
  'tailscale_authkey_tempfile',
  'tailscale_bin',
  'tailscale_has_authkey',
  'tailscale_install_result',
  'tailscale_up_result',
  // win_os_init
  'win_os_init_hostname_result',
  'win_os_init_sshd_listen_ports',
  // win_ssh_key
  'win_ssh_key_dir_stat',
  // win_updates
  'win_updates_result',
  // zabbix_agent
  'zabbix_agent_invocation',
  'zabbix_agent_is_active',
  'zabbix_agent_journal',
  'zabbix_agent_main_pid',
  'zabbix_agent_other_service',
  'zabbix_agent_plugin_packages',
  'zabbix_agent_psk_socket',
  'zabbix_agent_repo_pkg',
  'zabbix_agent_ufw_add',
  'zabbix_agent_ufw_added',
  'zabbix_agent_ufw_after_add',
  'zabbix_agent_ufw_delete',
  'zabbix_agent_ufw_desired',
  'zabbix_agent_ufw_desired_patterns',
  'zabbix_agent_ufw_stale',
  'zabbix_agent_unstable_source',
  // zabbix_server（tasks/ufw.yml と、main.yml の Validate assert の task vars）
  'zabbix_server_ufw_add',
  'zabbix_server_ufw_added',
  'zabbix_server_ufw_after_add',
  'zabbix_server_ufw_delete',
  'zabbix_server_ufw_desired',
  'zabbix_server_ufw_desired_patterns',
  'zabbix_server_ufw_host_bit_sources',
  'zabbix_server_ufw_stale',
  // zabbix_server の TimescaleDB（main.yml の `database.py --plan` と tasks/timescaledb.yml）。
  // db_plan は既存 DB に対する不正な指定の検出と拡張作成の要否、ts_pending / pg_ready は
  // PostgreSQL の再起動判定、ts_version / ts_candidates / ts_installed は apt pin する版、
  // ts_key は鍵指紋の照合に使う。書き換えられるとこれらの検査を迂回できる。
  'zabbix_server_db_plan',
  'zabbix_server_pg_major',
  'zabbix_server_pg_ready',
  'zabbix_server_ts_candidates',
  'zabbix_server_ts_installed',
  'zabbix_server_ts_key',
  'zabbix_server_ts_pending',
  'zabbix_server_ts_preload',
  'zabbix_server_ts_version',
  // zabbix_web（tasks/ufw.yml と、main.yml の Validate assert の task vars）
  'zabbix_web_ufw_add',
  'zabbix_web_ufw_added',
  'zabbix_web_ufw_after_add',
  'zabbix_web_ufw_delete',
  'zabbix_web_ufw_desired',
  'zabbix_web_ufw_desired_patterns',
  'zabbix_web_ufw_host_bit_sources',
  'zabbix_web_ufw_stale',
  // zabbix_web の管理者パスワード・ハウスキーピング（tasks/api.yml と、main.yml の Validate
  // assert の task vars）。api_credentials はパスワードを含む一時ファイルを指し、api_result は
  // パスワード変更の成否判定に使う。housekeeping_invalid は検証結果そのもの。
  'zabbix_web_api_credentials',
  'zabbix_web_api_result',
  'zabbix_web_housekeeping_invalid',
  // zabbix_web の SAML（main.yml の Validate assert の task vars と、SAML の版の下限の register）。
  // *_check は検証結果そのもの、installed_version は版の下限の判定に使う。書き換えられると検査を迂回できる。
  'zabbix_web_saml_autologout_seconds',
  'zabbix_web_saml_certificates_check',
  'zabbix_web_saml_dir',
  'zabbix_web_saml_installed_version',
  'zabbix_web_saml_jit_check',
  'zabbix_web_saml_local_users_check',
  'zabbix_web_saml_sign_check',
  'zabbix_web_saml_token_file',
  'zabbix_web_saml_user_groups_check',
  // zabbix_web の MBC SSO の割り当ての同期（tasks/mbc_pull.yml と main.yml の register）。unit の変更・timer の有無・
  // 削除の結果で、systemd の再読み込み・timer の再起動・トークン無しで無効に戻す実行の停止を決める。
  'zabbix_web_mbc_pull_installed',
  'zabbix_web_mbc_pull_removed',
  'zabbix_web_mbc_pull_timer',
  'zabbix_web_mbc_pull_units',
  // vars/main.yml の派生値と、include_role 以外のタスクに付いた `vars:` の名前。
  // どちらもロールが自分で計算する値であり、`set_fact` は task レベル `vars:` より
  // 優先度が高いのでレシピから上書きできてしまう（`rsyslog_server_reserved_log_dirs`
  // を空にされれば、予約ディレクトリの denylist ごと無効化される）。
  'ai_support_agent_failed_items',
  'ai_support_agent_failed_project_codes',
  'ai_support_agent_k8s_item_is_self',
  'ai_support_agent_k8s_project_specs',
  'ai_support_agent_k8s_self_pod_name_pattern',
  'ai_support_agent_write_failed_codes',
  'ai_support_agent_write_failures',
  'github_runner_k8s_controller_name',
  'github_runner_k8s_secret_name',
  'github_runner_slug',
  'gitlab_runner_k8s_cache_secret_name',
  'gitlab_runner_k8s_secret_name',
  'gitlab_runner_register_rc',
  'rsyslog_forward_log',
  'rsyslog_forward_reserved_spool_dirs',
  'rsyslog_server_reserved_log_dirs',
  'zabbix_agent_log',
  'zabbix_agent_shared_packages',
  'zabbix_server_db_credentials',
  'zabbix_server_db_result',
  'zabbix_server_installed_version',
  'zabbix_server_mysql_log_bin',
  'zabbix_server_mysql_tables',
  'zabbix_server_mysql_trust',
  'zabbix_server_mysql_user',
  'zabbix_server_pg_user',
  'zabbix_server_ready',
  'zabbix_server_min_patch',
  'zabbix_server_pkg_epoch',
  'zabbix_server_release_deb',
  'zabbix_server_repo_pkg',
  'zabbix_server_repo_uri',
  'zabbix_server_unstable_source',
  'zabbix_web_apache_disable',
  'zabbix_web_apache_modules',
  'zabbix_web_health',
  'zabbix_web_installed_version',
  'zabbix_web_listener',
  'zabbix_web_listener_before',
  'zabbix_web_listener_differs',
  'zabbix_web_locale_package',
  'zabbix_web_locale_supported',
  'zabbix_web_locale_before',
  'zabbix_web_locale_listed',
  'zabbix_web_locale_missing',
  'zabbix_web_locale_generated',
  'zabbix_web_locale_after',
  'zabbix_web_locale_registered',
  'zabbix_web_locale_fpm_started',
  'zabbix_web_locale_archive_mtime',
  'zabbix_web_min_patch',
  'zabbix_web_php_version',
  'zabbix_web_pkg_epoch',
  'zabbix_web_release_deb',
  'zabbix_web_repo_pkg',
  'zabbix_web_repo_uri',
  'zabbix_web_ui_root',
  'zabbix_web_unstable_source',
  'zabbix_web_vhost',
  // zabbix_webhook_relay（tasks/main.yml の register）。rollback_dir/previous は復元元、
  // listener・nginx_dump は待受の検証に使う。書き換えられると復元先や loopback 限定の確認を迂回できる。
  // nginx_dump は他サイトを含む nginx 全設定なので、debug での読み出しも許さない。
  'zabbix_webhook_relay_config',
  'zabbix_webhook_relay_listener',
  'zabbix_webhook_relay_nginx_dump',
  'zabbix_webhook_relay_previous',
  'zabbix_webhook_relay_probe',
  'zabbix_webhook_relay_rollback_dir',
  'zabbix_web_rollback_dir',
  'zabbix_web_rollback_files',
  'zabbix_web_activation_started',
  'zabbix_web_rollback_complete',
  'zabbix_web_services',
  'zabbix_web_pool',
  'zabbix_web_frontend',
])

/** set_fact / register で禁止する予約語・マジック変数名（完全一致）。 */
const RESERVED_VAR_NAMES: ReadonlySet<string> = new Set([
  'hostvars',
  'groups',
  'group_names',
  'inventory_hostname',
  'inventory_hostname_short',
  'play_hosts',
  'ansible_play_hosts',
  'environment',
])

/**
 * 接続用の認証情報を保持する Ansible 予約変数（完全一致）。`buildInventory`
 * が `authType === 'password'` のホストに設定する `ansible_ssh_pass` など、
 * テナント側の `secretVarNames`（ANSIBLE# プロジェクト変数）とは別に、常に
 * secret 扱いする。`isReservedVarName`（set_fact/register での書き込み禁止）
 * とは独立に、`referencesSecretVar` 側（no_log 付与のためのタスク内容の
 * **参照**検出）にも常時マージする — でなければ `fail_msg: "{{
 * ansible_ssh_pass }}"` のようなタスクでパスワードが平文のまま
 * stepResults[].message / 実行エラー文字列に露出する。
 */
const ALWAYS_SECRET_VAR_NAMES: ReadonlySet<string> = new Set([
  'sentry_admin_password', 'sentry_smtp_password', 'sentry_oidc_client_secret',
  'zabbix_web_admin_password', 'zabbix_web_admin_previous_password',
  'zabbix_web_api_token', 'zabbix_web_saml_sp_private_key', 'zabbix_web_mbc_pull_key',
  'ansible_ssh_pass',
  'ansible_password',
  'ansible_ssh_private_key_file',
  'ansible_become_pass',
])

/** `lookup(...)` / `query(...)` / `q(...)` プラグイン参照を検出する正規表現。 */
const LOOKUP_PLUGIN_PATTERN = /\b(lookup|query|q)\s*\(/

const SET_FACT_MODULE_KEYS: ReadonlySet<string> = new Set([
  'set_fact',
  'ansible.builtin.set_fact',
])

/**
 * モジュールキーを `ansible.builtin.` 省略形からフルネームへ正規化する。
 * mode によって認識する短縮形が変わる（resident は追加短縮形を認識する）。
 */
function normalizeModuleKey(key: string, mode: AnsibleTaskRouteMode): string {
  if (BUILTIN_SHORT_NAMES.has(key)) return `ansible.builtin.${key}`
  if (key === 'include_role') return 'ansible.builtin.include_role'
  if (mode === 'resident' && RESIDENT_EXTRA_SHORT_NAMES.has(key)) {
    return `ansible.builtin.${key}`
  }
  return key
}

/** 引数の値の制約（`windows-guard.json` の `argConstraints` の1件）。 */
export interface WindowsArgConstraint {
  regex: RegExp
  description: string
}

/** Windows のモジュール1つ分の引数ルール（`windows-guard.json` の `modules` の1件）。 */
export interface WindowsModuleRule {
  /** 文字列形式（フリーフォーム）を認めるか。 */
  freeForm: boolean
  /** 許可する引数（エイリアスを含む）。一覧外は拒否する。 */
  args: ReadonlySet<string>
  /** 明示的に拒否する引数と理由（違反の理由の表示用。判定は `args` で行う）。 */
  deniedArgs: ReadonlyMap<string, string>
  /** 許可引数の値の制約。 */
  argConstraints: ReadonlyMap<string, WindowsArgConstraint>
}

export interface WindowsGuardData {
  collections: Readonly<Record<string, string>>
  /** Windows で使えるモジュール（`controllerOnlyModules` と `modules` のキーの和）。 */
  moduleAllowlist: ReadonlySet<string>
  modules: Readonly<Record<string, WindowsModuleRule>>
  roleTargetOs: Readonly<Record<string, AnsibleTargetOs>>
}

function guardDataError(message: string): Error {
  return new Error(`windows-guard.json is malformed: ${message}`)
}

function parseStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw guardDataError(`${where} must be an array of strings`)
  }
  return value as string[]
}

function parseStringRecord(value: unknown, where: string): Record<string, string> {
  if (!isPlainObject(value) || !Object.values(value).every((v) => typeof v === 'string')) {
    throw guardDataError(`${where} must be an object of strings`)
  }
  return value as Record<string, string>
}

function parseWindowsModuleRule(moduleName: string, raw: unknown): WindowsModuleRule {
  const where = `modules["${moduleName}"]`
  if (!isPlainObject(raw)) throw guardDataError(`${where} must be an object`)
  const args = new Set(parseStringArray(raw.args, `${where}.args`))
  if (raw.freeForm !== undefined && typeof raw.freeForm !== 'boolean') {
    throw guardDataError(`${where}.freeForm must be a boolean`)
  }
  const deniedArgs = new Map(
    Object.entries(parseStringRecord(raw.deniedArgs ?? {}, `${where}.deniedArgs`)),
  )
  for (const arg of deniedArgs.keys()) {
    if (args.has(arg)) throw guardDataError(`${where}: "${arg}" is both allowed and denied`)
  }
  if (raw.argConstraints !== undefined && !isPlainObject(raw.argConstraints)) {
    throw guardDataError(`${where}.argConstraints must be an object`)
  }
  const argConstraints = new Map<string, WindowsArgConstraint>()
  for (const [arg, constraint] of Object.entries(raw.argConstraints ?? {})) {
    const cwhere = `${where}.argConstraints["${arg}"]`
    if (!args.has(arg)) throw guardDataError(`${cwhere} constrains an argument that is not allowed`)
    if (
      !isPlainObject(constraint) ||
      typeof constraint.pattern !== 'string' ||
      (constraint.flags !== undefined && typeof constraint.flags !== 'string') ||
      typeof constraint.description !== 'string'
    ) {
      throw guardDataError(`${cwhere} must have string pattern / description (and optional string flags)`)
    }
    let regex: RegExp
    try {
      regex = new RegExp(constraint.pattern, constraint.flags as string | undefined)
    } catch (error) {
      throw guardDataError(`${cwhere}.pattern is not a valid regular expression: ${toErrorMessage(error)}`)
    }
    argConstraints.set(arg, { regex, description: constraint.description })
  }
  return { freeForm: raw.freeForm === true, args, deniedArgs, argConstraints }
}

/**
 * `windows-guard.json` の中身を検査して、ガードが使う形に変換する。
 * 形が崩れていたら例外を投げる（モジュール読み込み時に失敗させる＝ fail-closed。
 * 崩れた JSON を部分的に読んで一部の検査だけが外れる状態を作らない）。
 */
export function parseWindowsGuardData(raw: unknown): WindowsGuardData {
  if (!isPlainObject(raw)) throw guardDataError('root must be an object')
  const collections = parseStringRecord(raw.collections, 'collections')
  const controllerOnlyModules = parseStringArray(raw.controllerOnlyModules, 'controllerOnlyModules')
  if (!isPlainObject(raw.modules)) throw guardDataError('modules must be an object')
  const modules: Record<string, WindowsModuleRule> = {}
  for (const [moduleName, rule] of Object.entries(raw.modules)) {
    modules[moduleName] = parseWindowsModuleRule(moduleName, rule)
  }
  if (!isPlainObject(raw.roleTargetOs)) throw guardDataError('roleTargetOs must be an object')
  const roleTargetOs: Record<string, AnsibleTargetOs> = {}
  for (const [role, os] of Object.entries(raw.roleTargetOs)) {
    if (os !== 'linux' && os !== 'windows') {
      throw guardDataError(`roleTargetOs["${role}"] must be "linux" or "windows"`)
    }
    roleTargetOs[role] = os
  }
  return {
    collections,
    moduleAllowlist: new Set([...controllerOnlyModules, ...Object.keys(modules)]),
    modules,
    roleTargetOs,
  }
}

const WINDOWS_GUARD: WindowsGuardData = parseWindowsGuardData(windowsGuardJson)

/** `windows-guard.json` を作った固定版のコレクション（`ansible.windows` / `community.windows`）。 */
export const WINDOWS_COLLECTION_VERSIONS: Readonly<Record<string, string>> =
  WINDOWS_GUARD.collections

/** `targetOs: 'windows'` のモジュール allowlist（FQCN のみ。`ecs` / `resident` 共通）。 */
export const WINDOWS_MODULE_ALLOWLIST: ReadonlySet<string> = WINDOWS_GUARD.moduleAllowlist

/** Windows のモジュールごとの引数ルール。 */
export const WINDOWS_MODULE_RULES: Readonly<Record<string, WindowsModuleRule>> =
  WINDOWS_GUARD.modules

/**
 * include_role できるロールと、その対象 OS。`ansible/roles/` のディレクトリ・
 * {@link INCLUDE_ROLE_ALLOWED_ROLES} と 1:1（構造テストで固定）。表に無いロールは拒否する。
 */
export const ROLE_TARGET_OS: Readonly<Record<string, AnsibleTargetOs>> =
  WINDOWS_GUARD.roleTargetOs

/**
 * Windows でモジュール引数を文字列（free-form）形式で書くことを許可するモジュール
 * （`windows-guard.json` の `freeForm: true`。win_command / win_shell）。
 * Linux の {@link FREE_FORM_ARGS_MODULE_KEYS} に対応する。
 */
const WINDOWS_FREE_FORM_ARGS_MODULE_KEYS: ReadonlySet<string> = new Set(
  Object.entries(WINDOWS_MODULE_RULES)
    .filter(([, rule]) => rule.freeForm)
    .map(([moduleName]) => moduleName),
)

/** targetOs に応じた「文字列形式を許可するモジュール」を返す。 */
function freeFormArgsModuleKeysFor(targetOs: AnsibleTargetOs): ReadonlySet<string> {
  return targetOs === 'windows' ? WINDOWS_FREE_FORM_ARGS_MODULE_KEYS : FREE_FORM_ARGS_MODULE_KEYS
}

/** mode / targetOs に応じた実効モジュール allowlist を返す。 */
function moduleAllowlistFor(
  mode: AnsibleTaskRouteMode,
  targetOs: AnsibleTargetOs,
): ReadonlySet<string> {
  // Windows は ecs / resident で差を設けない（resident 限定のモジュールは Windows には無い）。
  if (targetOs === 'windows') return WINDOWS_MODULE_ALLOWLIST
  if (mode !== 'resident') return MODULE_ALLOWLIST
  return new Set<string>([...MODULE_ALLOWLIST, ...RESIDENT_EXTRA_MODULE_ALLOWLIST])
}

/**
 * Windows のモジュールの引数を `windows-guard.json` のルールで検査する。
 *
 * 引数の形（マッピング・null・文字列形式）は呼び出し側（`validateAnsibleTasks`）が
 * Linux と共通の検査で先に判定している:
 * - `null`（引数なし）は可。文字列（フリーフォーム）は `freeForm: true` のモジュール
 *   （win_command / win_shell。{@link WINDOWS_FREE_FORM_ARGS_MODULE_KEYS}）だけ可。ほかの
 *   モジュールの文字列形式は Ansible が `k=v` を引数へ展開する（`win_copy: src=/etc/shadow dest=C:\x`）
 *   ので、引数の allowlist を迂回できる。拒否する。マッピング・null・文字列以外も拒否する。
 * - フリーフォームの文字列から Ansible が取り出す `k=v` は `creates` / `removes` / `chdir` /
 *   `executable` / `warn` / `stdin` / `stdin_add_newline` / `strip_empty_ends` に限られ
 *   （ansible-core の `parse_kv(check_raw=True)`）、いずれも対象ホスト側の引数である。
 * - `_` で始まるキー・Jinja を含むキーも呼び出し側が拒否済みで、`reportedArgKeys` に入る。
 *   ここでは重ねて報告しない（win_command / win_shell の `_raw_params` は両方の検査で許可）。
 *
 * ここで行うのは、マッピングの各キーの allowlist 照合と `argConstraints` の値の検査。
 * `argConstraints` の値は文字列であることを要求する（リスト等で正規表現の検査を迂回させない）。
 * Jinja だけの値（`url: "{{ installer_url }}"`）は接頭辞の検査を通らないので拒否される。
 *
 * コントローラだけで動く `ansible.builtin.*`（ルールを持たないもの）はここでは検査しない
 * （Linux と同じ既存の検査だけを受ける）。
 */
function validateWindowsModuleArgs(
  taskIndex: number,
  moduleName: string,
  moduleArgs: unknown,
  reportedArgKeys: ReadonlySet<string>,
  violations: AnsibleTaskViolation[],
): void {
  if (!Object.prototype.hasOwnProperty.call(WINDOWS_MODULE_RULES, moduleName)) return
  const rule = WINDOWS_MODULE_RULES[moduleName]
  // null / 許可された文字列形式は検査する引数を持たない（形の拒否は呼び出し側で済んでいる）。
  if (!isPlainObject(moduleArgs)) return
  for (const [argName, value] of Object.entries(moduleArgs)) {
    if (reportedArgKeys.has(argName)) continue
    if (!rule.args.has(argName)) {
      const deniedReason = rule.deniedArgs.get(argName)
      violations.push({
        taskIndex,
        key: argName,
        reason:
          deniedReason === undefined
            ? `argument is not allowed for ${moduleName}`
            : `argument is not allowed for ${moduleName}: ${deniedReason}`,
      })
      continue
    }
    const constraint = rule.argConstraints.get(argName)
    if (constraint && (typeof value !== 'string' || !constraint.regex.test(value))) {
      violations.push({
        taskIndex,
        key: argName,
        reason: `argument value is not allowed for ${moduleName}: ${constraint.description}`,
      })
    }
  }
}

/** 予約語・マジック変数名かどうかを判定する（`ansible_` プレフィックス or 完全一致）。 */
function isReservedVarName(name: string): boolean {
  return name.startsWith('_cloudfront_sync_') || name.startsWith('ansible_') || RESERVED_VAR_NAMES.has(name)
}

/** 値を再帰的に走査し、lookup/query参照が無いかを調べる。 */
function containsLookupPluginReference(value: unknown): boolean {
  if (typeof value === 'string') {
    return LOOKUP_PLUGIN_PATTERN.test(value)
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsLookupPluginReference(item))
  }
  if (isPlainObject(value)) {
    // **キーも見る。** モジュール引数のキーがテンプレート展開されるかはモジュール・版によって
    // 異なり得る（ansible-core 2.17.14 では copy / unarchive / uri のキーは展開されなかったが、
    // debug のキーに置いた lookup は実行された。いずれも実測）ので、展開される場合も想定して防ぐ。
    // 展開されたキーが解決できないと、*解決後の文字列* を含むエラー
    // （`Unsupported parameters for (…) module: <値>`）として実行ログと
    // `stepResults[].message` に出る。値だけを見ていたため
    //   ansible.builtin.debug: { msg: hi, "{{ lookup('file','/root/.ssh/id_ed25519') }}": 1 }
    // が素通りし、**agent ホスト上の任意ファイル読み取り**になっていた（実測）。
    return Object.entries(value).some(
      ([key, item]) =>
        containsLookupPluginReference(key) || containsLookupPluginReference(item),
    )
  }
  return false
}

/**
 * タスクが `secretVarNames` のいずれかを `{{ ... }}` 式の中で参照しているかを判定する。
 * Jinjaフィルタ付き参照（`{{ NAME | quote }}` 等）や複数変数混在の式でも検出する
 * （見落とし＝secret 平文が実行ログに残るリスクを無くす方向。誤検知は許容）。
 */
/** タスク内の文字列から変数名候補を切り出すパターン。 */
const IDENTIFIER_PATTERN = /[A-Za-z_][A-Za-z0-9_]*/g

/** 再帰の深さ上限。レシピ本体の YAML でこの深さに達することは無い。 */
const MAX_VALUE_WALK_DEPTH = 64

/**
 * 値そのものが Jinja 式として評価されるキー（波括弧を書かない場所）。
 *
 * 内訳は 2 系統ある。
 *
 * - **制御キー**: `when` / `until` / `loop` / `with_items`。`CONTROL_KEYS` に無いキーは
 *   モジュール候補として allowlist に照合され拒否されるので、タスク直下で書ける
 *   波括弧なしの式はこの 4 つで尽きる（`changed_when` / `failed_when` はモジュール候補に
 *   なるため、そもそもレシピからは書けない）
 * - **モジュール引数**: `MODULE_ALLOWLIST` のうち、素の式を取るパラメータを持つもの。
 *   `debug` / `assert` の `var`（変数名そのもの）と、`assert` の `that`（条件式のリスト）。
 *   他の許可モジュールの引数はすべて「テンプレート展開される文字列」であり、変数参照には
 *   `{{ }}` が要る
 *
 * **`that` を落とすと `assert` が抜け道になる。** 実際に一度落としていて、
 * `assert: { that: ["SECRET is match('^a')"] }` ＋ `ignore_errors: true` で秘匿値の
 * 1 文字オラクルが作れ、`that` からロール内部変数も `vars[...]` も参照できた（実測）。
 * モジュールを allowlist へ追加するときは、その引数に素の式を取るものが無いか必ず確認する。
 */
export const BARE_JINJA_KEYS: ReadonlySet<string> = new Set([
  'when',
  'until',
  'loop',
  'with_items',
  'var',
  'that',
])

/**
 * 上のうち、**リストの各要素も式**として扱うキー。
 *
 * `when` と `that` はリストで書け、その場合は要素ひとつひとつが条件式である。
 * 一方 `loop` / `with_items` のリストは**データ**であって式ではない。区別せずに
 * 要素まで式として走査したため、`loop: ["Bob's server"]` のような普通のリテラルが
 * 「閉じない文字列」と判定されてタスクごと拒否されていた（実測）。
 * 文字列で書かれた `loop: "{{ … }}"` は変わらず走査される。
 */
const BARE_JINJA_LIST_ELEMENT_KEYS: ReadonlySet<string> = new Set([
  'when',
  'until',
  'that',
])

/**
 * 素の式になるのは**位置**であって、名前ではない。
 *
 * `when` / `until` / `loop` / `with_items` はタスク直下でだけ制御キーとして解釈され、
 * `var` / `that` は `debug` / `assert` のモジュール引数としてだけ式になる。
 * 名前だけで判定していたため、ネストしたどこかに同名のキーがあるだけで
 * その値が式として走査され、`set_fact: { var: "Bob's server" }` のような
 * ごく普通の記述が「閉じない文字列」として拒否された（実測）。
 */
const TASK_LEVEL_BARE_KEYS: ReadonlySet<string> = new Set([
  'when',
  'until',
  'loop',
  'with_items',
])

const MODULE_BARE_ARG_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  debug: new Set(['var']),
  assert: new Set(['that']),
}

/** モジュールキーが素の式を取る引数を持つなら、その引数名の集合を返す。 */
function bareArgKeysForModule(key: string): ReadonlySet<string> | undefined {
  const short = key.startsWith('ansible.builtin.')
    ? key.slice('ansible.builtin.'.length)
    : key
  return MODULE_BARE_ARG_KEYS[short]
}

/**
 * タスクの入れ子が走査可能な深さに収まっているか。
 *
 * **深さ制限は fail-closed にしなければならない。** 走査側で「深すぎたら打ち切って戻る」
 * にしていたところ、深くネストした値が**すべての検査をすり抜けた**（実測）:
 *
 *   set_fact: { leak: [[[ … 70 段 … "{{ ANSIBLE_SECRET }}" … ]]] }
 *   debug:    { var: leak }        ← no_log が付かず、秘匿値が実行ログへ平文で出る
 *
 * 同じ深さで内部変数の参照禁止も `vars` / `hostvars` の禁止も外れる。Ansible は
 * ネストした構造も再帰的にテンプレート展開するので、値はきちんと解決される。
 *
 * 循環参照もここで止まる。YAML のアンカーは自分自身を参照でき（`- &a { self: *a }`）、
 * その構造を再帰関数へ渡すと `RangeError: Maximum call stack size exceeded` が
 * **validateAnsibleTasks の外まで飛ぶ**——保存 API は 400 ではなく 500 になり、
 * デプロイ前監査スクリプトは結果を出さずに落ちる（実測）。深さで打ち切れば、
 * どちらも「検証できないタスク」として拒否できる。
 *
 * レシピ本体の YAML がこの深さに達することは無い。
 */
function exceedsWalkableDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_VALUE_WALK_DEPTH) return true
  if (Array.isArray(value)) {
    return value.some((item) => exceedsWalkableDepth(item, depth + 1))
  }
  if (isPlainObject(value)) {
    return Object.values(value).some((item) => exceedsWalkableDepth(item, depth + 1))
  }
  return false
}

/**
 * Jinja の raw ブロックの開始（`{% raw %}` / `{%- raw` / `{%+ raw`。`{%` と `raw` の間の空白は任意）。
 *
 * raw の中身は式として評価されないが、{@link scanJinjaRegions} は raw を解釈しない。
 * そのため raw 内の `{{ '` を式と文字列リテラルの開始と誤認し、後続の本物の式が
 * リテラルの中に隠れる:
 *
 *   msg: >-
 *     {% raw %}{{ '{% endraw %}{% set x = SECRET ~ 'a\'b' %}{{ x }}
 *
 * ansible-core 2.17 でこれは `{{ 'p@ssa'b` を出力する（SECRET の値が出る）。
 * レシピで raw を使う正当な用途はほぼ無いので、解釈を合わせるのではなく拒否する（fail-closed）。
 * Jinja の構文どおり小文字の `raw` だけを対象にし、`raw_value` のような識別子は除く。
 *
 * 断片から組み立てた値の再テンプレートによる回避は、静的検査の既知の限界として扱う
 * （{@link ANSIBLE_JINJA2_OVERRIDE_HEADER} 参照）。
 */
const JINJA_RAW_BLOCK_START_PATTERN = /\{%[-+]?\s*raw(?![A-Za-z0-9_])/

/**
 * Ansible のテンプレート区切り上書きヘッダ。
 *
 * ansible-core 2.17 の `ansible/template/__init__.py` の `_create_overlay` は、文字列が
 * `#jinja2:` で**始まる**とき、その 1 行を `key:value` の並びとして Jinja 環境へ上書きする
 * （`variable_start_string:'[['` 等）。上書き後はガードが知らない区切り（`[[ SECRET ]]`）で
 * 式を書けるので、秘匿値の `no_log`・内部変数の参照禁止・動的参照の禁止がまとめて外れる。
 *
 * 判定は「先頭」ではなく「どこにあっても」とする。Ansible は set_fact などで保存した値を
 * 参照時に再テンプレートするので、式の文字列リテラルとして組み立てたヘッダ
 * （`"{{ \"#jinja2:...\n[[ SECRET ]]\" }}"`）が、参照時には先頭のヘッダとして解釈される
 * （ansible-core 2.17 で SECRET の値が出力されることを確認）。
 *
 * **静的検査の既知の限界**: 区切り記号や `#jinja2:` ヘッダを set_fact 等で断片から組み立てると
 * （`"{{ '{' ~ '{ SECRET }' ~ '}' }}"`。空コメントで分割したヘッダ `#{##}jinja2:` も、
 * set_fact でコメントが除去されると `#jinja2:` になり、参照時にヘッダとして解釈される）、
 * 参照時の再テンプレートで評価され、no_log の自動付与・
 * 内部変数の参照禁止はすり抜けられる（ansible-core 2.17.14 で実測）。この拒否は字面に現れる
 * 形だけを塞ぐ。no_log の自動付与は作成者の不注意への対策であり、悪意ある作成者は対象ホスト
 * 経由でも秘匿値を出せる。一方、コントローラのファイル持ち出し経路（copy / unarchive / uri の
 * `src`・uri の form-multipart・`_raw_params` / `_variable_params`）はこの限界の対象外で、
 * モジュール引数の構造（キーと値の形）を静的に検査して塞いでいる。
 */
const ANSIBLE_JINJA2_OVERRIDE_HEADER = '#jinja2:'

/**
 * Jinja の式領域を、**文字列リテラルを理解して**切り出す。
 *
 * **正規表現では切り出せない。** `/\{\{[\s\S]*?\}\}/` はリテラルの中身を見ないので、
 * 閉じ記号が文字列の中にあると**そこで領域が終わったことにしてしまう**（実測）:
 *
 *   msg: "{{ '}}' ~ ANSIBLE_SECRET }}"
 *     → 走査される領域は `{{ '}}` だけ。名前が視界に入らないので `no_log` が付かない。
 *       Jinja は式全体を評価するので、実機では `}}p@ss` が出る（jinja2 で確認）。
 *   msg: "{% set a = '%}' ~ ANSIBLE_SECRET %}{{ a }}"
 *     → `{% %}` 形式でも同じ。
 *
 * この 1 つの穴で、秘匿値の `no_log`・ロール内部変数の参照禁止・`vars`/`hostvars` の禁止が
 * **まとめて**外れる。
 *
 * 返す `code` は**文字列リテラルを空白へ潰した**式である。リテラルの中身は変数参照では
 * ないので（`dest: "{{ base ~ '/vars/main.yml' }}"` の `vars` はパスの一部）、
 * 潰した状態で判定するのが正しい。潰す処理も自前で行う——`/'[^']*'/` は
 * Jinja のバックスラッシュエスケープ（`'a\''`）を理解せず、**探している識別子ごと
 * 消してしまう**ことがある（これも実測）。
 *
 * コメント `{# ... #}` は Jinja と同じく最初の `#}` まで読み飛ばし、式として扱わない。
 *
 * 閉じ記号が見つからないまま終端した場合は `unterminated` を立てる（閉じないコメントも同じ）。
 * 呼び出し側はこれを違反として拒否する（検証できない式を通さない）。
 */
function scanJinjaRegions(text: string): { code: string[]; unterminated: boolean } {
  const code: string[] = []
  let unterminated = false
  let cursor = 0
  while (cursor < text.length) {
    const exprAt = text.indexOf('{{', cursor)
    const stmtAt = text.indexOf('{%', cursor)
    const commentAt = text.indexOf('{#', cursor)
    if (exprAt === -1 && stmtAt === -1 && commentAt === -1) break
    // コメントが式・文より先に始まるなら、Jinja と同じく最初の `#}` まで読み飛ばす。
    // コメントの中身は評価されないので式として扱わない。逆に読み飛ばさないと、
    // コメント内の `{{ '` を式と文字列リテラルの開始と誤認し、後続の本物の式
    // （`{# {{ ' #}{% set x = SECRET ~ 'a\'b' %}{{ x }}` の `SECRET`）がリテラルの中に隠れる
    // （ansible-core 2.17 で SECRET の値が出力されることを確認。`{{ }}` の中では Ansible が
    // バックスラッシュを二重化するので、`{% %}` の中で `\'` を使う形が実際に通る）。
    if (
      commentAt !== -1 &&
      (exprAt === -1 || commentAt < exprAt) &&
      (stmtAt === -1 || commentAt < stmtAt)
    ) {
      const commentEnd = text.indexOf('#}', commentAt + 2)
      if (commentEnd === -1) {
        // Jinja では "Missing end of comment tag" の構文エラーになる。検証できない入力として拒否する。
        unterminated = true
        break
      }
      cursor = commentEnd + 2
      continue
    }
    const useExpr = exprAt !== -1 && (stmtAt === -1 || exprAt < stmtAt)
    const closeToken = useExpr ? '}}' : '%}'
    let index = (useExpr ? exprAt : stmtAt) + 2
    let out = ''
    let closed = false
    while (index < text.length) {
      const char = text[index]
      if (char === "'" || char === '"') {
        index = skipStringLiteral(text, index)
        out += ' '
        continue
      }
      if (text.startsWith(closeToken, index)) {
        index += 2
        closed = true
        break
      }
      out += char
      index += 1
    }
    if (!closed) {
      unterminated = true
      break
    }
    code.push(out)
    cursor = index
  }
  return { code, unterminated }
}

/**
 * `text[start]` の引用符から始まる文字列リテラルを読み飛ばし、次の位置を返す。
 * バックスラッシュは次の 1 文字をエスケープする（Jinja の規則）。
 * 閉じないまま終端したときは文字列長を返す（呼び出し側が unterminated として扱う）。
 */
function skipStringLiteral(text: string, start: number): number {
  const quote = text[start]
  let index = start + 1
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2
      continue
    }
    if (text[index] === quote) return index + 1
    index += 1
  }
  return text.length
}

/** 素の式（波括弧なし）の文字列リテラルを空白へ潰す。 */
function blankStringLiterals(text: string): { code: string; unterminated: boolean } {
  let out = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"') {
      const next = skipStringLiteral(text, index)
      if (next > text.length) return { code: out, unterminated: true }
      if (next === text.length && text[text.length - 1] !== char) {
        return { code: out, unterminated: true }
      }
      index = next
      out += ' '
      continue
    }
    out += char
    index += 1
  }
  return { code: out, unterminated: false }
}

/**
 * Jinja が式として評価する断片を集める。
 *
 * 対象は `{{ ... }}` / `{% ... %}` の断片と、値そのものが式になるキー
 * （{@link BARE_JINJA_KEYS}）の文字列全体。いずれも文字列リテラルは潰してある。
 *
 * **文字列を丸ごと走査してはいけない。** 一度「未知のモジュール引数が素の式でも
 * 取りこぼさないように」と、文章が入るキー以外の文字列値を全部対象にしたが、
 * これは実測で 2 種類の実害を出した:
 *
 *   - `command: /opt/app/migrate.sh --result /tmp/out.json` が、汚染された `register: result`
 *     と同じ語を含むというだけで `no_log` を貰う。`no_log` はモジュールの出力も失敗理由も
 *     消すので、無関係なタスクの障害が追えなくなる
 *   - `copy` の `content` に書いた説明文が、たまたまロール内部変数の名前を含むだけで
 *     「内部変数を参照した」として拒否される
 *
 * 名前が値へ到達する経路は Jinja だけなので、評価される場所に限るのが正しい。
 * 列挙漏れは {@link BARE_JINJA_KEYS} 側で防ぐ——モジュール allowlist は閉じており、
 * 素の式を取る引数を持つのは `debug`/`assert` の `var` と `assert` の `that` だけである。
 * allowlist にモジュールを足すと構造テストが赤くなるので、そこで見直しを強制する。
 */
function collectJinjaExpressions(
  task: Record<string, unknown>,
): {
  expressions: string[]
  malformed: boolean
  rawBlock: boolean
  delimiterOverride: boolean
} {
  const expressions: string[] = []
  let malformed = false
  let rawBlock = false
  let delimiterOverride = false
  const addString = (text: string, bare: boolean): void => {
    if (JINJA_RAW_BLOCK_START_PATTERN.test(text)) rawBlock = true
    if (text.includes(ANSIBLE_JINJA2_OVERRIDE_HEADER)) delimiterOverride = true
    if (bare) {
      const blanked = blankStringLiterals(text)
      if (blanked.unterminated) malformed = true
      expressions.push(blanked.code)
    }
    const scanned = scanJinjaRegions(text)
    if (scanned.unterminated) malformed = true
    expressions.push(...scanned.code)
  }
  // `bareKeys` は「この位置で素の式になるキー名」。タスク直下では制御キー、
  // モジュール引数の中では `debug`/`assert` の `var`/`that` だけが該当し、
  // それ以外の階層では何も該当しない（名前だけで判定すると、ネストした同名キーの
  // 値まで式として走査してしまう）。
  const visit = (
    value: unknown,
    key: string | undefined,
    bareKeys: ReadonlySet<string> | undefined,
    depth: number,
  ): void => {
    if (depth > MAX_VALUE_WALK_DEPTH) return
    if (typeof value === 'string') {
      addString(value, key !== undefined && bareKeys !== undefined && bareKeys.has(key))
      return
    }
    if (Array.isArray(value)) {
      // 要素まで式として扱うのは `when` / `until` / `that` だけ。`loop` の要素は
      // ただのデータで、アポストロフィを含む文字列が普通に入る。
      const keepBare =
        key !== undefined &&
        bareKeys !== undefined &&
        bareKeys.has(key) &&
        BARE_JINJA_LIST_ELEMENT_KEYS.has(key)
      for (const item of value) {
        visit(item, keepBare ? key : undefined, keepBare ? bareKeys : undefined, depth + 1)
      }
      return
    }
    if (isPlainObject(value)) {
      // 子が素の式になるかは、**このマッピング自身の位置**で決まる。タスク直下
      // （key === undefined）なら制御キー、`debug` / `assert` のモジュール引数マッピング
      // ならその引数名、それ以外の階層では何も該当しない。
      const childBareKeys =
        key === undefined ? TASK_LEVEL_BARE_KEYS : bareArgKeysForModule(key)
      for (const [childKey, item] of Object.entries(value)) {
        // **キーも走査する。** モジュール引数のキーがテンプレート展開されるかはモジュール・版に
        // よって異なり得る（2.17.14 では copy / unarchive / uri のキーは展開されず、debug のキーの
        // lookup は実行された。いずれも実測）ので、展開される場合も想定して防ぐ。展開されて
        // 解決できないキーは *解決後の文字列* を含むエラーとして実行ログに出る。
        // 値だけを見ていたため、式をキー側へ移すだけで 3 つの防御が揃って外れた（実測）:
        //   ansible.builtin.file: { path: /tmp/x, "{{ ANSIBLE_SECRET }}": 1 }   → no_log なし
        //   "{{ hostvars[inventory_hostname] }}": 1                             → 動的参照の禁止をすり抜け
        //   "{{ github_runner_regtoken_resp.json.token }}": 1                   → 内部変数の参照禁止をすり抜け
        // 旧実装（`JSON.stringify(task)` の字句解析）はキーを含んでいたので、
        // 走査を構造化したときに落ちた回帰である。
        //
        // キーは「素の式」にはなり得ない（`{{ }}` を書かなければただの名前）ので、
        // bare 扱いはしない。
        addString(childKey, false)
        visit(item, childKey, childBareKeys, depth + 1)
      }
    }
  }
  visit(task, undefined, undefined, 0)
  return { expressions, malformed, rawBlock, delimiterOverride }
}

/**
 * Jinja 式の中に「変数として」現れる識別子を集める。
 *
 * **散文まで拾ってはいけない。** タスク全体を字句解析していたときは、値へ到達し得ない
 * ただの文章が違反や `no_log` を引き起こした（実測）:
 *
 *   - `- name: Print the hostvars summary`              → 動的参照として拒否
 *   - `- name: Document how k3s_ephemeral_device is …`  → 内部変数の参照として拒否
 *   - `register: config` が汚染されたあとの
 *     `- name: Restart the service to pick up the new config` → 無関係なタスクに `no_log`
 *
 * 最後のものが特に悪い。`no_log` が付いたタスクはモジュールの出力も失敗理由も
 * 実行ログと `stepResults[].message` から消えるので、**サーバーセットアップの failure を
 * 追う手段そのものが失われる**。`register` 名は `config` / `result` のような普通の英単語に
 * なりがちで、汚染が文章へ雪だるま式に広がる。
 *
 * 名前が値へ到達する経路は Jinja だけなので、Jinja が式として評価する断片
 * （{@link collectJinjaExpressions}）に限って字句解析すれば、取りこぼさずに散文を外せる。
 * §6.3.1 が挙げた 3 つの穴（`{% %}` のステートメント・`debug` の `var`・素の `when` 式）は
 * どれも {@link BARE_JINJA_KEYS} と `{% %}` の取り込みで覆われている。
 */
function collectJinjaReferencedNames(
  task: Record<string, unknown>,
): ReadonlySet<string> {
  const names = new Set<string>()
  for (const expression of collectJinjaExpressions(task).expressions) {
    for (const identifier of expression.match(IDENTIFIER_PATTERN) ?? []) {
      names.add(identifier)
    }
  }
  return names
}

/**
 * タスクが秘匿変数を参照しているか。
 *
 * 走査は {@link collectJinjaReferencedNames} と**同じ方式**で行う。
 * かつてここは `{{ ... }}` の中だけを見る正規表現だった。内部変数の参照禁止側で
 * 「`{{ }}` の中だけでは足りない」と分かって直したのに、no_log 判定であるこちらを
 * 直さなかったため、次の 3 つが no_log なしで通っていた（実測）:
 *
 *   - `debug: { var: DB_PASSWORD }`          … `var` は変数名そのものを取る
 *   - `when: DB_PASSWORD is match('^x')`     … `when` は素の Jinja 式
 *   - `msg: "{% set x = DB_PASSWORD %}..."`  … Jinja ステートメント
 *
 * どれも接続パスワードやテナントの `ANSIBLE#` 秘匿変数を実行ログ・`stepResults[].message`
 * へ平文で出す（3 番目は値そのもの、2 番目は正規表現による 1 文字ずつの読み出し）。
 * 同じ穴を 2 箇所に持たないよう、判定は 1 つの関数に寄せる。
 */
function referencesSecretVar(
  task: Record<string, unknown>,
  secretVarNames: ReadonlySet<string>,
): boolean {
  if (secretVarNames.size === 0) return false
  for (const name of collectJinjaReferencedNames(task)) {
    if (secretVarNames.has(name)) return true
  }
  return false
}

/**
 * タスクのモジュールキー（制御キー除く）を抽出する。
 * `FORBIDDEN_TASK_KEYS` に該当するキーはモジュール候補から除外する（既に別途違反として記録されるため）。
 */
function getModuleCandidateKeys(task: Record<string, unknown>): string[] {
  return Object.keys(task).filter(
    (key) => !CONTROL_KEYS.has(key) && !FORBIDDEN_TASK_KEYS.has(key),
  )
}

/**
 * `include_role` タスクのモジュール引数を検証する。
 * - 引数はマッピングであること。
 * - `name` が {@link INCLUDE_ROLE_ALLOWED_ROLES} のいずれかであること。
 * - `name` のロールの対象 OS（{@link ROLE_TARGET_OS}）が `targetOs` と一致すること。
 * - すべてのキーが {@link INCLUDE_ROLE_ALLOWED_PARAM_KEYS} に含まれること（`vars` はここに
 *   含まれない — {@link validateIncludeRoleTaskVars} 参照）。
 * - `tasks_from` はパラメータキーの allowlist（`name` のみ）で拒否される。
 */
function validateIncludeRole(
  taskIndex: number,
  moduleKey: string,
  moduleArgs: unknown,
  targetOs: AnsibleTargetOs,
  violations: AnsibleTaskViolation[],
): void {
  if (!isPlainObject(moduleArgs)) {
    violations.push({
      taskIndex,
      key: moduleKey,
      reason: 'include_role args must be a mapping',
    })
    return
  }

  const roleName = moduleArgs.name
  if (typeof roleName !== 'string' || !INCLUDE_ROLE_ALLOWED_ROLES.has(roleName)) {
    violations.push({
      taskIndex,
      key: 'name',
      reason: 'include_role name is not one of the allowed bundled roles',
    })
  } else if (
    // 対応表に無いロール（hasOwnProperty が偽）も、OS が一致しないロールも拒否する
    // （fail-closed）。接頭辞（`win_`）では判定せず、表で明示する。
    !Object.prototype.hasOwnProperty.call(ROLE_TARGET_OS, roleName) ||
    ROLE_TARGET_OS[roleName] !== targetOs
  ) {
    violations.push({
      taskIndex,
      key: 'name',
      reason: `include_role role '${roleName}' does not support target OS '${targetOs}'`,
    })
  }

  for (const paramKey of Object.keys(moduleArgs)) {
    if (!INCLUDE_ROLE_ALLOWED_PARAM_KEYS.has(paramKey)) {
      violations.push({
        taskIndex,
        key: paramKey,
        reason: 'include_role param key is not allowed',
      })
    }
  }

  // `tasks_from` の文字種検証はここには無い。かつては「パス区切りと `..` を含まなければ
  // 許可」だったが、それではロール内部のタスクファイルを直接呼べてしまい、`main.yml` の
  // 入力検証を迂回できた（理由は INCLUDE_ROLE_ALLOWED_PARAM_KEYS のコメント参照）。
  // 現在は `name` 以外のパラメータキーを上のループが一律で拒否するため、`tasks_from` は
  // そこで違反として記録される。文字種チェックを残しても二重報告になるだけで、
  // 「文字種さえ妥当なら通してよい」という誤った印象を与える。
}

/**
 * `include_role` タスクにロール変数を渡す唯一の正しい形は task レベルの `vars:`
 * （`include_role:` と同じインデントの兄弟キー）である —
 * `ansible.builtin.include_role` モジュールに `vars` というパラメータは存在せず、
 * モジュール引数内にネストすると実機の `ansible-playbook` が
 * `[ERROR]: Invalid options for ansible.builtin.include_role: vars` で拒否する
 * （検証済み。{@link INCLUDE_ROLE_ALLOWED_PARAM_KEYS} のコメント参照）。
 *
 * `validateAnsibleTasks` は include_role タスクに限り、task レベルの `vars` を
 * {@link FORBIDDEN_TASK_KEYS} の対象から除外して通過させる。この関数はその中身を、
 * 従来 `include_role.vars` に適用していたのと同じ予約語・マジック変数名チェック
 * （{@link isReservedVarName}）で検査する。中身を検査しないと
 * `vars: { ansible_connection: local }` 等の magic 変数注入で、固定 `become: true` の
 * play を agent ホスト自身へリダイレクトできてしまう（本ガードが塞ぐべき委譲/接続
 * すり替え攻撃の再発）。`vars` 値内の `lookup(...)` 参照は呼び出し側
 * （{@link validateAnsibleTasks} のタスク全体再帰 {@link containsLookupPluginReference}）
 * で別途拒否される。
 */
function validateIncludeRoleTaskVars(
  taskIndex: number,
  roleName: string | undefined,
  taskLevelVars: unknown,
  violations: AnsibleTaskViolation[],
): void {
  // `undefined`（vars を書いていない）だけが「vars 無し」。スカラーや配列を
  // 素通りさせると、ガードは ok を返したのに実機の ansible-playbook が
  // 「vars must be specified as a dictionary」で落ちる——保存時に弾く意味が消える。
  if (taskLevelVars === undefined || taskLevelVars === null) return
  if (!isPlainObject(taskLevelVars)) {
    violations.push({
      taskIndex,
      key: 'vars',
      reason: 'include_role task vars must be a mapping',
    })
    return
  }
  // roleName が未確定（role 名自体が不正）なら、validateIncludeRole 側で既に violation を
  // 積んでいる。allowlist 検査へ進むと同じタスクを二重に報告するので、予約語チェックだけ行う。
  //
  // roleName が有効なのに allowlist にエントリが無い場合は話が別で、「公開変数ゼロ」として
  // 全拒否する（fail-closed）。ロールを INCLUDE_ROLE_ALLOWED_ROLES に足して allowlist への
  // 追加を忘れると、fail-open ではそのロールだけ防御が外れたまま素通りする。
  const allowedVars =
    roleName === undefined
      ? undefined
      : (INCLUDE_ROLE_ALLOWED_VARS[roleName] ?? new Set<string>())
  for (const varName of Object.keys(taskLevelVars)) {
    if (isReservedVarName(varName)) {
      violations.push({
        taskIndex,
        key: varName,
        reason: 'reserved or magic variable name in include_role vars',
      })
      continue
    }
    // エントリが無い許可済みロールは「公開変数ゼロ」として全拒否する（fail-closed）。
    // ロールを INCLUDE_ROLE_ALLOWED_ROLES に足して allowlist への追加を忘れたとき、
    // fail-open だとそのロールだけ防御が外れたまま素通りし、テストが無ければ誰も
    // 気づけない。構造テストでも 1:1 を検証しているが、実装側でも倒れる向きを揃える。
    if (allowedVars === undefined) continue
    if (!allowedVars.has(varName)) {
      violations.push({
        taskIndex,
        key: varName,
        reason: `variable is not a public parameter of role '${roleName}'`,
      })
    }
  }
}

/** `shared_file` ロールで配布元を指定する変数名。 */
export const SHARED_FILE_SRC_VAR = 'shared_file_src'

/** `shared_file` ロールの名前。 */
const SHARED_FILE_ROLE = 'shared_file'

/**
 * `shared_file_src` に指定できる共有ファイルの相対パス。
 *
 * - Jinja テンプレート（`{{ }}` / `{% %}` / `{# #}`）を含まないこと。コメント `{# #}` も
 *   実行時に除去されて値が変わる（`.{# x #}./` は `../` になり `..` 検査をすり抜ける）
 * - 相対パスであること（先頭 `/` を許さない）
 * - `..` セグメントを含まないこと
 *
 * テンプレートを拒む理由は権限ではなく**決定可能性**である。エージェントは playbook を
 * 走らせる前に body を静的に走査し、取り寄せる共有ファイルを決めてステージングする。
 * 値が実行時にしか定まらないと、何を取り寄せればよいか分からない。
 *
 * `..` と絶対パスを拒むのは、ロールが `src` をステージングディレクトリからの相対パスとして
 * 組み立てるためである。ここを抜けると、エージェント上の任意ファイル（自身のトークンや
 * SSH 秘密鍵）を対象サーバーへ配布できてしまう。`ansible.builtin.copy` の `src` を
 * 本体タスクで禁止しているのと同じ理由の防御であり、この検証がその代替になっている。
 */
export function isValidSharedFileSrc(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length === 0) return false
  if (containsJinjaDelimiter(trimmed)) return false
  if (trimmed.startsWith('/')) return false
  // 先頭・中間・末尾のいずれの `..` セグメントも拒否する（`..foo` のような
  // 正当な名前は通す必要があるため、セグメント単位で厳密に比較する）。
  if (trimmed.split('/').some((segment) => segment === '..')) return false
  return true
}

/**
 * `shared_file` ロール呼び出し固有の検証。
 *
 * このロールだけは、エージェントが実行前にファイルを取り寄せる必要があるため、
 * `shared_file_src` が静的に決定できる安全な相対パスであることを保証する。
 */
function validateSharedFileRoleVars(
  taskIndex: number,
  roleName: unknown,
  taskLevelVars: unknown,
  violations: AnsibleTaskViolation[],
): void {
  if (roleName !== SHARED_FILE_ROLE) return

  const src = isPlainObject(taskLevelVars)
    ? taskLevelVars[SHARED_FILE_SRC_VAR]
    : undefined
  if (!isValidSharedFileSrc(src)) {
    violations.push({
      taskIndex,
      key: SHARED_FILE_SRC_VAR,
      reason:
        'shared_file_src must be a literal relative path without ".." (no Jinja templating)',
    })
  }
}

/**
 * サーバーセットアップレシピ本体（Ansible タスク列 YAML）を検証する。
 *
 * @param body テナントadminが入力したタスク YAML（トップレベルはタスクの配列）
 * @param opts.mode 実行経路（`ecs`=厳格 / `resident`=寛容）
 * @param opts.targetOs 対象 OS（`linux` / `windows`）。それ以外の値は全体を拒否する
 * @param opts.secretVarNames secretとして扱う変数名（no_log 付与判定用。api保存時は空でよい）
 */
export function validateAnsibleTasks(
  body: string,
  opts: ValidateAnsibleTasksOptions,
): AnsibleTaskValidationResult {
  const mode = opts.mode
  const targetOs = opts.targetOs
  // 型では必須だが、JS からの呼び出しや型を外した値で未指定・不正値が来ることはある。
  // 既定値（linux）へ倒すと渡し忘れが黙って通るので、全体を拒否する。
  if (targetOs !== 'linux' && targetOs !== 'windows') {
    return {
      ok: false,
      violations: [
        { taskIndex: -1, key: 'targetOs', reason: 'targetOs must be "linux" or "windows"' },
      ],
    }
  }
  const secretVarNames = opts.secretVarNames ?? new Set<string>()
  const allowlist = moduleAllowlistFor(mode, targetOs)

  let parsed: unknown
  try {
    parsed = load(body, { schema: DEFAULT_SCHEMA })
  } catch (error) {
    return {
      ok: false,
      violations: [
        {
          taskIndex: -1,
          key: 'root',
          reason: `YAML parse failed: ${toErrorMessage(error)}`,
        },
      ],
    }
  }

  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      violations: [
        {
          taskIndex: -1,
          key: 'root',
          reason: 'top-level must be a list of tasks, not a play',
        },
      ],
    }
  }

  if (parsed.length === 0) {
    return {
      ok: false,
      violations: [
        { taskIndex: -1, key: 'root', reason: 'tasks list must not be empty' },
      ],
    }
  }

  // play形式混入チェック（配列の要素が hosts/roles/vars_files を持つ場合は全体を拒否）。
  const hasPlayFormatElement = parsed.some(
    (item) =>
      isPlainObject(item) &&
      PLAY_FORMAT_KEYS.some((key) => Object.prototype.hasOwnProperty.call(item, key)),
  )
  if (hasPlayFormatElement) {
    return {
      ok: false,
      violations: [
        {
          taskIndex: -1,
          key: 'root',
          reason: 'top-level must be a list of tasks, not a play',
        },
      ],
    }
  }

  const violations: AnsibleTaskViolation[] = []

  parsed.forEach((rawTask, taskIndex) => {
    if (!isPlainObject(rawTask)) {
      violations.push({
        taskIndex,
        key: 'root',
        reason: 'each task must be a mapping',
      })
      return
    }
    const task = rawTask

    // 走査可能な深さに収まっていない（または循環している）タスクは、以降の検査が
    // すべて信用できないので先に落とす。打ち切って続けると、深くネストした値が
    // 秘匿値の no_log もロール内部変数の参照禁止も vars の禁止もすり抜ける
    // （{@link exceedsWalkableDepth} のコメント参照）。
    if (exceedsWalkableDepth(task)) {
      violations.push({
        taskIndex,
        key: 'root',
        reason: 'task is nested too deeply (or self-referential) to validate',
      })
      return
    }

    // include_role タスクか否かを先に判定する。task レベルの `vars` は
    // FORBIDDEN_TASK_KEYS の対象だが、include_role タスクに限り、ロール変数を渡す
    // 唯一の正しい形（validateIncludeRoleTaskVars 参照）として例外的に許可する。
    const isIncludeRoleTask = Object.keys(task).some((key) =>
      INCLUDE_ROLE_MODULE_KEYS.has(normalizeModuleKey(key, mode)),
    )

    // 1. 危険なタスクキーの拒否（両モード）
    for (const key of Object.keys(task)) {
      if (key === 'vars' && isIncludeRoleTask) continue
      if (FORBIDDEN_TASK_KEYS.has(key)) {
        violations.push({ taskIndex, key, reason: 'forbidden task key' })
      }
    }

    // 2. モジュールキーの照合
    const moduleCandidateKeys = getModuleCandidateKeys(task)
    if (moduleCandidateKeys.length === 0) {
      violations.push({
        taskIndex,
        key: 'root',
        reason: 'no recognized module key',
      })
    } else {
      for (const key of moduleCandidateKeys) {
        const normalized = normalizeModuleKey(key, mode)

        // include_role は専用バリデータで検査する（allowlist ロール限定 + param キー allowlist）。
        // ロール変数（task レベルの vars）は validateIncludeRoleTaskVars で別途検査する。
        if (INCLUDE_ROLE_MODULE_KEYS.has(normalized)) {
          validateIncludeRole(taskIndex, key, task[key], targetOs, violations)
          // ロール名は vars の allowlist を引くために必要。allowlist に無いロール名は
          // validateIncludeRole が既に拒否しているので、ここでは undefined を渡して
          // vars 側の重複報告を避ける。
          const includeRoleName = isPlainObject(task[key])
            ? (task[key] as Record<string, unknown>).name
            : undefined
          validateIncludeRoleTaskVars(
            taskIndex,
            typeof includeRoleName === 'string' && INCLUDE_ROLE_ALLOWED_ROLES.has(includeRoleName)
              ? includeRoleName
              : undefined,
            task.vars,
            violations,
          )
          validateSharedFileRoleVars(
            taskIndex,
            isPlainObject(task[key])
              ? (task[key] as Record<string, unknown>).name
              : undefined,
            task.vars,
            violations,
          )
          continue
        }

        if (!allowlist.has(normalized)) {
          violations.push({ taskIndex, key, reason: 'module not in allowlist' })
          continue
        }

        const moduleArgs = task[key]
        // 文字列形式を許可するモジュールは OS ごとに異なる
        // （Linux: command / shell、Windows: win_command / win_shell）。
        const freeFormModuleKeys = freeFormArgsModuleKeysFor(targetOs)

        // モジュール引数の形の検査。以降の src 検査と、no_log 判定（`debug.var` /
        // `assert.that` を素の式として走査する）、Windows の引数 allowlist は
        // すべて引数がマッピングであることを前提にしている。Ansible は文字列の引数を
        // parse_kv で k=v に展開して実行するため、文字列のまま通すとこれらの検査を
        // 丸ごとすり抜ける（{@link FREE_FORM_ARGS_MODULE_KEYS} 参照）。
        // - null（`ansible.builtin.debug:` のように引数なし）は検査対象の値を持たないので許可。
        // - set_fact は 4. で文字列形式を含む非マッピングを専用の理由で拒否するので、
        //   重複報告にならないようここでは扱わない。
        // - リスト・数値・真偽値は Ansible 側でも "unexpected parameter type in action" で
        //   パースエラーになるが、ガードの検査対象外の形を通さないためここで拒否する。
        if (
          moduleArgs !== null &&
          !isPlainObject(moduleArgs) &&
          !SET_FACT_MODULE_KEYS.has(normalized) &&
          !(typeof moduleArgs === 'string' && freeFormModuleKeys.has(normalized))
        ) {
          violations.push({
            taskIndex,
            key,
            reason:
              targetOs === 'windows'
                ? 'module args must be a mapping (the free-form string form is only allowed for win_command / win_shell)'
                : 'module args must be a mapping (the free-form string form is only allowed for command/shell)',
          })
          continue
        }

        // モジュール引数のキーに Jinja を書くことを拒否する（多層防御）。
        // キーがテンプレート展開されるかはモジュール・版によって異なり得る（ansible-core 2.17.14
        // では copy / unarchive / uri のキーは展開されなかったが、debug のキーに置いた lookup は
        // 実行された。いずれも実測）ので、両方を想定して防ぐ。展開されると `"{{ 'src' }}"` のような
        // キーが実行時に `src` になり、以降の `'src' in moduleArgs` 等の静的な検査を
        // すり抜ける。キーを Jinja で書く正当な用途は無いので、入口で閉じる。
        // set_fact は 4. でキーを静的な識別子に限っているので、重複報告を避けてここでは扱わない
        // （include_role は上で専用バリデータへ分岐済み）。
        // ここで報告したキーは、Windows の引数 allowlist で重ねて報告しない。
        const reportedArgKeys = new Set<string>()
        if (isPlainObject(moduleArgs) && !SET_FACT_MODULE_KEYS.has(normalized)) {
          for (const argKey of Object.keys(moduleArgs)) {
            // Ansible の内部引数（`_raw_params` / `_variable_params` / `_ansible_*` 等）は、
            // 実行時に引数マッピングへ展開・マージされ得るので書かせない
            // （{@link isForbiddenInternalModuleArgKey} 参照）。
            if (isForbiddenInternalModuleArgKey(normalized, argKey, freeFormModuleKeys)) {
              reportedArgKeys.add(argKey)
              violations.push({
                taskIndex,
                key: argKey,
                reason:
                  "Ansible internal module arguments (keys starting with '_', such as " +
                  '_raw_params / _variable_params) are forbidden',
              })
              continue
            }
            if (containsJinjaDelimiter(argKey)) {
              reportedArgKeys.add(argKey)
              violations.push({
                taskIndex,
                key: argKey,
                reason: 'module argument names must not contain Jinja templates',
              })
            }
          }
        }

        // Windows のモジュールは引数の allowlist と値の制約で検査する。
        // 以降の copy / unarchive / uri の検査は Linux のモジュール専用。
        if (targetOs === 'windows') {
          validateWindowsModuleArgs(
            taskIndex,
            normalized,
            moduleArgs,
            reportedArgKeys,
            violations,
          )
          continue
        }

        // copy は src（コントローラ側ローカルファイルパス）を拒否し content + dest に限定する。
        if (normalized === COPY_MODULE_KEY) {
          if (isPlainObject(moduleArgs) && 'src' in moduleArgs) {
            violations.push({
              taskIndex,
              key: 'src',
              reason: 'copy module must use content, not a controller-local src path',
            })
          }
        }

        // unarchive / uri の src は remote_src: true のときだけ許可する
        // （{@link CONTROLLER_SRC_MODULE_KEYS} 参照）。真偽値 true そのものに限るのは、
        // `"{{ v }}"` は実行時に false になり得て静的に判定できず、`"true"` / `yes` を
        // 受け入れると判定が Ansible の真偽値変換規則に依存するため。
        if (
          CONTROLLER_SRC_MODULE_KEYS.has(normalized) &&
          isPlainObject(moduleArgs) &&
          moduleArgs.remote_src !== true
        ) {
          if ('src' in moduleArgs) {
            violations.push({
              taskIndex,
              key: 'src',
              reason: `${normalized} reads src from the controller unless remote_src is true; ${REMOTE_SRC_TRUE_HINT}`,
            })
          } else if (normalized === URI_MODULE_KEY && uriBodyFormatMayBeMultipart(moduleArgs)) {
            // src が無くても form-multipart なら body の filename をコントローラから読む
            // （{@link uriBodyFormatMayBeMultipart} 参照）。src があるときは action plugin が
            // src 経路だけを通るので、上の src 違反 1 件で足りる（どちらも remote_src: true で解消）。
            violations.push({
              taskIndex,
              key: 'body_format',
              reason: `${normalized} with body_format form-multipart (or a templated / non-string body_format) reads body filenames from the controller unless remote_src is true; ${REMOTE_SRC_TRUE_HINT}`,
            })
          }
        }
      }
    }

    // 3. lookup/query プラグイン参照の拒否（タスク全体を再帰的に走査）
    if (containsLookupPluginReference(task)) {
      violations.push({
        taskIndex,
        key: 'root',
        reason: 'lookup/query plugin reference is forbidden',
      })
    }

    // 4. set_fact / register の予約語・マジック変数名チェックと、
    //    bundled role の名前空間への書き込み禁止
    for (const key of moduleCandidateKeys) {
      if (!SET_FACT_MODULE_KEYS.has(key)) continue
      const factValue = task[key]
      // free-form 文字列形式（`set_fact: foo=bar`）はマッピングではないので、
      // 下のキー検査が一度も走らない。素通りさせると予約名も role 名前空間も
      // そのまま書けてしまうため、形式ごと拒否する。
      if (!isPlainObject(factValue)) {
        violations.push({
          taskIndex,
          key,
          reason: 'set_fact args must be a mapping (free-form form is not allowed)',
        })
        continue
      }
      {
        for (const factName of Object.keys(factValue)) {
          // set_fact は**キー自体**を実行時にテンプレート展開する
          // （ansible の set_fact アクションが `k = self._templar.template(k)` を行う）。
          // つまり `"{{ 'ansible_' ~ 'connection' }}"` のように組み立てたキーは、
          // 静的な文字列としては予約名にも role 接頭辞にも一致しないのに、
          // 実行時には一致する名前になる。実測でこの 2 経路と free-form 形式が
          // 素通りすることを確認済み。静的に読めない名前は最初から書けなくする。
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(factName)) {
            violations.push({
              taskIndex,
              key: factName,
              reason: 'set_fact variable name must be a static identifier',
            })
            continue
          }
          if (isAnsibleInternalArgName(factName)) {
            // `_variable_params` は実行時に辞書へ展開されて変数としてマージされるので、
            // 下の予約名・ロール名前空間の検査を経ずに任意の名前を書ける（2.17.14 で実測）。
            violations.push({
              taskIndex,
              key: factName,
              reason:
                'set_fact must not use Ansible internal argument names ' +
                '(_raw_params / _variable_params / _ansible_*)',
            })
          } else if (isReservedVarName(factName)) {
            violations.push({
              taskIndex,
              key: factName,
              reason: 'reserved or magic variable name',
            })
          } else if (isBundledRoleInternalName(factName)) {
            // 判定は実名リストのみ。接頭辞は使わない（ロール名が一般語なので、
            // `docker_image` のような無関係な名前まで巻き添えにする）。リストは
            // 実ロールから機械導出し、構造テストが一致を検査する。
            violations.push({
              taskIndex,
              key: factName,
              reason: 'set_fact must not write into a bundled role namespace',
            })
          }
        }
      }
    }
    // 4.5. 同梱ロールの内部変数を「読む」ことも禁止する（タスク全体を走査）。
    //
    // `public` を禁止しても塞がらない。`register` / `set_fact` の値はロールスコープ
    // ではなくホストの変数で、include のあとのタスクから普通に読める（実測済み）。
    // 秘匿値を register しているロール（`github_runner` の runner 登録トークン等）が
    // あるので、読めるままだとレシピが自分のタスクでそれを出力でき、`no_log` は
    // 付かない（`referencesSecretVar` はテナントの秘匿変数名しか知らない）。
    for (const name of collectJinjaReferencedNames(task)) {
      if (name.startsWith('_cloudfront_sync_') || BUNDLED_ROLE_INTERNAL_VARS.has(name)) {
        violations.push({
          taskIndex,
          key: name,
          reason: "must not reference a bundled role's internal variable",
        })
      }
    }

    // 4.6. 変数名を実行時に組み立てる参照を禁止する。
    //
    // 4.5 の照合は静的な識別子で行うため、名前を分割して連結されると素通りする:
    //
    //   {{ vars['github_runner_' ~ 'regtoken_resp'].json.token }}
    //   {{ hostvars[inventory_hostname]['github_' ~ 'runner_regtoken_resp'] }}
    //   debug: { var: hostvars[inventory_hostname] }   ← ホスト変数を丸ごと出す
    //
    // いずれも実測で素通りすることを確認した。`set_fact` のキー側は既に
    // 「静的な識別子であること」を要求しているのに、参照側だけ動的な組み立てを
    // 許していたのは非対称である。レシピが `vars` / `hostvars` を辿る正当な用途は
    // 無いので、入口ごと閉じる。
    //
    // `vars` は添字アクセスに限らない。`{{ vars }}` をそのまま出せばホスト変数が
    // 丸ごと出るし、`{{ vars | dict2items }}` や `{{ vars.get('github_runner_' ~
    // 'regtoken_resp') }}` も同じ場所へ届く（いずれも実機で内部 register の値が
    // 出ることを確認した）。添字だけを見ていたのは穴だったので、識別子として拒否する。
    //
    // ただし `vars` は英単語でもあり、タスク全体を字句解析して拒否すると
    // `- name: Set some vars` まで巻き添えになる。**Jinja が式として評価する断片に
    // 限って**判定する（`collectJinjaExpressions` 参照）。`hostvars` と `getattr(` は
    // 英文に現れないので、こちらも式の内側で見る。
    {
      // リテラルの中身は {@link scanJinjaRegions} が既に空白へ潰しているので、
      // `dest: "{{ base_dir ~ '/vars/main.yml' }}"` のような正当なパス組み立ては通る。
      const scanned = collectJinjaExpressions(task)
      // 閉じ記号が見つからない式は検証できない。通すと、リテラル内の閉じ記号で
      // 走査を打ち切らせる細工（§10.1）と同じ場所に穴が残る。
      if (scanned.malformed) {
        violations.push({
          taskIndex,
          key: 'root',
          reason:
            "unterminated Jinja expression, string literal, or Jinja comment ({#); " +
            "to write a literal {# (e.g. shell ${#var}), write {{ '{' }}# instead",
        })
      }
      if (scanned.rawBlock) {
        violations.push({
          taskIndex,
          key: 'root',
          reason: 'Jinja raw blocks ({% raw %}) are forbidden',
        })
      }
      if (scanned.delimiterOverride) {
        violations.push({
          taskIndex,
          key: 'root',
          reason: 'the Jinja delimiter override header (#jinja2:) is forbidden',
        })
      }
      const jinjaExpressions = scanned.expressions
      if (
        jinjaExpressions.some(
          (expression) =>
            // 直前が `.` のものは属性アクセスであって、Ansible の `vars` / `hostvars`
            // ではない（`{{ my_thing.vars }}` が拒否されていた）。`_` も除くので
            // `my_vars` のような名前にも当たらない。
            /(^|[^.\w])vars\b/.test(expression) ||
            /(^|[^.\w])hostvars\b/.test(expression) ||
            /\bgetattr\s*\(/.test(expression),
        )
      ) {
        violations.push({
          taskIndex,
          key: 'root',
          reason:
            'dynamic variable lookup (vars / hostvars / getattr) is forbidden',
        })
      }
    }

    const registerValue = task.register
    if (typeof registerValue === 'string' && isReservedVarName(registerValue)) {
      violations.push({
        taskIndex,
        key: 'register',
        reason: 'reserved or magic variable name',
      })
    } else if (
      typeof registerValue === 'string' &&
      isBundledRoleInternalName(registerValue)
    ) {
      violations.push({
        taskIndex,
        key: 'register',
        reason: 'register must not write into a bundled role namespace',
      })
    }
  })

  if (violations.length > 0) {
    return { ok: false, violations }
  }

  // 5. 正規化（secret参照タスクへの no_log 付与）
  // ALWAYS_SECRET_VAR_NAMES は secretVarNames（テナントのANSIBLE#変数、api保存
  // 時は空集合になり得る）とは独立に常時マージする — 接続用認証情報の変数名は
  // テナント設定に関わらず常に secret 扱いする。
  const noLogVarNames = new Set([...secretVarNames, ...ALWAYS_SECRET_VAR_NAMES])
  // 秘匿性は代入をまたいで伝播させる。
  //
  // `referencesSecretVar` は変数名の直接参照しか見ないので、名前を一度付け替えると
  // それ以降は素通りする。実際に次の 2 タスクは、1 つ目にだけ no_log が付き、
  // 2 つ目が秘匿値をそのまま実行ログへ出していた:
  //
  //   - set_fact: { copied: "{{ ansible_ssh_pass }}" }   ← no_log が付く
  //   - debug:    { msg: "{{ copied }}" }                ← 付かない。平文で出る
  //
  // register も同じで、秘匿値を参照したコマンドの結果には秘匿値が入る。よって
  // タスクを順に見て、秘匿名を参照したタスクが定義した名前（set_fact のキー・
  // register 名）を秘匿集合へ足していく。以降の参照は同じ扱いになる。
  const taintedVarNames = new Set(noLogVarNames)
  const normalizedTasks = parsed.map((rawTask) => {
    const task = { ...(rawTask as Record<string, unknown>) }
    if (referencesSecretVar(task, taintedVarNames)) {
      if (task.no_log !== true) {
        task.no_log = true
      }
      // **ゲート用のキーからは汚染を伝播させない。**
      //
      // `when` / `until` はタスクを実行するかどうかを決めるだけで、値をタスクの出力へ
      // 入れない。`register` が受け取るのはモジュールの結果であって条件の評価結果ではない。
      // それでも伝播させていたため、次のような「秘匿値が設定されているときだけ実行する」
      // という普通の書き方が、以降の連鎖をまるごと見えなくしていた（実測）:
      //
      //   - command: /opt/app/migrate.sh
      //     register: result
      //     when: DB_PASSWORD is defined      ← ここだけが秘匿値への参照
      //   - debug: { msg: "{{ result.stdout }}" }   ← no_log が付く
      //   - command: /bin/true
      //     when: result.rc == 0                    ← ここにも付く
      //
      // `no_log` はモジュールの出力も失敗理由も実行ログと `stepResults[].message` から
      // 消すので、これは障害調査の手段を丸ごと失う。タスク自身に `no_log` を付けるのは
      // 維持する（`when` の条件は 1 ビットのオラクルになり得る）が、汚染を広げるのは
      // モジュール引数側が秘匿値に触れたときだけにする。
      const taintSource = { ...task }
      delete taintSource.when
      delete taintSource.until
      if (!referencesSecretVar(taintSource, taintedVarNames)) {
        return task
      }
      for (const key of Object.keys(task)) {
        if (!SET_FACT_MODULE_KEYS.has(key)) continue
        const factValue = task[key]
        if (!isPlainObject(factValue)) continue
        for (const factName of Object.keys(factValue)) {
          if (factName === 'cacheable') continue
          taintedVarNames.add(factName)
        }
      }
      const registerName = task.register
      if (typeof registerName === 'string' && registerName !== '') {
        taintedVarNames.add(registerName)
      }
    }
    return task
  })

  return { ok: true, violations: [], normalizedTasks }
}
