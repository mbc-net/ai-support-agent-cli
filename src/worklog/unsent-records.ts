import * as fs from 'node:fs'
import * as path from 'node:path'

import { forgetArtifactState } from './artifact-transcript'
import { WORKLOG_EVENT_FILE } from './spool-retention'
import { acquireWorklogSyncLock } from './sync-lock'
import { forgetTranscriptEvidence } from './transcript-evidence'
import {
  deferredSyncDir, deferredSyncReceipts, ensureWorklogDir, isPlainObject, readSmallJsonFile, spoolIncomingDir, spoolPendingDir, spoolRejectedDir,
  syncLockPath, syncStatePath, worklogDir,
} from './worklog-files'

// A damaged receipt no longer proves which routing decision was sent to the server.
const MAX_DAMAGED_REFS_BYTES = 1024 * 1024

export function damagedRefsPath(configDir: string): string {
  return path.join(deferredSyncDir(configDir), 'damaged-event-refs.json')
}

export function readDamagedReceiptRefs(configDir: string): Set<string> | undefined {
  const result = readSmallJsonFile(damagedRefsPath(configDir), MAX_DAMAGED_REFS_BYTES)
  if (result.status === 'missing') return new Set()
  if (result.status !== 'ok' || !Array.isArray(result.value) ||
      !result.value.every((entry): entry is string => typeof entry === 'string' && WORKLOG_EVENT_FILE.test(entry))) {
    return undefined
  }
  return new Set(result.value)
}

export interface SessionRecords {
  /** Files that no upload receipt refers to. */
  unsent: string[]
  /** Records in a batch whose result is not known yet. */
  sending: number
  /** Records that were sent and not accepted. */
  rejected: number
}

/** Event files that a batch may be using. Undefined when a receipt cannot be read: any file might be in it. */
export function filesBeingSent(configDir: string): Set<string> | undefined {
  const files = readDamagedReceiptRefs(configDir)
  if (!files) return undefined
  for (const receiptPath of [syncStatePath(configDir), ...deferredSyncReceipts(configDir)]) {
    const receipt = readSmallJsonFile(receiptPath)
    if (receipt.status === 'missing') continue
    if (receipt.status !== 'ok' || !isPlainObject(receipt.value) || !Array.isArray(receipt.value.refs)) return undefined
    for (const ref of receipt.value.refs as unknown[]) {
      if (!isPlainObject(ref) || typeof ref.file !== 'string' || !WORKLOG_EVENT_FILE.test(ref.file)) return undefined
      files.add(ref.file)
    }
  }
  return files
}

function sessionFiles(directory: string, sessionId: string): string[] {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return []
  return fs.readdirSync(directory).filter(name => WORKLOG_EVENT_FILE.test(name)).map(name => path.join(directory, name)).filter(file => {
    const event = readSmallJsonFile(file)
    return event.status === 'ok' && isPlainObject(event.value) && event.value.sessionId === sessionId
  })
}

export function findSessionRecords(configDir: string, sessionId: string): SessionRecords | undefined {
  const sending = filesBeingSent(configDir)
  if (!sending) return undefined
  const incoming = sessionFiles(spoolIncomingDir(configDir), sessionId)
  const unsent = incoming.filter(file => !sending.has(path.basename(file)))
  return {
    unsent: [...unsent, ...sessionFiles(spoolPendingDir(configDir), sessionId)],
    sending: incoming.length - unsent.length,
    rejected: sessionFiles(spoolRejectedDir(configDir), sessionId).length,
  }
}

/** Delete the unsent records of one session. The sync lock keeps a batch from starting meanwhile. */
export function discardUnsentRecords(configDir: string, sessionId: string): SessionRecords {
  ensureWorklogDir(worklogDir(configDir))
  const release = acquireWorklogSyncLock(syncLockPath(configDir))
  try {
    const records = findSessionRecords(configDir, sessionId)
    if (!records) throw new Error('Nothing was deleted: cannot tell which records are being sent because a sync receipt is damaged')
    for (const file of records.unsent) fs.rmSync(file, { force: true })
    for (const tool of ['claude_code', 'codex'] as const) forgetTranscriptEvidence(tool, sessionId, configDir)
    forgetArtifactState(configDir, sessionId)
    return records
  } finally {
    release()
  }
}
