import { spawn } from 'child_process'
import { createHash } from 'crypto'

import { trustedUrl, VaultScope } from './runtime'

export interface VaultLogin { token: string; publicKey: string; expiresAt: number }
export function credentialKey(apiUrl: string, scope: VaultScope, purpose: string): string {
  return createHash('sha256').update(JSON.stringify({ apiUrl: trustedUrl(apiUrl), scope, purpose })).digest('hex')
}
/** Service name of the vault sessions in the OS credential store (the default). */
export const VAULT_CREDENTIAL_SERVICE = 'ai-support-agent-vault'
const VAULT_CREDENTIAL_LABEL = 'AI Support Agent Vault'
/** Raised when the platform has no supported OS credential store (or its tool cannot be started). */
export class CredentialStoreUnavailableError extends Error {
  constructor(message = 'OS credential store is unavailable') { super(message); this.name = 'CredentialStoreUnavailableError' }
}
function invoke(binary: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', data => { output += data; if (output.length > 32768) child.kill() })
    // OS errors may echo credential input. Never surface stdout/stderr on failure.
    child.stderr.resume()
    child.once('error', () => reject(new CredentialStoreUnavailableError()))
    child.once('exit', code => code === 0 ? resolve(output.trim()) : reject(new Error('OS credential store operation failed')))
    child.stdin.end(input)
  })
}
/**
 * OS credential store (macOS Keychain through `security -i`, Linux Secret
 * Service through `secret-tool`). The service name separates the users of the
 * store: the vault sessions use the default, the AI work log uses its own
 * (`ai-support-agent-worklog`). Secrets are passed on stdin, never in argv.
 */
export class CredentialStore {
  constructor(private readonly service: string = VAULT_CREDENTIAL_SERVICE, private readonly label: string = VAULT_CREDENTIAL_LABEL) {}
  /** Store a secret as is (no format check). Verified by reading it back. */
  async saveSecret(key: string, secret: string): Promise<void> {
    if (process.platform === 'darwin') {
      const quote = (s: string) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
      // Interactive stdin keeps credentials out of process argv and shell history.
      await invoke('security', ['-i'], `add-generic-password -U -a ${quote(key)} -s ${quote(this.service)} -w ${quote(secret)}\n`)
    } else if (process.platform === 'linux') {
      await invoke('secret-tool', ['store', `--label=${this.label}`, 'service', this.service, 'account', key], secret)
    } else throw new CredentialStoreUnavailableError('This feature requires macOS Keychain or Linux Secret Service')
    if (await this.loadSecret(key) !== secret) throw new Error('OS credential store verification failed')
  }
  /** Read a secret. Rejects when it is missing or the store cannot be used. */
  async loadSecret(key: string): Promise<string> {
    if (process.platform === 'darwin') return invoke('security', ['find-generic-password', '-a', key, '-s', this.service, '-w'])
    if (process.platform === 'linux') return invoke('secret-tool', ['lookup', 'service', this.service, 'account', key])
    throw new CredentialStoreUnavailableError()
  }
  async save(key: string, login: VaultLogin): Promise<void> {
    if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Vault login currently requires macOS Keychain or Linux Secret Service')
    // saveSecret reads the value back and compares it byte for byte.
    await this.saveSecret(key, JSON.stringify(login))
  }
  async load(key: string, allowExpired = false): Promise<VaultLogin> {
    const raw = process.platform === 'darwin' || process.platform === 'linux' ? await this.loadSecret(key) : ''
    try {
      const login = JSON.parse(raw) as VaultLogin
      if (!login.token?.startsWith('vault:') || !login.publicKey || !Number.isFinite(login.expiresAt) || (!allowExpired && login.expiresAt <= Date.now())) throw new Error()
      return login
    } catch { throw new Error('Vault session is missing or expired; run auth login') }
  }
  async remove(key: string): Promise<void> {
    if (process.platform === 'darwin') await invoke('security', ['delete-generic-password', '-a', key, '-s', this.service])
    else if (process.platform === 'linux') await invoke('secret-tool', ['clear', 'service', this.service, 'account', key])
    else throw new CredentialStoreUnavailableError()
  }
}
