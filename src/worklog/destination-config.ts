import * as os from 'os'
import * as path from 'path'

import { normalizeGitRemote } from './git-remote'
import { isPlainObject } from './worklog-files'

/**
 * Types and validation of the AI work-log destination settings
 * (`worklog.json`, the repository's `.ai-support-agent/worklog.json` and the
 * entries of `session-targets.json`).
 *
 * The CLI validates the shape and resolves rules. The API authorizes delivery.
 */

/** Supported visibility values. */
export const VISIBILITIES = ['internal', 'tenant'] as const
export type WorklogVisibility = (typeof VISIBILITIES)[number]

/** A destination that may be written to the spool. */
export interface WorklogDestination {
  visibility: WorklogVisibility
  subjectTenantCode?: string
  subjectProjectCode?: string
}

/** A destination as written in a settings file (may still be unusable). */
export interface DestinationSpec {
  visibility: WorklogVisibility
  subjectTenantCode?: string
  subjectProjectCode?: string
}

export interface RuleMatch {
  /** Compared after normalizeGitRemote on both sides. */
  gitRemote?: string
  /** Absolute path (or `~/…`); matches the directory itself and everything below it. */
  path?: string
}

export interface DestinationRule extends DestinationSpec {
  match?: RuleMatch
}

export interface DestinationRuleFile {
  version: 1
  rules: DestinationRule[]
  /** User's `worklog.json` only: what to do with a record that no rule matches (default `internal`). */
  unmatched?: UnmatchedAction
}

export const UNMATCHED_ACTIONS = ['internal', 'hold'] as const
export type UnmatchedAction = (typeof UNMATCHED_ACTIONS)[number]

/**
 * Codes are sent as HTTP header values, so only a conservative character set
 * is accepted here. The server validates them again.
 */
const PROJECT_CODE_PATTERN = /^[A-Za-z0-9._-]{1,128}$/
export const CODE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const MAX_RULES = 1000
// Paths are shown to the user by `worklog target`; no terminal control sequences.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string }

const DESTINATION_KEYS = ['visibility', 'subjectTenantCode', 'subjectProjectCode']

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): string | undefined {
  return Object.keys(value).find((key) => !allowed.includes(key))
}

export function validateDestinationSpec(value: unknown): ValidationResult<DestinationSpec> {
  if (!isPlainObject(value)) return { ok: false, error: 'destination must be an object' }
  const unknownKey = hasOnlyKeys(value, DESTINATION_KEYS)
  if (unknownKey !== undefined) return { ok: false, error: `unknown key "${unknownKey}"` }
  return validateDestinationFields(value)
}

function validateDestinationFields(value: Record<string, unknown>): ValidationResult<DestinationSpec> {
  const { visibility, subjectTenantCode, subjectProjectCode } = value
  if (!VISIBILITIES.includes(visibility as WorklogVisibility)) {
    return { ok: false, error: `visibility must be one of ${VISIBILITIES.join(', ')}` }
  }
  for (const [name, code, pattern] of [
    ['subjectTenantCode', subjectTenantCode, CODE_PATTERN],
    ['subjectProjectCode', subjectProjectCode, PROJECT_CODE_PATTERN],
  ] as const) {
    if (code !== undefined && (typeof code !== 'string' || !pattern.test(code))) {
      return { ok: false, error: `${name} must match ${pattern.source}` }
    }
  }
  if (visibility === 'tenant' && subjectTenantCode === undefined) {
    return { ok: false, error: 'tenant visibility requires subjectTenantCode' }
  }
  if (subjectProjectCode !== undefined && subjectTenantCode === undefined) {
    return { ok: false, error: 'subjectProjectCode requires subjectTenantCode' }
  }
  const spec: DestinationSpec = { visibility: visibility as WorklogVisibility }
  if (subjectTenantCode !== undefined) spec.subjectTenantCode = subjectTenantCode as string
  if (subjectProjectCode !== undefined) spec.subjectProjectCode = subjectProjectCode as string
  return { ok: true, value: spec }
}

function validateMatch(value: unknown): ValidationResult<RuleMatch> {
  if (!isPlainObject(value)) return { ok: false, error: 'match must be an object' }
  const unknownKey = hasOnlyKeys(value, ['gitRemote', 'path'])
  if (unknownKey !== undefined) return { ok: false, error: `unknown match key "${unknownKey}"` }
  const match: RuleMatch = {}
  if (value.gitRemote !== undefined) {
    const normalized = typeof value.gitRemote === 'string' ? normalizeGitRemote(value.gitRemote) : undefined
    if (normalized === undefined) return { ok: false, error: 'match.gitRemote must be a Git remote URL' }
    match.gitRemote = normalized
  }
  if (value.path !== undefined) {
    if (
      typeof value.path !== 'string' ||
      !(path.isAbsolute(value.path) || value.path.startsWith('~/')) ||
      CONTROL_CHARS.test(value.path)
    ) {
      return { ok: false, error: 'match.path must be an absolute path or start with ~/' }
    }
    match.path = value.path
  }
  if (match.gitRemote === undefined && match.path === undefined) {
    return { ok: false, error: 'match needs gitRemote or path' }
  }
  return { ok: true, value: match }
}

/**
 * Validate a rule file. `isUserConfig` is true for the user's `worklog.json`
 * (its rules apply to every repository, so each must say where it applies).
 * A repository config may omit `match`: such a rule applies to the whole
 * repository. `unmatched` is read from the user's file only; other top-level
 * keys, such as `hookSource`, are not checked here.
 */
export function validateRuleFile(value: unknown, isUserConfig: boolean): ValidationResult<DestinationRuleFile> {
  if (!isPlainObject(value)) return { ok: false, error: 'the file must contain a JSON object' }
  if (value.version !== 1) return { ok: false, error: 'version must be 1' }
  const file: DestinationRuleFile = { version: 1, rules: [] }
  if (isUserConfig && value.unmatched !== undefined) {
    if (!UNMATCHED_ACTIONS.includes(value.unmatched as UnmatchedAction)) {
      return { ok: false, error: `unmatched must be one of ${UNMATCHED_ACTIONS.join(', ')}` }
    }
    file.unmatched = value.unmatched as UnmatchedAction
  }
  if (value.rules === undefined) return { ok: true, value: file }
  if (!Array.isArray(value.rules)) return { ok: false, error: 'rules must be an array' }
  if (value.rules.length > MAX_RULES) return { ok: false, error: `at most ${MAX_RULES} rules` }
  for (const [index, entry] of value.rules.entries()) {
    const result = validateRule(entry, isUserConfig)
    if (!result.ok) return { ok: false, error: `rules[${index}]: ${result.error}` }
    file.rules.push(result.value)
  }
  return { ok: true, value: file }
}

function validateRule(entry: unknown, requireMatch: boolean): ValidationResult<DestinationRule> {
  if (!isPlainObject(entry)) return { ok: false, error: 'rule must be an object' }
  const unknownKey = hasOnlyKeys(entry, ['match', ...DESTINATION_KEYS])
  if (unknownKey !== undefined) return { ok: false, error: `unknown key "${unknownKey}"` }
  const destination = validateDestinationFields(entry)
  if (!destination.ok) return destination
  const rule: DestinationRule = { ...destination.value }
  if (entry.match === undefined) {
    if (requireMatch) return { ok: false, error: 'match is required' }
  } else {
    const match = validateMatch(entry.match)
    if (!match.ok) return match
    rule.match = match.value
  }
  return { ok: true, value: rule }
}

function expandHome(p: string, homeDir: string): string {
  return p.startsWith('~/') ? path.join(homeDir, p.slice(2)) : p
}

export function isSameOrInside(dir: string, base: string): boolean {
  const relative = path.relative(base, dir)
  if (relative === '') return true
  // POSIX only (Windows is out of scope), so `relative` is never absolute.
  return relative !== '..' && !relative.startsWith(`..${path.sep}`)
}

export interface MatchContext {
  /** Working directory of the AI tool (absolute). */
  cwd: string
  /** Remote URL as reported by git (normalized here). */
  gitRemote?: string
  homeDir?: string
}

/** A rule matches when every condition it has matches (AND). */
export function ruleMatches(rule: DestinationRule, context: MatchContext): boolean {
  const match = rule.match
  if (match === undefined) return true
  if (match.gitRemote !== undefined && match.gitRemote !== normalizeGitRemote(context.gitRemote)) return false
  if (match.path !== undefined) {
    const base = path.resolve(expandHome(match.path, context.homeDir ?? os.homedir()))
    if (!isSameOrInside(path.resolve(context.cwd), base)) return false
  }
  return true
}

export function findMatchingRule(file: DestinationRuleFile, context: MatchContext): DestinationRule | undefined {
  return file.rules.find((rule) => ruleMatches(rule, context))
}

/** Copy only the destination fields (drops `match`). */
export function toDestinationSpec(value: DestinationSpec): DestinationSpec {
  const spec: DestinationSpec = { visibility: value.visibility }
  if (value.subjectTenantCode !== undefined) spec.subjectTenantCode = value.subjectTenantCode
  if (value.subjectProjectCode !== undefined) spec.subjectProjectCode = value.subjectProjectCode
  return spec
}

export function worklogDestinationHeaders(destination: WorklogDestination): Record<string, string> {
  const { subjectTenantCode, subjectProjectCode } = destination
  const headers: Record<string, string> = { 'x-work-log-visibility': destination.visibility }
  if (subjectTenantCode !== undefined) headers['x-work-log-subject-tenant-code'] = subjectTenantCode
  if (subjectProjectCode !== undefined) headers['x-work-log-subject-project-code'] = subjectProjectCode
  return headers
}
