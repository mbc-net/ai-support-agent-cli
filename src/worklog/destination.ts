import * as fs from 'fs'
import * as path from 'path'

import { getConfigDir } from '../config-manager'

import {
  areNoRecordFoldersUnchanged,
  DestinationRuleFile,
  DestinationSpec,
  findMatchingRule,
  findNoRecordRule,
  findRuleByRealPath,
  isNoRecord,
  MatchContext,
  RuleSearch,
  validateRuleFile,
  WorklogDestination,
} from './destination-config'
import { isMadeAfter, isRepositoryCertain, isSameFolder, readWorklogFolder } from './git-repository'
import { lookupSessionTarget, readSessionTargets, SessionTargetLookup } from './session-targets'
import { isTrusted, readTrust, sha256Hex, TrustReadResult } from './trust'
import { readSmallJsonFile, repoConfigPath, userConfigPath } from './worklog-files'

/**
 * Destination rules of the AI work log (design §5.2).
 *
 * Rules are evaluated in this order and the first one that applies decides:
 *
 * Before all of them, a `record: false` target of the session skips the record:
 * nothing is stored. Unless the session has a target of its own, a record is
 * also skipped, whatever the other rules or holds say, when
 * - any user rule with `record: false` matches, wherever it is in the file (if
 *   such a rule cannot be compared with the directory, the record is held), or
 * - no user rule matches and the user's `worklog.json` has `unmatched: skip`.
 *   This has to be certain: rules are also compared by real path, and the
 *   record is held when a rule cannot be compared.
 *
 * 0. A session resumed from another terminal (`resumedElsewhere`) stays
 *    pending (`resumed_elsewhere`). Only rule 1 can resolve it; rules 2–5 are
 *    never consulted, also when `worklog sync` decides pending records again.
 * 1. The session's entry in `session-targets.json`.
 * 2. The first matching rule of the user's `worklog.json`.
 * 3. The first matching rule of the repository's `.ai-support-agent/worklog.json`.
 * 4. The `default` of the user's `worklog.json`.
 * 5. Otherwise pending (`no_matching_rule`), or `internal` with no subject
 *    (unclassified) when the user's `worklog.json` has `unmatched: internal`.
 *
 * Before rules 4 and 5, and before `unmatched: skip` for user rules, the record
 * is held (`no_matching_rule` with `unverified`) when a rule may match that
 * could not be checked, because the Git remote or the repository's settings
 * could not be read. Only a rule before that one decides. With any
 * `record: false` rule, a record is also held before rules 2–5 when its
 * directory is gone: it may have been a link to a folder that is not recorded.
 *
 * When the rule that applies cannot be used, the result is pending and the
 * next rule is NOT tried: an untrusted repository config or a settings file that cannot be read
 * (the rule it would have given is unknown, so falling through could send the
 * record to the wrong place).
 */

export type DestinationRuleSource = 'session' | 'user' | 'repository' | 'default' | 'unmatched'

export const PENDING_REASONS = [
  'resumed_elsewhere',
  'visibility_tenant', // Older spool entries are re-evaluated with the current rules.
  'repository_untrusted',
  'invalid_session_target',
  'invalid_user_config',
  'invalid_repository_config',
  'no_matching_rule',
] as const
export type PendingReason = (typeof PENDING_REASONS)[number]

export type DestinationDecision =
  | {
      status: 'resolved'
      destination: WorklogDestination
      source: DestinationRuleSource
      /**
       * True when a session marked `resumed_elsewhere` was resolved (by rule
       * 1). The caller records the session as "decided again" so its
       * transcript is not sent.
       */
      resolvedResumedElsewhere: boolean
    }
  /** The user chose not to record this folder or session. */
  | { status: 'skipped'; source: 'session' | 'user' | 'unmatched' }
  | {
      status: 'pending'
      pendingReason: PendingReason
      /** The rule that applied (undefined for resumed_elsewhere without a session target). */
      source?: DestinationRuleSource
      /** Human-readable detail for `worklog status` (no record content). */
      detail?: string
      /** With `no_matching_rule`: a rule may match, but it could not be checked. */
      unverified?: true
    }

/** Repository config as seen at decision time. */
export type RepositoryConfigState =
  | { status: 'missing' }
  /** There may be one, but the repository could not be read. */
  | { status: 'unknown' }
  | { status: 'invalid'; path: string; error: string }
  | { status: 'ok'; path: string; sha256: string; trusted: boolean; file: DestinationRuleFile }

export type UserConfigState =
  | { status: 'missing' }
  | { status: 'invalid'; error: string }
  | { status: 'ok'; file: DestinationRuleFile }

/** Everything the rules look at, already loaded (see loadDestinationSources). */
export interface DestinationSources {
  sessionTarget: SessionTargetLookup
  userConfig: UserConfigState
  repositoryConfig: RepositoryConfigState
  /** The directory is gone, so it may have been a link to one that a `record: false` rule covers. */
  folderMissing?: boolean
}

export interface DestinationEventContext extends MatchContext {
  /**
   * The session is marked as resumed from another terminal: either this
   * event starts in the middle of a session this terminal has no record of,
   * or the session record already carries the mark. Decided by the caller.
   */
  resumedElsewhere: boolean
}

function fromSpec(spec: DestinationSpec, source: DestinationRuleSource, resolvedResumedElsewhere: boolean): DestinationDecision {
  const destination: WorklogDestination = { visibility: spec.visibility }
  if (spec.subjectTenantCode !== undefined) destination.subjectTenantCode = spec.subjectTenantCode
  if (spec.subjectProjectCode !== undefined) destination.subjectProjectCode = spec.subjectProjectCode
  return { status: 'resolved', destination, source, resolvedResumedElsewhere }
}

const UNVERIFIED: DestinationDecision = {
  status: 'pending', pendingReason: 'no_matching_rule', source: 'user', unverified: true,
  detail: 'the directory or its Git remote or repository could not be read, so a rule may apply that could not be checked; ' +
    'set a destination with worklog target --session, or add a rule with the path of the directory to worklog.json',
}

/** Apply the rules to already loaded sources. */
export function decideDestination(sources: DestinationSources, context: DestinationEventContext): DestinationDecision {
  // Rules 0 and 1.
  const target = sources.sessionTarget
  if (target.status === 'ok') {
    if (isNoRecord(target.entry)) return { status: 'skipped', source: 'session' }
    return fromSpec(target.entry, 'session', context.resumedElsewhere)
  }
  const user = sources.userConfig
  const noRecord = user.status === 'ok' ? findNoRecordRule(user.file.rules, context) : undefined
  if (noRecord?.status === 'match') return { status: 'skipped', source: 'user' }
  let userRule: RuleSearch = user.status === 'ok' ? findMatchingRule(user.file, context) : { status: 'none' }
  if (user.status === 'ok' && user.file.unmatched === 'skip' && userRule.status === 'none') {
    userRule = context.onlyAsWritten ? { status: 'unknown' } : findRuleByRealPath(user.file, context)
    if (userRule.status === 'none') return { status: 'skipped', source: 'unmatched' }
  }
  if (target.status === 'invalid') {
    return { status: 'pending', pendingReason: 'invalid_session_target', source: 'session', detail: target.error }
  }
  if (context.resumedElsewhere) {
    return { status: 'pending', pendingReason: 'resumed_elsewhere', detail: 'set a target with worklog target --session' }
  }

  // Rule 2.
  if (user.status === 'invalid') {
    return { status: 'pending', pendingReason: 'invalid_user_config', source: 'user', detail: user.error }
  }
  if (noRecord?.status === 'unknown') {
    return {
      status: 'pending', pendingReason: 'invalid_user_config', source: 'user',
      detail: `worklog.json: cannot resolve the folder ${noRecord.path} of a rule with record: false`,
    }
  }
  if (sources.folderMissing && user.status === 'ok' && user.file.rules.some(isNoRecord)) return UNVERIFIED
  if (userRule.status === 'unknown') {
    return userRule.path === undefined ? UNVERIFIED : {
      status: 'pending', pendingReason: 'invalid_user_config', source: 'user',
      detail: `worklog.json: cannot resolve the folder ${userRule.path} of a rule`,
    }
  }
  if (userRule.status === 'match') return fromSpec(userRule.rule, 'user', false)

  // Rule 3.
  const repo = sources.repositoryConfig
  if (repo.status === 'invalid') {
    return { status: 'pending', pendingReason: 'invalid_repository_config', source: 'repository', detail: repo.error }
  }
  if (repo.status === 'ok') {
    const found = findMatchingRule(repo.file, context)
    if (found.status === 'unknown') return UNVERIFIED
    if (found.status === 'match') {
      if (!repo.trusted) {
        return { status: 'pending', pendingReason: 'repository_untrusted', source: 'repository', detail: `confirm ${repo.path} with worklog target` }
      }
      return fromSpec(found.rule, 'repository', false)
    }
  }
  if (repo.status === 'unknown') return UNVERIFIED

  // Rules 4 and 5.
  if (user.status === 'ok' && user.file.default) return fromSpec(user.file.default, 'default', false)
  if (user.status === 'ok' && user.file.unmatched === 'internal') return fromSpec({ visibility: 'internal' }, 'unmatched', false)
  return { status: 'pending', pendingReason: 'no_matching_rule', source: 'unmatched', detail: 'add a rule for this directory or a default to worklog.json' }
}

export function loadUserConfig(configDir: string = getConfigDir()): UserConfigState {
  const read = readSmallJsonFile(userConfigPath(configDir))
  if (read.status === 'missing') return read
  if (read.status === 'invalid') return { status: 'invalid', error: `worklog.json: ${read.error}` }
  const validated = validateRuleFile(read.value, true)
  if (!validated.ok) return { status: 'invalid', error: `worklog.json: ${validated.error}` }
  return { status: 'ok', file: validated.value }
}

/**
 * Load the repository config of `repoRoot`. The trust check uses the real
 * path of the file, so the same file reached through a symlinked directory
 * is one entry in trust.json.
 */
export function loadRepositoryConfig(repoRoot: string | undefined, trust: TrustReadResult): RepositoryConfigState {
  if (repoRoot === undefined) return { status: 'missing' }
  const configPath = repoConfigPath(repoRoot)
  const read = readSmallJsonFile(configPath)
  if (read.status === 'missing') return read
  const realPath = realPathOr(configPath)
  if (read.status === 'invalid') return { status: 'invalid', path: realPath, error: `${realPath}: ${read.error}` }
  const validated = validateRuleFile(read.value, false)
  if (!validated.ok) return { status: 'invalid', path: realPath, error: `${realPath}: ${validated.error}` }
  const sha256 = sha256Hex(read.raw)
  return { status: 'ok', path: realPath, sha256, trusted: isTrusted(trust, realPath, sha256), file: validated.value }
}

function isDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory()
  } catch {
    return false
  }
}

/**
 * Whether a directory may belong to a repository with a config that was not
 * found, because Git did not report the repository or because it is gone. For
 * one that is gone or replaced there is no proof: it counts when a config was
 * seen before, or when the user has confirmed the config of any repository.
 */
function mayMissRepositoryConfig(cwd: string, repoRoot: string | undefined, trust: TrustReadResult, history: FolderHistory): boolean {
  if (repoRoot !== undefined && !history.repositoryReplaced && isDirectory(repoRoot)) return false
  const exists = !history.folderWasMissing && isDirectory(cwd)
  try {
    let directory = exists ? fs.realpathSync.native(cwd) : path.resolve(cwd)
    for (;;) {
      if ([path.join(directory, '.git'), repoConfigPath(directory)].every(file => isPresent(file))) return true
      const parent = path.dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  } catch {
    return true
  }
  if (repoRoot === undefined && exists) return false
  return history.repositoryConfigSeen === true || trust.status === 'invalid' || (trust.status === 'ok' && Object.keys(trust.file.repositories).length > 0)
}

/** Throws when it is not known. */
function isPresent(file: string): boolean {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return false
    throw error
  }
}

function realPathOr(filePath: string): string {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return filePath
  }
}

/** What earlier reads of the directory of a record found. */
export interface FolderHistory {
  /** There was a config in the repository, or it could not be ruled out. */
  repositoryConfigSeen?: boolean
  /** The directory was gone. One that exists now is another one. */
  folderWasMissing?: boolean
  /** The repository that was read is gone, and another one may be at its path. */
  repositoryReplaced?: boolean
}

/** Like loadRepositoryConfig, but tells apart "no config" and "not known". */
export function findRepositoryConfig(cwd: string, repoRoot: string | undefined, trust: TrustReadResult, history: FolderHistory = {}): RepositoryConfigState {
  // A config in a repository that took the place of the one of the record says nothing about it.
  const config = loadRepositoryConfig(history.repositoryReplaced ? undefined : repoRoot, trust)
  return config.status === 'missing' && mayMissRepositoryConfig(cwd, repoRoot, trust, history) ? { status: 'unknown' } : config
}

export interface ResolveDestinationInput extends DestinationEventContext, FolderHistory {
  sessionId: string
  /** Root of the Git work tree (where `.ai-support-agent/worklog.json` lives), if any. */
  repoRoot?: string
  configDir?: string
}

export function loadDestinationSources(
  input: Pick<ResolveDestinationInput, 'sessionId' | 'cwd' | 'repoRoot' | 'configDir'> & FolderHistory,
): DestinationSources {
  const configDir = input.configDir ?? getConfigDir()
  return {
    sessionTarget: lookupSessionTarget(readSessionTargets(configDir), input.sessionId),
    userConfig: loadUserConfig(configDir),
    repositoryConfig: findRepositoryConfig(input.cwd, input.repoRoot, readTrust(configDir), input),
    folderMissing: input.folderWasMissing === true || !isDirectory(input.cwd),
  }
}

/**
 * Read the settings and decide the destination of one event. Used by
 * `worklog hook` when an event arrives and by `worklog sync` when it decides
 * pending records again (pass `resumedElsewhere` from the session record so a
 * resumed session is only resolved by rule 1).
 */
export function resolveDestination(input: ResolveDestinationInput): DestinationDecision {
  return decideDestination(loadDestinationSources(input), input)
}

/**
 * The destination that a record made earlier in another folder would have, or
 * undefined when it is not certain: the folder, its repository or the folder of
 * a rule may have changed `since` then, and the next rule would then apply.
 */
export async function resolveEarlierFolder(
  input: { configDir: string; cwd: string; sessionId: string; resumedElsewhere: boolean; since: number },
): Promise<DestinationDecision | undefined> {
  const repository = await readWorklogFolder(input.cwd)
  const sources = loadDestinationSources({ ...input, repoRoot: repository.repoRoot })
  const decision = decideDestination(sources, { ...input, ...repository })
  // A target of the session comes before all rules, whatever the folder is.
  if (decision.source === 'session') return decision
  // Checked last, so that a change during the decision counts too.
  const { userConfig } = sources
  try {
    const certain = userConfig.status === 'ok' && areNoRecordFoldersUnchanged(userConfig.file.rules, input.since) &&
      isRepositoryCertain(input.cwd, repository) && isSameFolder(input.cwd, repository.cwdId) && !isMadeAfter(input.cwd, input.since)
    return certain ? decision : undefined
  } catch {
    return undefined
  }
}
