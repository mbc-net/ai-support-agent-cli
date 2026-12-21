import { getConfigDir } from '../config-manager'

import { DestinationRule, DestinationSpec, VISIBILITIES, WorklogVisibility } from './destination-config'
import { decideDestination, DestinationDecision, loadRepositoryConfig, loadUserConfig } from './destination'
import { isValidSessionId, lookupSessionTarget, readSessionTargets, removeSessionTarget, setSessionTarget } from './session-targets'
import { readTrust, recordTrust } from './trust'

/**
 * Body of `worklog target` (design §5.2). The commander registration lives in
 * the CLI command module; this function only needs the options and the I/O.
 *
 * - `--session <id>` with `--tenant` / `--project` / `--visibility`: write the
 *   session's destination to `session-targets.json` (rule 1). This is also
 *   the only way to resolve a session pending as `resumed_elsewhere`.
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
  tenant?: string
  project?: string
  visibility?: string
  clear?: boolean
  yes?: boolean
}

export interface WorklogTargetContext {
  cwd: string
  /** Root of the Git work tree of `cwd`, if any. */
  repoRoot?: string
  /** Remote URL of the work tree, as git prints it. */
  gitRemote?: string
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

export function formatDestination(spec: DestinationSpec): string {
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
  const detail = decision.detail === undefined ? '' : ` - ${display(decision.detail)}`
  return `pending: ${decision.pendingReason}${detail}`
}

export async function runWorklogTarget(options: WorklogTargetOptions, context: WorklogTargetContext): Promise<number> {
  try {
    const configDir = context.configDir ?? getConfigDir()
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
  const setting = options.tenant !== undefined || options.project !== undefined || options.visibility !== undefined
  if (options.clear) {
    if (setting) throw new Error('--clear cannot be combined with --tenant, --project or --visibility')
    const removed = removeSessionTarget(sessionId, { configDir })
    context.out(removed ? `Removed the target of session ${sessionId}.` : `Session ${sessionId} has no target.`)
    return 0
  }
  if (!setting) {
    const lookup = lookupSessionTarget(readSessionTargets(configDir), sessionId)
    if (lookup.status === 'none') context.out(`Session ${sessionId} has no target.`)
    else if (lookup.status === 'invalid') context.out(`Session ${sessionId}: ${display(lookup.error)}`)
    else context.out(`Session ${sessionId}: ${formatDestination(lookup.entry)}`)
    return 0
  }
  const visibility = options.visibility ?? 'internal'
  if (!VISIBILITIES.includes(visibility as WorklogVisibility)) throw new Error(`--visibility must be one of ${VISIBILITIES.join(', ')}`)
  const spec: DestinationSpec = { visibility: visibility as WorklogVisibility }
  if (options.tenant !== undefined) spec.subjectTenantCode = options.tenant
  if (options.project !== undefined) spec.subjectProjectCode = options.project
  const entry = setSessionTarget(sessionId, spec, { configDir, now: context.now })
  context.out(`Session ${sessionId}: ${formatDestination(entry)}`)
  return 0
}

async function runRepositoryTarget(options: WorklogTargetOptions, context: WorklogTargetContext, configDir: string): Promise<number> {
  if (options.tenant !== undefined || options.project !== undefined || options.visibility !== undefined || options.clear) {
    throw new Error('--tenant, --project, --visibility and --clear need --session')
  }
  const userConfig = loadUserConfig(configDir)
  const repositoryConfig = loadRepositoryConfig(context.repoRoot, readTrust(configDir))
  const decision = decideDestination(
    { sessionTarget: { status: 'none' }, userConfig, repositoryConfig },
    { cwd: context.cwd, gitRemote: context.gitRemote, resumedElsewhere: false },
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
