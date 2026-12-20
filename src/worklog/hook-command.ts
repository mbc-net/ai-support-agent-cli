import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'

import { getConfigDir } from '../config-manager'
import { resolveDestination } from './destination'
import { getWorklogDevice } from './device'
import { normalizeGitRemote } from './git-remote'
import { parseWorklogHookInput, WorklogHookInput } from './hook-input'
import { redactEventFields } from './redaction'
import { uuidv7 } from './uuidv7'
import {
  appendJsonLine, hookErrorsPath, isPlainObject, readSmallJsonFile,
  ensureWorklogDir, readSmallFile, sessionsDir, spoolIncomingDir, userConfigPath, WORKLOG_FILE_MODE, writeWorklogJson,
} from './worklog-files'

const execFileAsync = promisify(execFile)
const excludedVariables = [
  'AI_SUPPORT_WORKLOG_DISABLED', 'AI_SUPPORT_CONVERSATION_ID', 'AI_SUPPORT_TENANT_CODE',
  'AI_SUPPORT_TASK_ID', 'AI_SUPPORT_E2E_EXECUTION_ID',
]

async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { cwd, encoding: 'utf8', timeout: 400, maxBuffer: 16 * 1024 },
    )
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}

function firstClaudePrompt(hook: WorklogHookInput): boolean {
  if (hook.tool !== 'claude_code' || hook.kind !== 'prompt' || !hook.transcriptPath) return false
  if (!path.basename(hook.transcriptPath).endsWith(`${hook.sessionId}.jsonl`)) return false
  try {
    const root = fs.realpathSync(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'))
    const transcript = fs.realpathSync(hook.transcriptPath)
    if (!transcript.startsWith(root + path.sep) || transcript !== path.resolve(hook.transcriptPath)) return false
    const result = readSmallFile(transcript, 1024 * 1024)
    if (result.status !== 'ok') return false
    const users = result.raw.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as unknown)
      .filter(value => isPlainObject(value) && value.type === 'user')
    if (users.length !== 1 || !isPlainObject(users[0])) return false
    const [turn] = users
    return turn.sessionId === hook.sessionId && turn.parentUuid === null &&
      isPlainObject(turn.message) && turn.message.content === hook.text
  } catch {
    return false
  }
}

function isResumed(configDir: string, hook: WorklogHookInput): boolean {
  const directory = sessionsDir(configDir)
  const marker = path.join(directory, `${hook.tool}-${hook.sessionId}.origin.json`)
  const existing = readSmallJsonFile(marker)
  if (existing.status === 'ok') return !isPlainObject(existing.value) || existing.value.fresh !== true
  if (existing.status !== 'missing') return true
  const fresh = firstClaudePrompt(hook)
  ensureWorklogDir(directory)
  try {
    fs.writeFileSync(marker, JSON.stringify({ fresh }), { flag: 'wx', mode: WORKLOG_FILE_MODE })
    return !fresh
  } catch (error) {
    if (!isPlainObject(error) || error.code !== 'EEXIST') throw error
    const winner = readSmallJsonFile(marker)
    return winner.status !== 'ok' || !isPlainObject(winner.value) || winner.value.fresh !== true
  }
}

/** Record a hook locally. This command never emits hook output or connects to the network. */
export async function runWorklogHook(source: string, input: unknown, configDir = getConfigDir()): Promise<void> {
  const occurredAt = new Date().toISOString()
  try {
    const config = readSmallJsonFile(userConfigPath(configDir))
    if (config.status === 'missing' || excludedVariables.some(name => process.env[name] !== undefined)) return
    const hook = parseWorklogHookInput(input)
    if (!hook || config.status !== 'ok' || !isPlainObject(config.value)) return
    const sources = config.value.hookSource
    if (!isPlainObject(sources) || sources[hook.tool] !== source) return

    const [repoRoot, rawRemote, gitBranch, gitCommit] = await Promise.all([
      git(hook.cwd, 'rev-parse', '--show-toplevel'),
      git(hook.cwd, 'config', '--get', 'remote.origin.url'),
      git(hook.cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
      git(hook.cwd, 'rev-parse', '--verify', 'HEAD'),
    ])
    const gitRemote = normalizeGitRemote(rawRemote)
    const target = resolveDestination({
      configDir, repoRoot, gitRemote, cwd: hook.cwd, sessionId: hook.sessionId, resumedElsewhere: isResumed(configDir, hook),
    })
    const eventId = uuidv7()
    const event = redactEventFields({
      v: 1, eventId, tool: hook.tool, sessionId: hook.sessionId, turnId: hook.turnId,
      kind: hook.kind, state: hook.kind === 'prompt' ? 'working' : 'done', occurredAt,
      text: hook.text ?? '', textMissing: hook.text === undefined ? true : undefined,
      cwdLabel: path.basename(hook.cwd), gitRemote, gitBranch,
      gitCommit: gitCommit && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(gitCommit) ? gitCommit : undefined,
      ...getWorklogDevice(configDir),
      ...(target.status === 'resolved' ? { destination: target.destination } : { pendingReason: target.pendingReason }),
    })
    const text = new TextDecoder().decode(Buffer.from(event.text).subarray(0, 32 * 1024), { stream: true })
    writeWorklogJson(path.join(spoolIncomingDir(configDir), `${eventId}.json`), { ...event, text })
  } catch {
    try {
      appendJsonLine(hookErrorsPath(configDir), { occurredAt, reason: 'hook_failed' })
    } catch {
      // The hook may run even if its configuration directory is unavailable.
    }
  }
}
