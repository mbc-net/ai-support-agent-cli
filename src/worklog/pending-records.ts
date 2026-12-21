import * as fs from 'node:fs'
import * as path from 'node:path'

import { forgetArtifactState } from './artifact-transcript'
import { type DestinationDecision, PENDING_REASONS, type PendingReason, resolveDestination } from './destination'
import { isNoRecord } from './destination-config'
import { normalizeGitRemote } from './git-remote'
import { isSameFolder, readWorklogFolder } from './git-repository'
import { isValidSessionId, lookupSessionTarget, readSessionTargets } from './session-targets'
import { WORKLOG_EVENT_FILE } from './spool-retention'
import { forgetTranscriptEvidence, markTranscriptEvidenceGap } from './transcript-evidence'
import { addUnrecorded } from './unrecorded'
import { filesBeingSent } from './unsent-records'
import { isPlainObject, readSmallJsonFile, repoConfigPath, spoolIncomingDir, writeWorklogJson } from './worklog-files'

// Git may need its whole time limit for each folder. The next sync continues.
const REFRESH_TIME_LIMIT_MS = 5000
const REFRESH_CONCURRENCY = 8

function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0')
}

/** Records held only because damaged settings hid what the user had chosen. */
const SETTINGS_REASONS: readonly unknown[] = [
  'invalid_user_config', 'invalid_repository_config', 'invalid_session_target',
] satisfies PendingReason[]

/** Decide a held record again with the current settings. Undefined when the record cannot be decided. */
export function decidePendingRecord(configDir: string, event: Record<string, unknown>): DestinationDecision | undefined {
  const { sessionId, pendingReason, routingContext } = event
  if (!isValidSessionId(sessionId) || !PENDING_REASONS.some(reason => reason === pendingReason)) return undefined
  if (!isPlainObject(routingContext) || !isAbsolutePath(routingContext.cwd)) {
    // Without the directory, only a target of the session can decide.
    const target = lookupSessionTarget(readSessionTargets(configDir), sessionId)
    if (target.status !== 'ok') return undefined
    if (isNoRecord(target.entry)) return { status: 'skipped', source: 'session' }
    return { status: 'resolved', destination: target.entry, source: 'session', resolvedResumedElsewhere: true }
  }
  const { cwd, repoRoot, gitRemote, gitRemoteUnknown, folderMissing, cwdId, repoRootId } = routingContext
  if (repoRoot !== undefined && !isAbsolutePath(repoRoot)) return undefined
  if (gitRemote !== undefined && typeof gitRemote !== 'string') return undefined
  // Earlier versions did not store whether the remote could be read.
  const remoteUnknown = gitRemote === undefined && gitRemoteUnknown !== false
  // Nor which directory it was. A remote that they stored is still right.
  const identified = folderMissing === true || cwdId !== undefined
  const folderWasMissing = identified ? !isSameFolder(cwd, cwdId) : remoteUnknown
  return resolveDestination({
    configDir, sessionId, cwd, repoRoot, gitRemote: normalizeGitRemote(gitRemote), gitRemoteUnknown: remoteUnknown,
    repositoryConfigSeen: routingContext.repositoryConfigSeen === true || routingContext.unverified === true ||
      pendingReason === 'repository_untrusted' || pendingReason === 'invalid_repository_config',
    folderWasMissing,
    onlyAsWritten: folderWasMissing,
    repositoryReplaced: identified && repoRoot !== undefined && !isSameFolder(repoRoot, repoRootId),
    resumedElsewhere: pendingReason === 'resumed_elsewhere' || routingContext.resumedElsewhere !== false,
  })
}

/**
 * Read the repository of held records again that Git could not read before, for
 * example after a timeout, and store what it says now. Needs the sync lock.
 * Only for a directory that is still the same one: another repository may be
 * at the path of one that was gone or replaced.
 */
export async function refreshUnreadRepositories(configDir: string): Promise<void> {
  const directory = spoolIncomingDir(configDir)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  const sending = filesBeingSent(configDir)
  if (!sending) return
  const records = new Map<string, { file: string; event: Record<string, unknown>; routingContext: Record<string, unknown> }[]>()
  for (const name of fs.readdirSync(directory)) {
    if (!WORKLOG_EVENT_FILE.test(name) || sending.has(name)) continue
    const file = path.join(directory, name)
    const event = readSmallJsonFile(file)
    if (event.status !== 'ok' || !isPlainObject(event.value) || event.value.pendingReason === undefined) continue
    const { routingContext } = event.value
    if (!isPlainObject(routingContext) || !isAbsolutePath(routingContext.cwd)) continue
    const { cwd, cwdId, gitRemoteUnknown, unverified, repoRoot } = routingContext
    if (gitRemoteUnknown !== true && (unverified !== true || repoRoot !== undefined)) continue
    if (!isSameFolder(cwd, cwdId)) continue
    records.set(cwd, [...records.get(cwd) ?? [], { file, event: event.value, routingContext }])
  }
  const folders = [...records]
  const deadline = performance.now() + REFRESH_TIME_LIMIT_MS
  while (folders.length && performance.now() < deadline) {
    await Promise.all(folders.splice(0, REFRESH_CONCURRENCY).map(async ([cwd, held]) => {
      const { cwdId, repoRoot, repoRootId, gitRemote, gitRemoteUnknown } = await readWorklogFolder(cwd)
      if (cwdId === undefined || repoRoot === undefined || repoRootId === undefined || gitRemoteUnknown) return
      for (const { file, event, routingContext } of held) {
        if (routingContext.cwdId !== cwdId) continue
        const repositoryConfigSeen = routingContext.repositoryConfigSeen === true || fs.existsSync(repoConfigPath(repoRoot))
        writeWorklogJson(file, { ...event, routingContext: { ...routingContext, repoRoot, repoRootId, gitRemote, gitRemoteUnknown, repositoryConfigSeen } })
      }
    }))
  }
}

/**
 * Delete records that were held because of damaged settings and that the
 * corrected settings do not record. Needs the sync lock. Records held for
 * another reason are left to the user or the retention period. Records that a
 * batch may be using stay, and so does any record that cannot be decided.
 */
export function discardUnrecordedPending(configDir: string): { deleted: number; failures: string[] } {
  const result = { deleted: 0, failures: [] as string[] }
  const directory = spoolIncomingDir(configDir)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return result
  const sending = filesBeingSent(configDir)
  if (!sending) return result
  for (const name of fs.readdirSync(directory)) {
    if (!WORKLOG_EVENT_FILE.test(name) || sending.has(name)) continue
    const file = path.join(directory, name)
    try {
      const event = readSmallJsonFile(file)
      if (event.status !== 'ok' || !isPlainObject(event.value) || !SETTINGS_REASONS.includes(event.value.pendingReason)) continue
      const decision = decidePendingRecord(configDir, event.value)
      if (decision?.status !== 'skipped') continue
      // `worklog target --no-record` leaves earlier records of the session to the user (`--discard-unsent`).
      // A record captured while the target could not be read may be a later one.
      if (decision.source === 'session' && event.value.pendingReason !== 'invalid_session_target') continue
      const sessionId = event.value.sessionId as string
      for (const tool of ['claude_code', 'codex'] as const) {
        if (event.value.tool !== undefined && event.value.tool !== tool) continue
        markTranscriptEvidenceGap(tool, sessionId, configDir)
        forgetTranscriptEvidence(tool, sessionId, configDir)
      }
      forgetArtifactState(configDir, sessionId)
      fs.unlinkSync(file)
      result.deleted++
      addUnrecorded(configDir)
    } catch (error) {
      // The record stays held and is never sent. Continue with the others.
      result.failures.push(error instanceof Error ? error.message : 'unknown error')
    }
  }
  return result
}
