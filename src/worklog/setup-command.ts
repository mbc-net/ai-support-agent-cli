import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { escapeXml } from '../cli/service/escape-xml'
import { getConfigDir } from '../config-manager'
import { countSkippedGitLinks } from './artifact-git-link'
import { clearArtifactStates, countDroppedArtifactLinks } from './artifact-transcript'
import { atomicWriteFile } from '../utils'
import { bindWorklogOwner, fetchWorklogIdentity, readWorklogIdentityRetry, readWorklogOwner, requireWorklogOwner, WorklogIdentityError } from './account'
import { loadWorklogCredential, saveWorklogCredential, WorklogCredentialUnavailableError } from './credentials'
import { getWorklogDevice } from './device'
import { countDamagedWorklogReceipts, readDamagedReceiptStatus } from './unsent-records'
import {
  isWorklogEventTimeUnverified, readTenantWorklogCooldowns, readWorklogReceiptRetryWaits, worklogApiOrigin,
} from './sync-command'
import { projectCaptureTime, readCaptureClock, readServerClock } from './clock'
import { isWorklogRetryPending, readWorklogRetry } from './sync-retry'
import { acquireWorklogSyncLock } from './sync-lock'
import { readWorklogRetention, WORKLOG_EVENT_FILE } from './spool-retention'
import { readTranscriptStatusSnapshot } from './transcript-sync'
import {
  endpointPath, hookMissingPath, isPlainObject, readSmallJsonFile,
  deferredSyncReceipts, ensureWorklogDir, schedulePath, spoolIncomingDir, spoolPendingDir, spoolRejectedDir, syncLockPath, syncStatePath,
  userConfigPath, writeWorklogJson,
} from './worklog-files'
import { validateRuleFile } from './destination-config'
import { loadUserConfig } from './destination'
import { countUnrecorded } from './unrecorded'
import { display } from './target-command'

const LABEL = 'com.ai-support-agent.worklog.sync'
const MAX_UNMATCHED_DIRECTORIES = 20

export async function runWorklogLogin(apiUrlInput: string, deviceLabel?: string, claimLegacyQueue = false, legacyOwner?: string): Promise<void> {
  const apiUrl = worklogApiOrigin(apiUrlInput)
  if (process.stdin.isTTY) throw new Error('Pass the worklog PAT through non-interactive standard input')
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk
    if (input.length > 4096) throw new Error('Invalid worklog PAT')
  }
  const token = input.trim()
  if (!/^[A-Za-z0-9._~+/=:-]{16,4096}$/.test(token)) throw new Error('Invalid worklog PAT')
  const requestedDir = getConfigDir()
  ensureWorklogDir(requestedDir)
  const configDir = fs.realpathSync(requestedDir)
  const lock = syncLockPath(configDir)
  ensureWorklogDir(path.dirname(lock))
  const release = acquireWorklogSyncLock(lock)
  try {
    const existing = readSmallJsonFile(endpointPath(configDir))
    if (existing.status !== 'missing' && (existing.status !== 'ok' || !isPlainObject(existing.value) || existing.value.apiUrl !== apiUrl)) {
      throw new Error('Use a separate configuration directory for a different worklog API origin')
    }
    requireWorklogOwner(configDir, apiUrl, claimLegacyQueue)
    const identity = await fetchWorklogIdentity(apiUrl, token)
    if (legacyOwner !== undefined && (!claimLegacyQueue || legacyOwner !== identity.userId)) {
      throw new Error('The confirmed legacy owner must match the authenticated user and requires --claim-legacy-queue')
    }
    if (existing.status === 'ok' && readWorklogOwner(configDir, apiUrl) === undefined) {
      // Prefer verifying the installed credential, even when the user has confirmed the owner.
      const previous = await loadWorklogCredential(apiUrl, configDir).catch(error => {
        if (!(error instanceof WorklogCredentialUnavailableError) || legacyOwner === undefined) throw error
        return undefined
      })
      let owner = identity
      if (previous !== undefined && previous !== token) {
        try {
          owner = await fetchWorklogIdentity(apiUrl, previous)
        } catch (error) {
          if (!(error instanceof WorklogIdentityError) || ![401, 403].includes(error.status)) throw error
          if (legacyOwner === undefined) {
            throw new Error('The previous worklog credential was rejected; verify the previous owner and supply --legacy-owner <user-id>')
          }
        }
      }
      if (owner.userId !== identity.userId) throw new Error('Use a separate configuration directory for a different worklog account')
    }
    bindWorklogOwner(configDir, apiUrl, identity.userId)
    await saveWorklogCredential(apiUrl, configDir, token)
    getWorklogDevice(configDir, deviceLabel)
    writeWorklogJson(endpointPath(configDir), { apiUrl })
  } finally {
    release()
  }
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

function launchAgentPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
}

function launchAgentDomain(): string {
  return `gui/${process.getuid?.()}`
}

function launchAgentLoaded(): boolean {
  try {
    execFileSync('/bin/launchctl', ['print', `${launchAgentDomain()}/${LABEL}`], { stdio: 'ignore', timeout: 5000 })
    return true
  } catch (error) {
    // launchctl reports 112 for a missing domain and 113 for a missing service.
    if ([112, 113].includes((error as { status?: number }).status ?? 0)) return false
    throw new Error('Unable to determine worklog launch agent status')
  }
}

function launchAgentOwner(file: string): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error('Invalid worklog launch agent file')
  const output = execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
  })
  const plist: unknown = JSON.parse(output)
  if (!isPlainObject(plist) || plist.Label !== LABEL || !isPlainObject(plist.EnvironmentVariables)
      || typeof plist.EnvironmentVariables.AI_SUPPORT_AGENT_CONFIG_DIR !== 'string') {
    throw new Error('Invalid worklog launch agent configuration')
  }
  return plist.EnvironmentVariables.AI_SUPPORT_AGENT_CONFIG_DIR
}

function existingConfigPath(directory: string): string | undefined {
  try {
    return fs.realpathSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function isLaunchAgentOwner(owner: string | undefined, configDir: string): boolean {
  if (owner === undefined) return false
  if (owner === configDir) return true
  const resolvedOwner = existingConfigPath(owner)
  return resolvedOwner !== undefined && resolvedOwner === configDir
}

function currentScheduleStatus(configDir: string): boolean | null {
  if (process.platform !== 'darwin') return false
  try {
    if (!launchAgentLoaded()) return false
    const owner = launchAgentOwner(launchAgentPath())
    return owner === undefined ? null : isLaunchAgentOwner(owner, configDir)
  } catch {
    // Keep spool diagnostics available when launchd or the plist cannot be inspected.
    return null
  }
}

function withLaunchAgentLock(action: (file: string) => void): void {
  if (process.platform !== 'darwin') throw new Error('Worklog installation currently requires macOS')
  const file = launchAgentPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const release = acquireWorklogSyncLock(`${file}.lock`)
  try {
    action(file)
  } finally {
    release()
  }
}

function registerLaunchAgent(file: string, plist: string): void {
  const previous = launchAgentOwner(file)
  if (previous !== undefined && fs.readFileSync(file, 'utf8') !== plist) {
    throw new Error('An existing worklog launch agent uses different settings. Run worklog uninstall with its current configuration first')
  }
  if (launchAgentLoaded()) {
    if (previous === undefined) throw new Error('A worklog launch agent is loaded without its configuration file')
    return
  }
  if (previous === undefined) atomicWriteFile(file, plist)
  try {
    execFileSync('/bin/launchctl', ['bootstrap', launchAgentDomain(), file], { stdio: 'ignore', timeout: 10000 })
  } catch {
    if (previous === undefined && !launchAgentLoaded()) fs.rmSync(file, { force: true })
    throw new Error('Unable to register worklog sync in the current macOS GUI login session')
  }
}

export function runWorklogInstall(source: string): void {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(source)) throw new Error('Specify a valid worklog hook source')
  const requestedDir = getConfigDir()
  const configDir = existingConfigPath(requestedDir) ?? requestedDir
  const endpoint = readSmallJsonFile(endpointPath(configDir))
  if (endpoint.status !== 'ok' || !isPlainObject(endpoint.value) || typeof endpoint.value.apiUrl !== 'string') {
    throw new Error('Run worklog login before installing periodic sync')
  }
  worklogApiOrigin(endpoint.value.apiUrl)
  withLaunchAgentLock(file => {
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
    registerLaunchAgent(file, plist)
    writeWorklogJson(schedulePath(configDir), environment)
    const sources = isPlainObject(settings.hookSource) ? settings.hookSource : {}
    writeWorklogJson(configPath, { ...settings, hookSource: { ...sources, claude_code: source, codex: source } })
  })
}

/** Stop automatic capture and sync while retaining local rules, the spool and credentials. */
export function runWorklogUninstall(): void {
  const requestedDir = getConfigDir()
  const configDir = existingConfigPath(requestedDir) ?? requestedDir
  withLaunchAgentLock(file => {
    const configPath = userConfigPath(configDir)
    const config = readSmallJsonFile(configPath)
    if (config.status === 'ok' && isPlainObject(config.value) && Object.hasOwn(config.value, 'hookSource')) {
      const settings = { ...config.value }
      delete settings.hookSource
      writeWorklogJson(configPath, settings)
    }
    clearArtifactStates(configDir)

    const owner = launchAgentOwner(file)
    if (isLaunchAgentOwner(owner, configDir)) {
      if (launchAgentLoaded()) {
        execFileSync('/bin/launchctl', ['bootout', `${launchAgentDomain()}/${LABEL}`], { stdio: 'ignore', timeout: 10000 })
        if (launchAgentLoaded()) throw new Error('Worklog launch agent is still loaded')
      }
      fs.rmSync(file, { force: true })
    } else if (owner === undefined && launchAgentLoaded()) {
      throw new Error('Unable to identify the configuration of the loaded worklog launch agent')
    }
    fs.rmSync(schedulePath(configDir), { force: true })
  })
}

function countJsonFiles(dir: string): number {
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => WORKLOG_EVENT_FILE.test(name)).length : 0
}

export function runWorklogStatus(): void {
  const requestedDir = getConfigDir()
  const configDir = existingConfigPath(requestedDir) ?? requestedDir
  const endpoint = readSmallJsonFile(endpointPath(configDir))
  const retry = readWorklogRetry(configDir)
  const clock = readServerClock(configDir)
  const capture = readCaptureClock()
  const projectedNow = projectCaptureTime(clock, capture)
  const now = projectedNow ?? clock?.serverTime ?? Date.now()
  const origin = endpoint.status === 'ok' && isPlainObject(endpoint.value) && typeof endpoint.value.apiUrl === 'string'
    ? endpoint.value.apiUrl : undefined
  const syncRetryAt = projectedNow !== undefined && retry && retry.origin === origin && isWorklogRetryPending(retry, projectedNow)
    ? retry.retryAt : undefined
  const identity = origin ? readWorklogIdentityRetry(configDir, origin, capture) : { remainingMs: 0 }
  const identityRetryAt = identity?.remainingMs && !identity.rebase && projectedNow !== undefined
    ? projectedNow + identity.remainingMs : undefined
  const tenantWaits = origin && projectedNow !== undefined ? [...readTenantWorklogCooldowns(configDir, projectedNow)] : []
  const batchWaits = origin && projectedNow !== undefined ? readWorklogReceiptRetryWaits(configDir, origin, projectedNow) : []
  const { counts: transcriptCounts, waits: transcriptWaits } = origin
    ? readTranscriptStatusSnapshot(configDir, origin, projectedNow)
    : { counts: { waiting: 0, ready: 0, failed: 0, expiresBeforeRetry: 0 }, waits: [] }
  // A sync or identity wait stops the whole sync: the next attempt is when the longest one ends,
  // and no individual wait can be retried before then.
  const gates = [syncRetryAt, identityRetryAt].filter((value): value is number => value !== undefined)
  const individualWaits = [...tenantWaits.map(([, deadline]) => deadline),
    ...batchWaits.map(wait => wait.retryAt), ...transcriptWaits.map(wait => wait.retryAt)]
  const nextRetry = gates.length ? Math.max(...gates) : individualWaits.length ? Math.min(...individualWaits) : undefined
  const formatTime = (time: number | undefined) => time === undefined ? null : new Date(time).toJSON()
  const incoming = spoolIncomingDir(configDir)
  const incomingEvents = fs.existsSync(incoming) ? fs.readdirSync(incoming).filter(name => WORKLOG_EVENT_FILE.test(name)) : []
  const { refs: held, historyUnavailable, unavailableReason } = readDamagedReceiptStatus(configDir)
  let heldByDamagedReceipt = 0
  // Nothing new is sent while the archive history cannot be read.
  let pausedByArchiveHistory = 0
  let heldForUnverifiedTime = 0
  let pending = 0
  const pendingReasons = new Map<string, number>()
  const unmatchedDirectories = new Set<string>()
  const unverifiedDirectories = new Set<string>()
  for (const name of incomingEvents) {
    if (historyUnavailable) {
      pausedByArchiveHistory++
      continue
    }
    if (!held || held.has(name)) {
      heldByDamagedReceipt++
      continue
    }
    const event = readSmallJsonFile(path.join(incoming, name))
    if (event.status !== 'ok' || !isPlainObject(event.value)) continue
    if (clock && isWorklogEventTimeUnverified(event.value, clock, now)) heldForUnverifiedTime++
    else if (typeof event.value.pendingReason === 'string') {
      const { pendingReason, routingContext } = event.value
      pending++
      pendingReasons.set(pendingReason, (pendingReasons.get(pendingReason) ?? 0) + 1)
      if (pendingReason === 'no_matching_rule' && isPlainObject(routingContext) && typeof routingContext.cwd === 'string') {
        const directories = routingContext.unverified === true ? unverifiedDirectories : unmatchedDirectories
        directories.add(display(routingContext.cwd))
      }
    }
  }
  const damagedReceipts = countDamagedWorklogReceipts(configDir)
  const receipt = readSmallJsonFile(syncStatePath(configDir))
  const deferredBatches = deferredSyncReceipts(configDir).length
  const config = readSmallJsonFile(userConfigPath(configDir))
  const user = loadUserConfig(configDir)
  const hookSource = config.status === 'ok' && isPlainObject(config.value) ? config.value.hookSource : undefined
  const gitLinksSkipped = countSkippedGitLinks(configDir)
  process.stdout.write(`${JSON.stringify({
    configured: config.status === 'ok',
    hookEnabled: isPlainObject(hookSource) && ['claude_code', 'codex'].some(tool => typeof hookSource[tool] === 'string'),
    defaultConfigured: user.status === 'ok' && user.file.default !== undefined,
    // What happens to a record that no rule matches. Null when the settings cannot be used.
    unmatched: user.status !== 'ok' ? null : user.file.default ? 'default' : user.file.unmatched ?? 'hold',
    endpointConfigured: endpoint.status === 'ok',
    scheduleConfigured: currentScheduleStatus(configDir),
    queued: incomingEvents.length - pending - heldByDamagedReceipt - heldForUnverifiedTime - pausedByArchiveHistory,
    heldByDamagedReceipt,
    damagedReceiptRefsInvalid: !historyUnavailable && held === undefined,
    archiveHistoryUnavailable: historyUnavailable,
    pausedByArchiveHistory,
    ...(unavailableReason ? { archiveHistoryUnavailableReason: unavailableReason } : {}),
    heldForUnverifiedTime,
    damagedReceipts,
    pending: pending + countJsonFiles(spoolPendingDir(configDir)),
    pendingReasons: Object.fromEntries(pendingReasons),
    unmatchedDirectories: [...unmatchedDirectories].sort().slice(0, MAX_UNMATCHED_DIRECTORIES),
    unmatchedDirectoriesOmitted: Math.max(0, unmatchedDirectories.size - MAX_UNMATCHED_DIRECTORIES),
    // A rule may match, but the directory, its Git remote or its repository could not be read.
    unverifiedDirectories: [...unverifiedDirectories].sort().slice(0, MAX_UNMATCHED_DIRECTORIES),
    unverifiedDirectoriesOmitted: Math.max(0, unverifiedDirectories.size - MAX_UNMATCHED_DIRECTORIES),
    unrecorded: countUnrecorded(configDir),
    // Links to pages beyond the limit of one reply.
    artifactLinksDropped: countDroppedArtifactLinks(configDir),
    // Documents without a link: Git tracks them but `origin/HEAD` is not set or `origin` is on another host, or a limit left them out.
    gitLinksSkipped,
    ...(gitLinksSkipped.noDefaultBranch ? { gitLinksHint: 'run git remote set-head origin --auto in the repository to set its default branch' } : {}),
    rejected: countJsonFiles(spoolRejectedDir(configDir)),
    retentionDrops: readWorklogRetention(configDir),
    transcripts: transcriptCounts,
    nextRetryAt: formatTime(nextRetry),
    retryWaits: {
      serverTimeUnverified: origin !== undefined && projectedNow === undefined,
      sync: formatTime(syncRetryAt),
      identity: formatTime(identityRetryAt),
      identityClockUnavailable: identity === undefined,
      identityWaitRestartsOnSync: identity?.rebase === true,
      identityRemainingMs: identity?.remainingMs ?? null,
      tenantQuotas: tenantWaits.map(([scope, deadline]) => ({ scope, retryAt: formatTime(deadline) })),
      batches: batchWaits.map(wait => ({ ...wait, retryAt: formatTime(wait.retryAt) })),
      transcripts: transcriptWaits.map(wait => ({ ...wait, retryAt: formatTime(wait.retryAt) })),
    },
    batches: Number(receipt.status === 'ok' && isPlainObject(receipt.value) && typeof receipt.value.batchId === 'string') + deferredBatches,
    deferredBatches,
    hookCliMissing: fs.existsSync(hookMissingPath(configDir)),
  }, null, 2)}\n`)
}
