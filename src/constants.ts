import * as os from 'os'
import { join, resolve } from 'path'

import { readJsonSync } from './utils'

function getPackageVersion(): string {
  try {
    const pkg = readJsonSync<{ version?: string }>(join(__dirname, '..', 'package.json'))
    return pkg.version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
}

// Environment variable name constants.
// Centralise the raw strings so a rename is a one-file change and typos are
// caught by TypeScript rather than silently producing undefined at runtime.
export const ENV_VARS = {
  TOKEN: 'AI_SUPPORT_AGENT_TOKEN',
  API_URL: 'AI_SUPPORT_AGENT_API_URL',
  TENANT_CODE: 'AI_SUPPORT_AGENT_TENANT_CODE',
  PROJECT_CODE: 'AI_SUPPORT_AGENT_PROJECT_CODE',
  CONFIG_DIR: 'AI_SUPPORT_AGENT_CONFIG_DIR',
  // Replica identity for multi-replica deployments (Kubernetes / ECS). When
  // several replicas share one agent token they all register as the same
  // logical agent, and this value distinguishes the individual processes.
  // Generated manifests set it from the Pod name (K8s downward API) or the
  // ECS task id. Unset = a random id is generated per process.
  INSTANCE_ID: 'AI_SUPPORT_AGENT_INSTANCE_ID',
  IN_DOCKER: 'AI_SUPPORT_AGENT_IN_DOCKER',
  // '1' records that this process was started with `--rdp`. Set by the CLI
  // rather than passed down as an option because the per-project workers are
  // `fork`ed children, which inherit the environment but not the argv: putting
  // the flag here is what makes the workers — the processes that actually relay
  // RDP — see the operator's instruction. Composed with the project's
  // declaration in capability/capability-resolver.ts.
  RDP: 'AI_SUPPORT_AGENT_RDP',
  // guacd image for the lazily-started container, from `--guacd-image`. Carried
  // in the environment for the same fork reason as RDP above. Never settable
  // from the Web: running an arbitrary image is exactly what the capability
  // allowlist exists to prevent.
  GUACD_IMAGE: 'AI_SUPPORT_AGENT_GUACD_IMAGE',
  // Where the RDP tunnel relay listens for guacd (src/rdp/rdp-tunnel.ts):
  // 'loopback' (K8s / ECS, guacd shares the network namespace; set by the
  // generated manifests) or 'docker-network' (Docker form, set by
  // buildGuacdDockerArgs). Unset = tunnel routes are refused and not reported.
  // Deliberately explicit: guessing the address guacd can reach would either
  // silently fail or open an unauthenticated relay to the wrong peers.
  RDP_TUNNEL_LISTEN: 'AI_SUPPORT_AGENT_RDP_TUNNEL_LISTEN',
  // Directory shared with guacd that holds its trust store for RDP certificate
  // verification (src/rdp/rdp-trusted-ca.ts): guacd runs with
  // SSL_CERT_FILE=<dir>/bundle.pem and the agent rewrites bundle.pem from
  // system-ca.pem plus the project's registered CAs. Set by the generated
  // manifests (K8s / ECS) and buildGuacdDockerArgs (Docker form). Unset = the
  // agent does not report `rdpTrustedCa` and refuses registered CAs.
  RDP_TRUSTED_CA_DIR: 'AI_SUPPORT_AGENT_RDP_TRUSTED_CA_DIR',
  ALLOW_HTTP: 'AI_SUPPORT_AGENT_ALLOW_HTTP',
  PROJECT_DIR_MAP: 'AI_SUPPORT_AGENT_PROJECT_DIR_MAP',
  TERMINAL_GRACE_MS: 'AI_SUPPORT_AGENT_TERMINAL_GRACE_MS',
  // 'true' force-enables the ecs_launch capability (skips AWS credential
  // detection), 'false' force-disables it. Unset = auto-detect.
  ECS_LAUNCHER: 'AI_SUPPORT_AGENT_ECS_LAUNCHER',
  CLAUDE_CODE_OAUTH_TOKEN: 'CLAUDE_CODE_OAUTH_TOKEN',
  // Chat chunk batching (coalesce streaming delta chunks into fewer POSTs).
  // Unset = enabled. Set to 'false' to fall back to 1:1 immediate sending.
  CHAT_CHUNK_BATCH_ENABLED: 'AI_SUPPORT_AGENT_CHAT_CHUNK_BATCH_ENABLED',
  CHAT_CHUNK_BATCH_WINDOW_MS: 'AI_SUPPORT_AGENT_CHAT_CHUNK_BATCH_WINDOW_MS',
  CHAT_CHUNK_BATCH_MAX_BYTES: 'AI_SUPPORT_AGENT_CHAT_CHUNK_BATCH_MAX_BYTES',
  // Opt-in: run the bundled `ansible-playbook` process as an unprivileged
  // uid/gid instead of the agent process's own user. Unset (the default)
  // preserves existing behavior — ansible-playbook still runs as whatever
  // user the agent process itself runs as, and privilege escalation on the
  // *target* host is still driven entirely by the playbook's own `become:
  // true` over SSH. See server-setup-runner.ts's `runAnsiblePlaybook`.
  SERVER_SETUP_ANSIBLE_UID: 'AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_UID',
  SERVER_SETUP_ANSIBLE_GID: 'AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_GID',
  // Opt-in dedicated ansible-core 2.20 controller for recipes that include the bundled
  // Zabbix roles, for resident agents whose host Ansible is older than 2.20 (Ubuntu 26.04
  // targets need 2.20). The Docker image already ships ansible-core 2.20 and leaves this
  // unset. Only "2.20" is accepted; unset keeps the default controller. See
  // src/server-setup/zabbix-controller.ts.
  ZABBIX_CONTROLLER: 'AI_SUPPORT_AGENT_ZABBIX_CONTROLLER',
  // Third-party CLI credential/config env vars (Claude Code / Codex). These are
  // not namespaced under AI_SUPPORT_AGENT_* — their names are fixed by the
  // external CLI they configure — but are centralized here for the same
  // reason as the rest of ENV_VARS: they are passed through to Docker
  // containers and generated service scripts from several files
  // (cli/service/*-service.ts, docker/volume-mount-builder.ts), and a typo in
  // any one of them would silently produce an unset variable in the container.
  ANTHROPIC_API_KEY: 'ANTHROPIC_API_KEY',
  CODEX_API_KEY: 'CODEX_API_KEY',
  CODEX_ACCESS_TOKEN: 'CODEX_ACCESS_TOKEN',
  CODEX_HOME: 'CODEX_HOME',
  // Marks every process the agent starts (AI tools, shells, terminals) as an
  // agent run so that the AI work-log hook does not record it. Deliberately
  // NOT under AI_SUPPORT_AGENT_*: `vault run` strips that prefix from the
  // command's environment, and this marker must survive it. Still under
  // AI_SUPPORT_*, which the Web env-override filter rejects, so a Web setting
  // cannot remove or overwrite it. See src/worklog/agent-run-marker.ts.
  WORKLOG_DISABLED: 'AI_SUPPORT_WORKLOG_DISABLED',
} as const

export const CONFIG_DIR = (() => {
  const envDir = process.env[ENV_VARS.CONFIG_DIR]
  if (!envDir) return '.ai-support-agent'
  const expanded = envDir.replace(/^~(?=$|\/)/, os.homedir())
  return resolve(expanded)
})()

export const CONFIG_FILE = 'config.json'
export const DEFAULT_POLL_INTERVAL = 3000
export const DEFAULT_HEARTBEAT_INTERVAL = 60000
export const AUTH_TIMEOUT = 5 * 60 * 1000 // 5 minutes
export const AGENT_VERSION = getPackageVersion()
export const MAX_OUTPUT_SIZE = 10 * 1024 * 1024 // 10 MB
export const MAX_AUTH_BODY_SIZE = 64 * 1024 // 64 KB

// API client constants
export const API_MAX_RETRIES = 3
export const API_BASE_DELAY_MS = 1000
export const API_REQUEST_TIMEOUT = 10_000

// Chat chunk batching defaults.
// Streaming `delta` chunks are coalesced within a short time window (or until a
// byte threshold) so a single response produces far fewer HTTP POSTs.
export const CHAT_CHUNK_BATCH_WINDOW_MS = 80
export const CHAT_CHUNK_BATCH_MAX_BYTES = 8 * 1024 // 8 KB

// DB query connection timeout (MySQL connectTimeout / PostgreSQL connectionTimeoutMillis)
export const DB_CONNECT_TIMEOUT_MS = 10_000

// === Plain-SSH DB tunnel keepalive (db-tunnel.ts) ===
// The agent process is long-lived, so an idle bastion connection can be dropped
// by an intermediary (NAT/firewall idle timeout) without either side noticing.
// ssh2's keepalive sends SSH-level keepalive requests and tears the connection
// down after `keepaliveCountMax` consecutive unanswered probes.
/** Interval (ms) between SSH keepalive probes on an established DB tunnel. */
export const SSH_KEEPALIVE_INTERVAL_MS = 15_000
/** Number of consecutive unanswered keepalive probes before the SSH connection is closed. */
export const SSH_KEEPALIVE_COUNT_MAX = 3

// === SSM port-forwarding DB tunnel (db-ssm-tunnel.ts) ===
// When a DB SSH host is of connectionType 'ssm', the agent opens a local port
// forward via `aws ssm start-session ... AWS-StartPortForwardingSessionToRemoteHost`
// (session-manager-plugin) instead of a plain SSH tunnel. These constants bound
// the "wait until the local forwarded port accepts a TCP connection" poll and the
// graceful shutdown of the session-manager-plugin subprocess.
/** Interval between TCP probes of the local forwarded port while waiting for it to open. */
export const SSM_PORT_POLL_INTERVAL_MS = 200
/** Per-probe TCP connect timeout when polling the local forwarded port. */
export const SSM_PORT_PROBE_TIMEOUT_MS = 1_000
/** Grace period after SIGTERM before escalating to SIGKILL when tearing down the SSM session subprocess. */
export const SSM_KILL_GRACE_MS = 5_000
/**
 * Max bytes of the session-manager-plugin's stderr to retain for diagnostics.
 * Bounded so a chatty/misbehaving plugin cannot grow the buffer without limit in
 * the long-lived agent process; only the most recent bytes (the tail, where the
 * failure reason appears) are kept.
 */
export const SSM_STDERR_MAX_BYTES = 8 * 1024

// Command executor constants
export const CMD_DEFAULT_TIMEOUT = 60_000
export const MAX_CMD_TIMEOUT = 10 * 60 * 1000 // 10 minutes
export const MAX_FILE_READ_SIZE = 10 * 1024 * 1024 // 10 MB
export const MAX_FILE_WRITE_SIZE = 10 * 1024 * 1024 // 10 MB
export const PROCESS_LIST_TIMEOUT = 10_000
export const MAX_PROCESS_LIST_SIZE = 50_000 // 50 KB

// Interval bounds
export const MIN_INTERVAL = 1000
export const MAX_INTERVAL = 300_000 // 5 minutes

// Directory listing limit
export const MAX_DIR_ENTRIES = 1000

// Hidden entries to exclude from file listings
export const HIDDEN_ENTRIES = ['.claude', '.codex']

// Loopback address used when binding local HTTP servers and building local URLs
export const LOCALHOST_ADDRESS = '127.0.0.1'

// Default SSH port when a credential/host does not specify one
export const DEFAULT_SSH_PORT = 22

// Default login URL (production). Must point at the app subdomain that actually hosts
// /agent-callback (web/) — the root domain serves the public marketing site
// (public-site/) and has no such route. Keep in sync with frontBaseUrl in
// api/infra/config/prod/index.ts.
export const DEFAULT_LOGIN_URL = 'https://app.ai-support-agent.com'

// Default API URL (production)
export const DEFAULT_API_URL = 'https://api.ai-support-agent.com'

// Default project codes
export const PROJECT_CODE_DEFAULT = 'default'
export const PROJECT_CODE_CLI_DIRECT = 'cli-direct'
export const PROJECT_CODE_ENV_DEFAULT = 'env-default'

// CloudWatch Alert stale-recovery constants.
// processing で止まったアラートの救済は通常ポーリングから分離し、低頻度で実行する。
// これにより processing アラートを毎回再処理して CQRS コマンドが無限増殖するのを防ぐ。
export const ALERT_STALE_RECOVERY_INTERVAL_MS = 60 * 60 * 1000 // 1 hour
export const ALERT_STALE_PROCESSING_MINUTES = 30 // 30 分以上 processing を救済対象とする

// Auto-update constants
export const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000 // 1 hour
export const UPDATE_CHECK_INITIAL_DELAY = 30_000 // 30 seconds
export const NPM_INSTALL_TIMEOUT = 120_000 // 2 minutes

// Platform-specific npm command (Windows uses npm.cmd, Unix/macOS uses npm)
export const NPM_COMMAND = process.platform === 'win32' ? 'npm.cmd' : 'npm'

// Anthropic API
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-4-6-20250514'
// claude CLI 起動時のデフォルトモデル。未指定だと CLI デフォルト（Fable 5）に
// フォールバックして unavailable で落ちるため、常に明示指定する。
export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-6'
export const ANTHROPIC_API_VERSION = '2023-06-01'
export const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages'
export const DEFAULT_MAX_TOKENS = 4096

// Chat executor
export const CHAT_TIMEOUT = 300_000
export const CHAT_TOOL_EXECUTION_TIMEOUT = 1_800_000
export const CHAT_SIGKILL_DELAY = 5_000
export const CLAUDE_DETECT_TIMEOUT_MS = 5_000
export const CODEX_DETECT_TIMEOUT_MS = 5_000
export const DEFAULT_APPSYNC_TIMEOUT_MS = 300_000
export const CHAT_RETRY_DELAY_MS = 3000
export const CHAT_MAX_ATTEMPTS = 2

// Log truncation
export const LOG_MESSAGE_LIMIT = 100
export const LOG_PAYLOAD_LIMIT = 500
export const LOG_RESULT_LIMIT = 300
export const LOG_DEBUG_LIMIT = 200
export const CHUNK_LOG_LIMIT = 100
/**
 * claude/codex CLI サブプロセスが非0終了コードで終了した際、失敗診断用に
 * warn レベルでログ出力する stderr 全文の切り詰め上限。
 * LOG_DEBUG_LIMIT はチャンク単位のプレビュー用で、かつ --verbose 時のみ出力されるため、
 * 失敗時の診断にはこの独立した（より大きな）上限を持つ warn ログが必要。
 */
export const LOG_STDERR_ON_FAILURE_LIMIT = 4000

// Browser proxy
/** BrowserProxySession の HTTP リクエストタイムアウト（60秒） */
export const BROWSER_PROXY_REQUEST_TIMEOUT_MS = 60_000

// read_conversation_file MCP tool: presigned S3 download timeouts
/** Text/image file download timeout (30 seconds) */
export const CONVERSATION_FILE_DOWNLOAD_TIMEOUT_MS = 30_000
/** Binary file (xlsx/pdf/docx/etc.) download timeout — larger files, longer budget (60 seconds) */
export const CONVERSATION_BINARY_DOWNLOAD_TIMEOUT_MS = 60_000

// Error messages
export const ERR_AGENT_ID_REQUIRED = 'agentId is required for chat command'
export const ERR_MESSAGE_REQUIRED = 'message is required'
export const ERR_NO_COMMAND_SPECIFIED = 'No command specified'
export const ERR_NO_CONTENT_SPECIFIED = 'No content specified'
export const ERR_NO_FILE_PATH_SPECIFIED = 'No file path specified'
export const ERR_INVALID_PID = 'Invalid PID: must be a positive integer'
export const ERR_ANTHROPIC_API_KEY_NOT_SET = 'ANTHROPIC_API_KEY is not set. API chat mode requires an Anthropic API key.'
export const ERR_AUTH_SERVER_START_FAILED = 'Failed to start auth server'
export const ERR_CLAUDE_CLI_NOT_FOUND = 'claude CLI が見つかりません。Claude Code がインストールされていることを確認してください。'
export const ERR_CODEX_CLI_NOT_FOUND = 'codex CLI が見つかりません。Codex CLI がインストールされていることを確認してください。'
export const ERR_CHAT_REQUIRES_CLIENT = 'chat command requires commandId and client'
export const ERR_E2E_TEST_REQUIRES_CLIENT = 'e2e_test command requires commandId and client'
export const ERR_SETUP_REQUIRES_CALLBACK = 'setup command requires onSetup callback'
export const ERR_CONFIG_SYNC_REQUIRES_CALLBACK = 'config_sync command requires onConfigSync callback'
export const ERR_REBOOT_REQUIRES_CALLBACK = 'reboot command requires onReboot callback'
export const ERR_UPDATE_REQUIRES_CALLBACK = 'update command requires onUpdate callback'
export const ERR_SYNC_REPOSITORY_REQUIRES_CALLBACK = 'sync_repository command requires onSyncRepository callback'

// API endpoint paths
export const API_ENDPOINTS = {
  REGISTER: (tenantCode: string) => `/api/${tenantCode}/agent/register`,
  HEARTBEAT: (tenantCode: string) => `/api/${tenantCode}/agent/heartbeat`,
  REPLICA_LIMIT: (tenantCode: string) => `/api/${tenantCode}/agent/self/replica-limit`,
  // Graceful shutdown drain (phase 3): release this replica's slot so the server
  // can admit a standby immediately, instead of waiting for the heartbeat timeout.
  RELEASE_INSTANCE: (tenantCode: string) => `/api/${tenantCode}/agent/instances/self/release`,
  COMMANDS_PENDING: (tenantCode: string) => `/api/${tenantCode}/agent/commands/pending`,
  COMMAND: (tenantCode: string, commandId: string) => `/api/${tenantCode}/agent/commands/${commandId}`,
  COMMAND_RESULT: (tenantCode: string, commandId: string) => `/api/${tenantCode}/agent/commands/${commandId}/result`,
  COMMAND_CHUNKS: (tenantCode: string, commandId: string) => `/api/${tenantCode}/agent/commands/${commandId}/chunks`,
  VERSION: '/api/agent/version',
  CONNECTION_STATUS: (tenantCode: string) => `/api/${tenantCode}/agent/connection-status`,
  CONFIG: (tenantCode: string) => `/api/${tenantCode}/agent/config`,
  AWS_CREDENTIALS: (tenantCode: string) => `/api/${tenantCode}/agent/aws-credentials`,
  DB_CREDENTIALS: (tenantCode: string) => `/api/${tenantCode}/agent/db-credentials`,
  REPO_CREDENTIALS: (tenantCode: string, repositoryId: string) => `/api/${tenantCode}/agent/repo-credentials/${repositoryId}`,
  PROJECT_CONFIG: (tenantCode: string) => `/api/${tenantCode}/agent/project-config`,
  SSH_CREDENTIALS: (tenantCode: string, hostId: string) => `/api/${tenantCode}/agent/ssh-credentials/${hostId}`,
  // JIT SSH credential lookup scoped to a single server_setup_exec command (see server-setup.md
  // "秘密鍵の受け渡し設計"). The target host is resolved server-side from the command's payload —
  // callers never pass a hostId directly, so a oneshot token cannot fetch an arbitrary host's key.
  SERVER_SETUP_SSH_CREDENTIAL: (tenantCode: string, commandId: string) =>
    `/api/${tenantCode}/agent/commands/${commandId}/server-setup-ssh-credential`,
  // JIT lookup of project (ANSIBLE#-prefixed ConfigSetting) variables for a
  // server_setup_exec command's custom Ansible tasks. Same commandId-scoped
  // IDOR-prevention design as SERVER_SETUP_SSH_CREDENTIAL: projectCode is
  // resolved server-side from the command's requestContext, never passed by
  // the caller.
  SERVER_SETUP_VARIABLES: (tenantCode: string, commandId: string) =>
    `/api/${tenantCode}/agent/commands/${commandId}/server-setup-variables`,
  // Read persisted stop requests for this authorized execution command.
  SERVER_SETUP_CONTROL: (tenantCode: string, commandId: string) =>
    `/api/${tenantCode}/agent/commands/${commandId}/server-setup-control`,
  // Mid-run progress for a server_setup_exec command. Same commandId-scoped
  // design as SERVER_SETUP_SSH_CREDENTIAL: the ServerSetupExecution to append
  // to is resolved server-side from the command's payload, never supplied by
  // the caller. Delivery is best-effort — the authoritative per-task results
  // still arrive via COMMAND_RESULT.
  SERVER_SETUP_PROGRESS: (tenantCode: string, commandId: string) =>
    `/api/${tenantCode}/agent/commands/${commandId}/server-setup-progress`,
  // JIT SSH credential lookup scoped to a single ssh_exec command (see
  // admin-docs docs/specifications/ssh-tailscale-support.md). Same
  // commandId-scoped design as SERVER_SETUP_SSH_CREDENTIAL: the target host
  // is resolved server-side from the command's payload, never from a
  // client-supplied hostId.
  SSH_EXEC_CREDENTIAL: (tenantCode: string, commandId: string) =>
    `/api/${tenantCode}/agent/commands/${commandId}/ssh-exec-credential`,
  // Single-use JIT SSH credential for a readonly_diagnostic command (alarm AI
  // check). The api resolves the target from the command's payload, re-verifies
  // it against its catalog, and returns 409 on a second fetch.
  READONLY_DIAGNOSTIC_CREDENTIAL: (tenantCode: string, commandId: string) =>
    `/api/${tenantCode}/agent/commands/${commandId}/readonly-diagnostic-credential`,
  BROWSER_CREDENTIALS: (tenantCode: string) => `/api/${tenantCode}/agent/browser-credentials`,
  E2E_ENV_VARIABLES: (tenantCode: string, commandId: string) => `/api/${tenantCode}/agent/commands/${commandId}/e2e-env-variables`,
  SERVER_SETUP_CONFIGURATION_COMPLETE: (tenantCode: string, commandId: string) => `/api/${tenantCode}/agent/commands/${commandId}/server-setup-configuration-complete`,
  E2E_CONFIGURATION_COMPLETE: (tenantCode: string, commandId: string) => `/api/${tenantCode}/agent/commands/${commandId}/e2e-configuration-complete`,
  // プロジェクト共有の E2E サポートファイル（Playwright spec から相対 import されるヘルパー群）。
  // projectCode はサーバー側が agent トークンから解決するため URL に含めない（E2E_ENV_VARIABLES と同方式）
  E2E_SUPPORT_FILES: (tenantCode: string, _projectCode: string) =>
    `/api/${tenantCode}/agent/e2e-support-files`,
  FILES_UPLOAD_URL: (tenantCode: string, projectCode: string) => `/api/${tenantCode}/projects/${projectCode}/agent/files/upload-url`,
  FILES_DOWNLOAD_URL: (tenantCode: string, projectCode: string) => `/api/${tenantCode}/projects/${projectCode}/agent/files/download-url`,
  // プロジェクト共有ファイル（S3上の永続ストレージ）。エージェントは読み取りのみ可能で、
  // 変更操作（アップロード・削除等）は Web の管理者UI（ユーザートークン経路）に限定する。
  PROJECT_FILES_LIST: (tenantCode: string, projectCode: string) =>
    `/api/${tenantCode}/projects/${projectCode}/agent/project-files/list`,
  PROJECT_FILES_DOWNLOAD_URL: (tenantCode: string, projectCode: string) =>
    `/api/${tenantCode}/projects/${projectCode}/agent/project-files/download-url`,
  E2E_EXECUTION_STATUS: (tenantCode: string, _projectCode: string, executionId: string) =>
    `/api/${tenantCode}/agent/e2e-test-executions/${executionId}/status`,
  E2E_EXECUTION_STEPS: (tenantCode: string, _projectCode: string, executionId: string) =>
    `/api/${tenantCode}/agent/e2e-test-executions/${executionId}/steps`,
  E2E_EXECUTION_SCRIPT: (tenantCode: string, _projectCode: string, executionId: string) =>
    `/api/${tenantCode}/agent/e2e-test-executions/${executionId}/script`,
  LOG_CHUNK: (tenantCode: string) => `/api/${tenantCode}/agent/logs/chunk`,
  LOG_SESSION: (tenantCode: string) => `/api/${tenantCode}/agent/logs/session`,
  // Alert 関連エンドポイント
  ALERTS: (tenantCode: string, projectCode: string) =>
    `/api/${tenantCode}/projects/${projectCode}/alerts`,
  ALERT: (tenantCode: string, projectCode: string, alertNumber: string) =>
    `/api/${tenantCode}/projects/${projectCode}/alerts/${alertNumber}`,
  ALERT_STATUS: (tenantCode: string, projectCode: string, alertNumber: string) =>
    `/api/${tenantCode}/projects/${projectCode}/alerts/${alertNumber}/status`,
  ALERT_ACTIVE_ISSUE: (tenantCode: string, projectCode: string) =>
    `/api/${tenantCode}/projects/${projectCode}/alerts/active-issue`,
  ALERT_RESOLVE_ISSUE: (tenantCode: string, projectCode: string, alertNumber: string) =>
    `/api/${tenantCode}/projects/${projectCode}/alerts/${alertNumber}/resolve-issue`,
  ISSUES: (tenantCode: string, projectCode: string) =>
    `/api/${tenantCode}/projects/${projectCode}/issues`,
  // Agent tool 関連エンドポイント（タスク実行画面のエージェントが呼び出す）
  AGENT_TOOL_SEND_SLACK_MESSAGE: (tenantCode: string) =>
    `/api/${tenantCode}/agent/tools/send-slack-message`,
  AGENT_TOOL_SEND_SLACK_FILE: (tenantCode: string) =>
    `/api/${tenantCode}/agent/tools/send-slack-file`,
  AGENT_TOOL_TRIGGER_ALARM: (tenantCode: string) =>
    `/api/${tenantCode}/agent/tools/trigger-alarm`,
  AGENT_TOOL_READ_SLACK_THREAD: (tenantCode: string) =>
    `/api/${tenantCode}/agent/tools/read-slack-thread`,
  AGENT_TOOL_TRIGGER_E2E_TEST: (tenantCode: string) =>
    `/api/${tenantCode}/agent/tools/trigger-e2e-test`,
  // ドラフト→承認ワークフロー: システムのナレッジベースへ登録・改訂する（update_system_knowledge ツール）
  AGENT_KNOWLEDGE: (tenantCode: string) => `/api/${tenantCode}/agent/knowledge`,
  // ECS execution agent registration (ecs publish)
  ECS_AGENTS: (tenantCode: string) => `/api/${tenantCode}/agent/ecs-agents`,
} as const

// === ECS execution agent (launcher-agent architecture) ===
// Environment variables injected into the oneshot container at RunTask time.
export const ONESHOT_ENV_VARS = {
  AGENT_MODE: 'AGENT_MODE',
  COMMAND_ID: 'COMMAND_ID',
  AGENT_ID: 'AGENT_ID',
  TENANT_CODE: 'TENANT_CODE',
  PROJECT_CODE: 'PROJECT_CODE',
  API_BASE_URL: 'API_BASE_URL',
  AGENT_ONESHOT_TOKEN: 'AGENT_ONESHOT_TOKEN',
} as const

/** Value of AGENT_MODE that switches the CLI into oneshot (ECS container) mode */
export const AGENT_MODE_ONESHOT = 'oneshot'

/**
 * Capability declared by agents that can execute a server-setup recipe body
 * (`server_setup_exec` with custom Ansible tasks). The api dispatch
 * (`ServerSetupDispatchService`) refuses to dispatch a body-carrying recipe to
 * any agent that does not advertise this — must stay in sync with the api's
 * `SERVER_SETUP_CUSTOM_TASKS_CAPABILITY`.
 */
export const SERVER_SETUP_CUSTOM_TASKS_CAPABILITY = 'server_setup_custom_tasks'

/**
 * Limits the API enforces on a server-setup progress request
 * (`SubmitServerSetupProgressDto` / `ServerSetupProgressEventDto` in the api
 * repo). Mirrored here — the two repos cannot share code — and they MUST be
 * kept in sync: `ValidationPipe` rejects the *entire* request with a 400 when
 * any one of them is exceeded, and the tailer has already advanced its read
 * offset by then, so an oversized batch is lost silently rather than retried.
 * That is why the client chunks and truncates instead of sending raw.
 */
export const SERVER_SETUP_MAX_PROGRESS_EVENTS_PER_REQUEST = 500
export const SERVER_SETUP_MAX_PROGRESS_TASK_NAME_LENGTH = 1000
export const SERVER_SETUP_MAX_PROGRESS_MESSAGE_LENGTH = 10_000

/**
 * `seq` used by the one synthetic progress event the agent writes itself: the
 * notice that the awaiting-self-restart declaration did not get through.
 *
 * Deliberately far above anything the Ansible callback plugin assigns (it
 * counts tasks from 1), because the api's idempotency key is
 * `(executionId, seq)` and a collision would be dropped by `skipDuplicates` —
 * silently, which is the exact failure mode this notice exists to end. Sorting
 * last is also correct: the declaration happens just before the agent restarts
 * itself, after every other task of the run.
 *
 * Must stay within PostgreSQL's `integer` range (the api column is `Int`).
 */
export const SERVER_SETUP_SELF_RESTART_NOTICE_SEQ = 2_000_000_000

/** Fixed container name used in the registered ECS task definition */
export const ECS_AGENT_CONTAINER_NAME = 'app'

/** Task definition family prefix: ai-support-ecs-agent-{tenantCode}-{agentId} */
export const ECS_TASK_FAMILY_PREFIX = 'ai-support-ecs-agent'

/** Default ECS task size (Fargate: 1 vCPU / 2 GB) */
export const DEFAULT_ECS_CPU = 1024
export const DEFAULT_ECS_MEMORY = 2048

/** Default awslogs log group for ECS execution agents */
export const DEFAULT_ECS_LOG_GROUP = '/ai-support-agent/ecs-agent'

/** ECS agent id prefix (agentId = `ecs-{uuid}`) */
export const ECS_AGENT_ID_PREFIX = 'ecs'

/**
 * Budget for resolving AWS credentials when deciding whether to advertise
 * the ecs_launch capability at registration time. Kept short so registration
 * is not delayed on hosts without any credential source (IMDS probing etc.).
 */
export const ECS_LAUNCHER_DETECT_TIMEOUT_MS = 3000

export const CONFIG_SYNC_DEBOUNCE_MS = 2000
export const INITIAL_CONFIG_SYNC_MAX_RETRIES = 3
export const INITIAL_CONFIG_SYNC_RETRY_DELAY_MS = 2000

// SSE/Streaming constants
export const SSE_PREFIX = 'data: '
export const SSE_DONE = '[DONE]'
export const SSE_EVENT = {
  MESSAGE_START: 'message_start',
  MESSAGE_DELTA: 'message_delta',
  CONTENT_BLOCK_DELTA: 'content_block_delta',
  CONTENT_BLOCK_START: 'content_block_start',
} as const

export const ANTHROPIC_CONTENT_TYPE = {
  TEXT_DELTA: 'text_delta',
  TOOL_USE: 'tool_use',
  INPUT_JSON_DELTA: 'input_json_delta',
} as const

// === api モード tool-use (Slack Marketplace 読み取り専用ツール) ===
// Slack起点 + marketplace_read_only の api モードでのみ有効になる、
// Read/Grep/Glob を含む「モデルとのやり取り（Anthropic API 呼び出し）」の上限回数
// （確定方針8）。ループは MAX_TOOL_TURNS 回目に tool_use が要求された場合、その
// ツールは実行せずに打ち切るため、実際のツール実行往復は最大 MAX_TOOL_TURNS - 1 回
// にとどまる（API 呼び出し自体は最大 MAX_TOOL_TURNS 回行われる）。
export const MAX_TOOL_TURNS = 8
// Read ツール出力の打ち切り上限（確定方針8: 25,000行 または 500KB のいずれか先に到達した方）
export const API_TOOL_READ_MAX_LINES = 25_000
export const API_TOOL_READ_MAX_BYTES = 500 * 1024
// Grep ツールのマッチ件数上限（確定方針8）
export const API_TOOL_GREP_MAX_MATCHES = 200
// Grep の1マッチあたりの行テキスト長上限。ガードが無いと、サイズ上限(5MB)ぎりぎりの
// ファイルに極端に長い1行がある場合、そのマッチがそのまま tool_result に載り
// 出力（≒トークン消費）が肥大化しうる。
export const API_TOOL_GREP_MAX_LINE_CHARS = 2000
// Glob ツールの結果件数上限（確定方針8には明記なし。暴走防止のための実装上の安全策）
export const API_TOOL_GLOB_MAX_RESULTS = 1000
// Read/Grep がファイル内容をメモリに全読み込みする前のサイズ上限。これを超える
// ファイルは Read ではエラー、Grep では（バイナリ/データダンプ扱いで）検索対象から
// スキップする。API_TOOL_READ_MAX_BYTES（読み込み後の出力打ち切り閾値=500KB）とは
// 別物で、読み込み前のガード（OOM 防止）のためこちらは大きめの値を取る。
export const API_TOOL_MAX_READABLE_FILE_BYTES = 5 * 1024 * 1024
// Grep/Glob を実行する Worker スレッドの壁時計タイムアウト。ReDoS・シンボリックリンク
// 循環・その他未知のハングに対する構造的な最終防御（唯一の防御ではなく、
// isDangerousRegexPattern による静的ヒューリスティックは早期の高速パスに過ぎない）。
// 超過時は worker.terminate() で強制終了する。
export const API_TOOL_WORKER_TIMEOUT_MS = 3_000

// Git clone/pull
export const GIT_CLONE_TIMEOUT = 120_000
export const GIT_FETCH_TIMEOUT = 60_000
export const GIT_CHECKOUT_TIMEOUT = 30_000
export const GIT_CONFIG_TIMEOUT = 10_000

// Legacy fallback SSH options, used ONLY when tenantCode is unavailable (no
// meta on a terminal `open`, or an unauthenticated ApiClient) and TOFU host-key
// checking cannot be namespaced per tenant. The normal path (repo-sync.ts,
// git-credential-setup.ts, terminal-session.ts) uses `resolveKnownHostsPath`
// (src/utils/known-hosts-store.ts) + `-o StrictHostKeyChecking=accept-new` so
// host-key changes ARE detected. Do not use these flags directly for a new
// git-over-ssh call site — that would silently skip MITM detection.
export const SSH_NO_HOST_CHECK_FLAGS = '-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null'

// === Graceful shutdown drain (replica lifecycle, phase 3) ===
// On SIGTERM/SIGINT the agent must finish any in-flight command before releasing
// its replica slot (POST .../agent/instances/self/release) — releasing early would
// let the server re-assign the still-running command to another replica and
// execute it twice (duplicate SSH exec / Ansible run / etc).
/**
 * Max time to wait for in-flight commands to drain before giving up on a
 * graceful release. Chosen to roughly cover CHAT_TIMEOUT (5 minutes) for
 * in-flight chat commands. CHAT_TOOL_EXECUTION_TIMEOUT (30 minutes) can still
 * exceed this — an accepted residual limit. Those long-running cases fall
 * through to the existing 90-second server-side heartbeat-timeout reclaim
 * instead of an explicit release.
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 300_000 // 5 minutes
/**
 * Stop Playwright before the drain deadline: SIGINT -> SIGKILL -> forced
 * resolution takes at most SIGKILL_GRACE_MS (5s) + FORCE_RESOLVE_AFTER_SIGKILL_MS
 * (5s). Keep this 10s stop allowance checked against the real executor constants
 * by the shutdown margin invariant test (avoids importing the executor here).
 * Every Playwright preparation request and step upload checks shutdown first.
 * After abort, only one in-flight request (preparation or evidence upload),
 * the final status request, and transport submitResult must finish before
 * the command leaves inFlightCommands.
 * Each uses API_MAX_RETRIES total attempts plus exponential backoff before all
 * but the last attempt; jitter only reduces those delays. Currently each costs
 * at most 3 * 10s + 1s + 2s = 33s, giving 10s + 3 * 33s + 10s = 119s.
 * The final 10s covers drain polling, local cleanup, and scheduling overhead.
 */
export const PLAYWRIGHT_SHUTDOWN_ABORT_MARGIN_MS = 10_000 + 3 * (
  API_MAX_RETRIES * API_REQUEST_TIMEOUT + API_BASE_DELAY_MS * (2 ** Math.max(0, API_MAX_RETRIES - 1) - 1)
) + 10_000
/** Poll interval while waiting for in-flight commands to finish draining. */
export const SHUTDOWN_DRAIN_POLL_INTERVAL_MS = 250
/**
 * Drain budget for the forked multi-project-per-host path (ChildProcessManager /
 * project-worker.ts).
 *
 * This used to be a separate, much smaller budget (6000ms), sized on the
 * assumption that the forked-worker path was a niche "multiple projects on
 * one developer host" scenario where replica-limit contention was unlikely.
 * That assumption was wrong: `agent-runner.ts`'s `startAgent()` unconditionally
 * uses `ChildProcessManager` (`getProjectList()` + "Always use
 * ChildProcessManager for dynamic project management") once any local config
 * file exists — i.e. the steady state after any project has ever been
 * registered/configured, which persists even inside Docker/K8s containers via
 * a mounted config dir. So this is actually the drain budget for the
 * common/default deployment path, not a narrow one, and must give in-flight
 * commands the same protection as the single-project (`--token`+`--apiUrl`)
 * path. Kept as its own named constant (rather than call sites reusing
 * SHUTDOWN_DRAIN_TIMEOUT_MS directly) purely for documentation clarity at the
 * fork-path call sites; it must stay equal to SHUTDOWN_DRAIN_TIMEOUT_MS.
 */
export const FORK_SHUTDOWN_DRAIN_TIMEOUT_MS = SHUTDOWN_DRAIN_TIMEOUT_MS
/** Timeout for the POST .../agent/instances/self/release call made at the end of a graceful shutdown. */
export const AGENT_RELEASE_REQUEST_TIMEOUT_MS = 3_000
/**
 * Timeout passed to `Sentry.flush()` (see sentry.ts's `flushSentry`), called
 * after releaseSelf() at the end of a forked worker's graceful exit. Named so
 * CHILD_PROCESS_STOP_TIMEOUT_MS's invariant test can reference the real value
 * directly instead of a hardcoded literal.
 */
export const SENTRY_FLUSH_TIMEOUT_MS = 2_000

/**
 * Extra seconds of grace period beyond the in-flight-command drain
 * (SHUTDOWN_DRAIN_TIMEOUT_MS) budgeted for the releaseSelf() call and process
 * exit overhead at the end of a graceful shutdown. Shared by every
 * deployment mode that needs to derive its own stop/terminate grace period
 * from the drain timeout — Kubernetes' `terminationGracePeriodSeconds`
 * (manifest-generator.ts), Docker's `docker stop --time`
 * (docker-supervisor.ts), and the forked-worker parent's
 * `CHILD_PROCESS_STOP_TIMEOUT_MS` (below) — so they cannot silently drift
 * apart from each other or from SHUTDOWN_DRAIN_TIMEOUT_MS itself.
 */
export const SHUTDOWN_GRACE_PERIOD_MARGIN_SECONDS = 20
/**
 * Grace period (seconds) derived from SHUTDOWN_DRAIN_TIMEOUT_MS plus the
 * margin above. Equals 320 with the current constants (300s drain + 20s
 * margin). Consumers that need it in milliseconds should multiply by 1000
 * rather than re-deriving from SHUTDOWN_DRAIN_TIMEOUT_MS separately.
 */
export const SHUTDOWN_GRACE_PERIOD_SECONDS =
  Math.ceil(SHUTDOWN_DRAIN_TIMEOUT_MS / 1000) + SHUTDOWN_GRACE_PERIOD_MARGIN_SECONDS

// Child process management
export const CHILD_PROCESS_MAX_RESTARTS = 5
export const CHILD_PROCESS_RESTART_DELAY_MS = 5000
/**
 * How long the parent waits for a forked worker to exit on its own (via the
 * graceful 'shutdown' IPC message) before SIGKILLing it.
 *
 * Must comfortably exceed the forked worker's own worst-case graceful-exit
 * chain (see `handleGracefulExit` in project-worker.ts): drain
 * (FORK_SHUTDOWN_DRAIN_TIMEOUT_MS) + releaseSelf() HTTP call
 * (AGENT_RELEASE_REQUEST_TIMEOUT_MS) + Sentry flush (SENTRY_FLUSH_TIMEOUT_MS).
 * See the "constant invariants" describe block in
 * __tests__/child-process-manager.spec.ts, which asserts the
 * FORK_SHUTDOWN_DRAIN_TIMEOUT_MS + AGENT_RELEASE_REQUEST_TIMEOUT_MS +
 * SENTRY_FLUSH_TIMEOUT_MS < CHILD_PROCESS_STOP_TIMEOUT_MS relationship so it
 * cannot silently drift out of sync again.
 *
 * IMPORTANT — direction of the margin vs. SHUTDOWN_GRACE_PERIOD_SECONDS:
 * this parent process (ChildProcessManager runs in the host/CLI process, not
 * inside a forked child) is itself the thing an outer orchestrator sends
 * SIGTERM to — e.g. Kubernetes sends SIGTERM to this very process and, after
 * `terminationGracePeriodSeconds` (derived from SHUTDOWN_GRACE_PERIOD_SECONDS,
 * see manifest-generator.ts), SIGKILLs it. If CHILD_PROCESS_STOP_TIMEOUT_MS
 * (the point at which THIS process gives up waiting on a wedged forked
 * worker and SIGKILLs it) were set equal to or greater than that same
 * outer deadline, the outer SIGKILL could land while this process is still
 * inside stopAll()/stopProject() (or its own post-loop cleanup) — abandoning
 * that cleanup instead of letting it finish. So, unlike Docker's
 * `docker stop --time` timer in docker-supervisor.ts (which bounds a
 * SEPARATE, ancestor-level process's own wait and legitimately adds margin
 * on TOP of SHUTDOWN_GRACE_PERIOD_SECONDS to outlast it), this constant must
 * leave margin BELOW SHUTDOWN_GRACE_PERIOD_SECONDS instead: it fires 10s
 * before the outer orchestrator's own SIGKILL deadline, so this process has
 * a window to finish giving up on the child and exit cleanly first.
 */
export const CHILD_PROCESS_STOP_TIMEOUT_MS = SHUTDOWN_GRACE_PERIOD_SECONDS * 1000 - 10_000

// Token watcher
export const TOKEN_WATCH_INTERVAL_MS = 5000

// WebSocket reconnect
// Shared defaults reused by every reconnecting WebSocket client (AppSync, terminal,
// vscode tunnel) so the three per-feature constants files stay in lockstep instead of
// each restating the same literals.
// Infinity: the agent should never give up reconnecting from a transient network outage.
// Combine with WS_RECONNECT_MAX_DELAY_MS to cap the exponential backoff.
export const INFINITE_RECONNECT_RETRIES = Number.POSITIVE_INFINITY
export const DEFAULT_WS_RECONNECT_BASE_DELAY_MS = 1000

export const APPSYNC_MAX_RECONNECT_RETRIES = INFINITE_RECONNECT_RETRIES
export const APPSYNC_RECONNECT_BASE_DELAY_MS = DEFAULT_WS_RECONNECT_BASE_DELAY_MS
export const WS_RECONNECT_MAX_DELAY_MS = 60_000

// Number of consecutive connection attempts that close WITHOUT ever reaching
// connection_ack before the AppSync subscriber escalates to a loud ERROR and
// fires its onPersistentFailure callback. This is a signal-agnostic safety net:
// a handshake rejection (HTTP 401 during the WS upgrade, which never yields a
// parsed message) and a post-connect failure both manifest as "closed without
// ack", so this catches invalid/expired/empty tokens and a Lambda authorizer
// that is not enabled for the environment — without the false positives of
// substring-matching downstream error payloads. Reconnection is NOT stopped
// (transient outages / rollout lag self-heal); the escalation only makes the
// degraded state visible. The exact close/HTTP/message shape of an authorizer
// rejection must be confirmed in dev verification (A8) and this threshold
// tuned accordingly.
export const APPSYNC_CONNECT_FAILURE_ESCALATION_THRESHOLD = 5

// Close code the API gateway uses (api/src/agent/common/base-web.gateway.ts:
// WS_CLOSE_CODE_AUTH_REJECTED) when it closes a connection due to a permanent
// authentication rejection (invalid/expired token, or Agent ID token-binding
// mismatch) rather than a transient drop. Infinite reconnect retries above exist
// specifically for transient network outages; retrying with the SAME rejected
// credentials would just repeat the same rejection forever, so this code must be
// kept in sync with the server-side value.
export const WS_CLOSE_CODE_AUTH_REJECTED = 4001

// WebSocket heartbeat (ping/pong)
// Without an application-level ping, an idle WebSocket that is silently dropped by a
// load balancer (e.g. ALB idle timeout) never fires a 'close' event on the client, so
// the connection becomes a half-open "zombie" and the reconnect logic never runs.
//
// Dead-detection uses the ws-standard "isAlive" single-interval method (the same one
// used on the API gateway side): on each WS_HEARTBEAT_INTERVAL_MS tick, if no pong has
// been received since the previous tick the missed counter is incremented; once it
// reaches WS_PONG_MAX_MISSED consecutive misses the socket is terminated (which fires
// 'close' and triggers reconnect). A single missed pong therefore does NOT terminate,
// which removes the event-loop-stall false positive of the old per-ping setTimeout timer.
// The interval must be well below the ALB idle timeout (3600s in this deployment).
export const WS_HEARTBEAT_INTERVAL_MS = 30_000
// Number of consecutive missed pongs tolerated before the connection is considered dead.
export const WS_PONG_MAX_MISSED = 3

// Registration retry (persistent)
// register() failures used to leave the process in a silent zombie state.
// Retry forever with exponential backoff + jitter, capped at REGISTER_RETRY_MAX_DELAY_MS.
// 401/403 use a longer floor (REGISTER_AUTH_ERROR_DELAY_MS) to avoid hammering the server
// when the token is permanently invalid.
export const REGISTER_RETRY_BASE_DELAY_MS = 1_000
export const REGISTER_RETRY_MAX_DELAY_MS = 60_000
export const REGISTER_AUTH_ERROR_DELAY_MS = 5 * 60 * 1000

// Standby retry interval for multi-replica deployments. A replica that could
// not claim a slot (the plan's replica limit is already satisfied) re-requests
// admission at this interval. Kept close to the heartbeat timeout so a slot
// left by a crashed replica is picked up promptly, without polling so often
// that N standby replicas turn into a request flood.
export const REPLICA_STANDBY_RETRY_DELAY_MS = 30_000


// Docker log streaming constants shared between DockerSupervisor and project-image-builder.
// MAX_SESSION_LOG_BYTES caps total in-memory log kept for S3 upload per session.
// MAX_LOG_CHUNK_BYTES must stay ≤ SubmitLogChunkDto.text @MaxLength (100,000 bytes).
// DOCKER_LOG_FLUSH_INTERVAL_MS controls how often buffered output is sent to the API.
// DOCKER_BUILD_ERROR_MAX_BYTES caps the build-error file written to the project config dir.
export const DOCKER_MAX_SESSION_LOG_BYTES = 2 * 1024 * 1024
export const DOCKER_MAX_LOG_CHUNK_BYTES = 100_000
export const DOCKER_LOG_FLUSH_INTERVAL_MS = 1_000
export const DOCKER_BUILD_ERROR_MAX_BYTES = 3_000

// Docker marker filenames written to the per-project config dir to coordinate
// image build state between the in-container agent and the host DockerSupervisor.
export const DOCKER_MARKER_BUILT_HASH = 'docker-built-hash'
export const DOCKER_MARKER_REBUILD_NEEDED = 'docker-rebuild-needed'
export const DOCKER_MARKER_CUSTOMIZATION_HASH = 'docker-customization-hash'
export const DOCKER_MARKER_REGISTERED_AGENT_ID = 'docker-registered-agent-id'
// Failure reason recorded for the administrator: written by the host
// DockerSupervisor when `docker build` fails, and by the in-container agent
// when the per-project Dockerfile cannot even be generated. The next container
// start reports it to the API as `dockerBuildError` and deletes the file.
export const DOCKER_MARKER_BUILD_ERROR = 'docker-build-error'

// Exit code used by the in-container agent to signal "update complete, rebuild image"
// Must be distinct from 0 (clean stop) and 1 (error) to avoid false restarts on SIGINT.
export const DOCKER_UPDATE_EXIT_CODE = 42

// Exit code used by the in-container agent to signal "restart this project's container only"
// Used when Docker customization changes or a reboot is requested for a single project.
export const DOCKER_RESTART_EXIT_CODE = 43

// Graceful update deferral
export const UPDATE_BUSY_WAIT_TIMEOUT_MS = 5 * 60 * 1000 // 5 minutes max wait for busy agents
export const UPDATE_BUSY_POLL_INTERVAL_MS = 3_000          // poll every 3 seconds
export const UPDATE_FORCED_BUSY_WAIT_TIMEOUT_MS = 30_000   // 30 seconds for forced updates
export const BUSY_QUERY_TIMEOUT_MS = 5_000                  // 5 seconds for IPC busy query

// Delayed restart (reboot / update / docker rebuild)
export const DELAYED_RESTART_MS = 1_000

// AppSync notification action names
export const NOTIFICATION_ACTION = {
  AGENT_COMMAND: 'agent-command',
  CONFIG_UPDATE: 'config-update',
  ALERT_CREATED: 'alert-created',
  AGENT_LOG: 'agent-log',
} as const

// CLI flag constants
export const CLI_FLAG_VERBOSE = '--verbose'
export const CLI_FLAG_NO_DOCKER = '--no-docker'
export const CLI_FLAG_NO_DOCKERFILE_SYNC = '--no-dockerfile-sync'
export const CLI_FLAG_NO_IMAGE_PULL = '--no-image-pull'
// 自動アップデートは opt-in（既定 OFF）。commander は `--no-x` だけを登録すると
// 未指定時の opts.x を true にしてしまうため、肯定フラグを併せて登録して
// 「未指定 / 明示 ON / 明示 OFF」の三状態を作る（cli.integration.spec.ts で実測固定）。
export const CLI_FLAG_AUTO_UPDATE = '--auto-update'
export const CLI_FLAG_NO_AUTO_UPDATE = '--no-auto-update'

// === Tailscale sidecar (SSH connectivity via a customer tailnet) ===
// See admin-docs docs/specifications/ssh-tailscale-support.md, section 2
// ("アーキテクチャ概要"). The sidecar is added to the oneshot ECS task
// definition only when `connectionType: 'tailscale'` support is enabled for
// that ECS execution agent; existing (non-Tailscale) task definitions are
// unaffected.
/** Container name of the Tailscale sidecar in the oneshot ECS task definition. */
export const TAILSCALE_SIDECAR_CONTAINER_NAME = 'tailscale'
/** Image the Tailscale sidecar container runs. */
export const TAILSCALE_SIDECAR_IMAGE = 'tailscale/tailscale'
/**
 * Default SOCKS5 port the sidecar's `tailscaled --tun=userspace-networking
 * --socks5-server=localhost:<port>` listens on. Overridable per SSH host via
 * `SshExecCredential.socksPort` (design doc section 3) to avoid collisions
 * when multiple tailnets are in play.
 */
export const TAILSCALE_SOCKS_PORT = 1055
/**
 * Env var name used to inject the Tailscale authkey into the sidecar
 * container via RunTask `containerOverrides` — never written to the task
 * definition itself (design doc section 4, "認証情報の非露出"). Must never be
 * logged.
 */
export const TAILSCALE_AUTHKEY_ENV_VAR = 'TS_AUTHKEY'

// === Container-internal paths (must match the agent image's layout) ===
/**
 * Writable workspace root inside the agent container.
 *
 * The agent image sets `WORKDIR /workspace`, so three independent places have
 * to agree on this value: the oneshot shell executor's fallback cwd, the ECS
 * task definition's writable volume mount point (required when
 * `readonlyRootFilesystem` is set), and the docker volume builder's project
 * mount base. They were literals in three files; changing the image's WORKDIR
 * while missing one of them produces a container that starts fine and then
 * fails on the first write, with no compile-time signal.
 */
export const CONTAINER_WORKSPACE_ROOT = '/workspace'

/** Container-internal base path for project directories. */
export const CONTAINER_PROJECTS_BASE = `${CONTAINER_WORKSPACE_ROOT}/projects`

/**
 * Container-internal directory a project's host directory is mounted at.
 *
 * The three service installers (linux / darwin / win32) each built this string
 * themselves while the docker volume builder derived it from
 * {@link CONTAINER_PROJECTS_BASE}. The generated `-v <host>:<this>:rw` flag and
 * the mount the agent actually expects must match exactly, and a mismatch
 * surfaces only at run time as an empty project directory.
 */
export function getContainerProjectDir(projectCode: string): string {
  return `${CONTAINER_PROJECTS_BASE}/${projectCode}`
}

/**
 * Home directory of the non-root user inside the agent container.
 *
 * The docker volume builder mounts `~/.claude`, `~/.codex` and the project's
 * metadata dir relative to this path, and the three service installers emit
 * the same `-v` / `-e HOME=` flags into their generated wrapper scripts. All
 * four have to agree with the image's user, and a mismatch means the agent
 * reads a different path than the one that was mounted — the container starts
 * and the files are simply not there.
 */
export const CONTAINER_HOME = '/home/node'

/**
 * Per-project agent config dir inside the container.
 *
 * The host side (`projectConfigHostDir`) is bind-mounted here and the agent is
 * pointed at it via `AI_SUPPORT_AGENT_CONFIG_DIR`. The mount target and the
 * env var must be the same string; they were derived separately in four
 * places.
 */
export const CONTAINER_AGENT_CONFIG_DIR = `${CONTAINER_HOME}/.ai-support-agent`

/**
 * Largest step screenshot (decoded bytes) the API accepts. Must equal the API's
 * `MAX_SCREENSHOT_SIZE` (api `src/common/constants.ts`, 5 MiB): the API rejects a
 * larger screenshot, and its step-report body cap (8mb) is sized from that
 * value, so an oversized screenshot makes the API drop the WHOLE step report
 * ("request entity too large") instead of just the image.
 *
 * Enforced wherever a step screenshot is sent: the Playwright preload and the
 * MCP `report_test_step` tool fall back from a fullPage capture to a viewport
 * capture and send nothing if that is still too large, and
 * `parsePlaywrightJsonOutput` drops any screenshot above it (covers specs whose
 * own attachments are mapped positionally).
 */
export const E2E_STEP_SCREENSHOT_MAX_BYTES = 5 * 1024 * 1024
