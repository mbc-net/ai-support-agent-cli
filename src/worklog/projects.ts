import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { loadUserConfig } from './destination'
import { type DestinationSpec, expandHome, isNoRecord, isSameOrInside, validateDestinationSpec } from './destination-config'
import { parseSessionTargetEntry, readSessionTargets } from './session-targets'
import { isPlainObject, readSmallJsonFile, worklogDir, writeWorklogJson } from './worklog-files'

const REFRESH_INTERVAL_MS = 60 * 60_000
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_PROJECTS = 5000
const MAX_NAME_CODE_POINTS = 255

/** A project that the user may choose as a destination. */
export interface WorklogProject {
  tenantCode: string
  tenantName: string
  projectCode: string
  projectName: string
}

export interface WorklogProjectList {
  /** False until `worklog sync` has stored the list. */
  available: boolean
  updatedAt?: string
  projects: WorklogProject[]
  /** The last refresh was refused; the stored list may be out of date. */
  refreshError?: { status: 403; message?: string }
}

function projectsPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'projects.json')
}

function refreshErrorPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'projects-error.json')
}

function readRefreshError(configDir: string): WorklogProjectList['refreshError'] {
  const file = readSmallJsonFile(refreshErrorPath(configDir))
  if (file.status === 'missing') return undefined
  const message = file.status === 'ok' && isPlainObject(file.value) ? file.value.message : undefined
  return { status: 403, ...(typeof message === 'string' ? { message: cleanName(message) } : {}) }
}

function describeRefreshError({ message }: NonNullable<WorklogProjectList['refreshError']>): string {
  return `The server refused the project list (HTTP 403)${message ? `: ${message}` : ''}`
}

function readStored(configDir: string): { updatedAt: string; projects: WorklogProject[] } | undefined {
  const file = readSmallJsonFile(projectsPath(configDir), MAX_FILE_BYTES)
  if (file.status !== 'ok' || !isPlainObject(file.value)) return undefined
  const { updatedAt } = file.value
  const projects = parseProjects(file.value.projects)
  if (!projects || typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return undefined
  return { updatedAt, projects }
}

/** Names are shown to the user and to AI tools: no control or invisible formatting characters. */
function cleanName(value: string): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')).slice(0, MAX_NAME_CODE_POINTS).join('')
}

function parseProjects(value: unknown): WorklogProject[] | undefined {
  if (!Array.isArray(value)) return undefined
  const projects: WorklogProject[] = []
  for (const entry of value.slice(0, MAX_PROJECTS) as unknown[]) {
    if (!isPlainObject(entry)) continue
    const { tenantCode, tenantName, projectCode, projectName } = entry
    if (typeof tenantCode !== 'string' || typeof projectCode !== 'string' ||
        typeof tenantName !== 'string' || typeof projectName !== 'string') continue
    // A project whose codes cannot be written to the settings cannot be chosen.
    if (!validateDestinationSpec({ visibility: 'internal', subjectTenantCode: tenantCode, subjectProjectCode: projectCode }).ok) continue
    projects.push({ tenantCode, tenantName: cleanName(tenantName), projectCode, projectName: cleanName(projectName) })
  }
  return projects
}

/**
 * Update the stored projects from the API, at most once an hour. The list only
 * helps to choose a destination, so no failure stops the sync: an API without
 * this endpoint or a failed request leaves the stored list as it is. The reason
 * of a refusal (403) is kept for `worklog projects`, because waiting does not
 * resolve it.
 */
export async function refreshWorklogProjects(configDir: string, apiUrl: string, token: string, serverTime: number): Promise<void> {
  try {
    const stored = readStored(configDir)
    const age = stored ? serverTime - Date.parse(stored.updatedAt) : Infinity
    if (age >= 0 && age < REFRESH_INTERVAL_MS) return
    const response = await fetch(`${apiUrl}/api/my/work-logs/projects`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 403) {
      const refusal: unknown = await response.json().catch(() => undefined)
      const message = isPlainObject(refusal) && typeof refusal.message === 'string' ? cleanName(refusal.message) : undefined
      writeWorklogJson(refreshErrorPath(configDir), { message })
      process.stderr.write(`${describeRefreshError({ status: 403, message })}\n`)
      return
    }
    if (response.status !== 200) return
    const body: unknown = await response.json()
    const projects = isPlainObject(body) ? parseProjects(body.projects) : undefined
    if (!projects) return
    writeWorklogJson(projectsPath(configDir), { version: 1, updatedAt: new Date(serverTime).toISOString(), projects })
    fs.rmSync(refreshErrorPath(configDir), { force: true })
  } catch {
    // Keep the stored list.
  }
}

function projectKey(destination: DestinationSpec): string {
  return `${destination.subjectTenantCode}/${destination.subjectProjectCode}`
}

/** For each project, how many folders below the home directory (or `/`) a rule's folder shares with `cwd`. */
function nearness(configDir: string, cwd: string): Map<string, number> {
  const result = new Map<string, number>()
  const user = loadUserConfig(configDir)
  if (user.status !== 'ok') return result
  const home = os.homedir()
  const root = isSameOrInside(cwd, home) ? home : path.parse(cwd).root
  const current = path.relative(root, cwd).split(path.sep)
  for (const rule of user.file.rules) {
    if (isNoRecord(rule) || rule.match?.path === undefined) continue
    const folder = path.resolve(expandHome(rule.match.path))
    if (!isSameOrInside(folder, root)) continue
    const segments = path.relative(root, folder).split(path.sep)
    const different = segments.findIndex((segment, index) => segment !== current[index])
    const shared = different === -1 ? segments.length : different
    const key = projectKey(rule)
    result.set(key, Math.max(result.get(key) ?? 0, shared))
  }
  return result
}

/** When each project was last chosen for a session. */
function lastChosen(configDir: string): Map<string, number> {
  const result = new Map<string, number>()
  const targets = readSessionTargets(configDir)
  if (targets.status !== 'ok') return result
  for (const raw of Object.values(targets.file.sessions)) {
    const parsed = parseSessionTargetEntry(raw)
    if (!parsed.ok || isNoRecord(parsed.entry)) continue
    const key = projectKey(parsed.entry)
    result.set(key, Math.max(result.get(key) ?? 0, Date.parse(parsed.entry.updatedAt ?? '') || 0))
  }
  return result
}

/** The stored projects: those near `cwd` first, then the recently chosen ones, then the order of the API. */
export function listWorklogProjects(configDir: string, cwd: string): WorklogProjectList {
  const stored = readStored(configDir)
  const refreshError = readRefreshError(configDir)
  const error = refreshError ? { refreshError } : {}
  if (!stored) return { available: false, projects: [], ...error }
  const near = nearness(configDir, path.resolve(cwd))
  const chosen = lastChosen(configDir)
  const ranked = stored.projects.map(project => {
    const key = `${project.tenantCode}/${project.projectCode}`
    return { project, near: near.get(key) ?? 0, chosen: chosen.get(key) ?? 0 }
  })
  ranked.sort((first, second) => second.near - first.near || second.chosen - first.chosen)
  return { available: true, updatedAt: stored.updatedAt, projects: ranked.map(entry => entry.project), ...error }
}

/** Body of `worklog projects`: reads local files only, no network access and no credentials. */
export function runWorklogProjects(
  options: { json?: boolean }, context: { configDir: string; cwd: string; out: (line: string) => void },
): void {
  const list = listWorklogProjects(context.configDir, context.cwd)
  if (options.json) {
    context.out(JSON.stringify(list, null, 2))
    return
  }
  if (list.refreshError) context.out(`${describeRefreshError(list.refreshError)}${list.available ? '. The list below may be out of date.' : ''}`)
  if (!list.available) {
    if (!list.refreshError) context.out('The projects are not stored on this device yet. worklog sync stores them.')
    return
  }
  list.projects.forEach((project, index) => context.out(
    `${index + 1}. ${project.tenantCode} / ${project.projectCode} - ${project.tenantName} / ${project.projectName}`,
  ))
}
