import { createHash } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'

import { getConfigDir } from '../config-manager'
import { addSkippedGitLinks, collectGitLinks, type GitLinks } from './artifact-git-link'
import { artifactsEnabled, beginArtifactReply, collectArtifactLinks, type CollectedArtifactLinks, forgetArtifactState } from './artifact-transcript'
import { collectCodexPdfs, type PdfSuggestion } from './artifact-pdf'
import { limitCwdLabel, worklogCwdLabel } from './cwd-label'
import { decideDestination, type DestinationDecision, loadDestinationSources, type ResolveDestinationInput, resolveEarlierFolder } from './destination'
import { getWorklogDevice } from './device'
import { readWorklogFolder, readWorklogGit } from './git-repository'
import { isWorklogSessionId, parseWorklogHookInput, WorklogHookInput } from './hook-input'
import { projectCaptureTime, readCaptureClock, readServerClock } from './clock'
import { redactEventFields } from './redaction'
import { readCodexFinalReply } from './transcript-file'
import { hasTranscriptEvidenceGap, markTranscriptEvidenceGap, recordTranscriptEvent } from './transcript-evidence'
import { addUnrecorded } from './unrecorded'
import { uuidv7 } from './uuidv7'
import {
  appendJsonLine, hookErrorsPath, isPlainObject, readSmallJsonFile,
  ensureWorklogDir, sessionsDir, spoolIncomingDir, userConfigPath, WORKLOG_FILE_MODE, writeWorklogJson,
} from './worklog-files'

const CODEX_START_WINDOW_MS = 30_000
/** Links to files that Git tracks are made only until this long after the hook started (§5.3). */
const GIT_LINK_DEADLINE_MS = 2000
const excludedVariables = [
  'AI_SUPPORT_WORKLOG_DISABLED', 'AI_SUPPORT_CONVERSATION_ID', 'AI_SUPPORT_TENANT_CODE',
  'AI_SUPPORT_TASK_ID', 'AI_SUPPORT_E2E_EXECUTION_ID',
]

type WorklogTool = WorklogHookInput['tool']

/** What `worklog hook` did, for the message to the user. Undefined when it recorded nothing it could decide on. */
export interface WorklogHookOutcome {
  event: 'SessionStart' | 'UserPromptSubmit' | 'Stop'
  sessionId: string
  turnId?: string
  /** Unknown for a session start. */
  tool?: WorklogTool
  decision: DestinationDecision
  pdfSuggestions?: PdfSuggestion[]
}

const TOOLS = ['claude_code', 'codex'] as const
const noticedStartSources: readonly unknown[] = ['startup', 'clear', 'resume']

// After /clear, Claude Code continues in a new session. Codex accepts only a startup.
const freshStartSources: Record<WorklogTool, readonly unknown[]> = {
  claude_code: ['startup', 'clear'],
  codex: ['startup'],
}

function sessionStartPath(configDir: string, tool: WorklogTool, sessionId: string): string {
  return path.join(sessionsDir(configDir), `${tool}-${sessionId}.start.json`)
}

function transcriptHash(transcriptPath: string): string {
  return createHash('sha256').update(transcriptPath).digest('hex')
}

function recordSessionStart(configDir: string, tool: WorklogTool, input: Record<string, unknown>): void {
  const { session_id: sessionId, source, transcript_path: transcriptPath } = input
  if (!isWorklogSessionId(sessionId)) return
  const marker = sessionStartPath(configDir, tool, sessionId)
  if (source === 'resume' || source === 'fork') {
    writeWorklogJson(marker, { fresh: false, source })
  } else if (freshStartSources[tool].includes(source) && typeof transcriptPath === 'string' &&
      !transcriptPath.includes('\0') && path.isAbsolute(transcriptPath)) {
    ensureWorklogDir(path.dirname(marker))
    try {
      fs.writeFileSync(marker, JSON.stringify({
        fresh: true,
        source,
        startedAt: Date.now(),
        // The path can contain the name of a folder that is not recorded, which is not known here.
        transcriptHash: transcriptHash(transcriptPath),
      }), { flag: 'wx', mode: WORKLOG_FILE_MODE })
    } catch (error) {
      if (!isPlainObject(error) || error.code !== 'EEXIST') throw error
    }
  }
}

function isFirstPrompt(configDir: string, hook: WorklogHookInput): boolean {
  if (hook.kind !== 'prompt') return false
  const marker = readSmallJsonFile(sessionStartPath(configDir, hook.tool, hook.sessionId))
  if (marker.status !== 'ok' || !isPlainObject(marker.value) || marker.value.fresh !== true) return false
  const { startedAt } = marker.value
  // Earlier versions stored the path itself.
  const expected = typeof marker.value.transcriptPath === 'string' ? transcriptHash(marker.value.transcriptPath) : marker.value.transcriptHash
  if (hook.transcriptPath === undefined || !path.isAbsolute(hook.transcriptPath) || transcriptHash(hook.transcriptPath) !== expected) return false
  // Claude Code reports the start when it opens, which can be hours before the first prompt.
  if (hook.tool === 'claude_code') return true
  const elapsed = typeof startedAt === 'number' ? Date.now() - startedAt : NaN
  return elapsed >= 0 && elapsed <= CODEX_START_WINDOW_MS
}

function isResumed(configDir: string, hook: WorklogHookInput): boolean {
  const directory = sessionsDir(configDir)
  const marker = path.join(directory, `${hook.tool}-${hook.sessionId}.origin.json`)
  const existing = readSmallJsonFile(marker)
  if (existing.status === 'ok') return !isPlainObject(existing.value) || existing.value.fresh !== true
  if (existing.status !== 'missing') return true
  const fresh = isFirstPrompt(configDir, hook)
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

/** Claude Code names the transcript after the session, Codex `rollout-…`. Undefined when neither fits. */
function transcriptTool(sessionId: string, transcriptPath: unknown): WorklogTool | undefined {
  if (typeof transcriptPath !== 'string') return undefined
  const name = path.basename(transcriptPath)
  return name === `${sessionId}.jsonl` ? 'claude_code' : name.startsWith('rollout-') ? 'codex' : undefined
}

/** Whether the first prompt after a session start would be held as resumed. Reads the markers only. */
function wouldBeResumed(configDir: string, tool: WorklogTool, sessionId: string): boolean {
  const origin = readSmallJsonFile(path.join(sessionsDir(configDir), `${tool}-${sessionId}.origin.json`))
  const marker = origin.status === 'missing' ? readSmallJsonFile(sessionStartPath(configDir, tool, sessionId)) : origin
  return marker.status !== 'ok' || !isPlainObject(marker.value) || marker.value.fresh !== true
}

/** Links are an addition to a record: a failure must not lose the record itself. */
async function withoutFailing(configDir: string, action: () => void | Promise<void>): Promise<void> {
  try {
    await action()
  } catch {
    try {
      appendJsonLine(hookErrorsPath(configDir), { occurredAt: new Date().toISOString(), reason: 'artifact_links_failed' })
    } catch {
      // Nothing else can be reported.
    }
  }
}

/**
 * Decide a record, and remember for the session that a repository has settings:
 * they still count when the folder is gone at the next event. The marker is
 * only a flag, so that it names no folder.
 */
function decideRecord(input: ResolveDestinationInput & { configDir: string }): { decision: DestinationDecision; repositoryConfigSeen: boolean } {
  const marker = path.join(sessionsDir(input.configDir), `${input.sessionId}.repository-config`)
  const seen = fs.lstatSync(marker, { throwIfNoEntry: false }) !== undefined
  const sources = loadDestinationSources({ ...input, repositoryConfigSeen: seen })
  const decision = decideDestination(sources, input)
  const repositoryConfigSeen = seen || sources.repositoryConfig.status !== 'missing'
  if (repositoryConfigSeen && !seen && decision.status !== 'skipped') {
    ensureWorklogDir(path.dirname(marker))
    fs.writeFileSync(marker, '', { mode: WORKLOG_FILE_MODE })
  }
  return { decision, repositoryConfigSeen }
}

/** The decision that records of the started session get. Failures only affect the message. */
async function sessionStartOutcome(
  configDir: string, sourceTools: readonly WorklogTool[], input: Record<string, unknown>,
): Promise<WorklogHookOutcome | undefined> {
  const { session_id: sessionId, cwd, source, transcript_path: transcriptPath } = input
  if (!noticedStartSources.includes(source) || !isWorklogSessionId(sessionId) ||
      typeof cwd !== 'string' || cwd.includes('\0') || !path.isAbsolute(cwd)) return undefined
  const tool = transcriptTool(sessionId, transcriptPath)
  const tools = tool === undefined ? sourceTools : sourceTools.filter(candidate => candidate === tool)
  if (!tools.length) return undefined
  try {
    const { cwdId, ...repository } = await readWorklogFolder(cwd)
    const resumedElsewhere = tools.every(candidate => wouldBeResumed(configDir, candidate, sessionId))
    const { decision } = decideRecord({
      configDir, ...repository, cwd, sessionId, resumedElsewhere, folderWasMissing: cwdId === undefined,
    })
    return { event: 'SessionStart', sessionId, decision }
  } catch {
    return undefined
  }
}

/**
 * Record a hook locally and report the decision. This function never writes to
 * standard output or connects to the network.
 */
export async function runWorklogHook(source: string, input: unknown, configDir = getConfigDir()): Promise<WorklogHookOutcome | undefined> {
  const wallTime = Date.now()
  let undecided: WorklogHookInput | undefined
  let artifacts: CollectedArtifactLinks | undefined
  let gitLinks: GitLinks | undefined
  try {
    const config = readSmallJsonFile(userConfigPath(configDir))
    const excluded = excludedVariables.some(name => process.env[name] !== undefined)
    const sources = config.status === 'ok' && isPlainObject(config.value) ? config.value.hookSource : undefined
    if (excluded || !isPlainObject(sources)) {
      // Not recorded. Another source than this one is different: its hook records the same event.
      if (isPlainObject(input) && isWorklogSessionId(input.session_id)) forgetArtifactState(configDir, input.session_id)
    }
    if (excluded || config.status !== 'ok' || !isPlainObject(config.value) || !isPlainObject(sources)) return undefined
    if (isPlainObject(input) && input.hook_event_name === 'SessionStart') {
      // Session starts do not identify the tool, so keep one marker for each tool that uses this source.
      const tools = TOOLS.filter(tool => sources[tool] === source)
      for (const tool of tools) recordSessionStart(configDir, tool, input)
      return await sessionStartOutcome(configDir, tools, input)
    }
    const hook = parseWorklogHookInput(input)
    if (!hook) return undefined
    if (typeof sources[hook.tool] !== 'string') forgetArtifactState(configDir, hook.sessionId)
    if (sources[hook.tool] !== source) return undefined
    undecided = hook

    const useArtifacts = artifactsEnabled(config.value)

    const [{ repoRoot, gitRemote, gitRemoteUnknown, cwdId, repoRootId }, gitBranch, gitCommit] = await Promise.all([
      readWorklogFolder(hook.cwd),
      readWorklogGit(hook.cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
      readWorklogGit(hook.cwd, 'rev-parse', '--verify', 'HEAD'),
    ])
    const resumedElsewhere = isResumed(configDir, hook)
    const { decision: target, repositoryConfigSeen } = decideRecord({
      configDir, repoRoot, gitRemote, gitRemoteUnknown, cwd: hook.cwd, sessionId: hook.sessionId, resumedElsewhere,
      folderWasMissing: cwdId === undefined,
    })
    undecided = undefined
    const outcome: WorklogHookOutcome = {
      event: hook.kind === 'prompt' ? 'UserPromptSubmit' : 'Stop', tool: hook.tool,
      sessionId: hook.sessionId, turnId: hook.turnId, decision: target,
    }
    if (target.status === 'skipped') {
      await withoutFailing(configDir, () => forgetArtifactState(configDir, hook.sessionId))
      // Nothing about this record is stored. Its text is in the transcript, so that must not be sent either.
      markTranscriptEvidenceGap(hook.tool, hook.sessionId, configDir)
      addUnrecorded(configDir)
      return outcome
    }
    // An event must not change once it is in the spool: a sync may be sending it. So its links are read before.
    await withoutFailing(configDir, async () => {
      if (!useArtifacts) forgetArtifactState(configDir, hook.sessionId)
      else if (hook.kind === 'prompt') beginArtifactReply(configDir, hook, wallTime)
      else {
        artifacts = await collectArtifactLinks(configDir, hook, target, (cwd, since) => resolveEarlierFolder({
          configDir, cwd, since, sessionId: hook.sessionId, resumedElsewhere,
        }))
      }
    })
    // After the Git calls of the event and the transcript, and only until the deadline.
    await withoutFailing(configDir, async () => {
      if (!artifacts?.writtenFiles.length) return
      gitLinks = await collectGitLinks(artifacts.writtenFiles, {
        configDir, sessionId: hook.sessionId, resumedElsewhere, decision: target, deadline: wallTime + GIT_LINK_DEADLINE_MS,
        writtenBeyondLimit: artifacts.writtenBeyondLimit,
      })
      artifacts.addLinks(gitLinks.links)
    })
    const captureClock = readCaptureClock()
    const trustedCaptureTime = projectCaptureTime(readServerClock(configDir), captureClock)
    const occurredAt = new Date(trustedCaptureTime ?? wallTime).toISOString()
    const eventId = uuidv7()
    const reply = hook.tool === 'codex' && hook.kind === 'final' && hook.text === undefined && hook.transcriptPath
      ? readCodexFinalReply(hook.sessionId, hook.transcriptPath, hook.turnId) : undefined
    const eventText = hook.text ?? reply
    const event = redactEventFields({
      v: 1, eventId, tool: hook.tool, sessionId: hook.sessionId, turnId: hook.turnId,
      captureClock, trustedCaptureTime,
      kind: hook.kind, state: hook.kind === 'prompt' ? 'working' : 'done', occurredAt,
      text: eventText ?? '', textMissing: eventText === undefined ? true : undefined,
      cwdLabel: worklogCwdLabel(hook.cwd), gitRemote, gitBranch,
      gitCommit: gitCommit && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(gitCommit) ? gitCommit : undefined,
      ...getWorklogDevice(configDir),
      ...(artifacts?.links.length ? { artifactLinks: artifacts.links } : {}),
      ...(target.status === 'resolved' ? { destination: target.destination } : {
        pendingReason: target.pendingReason,
        routingContext: {
          cwd: hook.cwd, repoRoot, gitRemote, gitRemoteUnknown, resumedElsewhere,
          ...(cwdId === undefined ? { folderMissing: true } : { cwdId, repoRootId }),
          ...(repositoryConfigSeen ? { repositoryConfigSeen } : {}), ...(target.unverified ? { unverified: true } : {}),
        },
      }),
    })
    try {
      // The transcript of a session with a gap is never sent, and its path can name a folder that is not recorded.
      const transcriptPath = hasTranscriptEvidenceGap(hook.tool, hook.sessionId, configDir) ? undefined : hook.transcriptPath
      recordTranscriptEvent(hook.tool, hook.sessionId, {
        eventId, kind: hook.kind, occurredAt: Date.parse(occurredAt), turnId: hook.turnId,
        textMissing: event.textMissing, destination: target.status === 'resolved' ? target.destination : undefined,
      }, transcriptPath, !resumedElsewhere, target.status === 'pending', configDir)
    } catch {
      markTranscriptEvidenceGap(hook.tool, hook.sessionId, configDir)
    }
    const text = new TextDecoder().decode(Buffer.from(event.text).subarray(0, 32 * 1024), { stream: true })
    writeWorklogJson(path.join(spoolIncomingDir(configDir), `${eventId}.json`), { ...event, text, cwdLabel: limitCwdLabel(event.cwdLabel) })
    await withoutFailing(configDir, () => {
      artifacts?.commit()
      if (gitLinks) addSkippedGitLinks(configDir, gitLinks)
    })
    if (useArtifacts && hook.tool === 'codex' && target.status === 'resolved' && target.destination.subjectProjectCode) {
      const destination = target.destination
      await withoutFailing(configDir, async () => {
        if (!hasTranscriptEvidenceGap(hook.tool, hook.sessionId, configDir))
          outcome.pdfSuggestions = await collectCodexPdfs(configDir, hook, destination, eventId, event.text, wallTime)
      })
    }
    return outcome
  } catch {
    try {
      // The lost record may be one that must not be sent, and the transcript has its text.
      if (undecided) {
        markTranscriptEvidenceGap(undecided.tool, undecided.sessionId, configDir)
        forgetArtifactState(configDir, undecided.sessionId)
      }
    } catch {
      // A transcript with a prompt that has no record is not sent either.
    }
    try {
      appendJsonLine(hookErrorsPath(configDir), { occurredAt: new Date(wallTime).toISOString(), reason: 'hook_failed' })
    } catch {
      // The hook may run even if its configuration directory is unavailable.
    }
    return undefined
  } finally {
    await withoutFailing(configDir, () => artifacts?.release())
  }
}
