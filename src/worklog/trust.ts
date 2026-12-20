import { createHash } from 'crypto'

import { getConfigDir } from '../config-manager'

import { isPlainObject, readSmallJsonFile, trustPath, writeWorklogJson } from './worklog-files'

/**
 * `{config dir}/worklog/trust.json`: the repository configs
 * (`.ai-support-agent/worklog.json`) the user has confirmed with
 * `worklog target`.
 *
 * A repository config comes from a cloned repository, so its rules are not
 * used until the user has seen them. Trust is bound to both the file's path
 * and the SHA-256 of its exact bytes: when the content changes, or the same
 * content appears in another repository, it has to be confirmed again.
 *
 * ```json
 * { "version": 1, "repositories": { "/abs/repo/.ai-support-agent/worklog.json": { "sha256": "…", "trustedAt": "…" } } }
 * ```
 */

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

export interface TrustEntry {
  sha256: string
  trustedAt: string
}

export interface TrustFile {
  version: 1
  repositories: Record<string, TrustEntry>
}

export type TrustReadResult =
  | { status: 'missing' }
  | { status: 'invalid'; error: string }
  | { status: 'ok'; file: TrustFile }

export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Invalid entries are dropped (they can only make a config untrusted). */
export function parseTrustFile(value: unknown): TrustReadResult {
  if (!isPlainObject(value)) return { status: 'invalid', error: 'the file must contain a JSON object' }
  if (value.version !== 1) return { status: 'invalid', error: 'version must be 1' }
  // Null prototype: keys come from the file (a key such as `__proto__` must stay a plain key).
  const repositories = Object.create(null) as Record<string, TrustEntry>
  if (isPlainObject(value.repositories)) {
    for (const [configPath, entry] of Object.entries(value.repositories)) {
      if (isPlainObject(entry) && typeof entry.sha256 === 'string' && SHA256_HEX_PATTERN.test(entry.sha256)) {
        repositories[configPath] = { sha256: entry.sha256, trustedAt: typeof entry.trustedAt === 'string' ? entry.trustedAt : '' }
      }
    }
  }
  return { status: 'ok', file: { version: 1, repositories } }
}

export function readTrust(configDir: string = getConfigDir()): TrustReadResult {
  const read = readSmallJsonFile(trustPath(configDir))
  if (read.status !== 'ok') return read
  return parseTrustFile(read.value)
}

/** An unreadable trust file trusts nothing. */
export function isTrusted(read: TrustReadResult, configPath: string, sha256: string): boolean {
  if (read.status !== 'ok') return false
  return read.file.repositories[configPath]?.sha256 === sha256
}

/**
 * Record that the user confirmed the config at `configPath` with content hash
 * `sha256`. An unreadable trust file is replaced (it trusts nothing anyway).
 */
export function recordTrust(configPath: string, sha256: string, options: { configDir?: string; now?: Date } = {}): TrustEntry {
  if (!SHA256_HEX_PATTERN.test(sha256)) throw new Error('Invalid SHA-256 hash')
  const configDir = options.configDir ?? getConfigDir()
  const read = readTrust(configDir)
  const file: TrustFile = read.status === 'ok' ? read.file : { version: 1, repositories: Object.create(null) as Record<string, TrustEntry> }
  const entry: TrustEntry = { sha256, trustedAt: (options.now ?? new Date()).toISOString() }
  file.repositories[configPath] = entry
  writeWorklogJson(trustPath(configDir), file)
  return entry
}
