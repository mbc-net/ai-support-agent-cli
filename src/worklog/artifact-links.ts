import toolTable from './artifact-tools.json'
import { redactLinkTitle } from './redaction'
import { isPlainObject } from './worklog-files'

/**
 * Links to pages that an AI tool made on its service.
 *
 * `artifact-tools.json` lists the calls that make, change or delete a page, and
 * where their results have its address. Only calls whose results have been seen
 * in real transcripts are listed. Addresses are taken from results and never
 * from an input or a text, which may name pages that were only read.
 */
export type ArtifactLink =
  | { provider: 'claude'; kind: 'artifact' | 'doc'; action: 'upsert' | 'remove'; title?: string; url: string }
  /** A file that Git tracks, on the default branch of `origin` (§5.9). Its title is the path in the repository. */
  | { provider: 'git'; kind: 'file'; action: 'upsert'; title?: string; url: string }

export type ArtifactLinkProvider = ArtifactLink['provider']
export const ARTIFACT_LINK_PROVIDERS: readonly ArtifactLinkProvider[] = ['claude', 'git']

export interface ArtifactToolRule {
  id: string
  tool: string
  name: string
  /** Values that the input must have. Keys of `input`, `require`, `url` and the titles are dotted paths. */
  input: Record<string, unknown>
  /** One of these must hold too: a key with an object, or a list with an entry that has the values. */
  inputAny?: ({ object: string } | { list: string; has: Record<string, unknown> })[]
  provider: 'claude'
  kind: 'artifact' | 'doc'
  action: 'upsert' | 'remove'
  /** `details`: `toolUseResult` of the transcript line. `text`: JSON in the first line of the result text. */
  result: 'details' | 'text'
  require?: Record<string, unknown>
  /** All of these must have the same address. */
  url: string[]
  resultTitle?: string
  inputTitle?: string
}

export const MAX_EVENT_ARTIFACT_LINKS = 10
export const MAX_GIT_LINK_URL_LENGTH = 2048
export const ARTIFACT_TOOL_RULES = toolTable.tools as unknown as readonly ArtifactToolRule[]
const URL_PATTERN = new RegExp(toolTable.urlPattern)

function valueAt(value: unknown, dottedPath: string): unknown {
  let current = value
  for (const key of dottedPath.split('.')) {
    if (!isPlainObject(current) || !Object.hasOwn(current, key)) return undefined
    current = current[key]
  }
  return current
}

function hasValues(value: unknown, expected: Record<string, unknown> = {}): boolean {
  return Object.entries(expected).every(([key, wanted]) => valueAt(value, key) === wanted)
}

function isRequested(rule: ArtifactToolRule, input: unknown): boolean {
  if (!hasValues(input, rule.input)) return false
  return !rule.inputAny || rule.inputAny.some(condition => {
    if ('object' in condition) return isPlainObject(valueAt(input, condition.object))
    const list = valueAt(input, condition.list)
    return Array.isArray(list) && list.some(entry => hasValues(entry, condition.has))
  })
}

function titleOf(value: unknown): string | undefined {
  return typeof value === 'string' ? redactLinkTitle(value) || undefined : undefined
}

export function findArtifactRule(name: unknown, input: unknown): { rule: ArtifactToolRule; title?: string } | undefined {
  const rule = ARTIFACT_TOOL_RULES.find(candidate => candidate.name === name && isRequested(candidate, input))
  return rule && { rule, title: rule.inputTitle === undefined ? undefined : titleOf(valueAt(input, rule.inputTitle)) }
}

function parseText(content: unknown): unknown {
  const text = typeof content === 'string' ? content
    : Array.isArray(content) && content.length === 1 && isPlainObject(content[0]) ? content[0].text : undefined
  if (typeof text !== 'string') return undefined
  try {
    // Advice for the AI follows the JSON after a line break.
    return JSON.parse(text.split('\n', 1)[0]) as unknown
  } catch {
    return undefined
  }
}

/** The link in a successful result, or undefined when the result does not clearly name one page. */
export function readArtifactLink(rule: ArtifactToolRule, inputTitle: string | undefined, content: unknown, details: unknown): ArtifactLink | undefined {
  const result = rule.result === 'details' ? details : parseText(content)
  if (!isPlainObject(result) || !hasValues(result, rule.require)) return undefined
  const urls = new Set(rule.url.map(key => valueAt(result, key)))
  const [value] = urls
  if (urls.size !== 1 || typeof value !== 'string') return undefined
  // The query and the fragment can hold a signature or a key.
  const url = value.replace(/[?#][\s\S]*$/, '')
  if (!URL_PATTERN.test(url)) return undefined
  const title = (rule.resultTitle === undefined ? undefined : titleOf(valueAt(result, rule.resultTitle))) ?? inputTitle
  return { provider: rule.provider, kind: rule.kind, action: rule.action, ...(title === undefined ? {} : { title }), url }
}

/** One link for each page, in the order of their last calls. */
export function mergeArtifactLinks(links: readonly ArtifactLink[]): ArtifactLink[] {
  const merged = new Map<string, ArtifactLink>()
  for (const link of links) {
    const previous = merged.get(link.url)
    merged.delete(link.url)
    // A deletion names neither the title nor the kind of the page.
    const known = previous && link.action === 'remove' ? { kind: previous.kind } : {}
    const title = link.title ?? previous?.title
    merged.set(link.url, { ...link, ...known, ...(title === undefined ? {} : { title }) } as ArtifactLink)
  }
  return [...merged.values()]
}

const GIT_NAME_SEGMENT = /^[A-Za-z0-9_.-]+$/
const GIT_REST_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/
/**
 * Control characters (Cc), format characters (Cf) and the other characters
 * that are ignored by default when shown. Cf holds the bidirectional controls
 * and invisible ones such as U+200B, U+2060, U+FEFF and U+00AD. The others are
 * invisible as well, such as U+034F, the variation selectors U+FE00-U+FE0F and
 * U+180B-U+180D, and the Hangul fillers U+115F, U+1160, U+3164 and U+FFA0. Any
 * of them could split a secret to slip past the redaction (§19).
 */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u

/** Whether a value of a Git link has a control, format or invisible character. */
export function hasControlOrFormatCharacter(value: string): boolean {
  return CONTROL_OR_FORMAT.test(value)
}

/** A namespace or repository name of a Git link. */
export function isGitNameSegment(segment: string): boolean {
  return GIT_NAME_SEGMENT.test(segment) && !['.', '..', '-'].includes(segment)
}

function isRestSegment(segment: string): boolean {
  if (!GIT_REST_SEGMENT.test(segment) || segment === '.' || segment === '..') return false
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    return false
  }
  // Cc and Cf: those the titles lose (Cc and the bidirectional controls), and the invisible ones (§19).
  // A `%` left after decoding (`%252D` is `%2D`) could hide a secret from the redaction, so the server rejects it too.
  return decoded !== '.' && decoded !== '..' && !/[/\\%]/.test(decoded) && !hasControlOrFormatCharacter(decoded)
}

/** The most parts of a Git link (names, repository and the rest), as the server counts them (GIT_MAX_SEGMENTS). */
const MAX_GIT_LINK_SEGMENTS = 64

/**
 * Whether an address is one that a Git link may have (§19): a file on a branch
 * of a repository on gitlab.com or github.com, with nothing else in it.
 */
export function isGitLinkUrl(url: string): boolean {
  if (url.length > MAX_GIT_LINK_URL_LENGTH) return false
  const match = /^https:\/\/(gitlab\.com|github\.com)(\/[^?#]*)$/.exec(url)
  if (!match) return false
  const [, host, pathPart] = match
  const segments = pathPart.slice(1).split('/')
  // GitHub has two names before `blob`. GitLab ends the namespace with `-`, which no name may be.
  const names = host === 'github.com' ? segments.slice(0, 2) : segments.slice(0, Math.max(0, segments.indexOf('-')))
  const separator = host === 'github.com' ? ['blob'] : ['-', 'blob']
  const rest = segments.slice(names.length + separator.length)
  return names.length >= 2 && separator.every((part, index) => segments[names.length + index] === part) &&
    names.length + rest.length <= MAX_GIT_LINK_SEGMENTS &&
    names.every(isGitNameSegment) && rest.length >= 2 && rest.every(isRestSegment)
}

function isSendableLink(entry: Record<string, unknown>): boolean {
  const { provider, kind, action, title, url } = entry
  if (typeof url !== 'string' || (title !== undefined && typeof title !== 'string')) return false
  if (provider === 'claude') return (kind === 'artifact' || kind === 'doc') && (action === 'upsert' || action === 'remove') && URL_PATTERN.test(url)
  return provider === 'git' && kind === 'file' && action === 'upsert' && isGitLinkUrl(url)
}

/**
 * The links of a stored event in the form that is sent, of the providers that
 * the server accepts. Anything else is dropped.
 */
export function wireArtifactLinks(value: unknown, providers: ReadonlySet<ArtifactLinkProvider> = new Set(['claude'])): ArtifactLink[] {
  if (!Array.isArray(value)) return []
  const links: ArtifactLink[] = []
  for (const entry of value as unknown[]) {
    if (!isPlainObject(entry) || !isSendableLink(entry) || !providers.has(entry.provider as ArtifactLinkProvider)) continue
    const { provider, kind, action, title, url } = entry
    links.push({ provider, kind, action, ...(title === undefined ? {} : { title }), url } as ArtifactLink)
  }
  return links.slice(0, MAX_EVENT_ARTIFACT_LINKS)
}
