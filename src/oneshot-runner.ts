/**
 * Oneshot runner (ECS container mode).
 *
 * When the CLI starts with AGENT_MODE=oneshot (set via containerOverrides at
 * ECS RunTask time), it does NOT run the resident agent flow. Instead it:
 *   getCommand(COMMAND_ID) -> executeCommand -> submitResult -> exit
 *
 * There is no AppSync subscription, no heartbeat, and no register call.
 * Authentication uses the short-lived oneshot token (AGENT_ONESHOT_TOKEN)
 * scoped to the single COMMAND_ID. The token value is never logged.
 */

import { ApiClient } from './api-client'
import { executeCommand } from './commands'
import { CONTAINER_WORKSPACE_ROOT, ONESHOT_ENV_VARS } from './constants'
import { logger } from './logger'
import { loadPendingResults, savePendingResult, removePendingResult } from './pending-result-store'
import { type AgentCommand, type AgentCommandType, type CommandResult, errorResult } from './types'
import { getErrorMessage } from './utils'
import { markWorklogDisabled } from './worklog/agent-run-marker'

/**
 * Command types the ECS oneshot runner is allowed to execute (Phase 1:
 * `execute_command`; Phase 3: `server_setup_exec` for the ECS dispatch mode
 * of the server setup feature — see admin-docs `docs/features/server-setup.md`;
 * `ssh_exec` for the ad-hoc SSH command execution used by the chat
 * `execute_ssh_command` tool's ECS oneshot dispatch path, including
 * Tailscale SOCKS5 routing — see admin-docs
 * `docs/specifications/ssh-tailscale-support.md`).
 * The API only dispatches these types to ECS execution agents, but the
 * runner enforces the same allowlist defensively: a mis-dispatched `chat` /
 * `e2e_test` / `file_*` would otherwise run with a near-empty execution
 * context (no projectDir/mcpConfigPath/serverConfig/browser callbacks) and
 * silently misbehave. Anything outside this set is rejected up front.
 */
const ONESHOT_SUPPORTED_COMMAND_TYPES: ReadonlySet<AgentCommandType> = new Set<AgentCommandType>([
  'execute_command',
  'server_setup_exec',
  'ssh_exec',
])

/**
 * Working directory for `execute_command` in the container. The ECS image
 * sets WORKDIR /workspace; fall back to that when the shell executor would
 * otherwise default to an undefined cwd.
 */
const ONESHOT_DEFAULT_CWD = CONTAINER_WORKSPACE_ROOT

const REQUIRED_ENV_KEYS = [
  ONESHOT_ENV_VARS.COMMAND_ID,
  ONESHOT_ENV_VARS.AGENT_ID,
  ONESHOT_ENV_VARS.TENANT_CODE,
  ONESHOT_ENV_VARS.PROJECT_CODE,
  ONESHOT_ENV_VARS.API_BASE_URL,
  ONESHOT_ENV_VARS.AGENT_ONESHOT_TOKEN,
] as const

interface OneshotEnv {
  commandId: string
  agentId: string
  tenantCode: string
  projectCode: string
  apiBaseUrl: string
  token: string
}

/**
 * Read and validate the oneshot environment.
 * Missing variables are a clear fatal error (no fallback).
 */
export function readOneshotEnv(env: NodeJS.ProcessEnv = process.env): OneshotEnv {
  const missing = REQUIRED_ENV_KEYS.filter((key) => !env[key])
  if (missing.length > 0) {
    throw new Error(`Oneshot mode requires environment variables: ${missing.join(', ')}`)
  }
  return {
    commandId: env[ONESHOT_ENV_VARS.COMMAND_ID] as string,
    agentId: env[ONESHOT_ENV_VARS.AGENT_ID] as string,
    tenantCode: env[ONESHOT_ENV_VARS.TENANT_CODE] as string,
    projectCode: env[ONESHOT_ENV_VARS.PROJECT_CODE] as string,
    apiBaseUrl: env[ONESHOT_ENV_VARS.API_BASE_URL] as string,
    token: env[ONESHOT_ENV_VARS.AGENT_ONESHOT_TOKEN] as string,
  }
}

/**
 * Run exactly one command and return the process exit code
 * (0 = executed and submitted successfully, 1 = any failure).
 */
export async function runOneshot(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let oneshotEnv: OneshotEnv
  try {
    oneshotEnv = readOneshotEnv(env)
  } catch (error) {
    logger.error(`[oneshot] ${getErrorMessage(error)}`)
    return 1
  }

  const { commandId, agentId, tenantCode, projectCode, apiBaseUrl } = oneshotEnv
  logger.info(`[oneshot] Starting oneshot execution: commandId=${commandId} agentId=${agentId}`)

  let client: ApiClient
  try {
    // oneshot は稼働枠（AGENT_INSTANCE）を持たないため、レプリカ識別ヘッダーを送らない。
    // 送るとサーバー側のクレーム機構に巻き込まれ、コマンド取得が常に 409 になる。
    client = new ApiClient(apiBaseUrl, oneshotEnv.token, {
      withoutReplicaIdentity: true,
    })
  } catch (error) {
    logger.error(`[oneshot] Failed to initialize API client: ${getErrorMessage(error)}`)
    return 1
  }
  // The oneshot token uses the same "{tenantCode}:{tokenId}:{secret}" format
  // as resident agent tokens, so the ApiClient constructor already derives a
  // tenant code from it. TENANT_CODE from the environment is still applied
  // explicitly as the authoritative value (dispatch injects both together).
  client.setTenantCode(tenantCode)
  client.setProjectCode(projectCode)

  let persistServerSetupResult = false
  const submit = async (result: CommandResult): Promise<boolean> => {
    if (persistServerSetupResult) {
      savePendingResult(commandId, agentId, result, apiBaseUrl, oneshotEnv.token, tenantCode, undefined, client.getServerSetupInstanceId(commandId))
      // Retry the same result/proof, never the command. ECS task storage can be
      // ephemeral, so perform bounded retries before giving up this container.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await client.submitResult(commandId, result, agentId)
          removePendingResult(commandId)
          return true
        } catch {
          // No response bodies or credentials in logs.
        }
      }
      logger.error('[oneshot] Failed to submit server setup result; retained for recovery')
      return false
    }
    try {
      await client.submitResult(commandId, result, agentId)
      return true
    } catch (error) {
      logger.error(`[oneshot] Failed to submit result: ${getErrorMessage(error)}`)
      return false
    }
  }

  const pending = loadPendingResults().find(item => item.commandId === commandId &&
    item.agentId === agentId && item.tenantCode === tenantCode &&
    item.apiUrl === apiBaseUrl && item.token === oneshotEnv.token)
  if (pending) {
    persistServerSetupResult = true
    if (pending.serverSetupInstanceId) client.restoreServerSetupInstance(commandId, pending.serverSetupInstanceId)
    const submitted = await submit(pending.result)
    return submitted && pending.result.success ? 0 : 1
  }

  let command: AgentCommand
  try {
    command = await client.getCommand(commandId, agentId)
  } catch (error) {
    const message = `Failed to fetch command ${commandId}: ${getErrorMessage(error)}`
    logger.error(`[oneshot] ${message}`)
    // Best effort: let the API mark the work command as failed right away
    // instead of waiting for the timeout sweep.
    await submit(errorResult(message))
    return 1
  }

  if (!ONESHOT_SUPPORTED_COMMAND_TYPES.has(command.type)) {
    const supported = [...ONESHOT_SUPPORTED_COMMAND_TYPES].join(', ')
    const message = `Command type "${command.type}" is not supported in ECS oneshot mode (supported: ${supported})`
    logger.error(`[oneshot] ${message}`)
    // Submit as a visible failure rather than running with an incomplete
    // execution context and misbehaving silently.
    await submit(errorResult(message))
    return 1
  }

  // execute_command's shell executor falls back to os.homedir() when cwd is
  // absent; pin it to the container's working dir for predictable behavior.
  const payload = { ...command.payload }
  if (payload.cwd === undefined || payload.cwd === null || payload.cwd === '') {
    payload.cwd = ONESHOT_DEFAULT_CWD
  }

  persistServerSetupResult = command.type === 'server_setup_exec'
  logger.info(`[oneshot] Executing command: type=${command.type}`)
  const result = await executeCommand(command.type, payload, {
    commandId,
    client,
    agentId,
    tenantCode,
    projectCode,
  })

  const submitted = await submit(result)
  if (!submitted) return 1

  if (!result.success) {
    logger.error('[oneshot] Command execution failed; result submitted')
    return 1
  }
  logger.success('[oneshot] Command executed and result submitted')
  return 0
}

/**
 * Entry-point wrapper used by src/index.ts: runs the oneshot flow and exits
 * the process with the resulting code. Any unexpected rejection is converted
 * into exit code 1 — a container that never exits would only be reclaimed by
 * the slow timeout sweep. The runner is injectable for tests.
 */
export async function runOneshotFromEnv(runner: () => Promise<number> = runOneshot): Promise<void> {
  // Oneshot mode does not go through startAgent, so mark this process (and
  // everything it spawns) as an agent run here, before the command executes.
  markWorklogDisabled(process.env)
  let exitCode = 1
  try {
    exitCode = await runner()
  } catch (error) {
    logger.error(`[oneshot] Fatal error: ${getErrorMessage(error)}`)
    exitCode = 1
  }
  process.exit(exitCode)
}
