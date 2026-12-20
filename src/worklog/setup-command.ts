import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { escapeXml } from '../cli/service/escape-xml'
import { getConfigDir } from '../config-manager'
import { atomicWriteFile } from '../utils'
import { CredentialStore } from '../vault/credential-store'
import { getWorklogDevice } from './device'
import { worklogApiOrigin } from './sync-command'
import { readWorklogRetry } from './sync-retry'
import { readWorklogRetention } from './spool-retention'
import { readTranscriptSyncStatus } from './transcript-sync'
import {
  endpointPath, hookMissingPath, isPlainObject, readSmallJsonFile,
  schedulePath, spoolBatchesDir, spoolIncomingDir, spoolPendingDir, spoolRejectedDir,
  userConfigPath, writeWorklogJson,
} from './worklog-files'
import { validateRuleFile } from './destination-config'

const LABEL = 'com.ai-support-agent.worklog.sync'

export async function runWorklogLogin(apiUrlInput: string, deviceLabel?: string): Promise<void> {
  const apiUrl = worklogApiOrigin(apiUrlInput)
  const configDir = getConfigDir()
  const existing = readSmallJsonFile(endpointPath(configDir))
  if (existing.status !== 'missing' && (existing.status !== 'ok' || !isPlainObject(existing.value) || existing.value.apiUrl !== apiUrl)) {
    throw new Error('Use a separate configuration directory for a different worklog API origin')
  }
  if (process.stdin.isTTY) throw new Error('Pass the worklog PAT through non-interactive standard input')
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk
    if (input.length > 4096) throw new Error('Invalid worklog PAT')
  }
  const token = input.trim()
  if (!/^[A-Za-z0-9._~+/=:-]{16,4096}$/.test(token)) throw new Error('Invalid worklog PAT')
  await new CredentialStore('ai-support-agent-worklog', 'AI Support Agent Worklog').saveSecret(apiUrl, token)
  getWorklogDevice(configDir, deviceLabel)
  writeWorklogJson(endpointPath(configDir), { apiUrl })
}

export function buildWorklogLaunchAgent(runtime: readonly string[], environment: Record<string, string>): string {
  const value = (text: string) => `<string>${escapeXml(text)}</string>`
  const argumentsXml = [...runtime, 'worklog', 'sync'].map(value).join('')
  const environmentXml = Object.entries(environment).map(([key, entry]) => `<key>${escapeXml(key)}</key>${value(entry)}`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${value(LABEL)}
<key>ProgramArguments</key><array>${argumentsXml}</array>
<key>EnvironmentVariables</key><dict>${environmentXml}</dict>
<key>StartInterval</key><integer>300</integer>
</dict></plist>
`
}

function registerLaunchAgent(plist: string): void {
  const folder = path.join(os.homedir(), 'Library', 'LaunchAgents')
  fs.mkdirSync(folder, { recursive: true })
  const file = path.join(folder, `${LABEL}.plist`)
  const domain = `gui/${process.getuid?.()}`
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined
  if (previous !== undefined && previous !== plist) throw new Error('An existing worklog launch agent uses different settings')
  if (previous === undefined) atomicWriteFile(file, plist)
  try {
    execFileSync('/bin/launchctl', ['print', `${domain}/${LABEL}`], { stdio: 'ignore', timeout: 5000 })
  } catch {
    try {
      execFileSync('/bin/launchctl', ['bootstrap', domain, file], { stdio: 'ignore', timeout: 10000 })
    } catch {
      if (previous === undefined) fs.rmSync(file, { force: true })
      throw new Error('Unable to register worklog sync in the current macOS GUI login session')
    }
  }
}

export function runWorklogInstall(source: string): void {
  if (process.platform !== 'darwin') throw new Error('Worklog installation currently requires macOS')
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(source)) throw new Error('Specify a valid worklog hook source')
  const configDir = getConfigDir()
  const endpoint = readSmallJsonFile(endpointPath(configDir))
  if (endpoint.status !== 'ok' || !isPlainObject(endpoint.value) || typeof endpoint.value.apiUrl !== 'string') {
    throw new Error('Run worklog login before installing periodic sync')
  }
  worklogApiOrigin(endpoint.value.apiUrl)
  const configPath = userConfigPath(configDir)
  const existing = readSmallJsonFile(configPath)
  const settings = existing.status === 'missing' ? { version: 1, rules: [] } : existing.status === 'ok' ? existing.value : undefined
  if (!isPlainObject(settings) || !validateRuleFile(settings, true).ok) throw new Error('Invalid worklog configuration')
  const environment = {
    AI_SUPPORT_AGENT_CONFIG_DIR: configDir,
    CLAUDE_CONFIG_DIR: path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')),
    CODEX_HOME: path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')),
  }
  const cliPath = fs.realpathSync(process.argv[1])
  const plist = buildWorklogLaunchAgent([process.execPath, cliPath], environment)
  registerLaunchAgent(plist)
  writeWorklogJson(schedulePath(configDir), environment)
  const sources = isPlainObject(settings.hookSource) ? settings.hookSource : {}
  writeWorklogJson(configPath, { ...settings, hookSource: { ...sources, claude_code: source, codex: source } })
}

function countJsonFiles(dir: string): number {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.json')).length : 0
}

export function runWorklogStatus(): void {
  const configDir = getConfigDir()
  const endpoint = readSmallJsonFile(endpointPath(configDir))
  const retry = readWorklogRetry()
  const now = Date.now()
  const deferred = retry && endpoint.status === 'ok' && isPlainObject(endpoint.value) &&
    endpoint.value.apiUrl === retry.origin && retry.retryAt > now && retry.retryAt - now <= 60 * 60 * 1000
  const incoming = spoolIncomingDir(configDir)
  const pending = fs.existsSync(incoming) ? fs.readdirSync(incoming).filter(name => {
    if (!name.endsWith('.json')) return false
    const event = readSmallJsonFile(path.join(incoming, name))
    return event.status === 'ok' && isPlainObject(event.value) && typeof event.value.pendingReason === 'string'
  }).length : 0
  process.stdout.write(`${JSON.stringify({
    configured: readSmallJsonFile(userConfigPath(configDir)).status === 'ok',
    endpointConfigured: endpoint.status === 'ok',
    scheduleConfigured: readSmallJsonFile(schedulePath(configDir)).status === 'ok',
    queued: countJsonFiles(incoming) - pending,
    pending: pending + countJsonFiles(spoolPendingDir(configDir)),
    rejected: countJsonFiles(spoolRejectedDir(configDir)),
    retentionDrops: readWorklogRetention(),
    transcripts: readTranscriptSyncStatus(configDir),
    nextRetryAt: deferred ? new Date(retry.retryAt).toISOString() : null,
    batches: countJsonFiles(spoolBatchesDir(configDir)),
    hookCliMissing: fs.existsSync(hookMissingPath(configDir)),
  }, null, 2)}\n`)
}
