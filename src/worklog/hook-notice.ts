import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { t } from '../i18n'
import { artifactsEnabled } from './artifact-transcript'
import { buildConversationUrl, readWorklogLink } from './conversation-link'
import type { DestinationDecision, PendingReason } from './destination'
import type { WorklogHookOutcome } from './hook-command'
import { ensureWorklogDir, isPlainObject, readSmallFile, readSmallJsonFile, sessionsDir, userConfigPath, WORKLOG_FILE_MODE } from './worklog-files'

/** Hooks of the same event run in parallel; a real second event of a session comes later than this. */
const DUPLICATE_WINDOW_MS = 5000

/**
 * The message for the user after a hook, or undefined when there is nothing to
 * show. It describes the decision that was made for the record; it never
 * decides on its own and never connects to the network.
 */
export function worklogHookNotice(outcome: WorklogHookOutcome, configDir: string): string | undefined {
  try {
    if (outcome.event === 'SessionStart') return claimNotice(configDir, outcome) ? startMessage(outcome) : undefined
    if (outcome.event === 'Stop') return stopMessage(outcome, configDir)
    return undefined
  } catch {
    return undefined
  }
}

function startMessage({ decision, sessionId }: WorklogHookOutcome): string {
  if (decision.status === 'skipped') {
    switch (decision.source) {
      case 'session': return t('worklog.notice.sessionNotRecorded')
      case 'unmatched': return t('worklog.notice.unmatchedNotRecorded')
      case 'user': return t('worklog.notice.folderNotRecorded')
    }
  }
  if (decision.status === 'pending') {
    const message = pendingMessage(decision, sessionId)
    return decision.pendingReason === 'no_matching_rule' && !decision.unverified ? `${message}\n${t('worklog.notice.sessionCommand', { sessionId })}` : message
  }
  const { subjectTenantCode, subjectProjectCode } = decision.destination
  if (subjectTenantCode === undefined) return t('worklog.notice.unclassified')
  const destination = subjectProjectCode === undefined ? subjectTenantCode : `${subjectTenantCode} / ${subjectProjectCode}`
  return decision.source === 'default'
    ? `${t('worklog.notice.default', { destination })}\n${t('worklog.notice.sessionCommand', { sessionId })}`
    : t('worklog.notice.recorded', { destination })
}

function stopMessage(outcome: WorklogHookOutcome, configDir: string): string | undefined {
  const { decision, sessionId, tool, pdfSuggestions } = outcome
  if (decision.status === 'skipped' || tool === undefined) return undefined
  const config = readSmallJsonFile(userConfigPath(configDir))
  if (config.status !== 'ok' || !isPlainObject(config.value)) return undefined
  const link = config.value.showLink === true ? readWorklogLink(configDir) : undefined
  const showLink = link && claimNotice(configDir, outcome)
  if (decision.status === 'pending') return showLink ? pendingMessage(decision, sessionId) : undefined
  const messages: string[] = []
  const { subjectTenantCode, subjectProjectCode, visibility } = decision.destination
  // A parallel Stop may have displayed the link before PDF discovery finished.
  if (artifactsEnabled(config.value) && pdfSuggestions?.length && claimNotice(configDir, outcome, 'pdf')) {
    const destination = `${subjectTenantCode} / ${subjectProjectCode} (${visibility})`
    messages.push(t('worklog.notice.pdf', { destination }))
    for (const { id, file } of pdfSuggestions) {
      const label = path.posix.basename(file).replace(/[^\p{L}\p{N}. _-]/gu, '�')
      const name = [...label].length > 60 ? `…${[...label].slice(-59).join('')}` : label
      messages.push(`${name}  \`ai-support-agent worklog artifact attach ${id}\``)
    }
  }
  if (link && showLink) {
    const url = buildConversationUrl(link, tool, sessionId, decision.destination)
    const message = t('worklog.notice.link', { url })
    // The plugin discards the whole JSON line if it exceeds 2 KiB.
    const combined = [message, ...messages].join('\n')
    if (Buffer.byteLength(JSON.stringify({ systemMessage: combined }) + '\n') <= 2048) return combined
  }
  return messages.length ? messages.join('\n') : undefined
}

function pendingMessage(decision: Extract<DestinationDecision, { status: 'pending' }>, sessionId: string): string {
  const reason: PendingReason = decision.pendingReason
  switch (reason) {
    case 'resumed_elsewhere': return t('worklog.notice.pending.resumedElsewhere', { sessionId })
    case 'no_matching_rule': return decision.unverified
      ? `${t('worklog.notice.pending.unverified')}\n${t('worklog.notice.sessionCommand', { sessionId })}`
      : t('worklog.notice.pending.noMatchingRule')
    case 'repository_untrusted': return t('worklog.notice.pending.repositoryUntrusted')
    case 'invalid_repository_config': return t('worklog.notice.pending.invalidRepositoryConfig')
    case 'invalid_session_target': return t('worklog.notice.pending.invalidSessionTarget', { sessionId })
    case 'invalid_user_config': return t('worklog.notice.pending.invalidUserConfig')
    default: return t('worklog.notice.pending.other')
  }
}

/**
 * True for one of the hooks that report the same event. A session start does
 * not identify the tool, so two plugins (or both hosts' settings) may report it.
 */
function claimNotice(
  configDir: string, { event, sessionId, turnId = '' }: WorklogHookOutcome, kind: string = event,
): boolean {
  const directory = sessionsDir(configDir)
  ensureWorklogDir(directory)
  const file = path.join(directory, `${sessionId}.${kind}.notice`)
  if (createClaim(file, turnId)) return true
  if (isRecent(file, turnId)) return false
  // Only one process can move the old claim away. Check it again: another hook may have just renewed it.
  const old = `${file}.${randomUUID()}`
  try {
    fs.renameSync(file, old)
  } catch {
    return false
  }
  const renewed = isRecent(old, turnId)
  fs.rmSync(old, { force: true })
  return !renewed && createClaim(file, turnId)
}

function createClaim(file: string, turnId: string): boolean {
  try {
    fs.writeFileSync(file, turnId, { flag: 'wx', mode: WORKLOG_FILE_MODE })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

function isRecent(file: string, turnId: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat || Math.abs(Date.now() - stat.mtimeMs) >= DUPLICATE_WINDOW_MS) return false
  // Codex can finish two distinct turns inside the duplicate window. Keep one marker per session.
  const previous = readSmallFile(file, 256)
  return previous.status === 'ok' && previous.raw.toString('utf8') === turnId
}
