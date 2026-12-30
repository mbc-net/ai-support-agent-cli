import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'

import { artifactFingerprint } from './artifact-add-receipts'
import { checkFolderPolicy, prepareContent, readSelectedFile, selection, verifyFilePath } from './artifact-file'
import { artifactsEnabled, stateDirectory } from './artifact-transcript'
import { isNoRecord, validateDestinationSpec, type DestinationSpec } from './destination-config'
import { isOutsideGit, readFolderId, runGit } from './git-repository'
import type { WorklogHookInput } from './hook-input'
import { isValidSessionId, lookupSessionTarget, readSessionTargets } from './session-targets'
import { hasTranscriptEventForSession } from './transcript-evidence'
import { UUID_V7_PATTERN } from './uuidv7'
import { appendJsonLine, hookErrorsPath, isPlainObject, readSmallJsonFile, userConfigPath, writeWorklogJson } from './worklog-files'

export interface PdfSuggestion {
  id: string
  file: string
}

function candidatePath(configDir: string, id: string): string {
  return path.join(stateDirectory(configDir), `pdf-${id}.json`)
}

function workspace(cwd: string): string {
  return artifactFingerprint(JSON.stringify([path.resolve(cwd), readFolderId(cwd)]))
}

/** Find the closing delimiter without treating parentheses inside a file name as the end of a link. */
function linkDestination(text: string, start: number): string | undefined {
  let depth = 0
  for (let i = start; i < text.length && i - start <= 4096; i++) {
    if (text[i] === '\n' || text[i] === '\r') break
    if (text[i] === '\\' && (text[i + 1] === '(' || text[i + 1] === ')')) {
      i++
    } else if (text[i] === '(') {
      depth++
    } else if (text[i] === ')') {
      if (depth === 0) return text.slice(start, i)
      depth--
    }
  }
  return undefined
}

/** Only consider explicit links, never scan a workspace or the Downloads folder. */
function pdfLinks(text: string): string[] {
  const links = new Set<string>()
  for (const match of text.matchAll(/\[[^\[\]\r\n]*\]\(/g)) {
    const raw = linkDestination(text, match.index + match[0].length)
      ?.replace(/\s+(?:"[^"]*"|'[^']*'|\([^()]*\))$/, '')
    if (!raw || /%2f|%5c/i.test(raw)) continue
    let file: string
    try {
      const destination = raw.replace(/^<(.+)>$/, '$1').replace(/\\([()])/g, '$1')
      file = decodeURIComponent(destination.replace(/%(?![a-f0-9]{2})/gi, '%25'))
    } catch {
      continue
    }
    if (/\.pdf$/i.test(file) && !file.includes('\0') && !/^[a-z][a-z0-9+.-]*:/i.test(file)) links.add(file)
    if (links.size === 8) break
  }
  return [...links]
}

export async function isUntrackedPdf(file: string): Promise<boolean> {
  await verifyFilePath(file)
  const folder = path.dirname(file)
  if (isOutsideGit(folder)) return true
  const result = await runGit(folder, ['ls-files', '-z', '--', `:(literal)${path.basename(file)}`])
  if (result.exitCode !== 0) throw new Error('Unable to verify PDF tracking status')
  return result.stdout === ''
}

async function readPdf(configDir: string, cwd: string, link: string, since: number) {
  const downloads = path.join(homedir(), 'Downloads')
  const copied = path.dirname(link) === downloads
  const { candidate, displayPath } = await selection(cwd, copied ? path.basename(link) : link)
  await verifyFilePath(candidate)
  checkFolderPolicy(configDir, path.dirname(candidate))
  const stat = fs.lstatSync(candidate)
  if (stat.mtimeMs < since || !stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return
  if (!await isUntrackedPdf(candidate)) return
  const bytes = prepareContent(await readSelectedFile(candidate), 'pdf')
  if (copied) {
    checkFolderPolicy(configDir, downloads)
    const copy = await selection(downloads, path.basename(link))
    if (!bytes.equals(await readSelectedFile(copy.candidate))) return
  }
  return { file: displayPath, fingerprint: artifactFingerprint(bytes) }
}

/** Keep only local metadata. The event can leave the spool before the user selects a PDF. */
export async function collectCodexPdfs(
  configDir: string, hook: WorklogHookInput, destination: DestinationSpec, eventId: string, text: string, now: number,
): Promise<PdfSuggestion[]> {
  const { sessionId, turnId, cwd } = hook
  const marker = path.join(stateDirectory(configDir), `codex-${sessionId}.json`)
  const folder = workspace(cwd)
  if (hook.kind === 'prompt') {
    writeWorklogJson(marker, { turnId, folder, since: now, destination })
    return []
  }
  const start = readSmallJsonFile(marker)
  if (start.status === 'missing') return []
  if (start.status !== 'ok' || !isPlainObject(start.value)) throw new Error('Invalid Codex PDF prompt state')
  if (start.value.turnId !== turnId) return []
  fs.rmSync(marker, { force: true })
  const { since } = start.value
  const previous = validateDestinationSpec(start.value.destination)
  if (start.value.folder !== folder || !previous.ok ||
      previous.value.visibility !== destination.visibility ||
      previous.value.subjectTenantCode !== destination.subjectTenantCode ||
      previous.value.subjectProjectCode !== destination.subjectProjectCode ||
      typeof since !== 'number' || since > now) return []
  const suggestions: PdfSuggestion[] = []
  for (const link of pdfLinks(text)) {
    const pdf = await readPdf(configDir, cwd, link, since).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      // Diagnostics must never contain a filename, a reply or an OS error message.
      appendJsonLine(hookErrorsPath(configDir), { occurredAt: new Date().toISOString(), reason: 'pdf_candidate_failed' })
      return undefined
    })
    if (!pdf || suggestions.some(item => item.file === pdf.file)) continue
    const id = randomUUID()
    writeWorklogJson(candidatePath(configDir, id), { ...pdf, sessionId, eventId, folder, destination })
    suggestions.push({ id, file: pdf.file })
    if (suggestions.length === 3) break
  }
  return suggestions
}

export function readPdfCandidate(configDir: string, id: string, cwd: string) {
  const invalid = new Error('PDF suggestion unavailable. Use the original workspace and check the candidate ID.')
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw invalid
  const result = readSmallJsonFile(candidatePath(configDir, id))
  if (result.status !== 'ok' || !isPlainObject(result.value)) throw invalid
  const { sessionId, eventId, folder, file, fingerprint } = result.value
  const destination = validateDestinationSpec(result.value.destination)
  if (!isValidSessionId(sessionId) || typeof eventId !== 'string' || !UUID_V7_PATTERN.test(eventId) ||
      folder !== workspace(cwd) || typeof file !== 'string' || !/\.pdf$/i.test(file) ||
      typeof fingerprint !== 'string' || !destination.ok || !hasTranscriptEventForSession(configDir, sessionId, eventId))
    throw invalid
  const config = readSmallJsonFile(userConfigPath(configDir))
  const target = lookupSessionTarget(readSessionTargets(configDir), sessionId)
  if (config.status !== 'ok' || !isPlainObject(config.value) || !artifactsEnabled(config.value) ||
      target.status === 'invalid' || (target.status === 'ok' && isNoRecord(target.entry)))
    throw new Error('Worklog recording or artifact suggestions are disabled')
  const { subjectTenantCode: tenant, subjectProjectCode: project, visibility } = destination.value
  if (!tenant || !project) throw invalid
  return { id, sessionId, eventId, file, fingerprint, tenant, project, visibility }
}
