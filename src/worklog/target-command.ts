import { getConfigDir } from '../config-manager'

import { forgetArtifactState } from './artifact-transcript'
import { DestinationRule, DestinationSpec, isNoRecord, TargetSpec, validateTargetSpec, VISIBILITIES, WorklogVisibility } from './destination-config'
import { decideDestination, DestinationDecision, findRepositoryConfig, loadRepositoryConfig, loadUserConfig } from './destination'
import { setFolderRule } from './folder-rule'
import { isValidSessionId, lookupSessionTarget, readSessionTargets, removeSessionTarget, setSessionTarget } from './session-targets'
import { markTranscriptEvidenceGap } from './transcript-evidence'
import { readTrust, recordTrust } from './trust'
import { discardUnsentRecords, findSessionRecords } from './unsent-records'

/**
 * Body of `worklog target` (design §5.2). The commander registration lives in
 * the CLI command module; this function only needs the options and the I/O.
 *
 * - `--session <id>` with `--tenant` / `--project` / `--visibility`: write the
 *   session's destination to `session-targets.json` (rule 1). This is also
 *   the only way to resolve a session pending as `resumed_elsewhere`.
 * - `--session <id> --no-record`: do not record the session from now on.
 *   Records that are not sent yet stay unless `--discard-unsent` is given.
 * - `--folder <path>` with the same options: write the rule of a folder to the
 *   user's `worklog.json` (rule 2). Can be combined with `--session`.
 * - `--current-folder`: the same as `--folder` with the working directory.
 * - `--session <id> --clear`: remove the session's entry.
 * - `--session <id>` alone: show the session's entry.
 * - Without `--session`: show which rule decides the destination for the
 *   current directory. When the repository has an unconfirmed
 *   `.ai-support-agent/worklog.json`, show its rules and ask the user to
 *   confirm them (`--yes` skips the question); the confirmed content hash is
 *   recorded in `trust.json`.
 */

export interface WorklogTargetOptions {
  session?: string
  folder?: string
  /** The folder is the working directory, so that no path has to be written in a shell command. */
  currentFolder?: boolean
  tenant?: string
  project?: string
  visibility?: string
  /** False for `--no-record`. */
  record?: boolean
  discardUnsent?: boolean
  clear?: boolean
  yes?: boolean
}

export interface WorklogTargetContext {
  cwd: string
  /** Root of the Git work tree of `cwd`, if any. */
  repoRoot?: string
  /** Remote URL of the work tree, as git prints it. */
  gitRemote?: string
  gitRemoteUnknown?: boolean
  configDir?: string
  now?: Date
  out: (line: string) => void
  confirm: (question: string) => Promise<boolean>
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g

/** File paths come from the file system; never print control sequences. */
export function display(value: string): string {
  return value.replace(CONTROL_CHARS, '?')
}

export function formatDestination(spec: TargetSpec): string {
  if (isNoRecord(spec)) return 'not recorded'
  const parts = [`visibility=${spec.visibility}`]
  parts.push(`tenant=${spec.subjectTenantCode ?? '-'}`)
  parts.push(`project=${spec.subjectProjectCode ?? '-'}`)
  return parts.join(' ')
}

function formatRule(rule: DestinationRule): string {
  const match = rule.match
  const where = match === undefined
    ? 'whole repository'
    : [match.gitRemote && `gitRemote=${match.gitRemote}`, match.path && `path=${display(match.path)}`].filter(Boolean).join(' ')
  return `${where} -> ${formatDestination(rule)}`
}

export function formatDecision(decision: DestinationDecision): string {
  if (decision.status === 'resolved') return `${formatDestination(decision.destination)} (rule: ${decision.source})`
  if (decision.status === 'skipped') return `not recorded (rule: ${decision.source})`
  const detail = decision.detail === undefined ? '' : ` - ${display(decision.detail)}`
  return `pending: ${decision.pendingReason}${detail}`
}

export async function runWorklogTarget(options: WorklogTargetOptions, context: WorklogTargetContext): Promise<number> {
  try {
    const configDir = context.configDir ?? getConfigDir()
    if (options.currentFolder && options.folder !== undefined) throw new Error('--current-folder cannot be combined with --folder')
    const folder = options.currentFolder ? context.cwd : options.folder
    if (folder !== undefined) return runFolderTarget(folder, options, context, configDir)
    if (options.session !== undefined) return runSessionTarget(options.session, options, context, configDir)
    return await runRepositoryTarget(options, context, configDir)
  } catch (error) {
    // Messages created in this module and the session-target helpers only;
    // they never contain record content.
    context.out(`Error: ${display(error instanceof Error ? error.message : String(error))}`)
    return 1
  }
}

function runSessionTarget(sessionId: string, options: WorklogTargetOptions, context: WorklogTargetContext, configDir: string): number {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session ID')
  const target = requestedTarget(options)
  if (options.clear) {
    if (target) throw new Error('--clear cannot be combined with --tenant, --project, --visibility or --no-record')
    const removed = removeSessionTarget(sessionId, { configDir })
    context.out(removed ? `Removed the target of session ${sessionId}.` : `Session ${sessionId} has no target.`)
    return 0
  }
  if (!target) {
    const lookup = lookupSessionTarget(readSessionTargets(configDir), sessionId)
    if (lookup.status === 'none') context.out(`Session ${sessionId} has no target.`)
    else if (lookup.status === 'invalid') context.out(`Session ${sessionId}: ${display(lookup.error)}`)
    else context.out(`Session ${sessionId}: ${formatDestination(lookup.entry)}`)
    showUnsent(sessionId, context, configDir)
    return 0
  }
  if (isNoRecord(target)) {
    // The next hook would do this too, but the session may end without one.
    for (const tool of ['claude_code', 'codex'] as const) markTranscriptEvidenceGap(tool, sessionId, configDir)
    forgetArtifactState(configDir, sessionId)
  }
  const entry = setSessionTarget(sessionId, target, { configDir, now: context.now })
  context.out(`Session ${sessionId}: ${formatDestination(entry)}`)
  if (options.discardUnsent) {
    const { unsent, sending, rejected } = discardUnsentRecords(configDir, sessionId)
    context.out(`Discarded ${unsent.length} unsent records of this session.`)
    if (sending) context.out(`${sending} ${sending === 1 ? 'record' : 'records'} of this session are in a batch being sent and were not changed.`)
    if (rejected) context.out(`${rejected} ${rejected === 1 ? 'record that the server did not accept remains' : 'records that the server did not accept remain'} on this device.`)
  } else if (isNoRecord(target)) {
    showUnsent(sessionId, context, configDir, ' (add --discard-unsent to delete them)')
  }
  return 0
}

/** The destination that the options ask for, or undefined when they set none. */
function requestedTarget(options: WorklogTargetOptions): TargetSpec | undefined {
  const { tenant, project, visibility, record, discardUnsent } = options
  const destination = tenant !== undefined || project !== undefined || visibility !== undefined
  if (discardUnsent && (record !== false || options.session === undefined)) throw new Error('--discard-unsent needs --session and --no-record')
  if (record === false) {
    if (destination) throw new Error('--no-record cannot be combined with --tenant, --project or --visibility')
    return { record: false }
  }
  if (!destination) return undefined
  const requested = visibility ?? 'internal'
  if (!VISIBILITIES.includes(requested as WorklogVisibility)) throw new Error(`--visibility must be one of ${VISIBILITIES.join(', ')}`)
  const spec: DestinationSpec = { visibility: requested as WorklogVisibility }
  if (tenant !== undefined) spec.subjectTenantCode = tenant
  if (project !== undefined) spec.subjectProjectCode = project
  const validated = validateTargetSpec(spec)
  if (!validated.ok) throw new Error(`Invalid destination: ${validated.error}`)
  return validated.value
}

function showUnsent(sessionId: string, context: WorklogTargetContext, configDir: string, hint = ''): void {
  const unsent = findSessionRecords(configDir, sessionId)?.unsent.length
  if (unsent) context.out(`Unsent records of this session: ${unsent}${hint}`)
}

function runFolderTarget(folder: string, options: WorklogTargetOptions, context: WorklogTargetContext, configDir: string): number {
  if (options.clear) throw new Error('--clear cannot be combined with --folder')
  if (options.session !== undefined && !isValidSessionId(options.session)) throw new Error('Invalid session ID')
  const target = requestedTarget(options)
  if (!target) throw new Error('--folder needs --tenant and --project, or --no-record')
  context.out(`Folder ${display(setFolderRule(folder, target, configDir))}: ${formatDestination(target)}`)
  return options.session === undefined ? 0 : runSessionTarget(options.session, options, context, configDir)
}

async function runRepositoryTarget(options: WorklogTargetOptions, context: WorklogTargetContext, configDir: string): Promise<number> {
  if (requestedTarget(options)) throw new Error('--tenant, --project, --visibility and --no-record need --session or --folder')
  if (options.clear) throw new Error('--clear needs --session')
  const userConfig = loadUserConfig(configDir)
  const repositoryConfig = findRepositoryConfig(context.cwd, context.repoRoot, readTrust(configDir))
  const decision = decideDestination(
    { sessionTarget: { status: 'none' }, userConfig, repositoryConfig },
    { cwd: context.cwd, gitRemote: context.gitRemote, gitRemoteUnknown: context.gitRemoteUnknown, resumedElsewhere: false },
  )

  if (userConfig.status === 'invalid') context.out(`User settings: ${display(userConfig.error)}`)
  if (repositoryConfig.status === 'invalid') context.out(`Repository settings: ${display(repositoryConfig.error)}`)
  context.out(`Destination for this directory: ${formatDecision(decision)}`)

  if (repositoryConfig.status !== 'ok') return 0
  if (repositoryConfig.trusted) {
    context.out(`Repository settings ${display(repositoryConfig.path)} are confirmed.`)
    return 0
  }

  context.out(`Repository settings ${display(repositoryConfig.path)} are not confirmed yet. Rules:`)
  if (repositoryConfig.file.rules.length === 0) context.out('  (no rules)')
  for (const rule of repositoryConfig.file.rules) context.out(`  ${formatRule(rule)}`)
  context.out(`  sha256: ${repositoryConfig.sha256}`)
  const accepted = options.yes === true || (await context.confirm('Use these repository settings for the AI work log?'))
  if (!accepted) {
    context.out('Not confirmed. Records that match these rules stay pending.')
    return 0
  }
  // The user confirmed what was shown: record that exact content only.
  const current = loadRepositoryConfig(context.repoRoot, readTrust(configDir))
  if (current.status !== 'ok' || current.path !== repositoryConfig.path || current.sha256 !== repositoryConfig.sha256) {
    throw new Error('The repository settings changed while confirming. Run worklog target again.')
  }
  recordTrust(repositoryConfig.path, repositoryConfig.sha256, { configDir, now: context.now })
  context.out(`Confirmed ${display(repositoryConfig.path)}.`)
  return 0
}
