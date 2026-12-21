import * as fs from 'node:fs'
import * as path from 'node:path'

import { CODE_PATTERN, type WorklogDestination } from './destination-config'
import { isPlainObject, readSmallJsonFile, worklogDir, writeWorklogJson } from './worklog-files'

/** `{config dir}/worklog/link.json`: what is needed to build conversation URLs without network access. */
export interface WorklogLink {
  /** Origin of the Web application. */
  webUrl: string
  /** Tenant that stores conversations with `internal` visibility. */
  operatorTenantCode: string
}

function linkPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'link.json')
}

function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === value
  } catch {
    return false
  }
}

/** Both values are needed; anything else counts as no link. */
export function parseWorklogLink(value: unknown): WorklogLink | undefined {
  if (!isPlainObject(value)) return undefined
  const { webUrl, operatorTenantCode } = value
  if (typeof webUrl !== 'string' || !isHttpsOrigin(webUrl) ||
      typeof operatorTenantCode !== 'string' || !CODE_PATTERN.test(operatorTenantCode)) return undefined
  return { webUrl, operatorTenantCode }
}

export function readWorklogLink(configDir: string): WorklogLink | undefined {
  const file = readSmallJsonFile(linkPath(configDir))
  return file.status === 'ok' ? parseWorklogLink(file.value) : undefined
}

/** Follow the latest identity response. A failure only affects the link, never the sync. */
export function saveWorklogLink(configDir: string, link: WorklogLink | undefined): void {
  try {
    if (link) writeWorklogJson(linkPath(configDir), link)
    else fs.rmSync(linkPath(configDir), { force: true })
  } catch {
    // The next sync tries again.
  }
}

/** The values follow `#`, so that they are not sent in the HTTP request. */
export function buildConversationUrl(link: WorklogLink, tool: string, sessionId: string, destination: WorklogDestination): string {
  const { visibility, subjectTenantCode, subjectProjectCode } = destination
  const storageTenant = visibility === 'tenant' && subjectTenantCode !== undefined ? subjectTenantCode : link.operatorTenantCode
  const values = new URLSearchParams({ tool, session: sessionId, visibility })
  if (subjectTenantCode !== undefined) values.set('tenant', subjectTenantCode)
  if (subjectProjectCode !== undefined) values.set('project', subjectProjectCode)
  return `${link.webUrl}/${storageTenant}/work-logs/open#${values.toString()}`
}
