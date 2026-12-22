import { normalizeGitRemote } from './git-remote'
import redactionRulesJson from './redaction-rules.json'

/**
 * Secret redaction of the AI work log (design §9).
 *
 * The rule table is the JSON file next to this module
 * (`redaction-rules.json`). The server runs the same file; its tests compare
 * the file's hash with the one in the published CLI package, and both sides
 * run the shared test data
 * (`__tests__/worklog/fixtures/redaction-cases.json`).
 *
 * Applied to: the prompt / response text, every line of a transcript,
 * `gitRemote` (normalized first), `gitBranch`, `cwdLabel` and `deviceLabel`
 * (control characters removed first, truncated last). NOT applied to
 * `gitCommit` and `deviceId`: a 40-character value could be mistaken for a
 * token and broken, so they are protected by their format checks instead.
 *
 * A redacted part becomes `[REDACTED:<type>]`. The original value is not
 * kept anywhere.
 */

export interface RedactionRuleSpec {
  id: string
  type: string
  pattern: string
  flags: string
  description?: string
}

export interface RedactionTable {
  version: number
  placeholder: string
  rules: RedactionRuleSpec[]
  deviceLabel: { removePattern: string; removeFlags: string; maxCodePoints: number }
}

export interface CompiledRedactionRule {
  id: string
  type: string
  regex: RegExp
  /** True when the pattern has a `secret` group: only that group is replaced. */
  partial: boolean
}

export interface CompiledRedactionTable {
  version: number
  rules: CompiledRedactionRule[]
  placeholder: (type: string) => string
  deviceLabelRemove: RegExp
  deviceLabelMaxCodePoints: number
}

const RULE_ID_PATTERN = /^[a-z0-9_]+$/
const ALLOWED_FLAGS = /^[gimsu]*$/

/** Validate and compile a rule table. Throws on any problem. */
export function compileRedactionTable(table: RedactionTable): CompiledRedactionTable {
  if (table.version !== 1) throw new Error('redaction rules: unsupported version')
  if (!table.placeholder.includes('{type}')) throw new Error('redaction rules: placeholder needs {type}')
  const ids = new Set<string>()
  const rules = table.rules.map((rule) => {
    if (!RULE_ID_PATTERN.test(rule.id) || !RULE_ID_PATTERN.test(rule.type)) throw new Error(`redaction rules: invalid id or type "${rule.id}"`)
    if (ids.has(rule.id)) throw new Error(`redaction rules: duplicate id "${rule.id}"`)
    ids.add(rule.id)
    if (!ALLOWED_FLAGS.test(rule.flags)) throw new Error(`redaction rules: invalid flags for "${rule.id}"`)
    const flags = rule.flags.includes('g') ? rule.flags : `${rule.flags}g`
    return { id: rule.id, type: rule.type, regex: new RegExp(rule.pattern, flags), partial: /\(\?<secret>/.test(rule.pattern) }
  })
  const { removePattern, removeFlags, maxCodePoints } = table.deviceLabel
  if (!ALLOWED_FLAGS.test(removeFlags)) throw new Error('redaction rules: invalid deviceLabel flags')
  if (!Number.isInteger(maxCodePoints) || maxCodePoints <= 0) throw new Error('redaction rules: invalid deviceLabel.maxCodePoints')
  return {
    version: table.version,
    rules,
    placeholder: (type) => table.placeholder.replace('{type}', type),
    deviceLabelRemove: new RegExp(removePattern, removeFlags.includes('g') ? removeFlags : `${removeFlags}g`),
    deviceLabelMaxCodePoints: maxCodePoints,
  }
}

export const REDACTION_TABLE: CompiledRedactionTable = compileRedactionTable(redactionRulesJson as RedactionTable)

interface MatchGroups {
  pre?: string
  secret?: string
  post?: string
}

/** Redact every known secret format in a text. */
export function redactText(text: string, table: CompiledRedactionTable = REDACTION_TABLE): string {
  let result = text
  for (const rule of table.rules) {
    const replacement = table.placeholder(rule.type)
    rule.regex.lastIndex = 0
    result = result.replace(rule.regex, (...args: unknown[]) => {
      if (!rule.partial) return replacement
      const groups = args[args.length - 1] as MatchGroups
      return `${groups.pre ?? ''}${replacement}${groups.post ?? ''}`
    })
  }
  return result
}

const PEM_BEGIN = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----/
const PEM_END = /-----END[A-Z0-9 ]*PRIVATE KEY-----/
/** Base64 body and header lines (`Proc-Type: 4,ENCRYPTED`) of a PEM block. */
const PEM_BODY_LINE = /^[A-Za-z0-9+/=\s:,.-]*$/

/**
 * Redact a transcript line by line. A private key block can span lines in a
 * plain-text transcript, so the redactor remembers an open block: the lines
 * inside it are replaced as a whole, up to and including the END line.
 * (In JSONL a key inside a JSON string is on one line, with `\n` escapes,
 * and is handled by the rule table.)
 */
export function createLineRedactor(table: CompiledRedactionTable = REDACTION_TABLE): (line: string) => string {
  const placeholder = table.placeholder('private_key')
  let inBlock = false
  return (line: string): string => {
    let prefix = ''
    let rest = line
    if (inBlock) {
      const end = PEM_END.exec(rest)
      if (end) {
        prefix = placeholder
        rest = rest.slice(end.index + end[0].length)
      } else if (PEM_BODY_LINE.test(rest)) {
        return placeholder
      }
      // A line that is neither the body nor the END line closes the block
      // (a cut-off key), so the rest of the transcript is not swallowed.
      inBlock = false
    }
    const begin = PEM_BEGIN.exec(rest)
    if (begin) {
      const afterBegin = rest.slice(begin.index + begin[0].length)
      if (!PEM_END.test(afterBegin) && PEM_BODY_LINE.test(afterBegin)) {
        // Plain-text block that continues on the next lines.
        inBlock = true
        return prefix + redactText(rest.slice(0, begin.index), table) + placeholder
      }
    }
    return prefix + redactText(rest, table)
  }
}

export function redactLines(lines: readonly string[], table: CompiledRedactionTable = REDACTION_TABLE): string[] {
  const redact = createLineRedactor(table)
  return lines.map((line) => redact(line))
}

/**
 * Remove the characters that `deviceLabel` and link titles lose: control and
 * bidirectional control characters (the `removePattern` of the rule table).
 */
export function removeControlCharacters(value: string, table: CompiledRedactionTable = REDACTION_TABLE): string {
  table.deviceLabelRemove.lastIndex = 0
  return value.replace(table.deviceLabelRemove, '')
}

/**
 * `deviceLabel`: remove control and bidirectional control characters, then
 * redact, then truncate to 64 code points (the server does the same, so a
 * control character cannot split a secret to slip past the rules).
 */
export function sanitizeDeviceLabel(label: string, table: CompiledRedactionTable = REDACTION_TABLE): string {
  const cleaned = removeControlCharacters(label, table)
  return Array.from(redactText(cleaned, table)).slice(0, table.deviceLabelMaxCodePoints).join('')
}

const MAX_LINK_TITLE_CODE_POINTS = 200

// Some rules take quadratic time, and a title can be megabytes long.
const MAX_LINK_TITLE_INPUT_CODE_POINTS = 4096

function hasMoreCodePoints(value: string, limit: number): boolean {
  // A code point has at most two units.
  if (value.length > 2 * limit) return true
  let count = 0
  for (const _character of value) if (++count > limit) return true
  return false
}

/**
 * Format characters (Cf) and the other characters that are ignored by default
 * when shown, such as U+200B, U+FEFF, U+034F or the variation selectors. They
 * are invisible, and one could split a secret to slip past the rules.
 */
const INVISIBLE_CHARACTERS = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu

/**
 * Title of a link to a page: like `deviceLabel`, also without the invisible
 * characters (Cf and Default_Ignorable_Code_Point), with its own length. Empty
 * when the input is too long: cutting it before the redaction could leave a
 * part of a secret that no rule recognizes any more.
 */
export function redactLinkTitle(title: string, table: CompiledRedactionTable = REDACTION_TABLE): string {
  const cleaned = removeControlCharacters(title, table).replace(INVISIBLE_CHARACTERS, '')
  if (hasMoreCodePoints(cleaned, MAX_LINK_TITLE_INPUT_CODE_POINTS)) return ''
  return Array.from(redactText(cleaned, table)).slice(0, MAX_LINK_TITLE_CODE_POINTS).join('').trim()
}

/** `gitRemote`: normalize (credentials, query, fragment removed), then redact. */
export function redactGitRemote(value: string, table: CompiledRedactionTable = REDACTION_TABLE): string | undefined {
  const normalized = normalizeGitRemote(value)
  return normalized === undefined ? undefined : redactText(normalized, table)
}

export interface RedactableEventFields {
  text?: string
  gitRemote?: string
  gitBranch?: string
  cwdLabel?: string
  deviceLabel?: string
}

/**
 * Redact the fields of one work-log event that may carry secrets. Other
 * fields (`gitCommit`, `deviceId`, …) are returned untouched. A `gitRemote`
 * that cannot be normalized is dropped.
 */
export function redactEventFields<T extends RedactableEventFields>(event: T, table: CompiledRedactionTable = REDACTION_TABLE): T {
  const result: T = { ...event }
  if (typeof event.text === 'string') result.text = redactText(event.text, table)
  if (typeof event.gitBranch === 'string') result.gitBranch = redactText(event.gitBranch, table)
  if (typeof event.cwdLabel === 'string') result.cwdLabel = redactText(event.cwdLabel, table)
  if (typeof event.deviceLabel === 'string') result.deviceLabel = sanitizeDeviceLabel(event.deviceLabel, table)
  if (typeof event.gitRemote === 'string') {
    const gitRemote = redactGitRemote(event.gitRemote, table)
    if (gitRemote === undefined) delete result.gitRemote
    else result.gitRemote = gitRemote
  }
  return result
}
