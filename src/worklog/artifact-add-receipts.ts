import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { acquireWorklogSyncLock } from './sync-lock'
import { UUID_V7_PATTERN } from './uuidv7'
import { ensureWorklogDir, isPlainObject, readSmallJsonFile, worklogDir, writeWorklogJson } from './worklog-files'

const MAX_RECEIPTS = 500
const MAX_AGE = 29 * 24 * 60 * 60 * 1000
const FINGERPRINT = /^[a-f0-9]{64}$/
const RECEIPT_STATES = ['submitting', 'accepted', 'refused', 'storage-failed', 'retry-new'] as const

export interface ArtifactReceipt {
  artifactId: string
  versionId: string
  requestHash: string
  createdAt: number
  state: (typeof RECEIPT_STATES)[number]
  retryAt?: number
}

export function artifactFingerprint(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function isReceipt(value: unknown): value is ArtifactReceipt {
  return isPlainObject(value) && typeof value.artifactId === 'string' && UUID_V7_PATTERN.test(value.artifactId) &&
    typeof value.versionId === 'string' && UUID_V7_PATTERN.test(value.versionId) &&
    typeof value.requestHash === 'string' && FINGERPRINT.test(value.requestHash) &&
    typeof value.state === 'string' && RECEIPT_STATES.includes(value.state as ArtifactReceipt['state']) &&
    Number.isSafeInteger(value.createdAt) &&
    (value.retryAt === undefined || Number.isSafeInteger(value.retryAt))
}

export async function withArtifactReceipts<T>(
  configDir: string,
  operation: (
    lookup: (key: string) => ArtifactReceipt | undefined,
    save: (key: string, receipt: ArtifactReceipt) => void,
  ) => Promise<T>,
): Promise<T> {
  const directory = path.join(worklogDir(fs.realpathSync(configDir)), 'artifact-add-receipts')
  ensureWorklogDir(directory)
  const info = fs.lstatSync(directory)
  if (fs.realpathSync(directory) !== directory || !info.isDirectory() ||
      (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) {
    throw new Error('Worklog artifact receipt directory must be private')
  }

  const release = acquireWorklogSyncLock(path.join(directory, 'receipt.lock'))
  try {
    const location = path.join(directory, 'state.json')
    const result = readSmallJsonFile(location)
    const receipts = new Map<string, ArtifactReceipt>()
    if (result.status !== 'missing') {
      if (result.status !== 'ok' || !isPlainObject(result.value))
        throw new Error('Worklog artifact receipt state is invalid')
      for (const [key, value] of Object.entries(result.value)) {
        if (!FINGERPRINT.test(key) || !isReceipt(value))
          throw new Error('Worklog artifact receipt entry is invalid')
        if (value.state === 'submitting' || Date.now() - value.createdAt < MAX_AGE)
          receipts.set(key, value)
      }
    }
    return await operation(
      key => receipts.get(key),
      (key, receipt) => {
        if (!receipts.has(key) && receipts.size >= MAX_RECEIPTS)
          throw new Error('Worklog artifact receipt limit reached')
        receipts.set(key, receipt)
        writeWorklogJson(location, Object.fromEntries(receipts))
      },
    )
  } finally {
    release()
  }
}
