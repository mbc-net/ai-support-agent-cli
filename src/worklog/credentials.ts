import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'

import { CredentialStore } from '../vault/credential-store'

function accountKey(apiOrigin: string, configDir: string): string {
  return createHash('sha256').update(JSON.stringify([apiOrigin, realpathSync(configDir)])).digest('hex')
}

const store = new CredentialStore('ai-support-agent-worklog', 'AI Support Agent Worklog')

export function saveWorklogCredential(apiOrigin: string, configDir: string, token: string): Promise<void> {
  return store.saveSecret(accountKey(apiOrigin, configDir), token)
}

export class WorklogCredentialUnavailableError extends Error {
  constructor() {
    super('Worklog credential unavailable for this configuration; run worklog login')
  }
}

export async function loadWorklogCredential(apiOrigin: string, configDir: string): Promise<string> {
  const key = accountKey(apiOrigin, configDir)
  try {
    const token = await store.loadSecret(key)
    if (token) return token
  } catch {
    // An origin-only credential cannot safely identify the owner of this profile.
  }
  throw new WorklogCredentialUnavailableError()
}
