import * as fs from 'fs'

import { getConfigDir } from '../config-manager'

import {
  DestinationRuleFile,
  DestinationSpec,
  findMatchingRule,
  MatchContext,
  validateRuleFile,
  WorklogDestination,
} from './destination-config'
import { lookupSessionTarget, readSessionTargets, SessionTargetLookup } from './session-targets'
import { isTrusted, readTrust, sha256Hex, TrustReadResult } from './trust'
import { readSmallJsonFile, repoConfigPath, userConfigPath } from './worklog-files'

/**
 * Destination rules of the AI work log (design §5.2).
 *
 * Rules are evaluated in this order and the first one that applies decides:
 *
 * 0. A session resumed from another terminal (`resumedElsewhere`) stays
 *    pending (`resumed_elsewhere`). Only rule 1 can resolve it; rules 2–4 are
 *    never consulted, also when `worklog sync` decides pending records again.
 * 1. The session's entry in `session-targets.json`.
 * 2. The first matching rule of the user's `worklog.json`.
 * 3. The first matching rule of the repository's `.ai-support-agent/worklog.json`.
 * 4. Otherwise `internal` with no subject (unclassified), or pending
 *    (`no_matching_rule`) when the user's `worklog.json` has `unmatched: hold`.
 *
 * When the rule that applies cannot be used, the result is pending and the
 * next rule is NOT tried: an untrusted repository config or a settings file that cannot be read
 * (the rule it would have given is unknown, so falling through could send the
 * record to the wrong place).
 */

export type DestinationRuleSource = 'session' | 'user' | 'repository' | 'default'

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
  | {
      status: 'pending'
      pendingReason: PendingReason
      /** The rule that applied (undefined for resumed_elsewhere without a session target). */
      source?: DestinationRuleSource
      /** Human-readable detail for `worklog status` (no record content). */
      detail?: string
    }

/** Repository config as seen at decision time. */
export type RepositoryConfigState =
  | { status: 'missing' }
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

/** Apply rules 0–4 to already loaded sources. No I/O. */
export function decideDestination(sources: DestinationSources, context: DestinationEventContext): DestinationDecision {
  // Rules 0 and 1.
  const target = sources.sessionTarget
  if (target.status === 'invalid') {
    return { status: 'pending', pendingReason: 'invalid_session_target', source: 'session', detail: target.error }
  }
  if (target.status === 'ok') return fromSpec(target.entry, 'session', context.resumedElsewhere)
  if (context.resumedElsewhere) {
    return { status: 'pending', pendingReason: 'resumed_elsewhere', detail: 'set a target with worklog target --session' }
  }

  // Rule 2.
  const user = sources.userConfig
  if (user.status === 'invalid') {
    return { status: 'pending', pendingReason: 'invalid_user_config', source: 'user', detail: user.error }
  }
  if (user.status === 'ok') {
    const rule = findMatchingRule(user.file, context)
    if (rule) return fromSpec(rule, 'user', false)
  }

  // Rule 3.
  const repo = sources.repositoryConfig
  if (repo.status === 'invalid') {
    return { status: 'pending', pendingReason: 'invalid_repository_config', source: 'repository', detail: repo.error }
  }
  if (repo.status === 'ok') {
    const rule = findMatchingRule(repo.file, context)
    if (rule) {
      if (!repo.trusted) {
        return { status: 'pending', pendingReason: 'repository_untrusted', source: 'repository', detail: `confirm ${repo.path} with worklog target` }
      }
      return fromSpec(rule, 'repository', false)
    }
  }

  // Rule 4.
  if (user.status === 'ok' && user.file.unmatched === 'hold') {
    return { status: 'pending', pendingReason: 'no_matching_rule', source: 'default', detail: 'add a rule for this directory to worklog.json' }
  }
  return { status: 'resolved', destination: { visibility: 'internal' }, source: 'default', resolvedResumedElsewhere: false }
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

function realPathOr(filePath: string): string {
  try {
    return fs.realpathSync(filePath)
  } catch {
    return filePath
  }
}

export interface ResolveDestinationInput extends DestinationEventContext {
  sessionId: string
  /** Root of the Git work tree (where `.ai-support-agent/worklog.json` lives), if any. */
  repoRoot?: string
  configDir?: string
}

export function loadDestinationSources(input: { sessionId: string; repoRoot?: string; configDir?: string }): DestinationSources {
  const configDir = input.configDir ?? getConfigDir()
  return {
    sessionTarget: lookupSessionTarget(readSessionTargets(configDir), input.sessionId),
    userConfig: loadUserConfig(configDir),
    repositoryConfig: loadRepositoryConfig(input.repoRoot, readTrust(configDir)),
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
