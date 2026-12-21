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
export interface ArtifactLink {
  provider: 'claude'
  kind: 'artifact' | 'doc'
  action: 'upsert' | 'remove'
  title?: string
  url: string
}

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
    merged.set(link.url, { ...link, ...known, ...(title === undefined ? {} : { title }) })
  }
  return [...merged.values()]
}

/** The links of a stored event in the form that is sent. Anything else is dropped. */
export function wireArtifactLinks(value: unknown): ArtifactLink[] {
  if (!Array.isArray(value)) return []
  const links: ArtifactLink[] = []
  for (const entry of value as unknown[]) {
    if (!isPlainObject(entry)) continue
    const { provider, kind, action, title, url } = entry
    if (provider !== 'claude' || (kind !== 'artifact' && kind !== 'doc') || (action !== 'upsert' && action !== 'remove') ||
        typeof url !== 'string' || !URL_PATTERN.test(url) || (title !== undefined && typeof title !== 'string')) continue
    links.push({ provider, kind, action, ...(title === undefined ? {} : { title }), url })
  }
  return links.slice(0, MAX_EVENT_ARTIFACT_LINKS)
}
