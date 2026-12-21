import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { isMadeAfter } from './git-repository'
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

/** Do not store or send the record at all. */
export interface NoRecordSpec {
  record: false
}

/** What a user rule or a session target can say. */
export type TargetSpec = DestinationSpec | NoRecordSpec

export type DestinationRule = TargetSpec & { match?: RuleMatch }

export function isNoRecord<T extends TargetSpec>(target: T): target is Extract<T, NoRecordSpec> {
  return 'record' in target
}

export interface DestinationRuleFile {
  version: 1
  rules: DestinationRule[]
  /** User's `worklog.json` only: the destination of a record that no rule matches (always `internal`, with a project). */
  default?: DestinationSpec
  /** User's `worklog.json` only: what to do with a record that no rule matches when there is no `default` (`hold` if omitted). `skip` does not record it. */
  unmatched?: UnmatchedAction
}

export const UNMATCHED_ACTIONS = ['internal', 'hold', 'skip'] as const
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

/** A destination, or `{ record: false }` alone. */
export function validateTargetSpec(value: unknown): ValidationResult<TargetSpec> {
  if (!isPlainObject(value) || !('record' in value)) return validateDestinationSpec(value)
  if (value.record !== false) return { ok: false, error: 'record must be false' }
  if (Object.keys(value).length > 1) return { ok: false, error: 'record cannot be combined with a destination' }
  return { ok: true, value: { record: false } }
}

function validateDefault(value: unknown): ValidationResult<DestinationSpec> {
  const destination = validateDestinationSpec(value)
  if (!destination.ok) return destination
  const { visibility, subjectTenantCode, subjectProjectCode } = destination.value
  // Records that matched nothing must never become visible to a customer.
  if (visibility !== 'internal') return { ok: false, error: 'visibility must be internal' }
  if (subjectTenantCode === undefined || subjectProjectCode === undefined) {
    return { ok: false, error: 'subjectTenantCode and subjectProjectCode are required' }
  }
  return destination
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

export function isAbsoluteOrHomePath(value: string): boolean {
  return (path.isAbsolute(value) || value.startsWith('~/')) && !CONTROL_CHARS.test(value)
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
    if (typeof value.path !== 'string' || !isAbsoluteOrHomePath(value.path)) {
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
 * repository. `default`, `unmatched` and `record: false` are read from the
 * user's file only; other top-level keys, such as `hookSource` and `showLink`,
 * are not checked here.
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
  if (isUserConfig && value.default !== undefined) {
    const result = validateDefault(value.default)
    if (!result.ok) return { ok: false, error: `default: ${result.error}` }
    if (file.unmatched === 'skip') return { ok: false, error: 'unmatched: skip cannot be combined with default' }
    file.default = result.value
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

function validateRule(entry: unknown, isUserConfig: boolean): ValidationResult<DestinationRule> {
  if (!isPlainObject(entry)) return { ok: false, error: 'rule must be an object' }
  const unknownKey = hasOnlyKeys(entry, ['match', ...DESTINATION_KEYS, ...(isUserConfig ? ['record'] : [])])
  if (unknownKey !== undefined) return { ok: false, error: `unknown key "${unknownKey}"` }
  const { match: entryMatch, ...fields } = entry
  const target = validateTargetSpec(fields)
  if (!target.ok) return target
  const rule: DestinationRule = { ...target.value }
  if (entryMatch === undefined) {
    if (isUserConfig) return { ok: false, error: 'match is required' }
  } else {
    const match = validateMatch(entryMatch)
    if (!match.ok) return match
    // Git may fail to report the remote, and the folder would then be recorded.
    if (isNoRecord(rule) && match.value.gitRemote !== undefined) {
      return { ok: false, error: 'record: false can only be used with match.path, not with match.gitRemote' }
    }
    rule.match = match.value
  }
  return { ok: true, value: rule }
}

export function expandHome(p: string, homeDir: string = os.homedir()): string {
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
  /** Git could not read the remote, so a `gitRemote` rule may match without being found. */
  gitRemoteUnknown?: boolean
  /** The directory of a held record may be another one now, so its real path says nothing. */
  onlyAsWritten?: boolean
  homeDir?: string
}

/** A rule matches when every condition it has matches (AND). */
export function ruleMatches(rule: DestinationRule, context: MatchContext): boolean {
  const match = rule.match
  if (match === undefined) return true
  if (match.gitRemote !== undefined && match.gitRemote !== normalizeGitRemote(context.gitRemote)) return false
  if (match.path !== undefined) {
    return isSameOrInside(path.resolve(context.cwd), path.resolve(expandHome(match.path, context.homeDir)))
  }
  return true
}

/**
 * The real path of a directory. A part that does not exist (any more) is kept
 * as written, and a link to such a part is still followed: a record may be
 * decided again while its volume is not mounted. Other failures throw.
 */
function resolveRealPath(directory: string, links = 0): string {
  try {
    return fs.realpathSync.native(directory)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const parent = path.dirname(directory)
    if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === directory || links > 40) throw error
    const candidate = path.join(resolveRealPath(parent, links), path.basename(directory))
    if (!fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) return candidate
    return resolveRealPath(path.resolve(path.dirname(candidate), fs.readlinkSync(candidate)), links + 1)
  }
}

/**
 * Whether a directory is a rule's folder or below it, as written or by the real
 * path: an AI tool may report either for a linked folder. Throws when a real
 * path is needed and cannot be read.
 */
function isInFolder({ cwd: directory, homeDir, onlyAsWritten }: MatchContext, folder: string): boolean {
  const cwd = path.resolve(directory)
  const base = path.resolve(expandHome(folder, homeDir))
  if (isSameOrInside(cwd, base)) return true
  const realBase = resolveRealPath(base)
  if (isSameOrInside(cwd, realBase)) return true
  if (onlyAsWritten) return false
  const realCwd = resolveRealPath(cwd)
  return isSameOrInside(realCwd, realBase) || isSameOrInside(realCwd, base)
}

export type NoRecordMatch =
  | { status: 'none' }
  | { status: 'match'; path: string }
  /** The folder of a rule could not be compared, so the record must not be sent. */
  | { status: 'unknown'; path: string }

/**
 * Find a `record: false` rule for the directory, whatever its position in the
 * file. Folders are compared as written and by their real path.
 */
export function findNoRecordRule(rules: DestinationRule[], context: MatchContext): NoRecordMatch {
  const folders = rules.flatMap(rule => isNoRecord(rule) && rule.match?.path !== undefined ? [rule.match.path] : [])
  let unknown: string | undefined
  for (const folder of folders) {
    try {
      if (isInFolder(context, folder)) return { status: 'match', path: folder }
    } catch {
      unknown ??= folder
    }
  }
  return unknown === undefined ? { status: 'none' } : { status: 'unknown', path: unknown }
}

/**
 * True when the folder of every `record: false` rule exists and is not newer
 * than a time. A rule for a link that is gone, or leads elsewhere now, does not
 * match the folder that the link led to.
 */
export function areNoRecordFoldersUnchanged(rules: DestinationRule[], since: number): boolean {
  return rules.every(rule => {
    if (!isNoRecord(rule) || rule.match?.path === undefined) return true
    const folder = expandHome(rule.match.path)
    return fs.statSync(folder, { throwIfNoEntry: false }) !== undefined && !isMadeAfter(folder, since)
  })
}

export type RuleSearch =
  | { status: 'none' }
  | { status: 'match'; rule: DestinationSpec }
  /** A rule that could be the first match cannot be compared. Without a path, the Git remote is not known. */
  | { status: 'unknown'; path?: string }

/**
 * The first matching rule that has a destination. Rules after one that needs a
 * Git remote that is not known are not tried: that one might be the match.
 */
export function findMatchingRule(file: DestinationRuleFile, context: MatchContext): RuleSearch {
  for (const rule of file.rules) {
    if (isNoRecord(rule)) continue
    if (ruleMatches(rule, context)) return { status: 'match', rule }
    const needsRemote = context.gitRemoteUnknown === true && rule.match?.gitRemote !== undefined
    if (needsRemote && ruleMatches({ ...rule, match: { path: rule.match?.path } }, context)) return { status: 'unknown' }
  }
  return { status: 'none' }
}

/**
 * Like findMatchingRule, but also compares real paths. Used before a record is
 * thrown away because no rule matches it. Rules after one that cannot be
 * compared are not tried: that one might have been the right destination.
 */
export function findRuleByRealPath(file: DestinationRuleFile, context: MatchContext): RuleSearch {
  for (const rule of file.rules) {
    if (isNoRecord(rule)) continue
    const folder = rule.match?.path
    const remote = rule.match?.gitRemote
    const remoteUnknown = remote !== undefined && context.gitRemoteUnknown === true
    if (remote !== undefined && !remoteUnknown && remote !== normalizeGitRemote(context.gitRemote)) continue
    try {
      if (folder !== undefined && !isInFolder(context, folder)) continue
    } catch {
      return { status: 'unknown', path: folder }
    }
    return remoteUnknown ? { status: 'unknown' } : { status: 'match', rule }
  }
  return { status: 'none' }
}

export function worklogDestinationHeaders(destination: WorklogDestination): Record<string, string> {
  const { subjectTenantCode, subjectProjectCode } = destination
  const headers: Record<string, string> = { 'x-work-log-visibility': destination.visibility }
  if (subjectTenantCode !== undefined) headers['x-work-log-subject-tenant-code'] = subjectTenantCode
  if (subjectProjectCode !== undefined) headers['x-work-log-subject-project-code'] = subjectProjectCode
  return headers
}
