import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { forgetArtifactState } from './artifact-transcript'
import { WORKLOG_EVENT_FILE } from './spool-retention'
import { acquireWorklogSyncLock } from './sync-lock'
import { forgetTranscriptEvidence } from './transcript-evidence'
import {
  deferredSyncDir, deferredSyncReceipts, ensureWorklogDir, isPlainObject, readSmallJsonFile, spoolIncomingDir, spoolPendingDir, spoolRejectedDir,
  syncLockPath, syncStatePath, worklogDir, writeWorklogJson,
} from './worklog-files'

// A damaged receipt no longer proves which routing decision was sent to the server.
const MAX_DAMAGED_REFS_BYTES = 1024 * 1024

export function damagedRefsPath(configDir: string): string {
  return path.join(deferredSyncDir(configDir), 'damaged-event-refs.json')
}

function damagedWorklogEntries(configDir: string) {
  const directory = deferredSyncDir(configDir)
  return fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
    ? fs.readdirSync(directory, { withFileTypes: true }) : []
}

function isDamagedArchiveName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-f0-9-]{36}\.(damaged|refs-damaged)$/.test(name)
}

function damagedReceiptArchives(configDir: string): string[] {
  return damagedWorklogEntries(configDir).filter(entry =>
    isDamagedArchiveName(entry.name) && (entry.isFile() || entry.name.endsWith('.refs-damaged')))
    .map(entry => entry.name)
}

function damagedArchiveDigest(archives: string[]): string {
  return createHash('sha256').update(JSON.stringify([...archives].sort())).digest('hex')
}

function archiveHistoryDir(configDir: string): string {
  return path.join(deferredSyncDir(configDir), 'archive-history')
}

interface ArchiveHistory {
  names: Set<string>
  bucketed: Set<string>
  buckets: Map<string, Set<string>>
  legacyFiles: string[]
}

type ArchiveHistoryRead = { history: ArchiveHistory } | { unavailable: string }

function readArchiveHistory(configDir: string): ArchiveHistoryRead {
  const directory = archiveHistoryDir(configDir)
  const history: ArchiveHistory = { names: new Set(), bucketed: new Set(), buckets: new Map(), legacyFiles: [] }
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (!stat) return { history }
    if (!stat.isDirectory()) return { unavailable: 'archive-history is not a directory' }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const bucket = /^bucket-([a-f0-9]{2})\.json$/.exec(entry.name)?.[1]
      if (!bucket && !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue
      const filename = path.join(directory, entry.name)
      const result = readSmallJsonFile(filename, 2 * 1024 * 1024)
      // A damaged or unreadable record is not proof that its archives are absent.
      if (result.status !== 'ok') return { unavailable: `archive-history/${entry.name}: ${result.status === 'missing' ? 'missing' : result.error}` }
      const value = result.value
      const names = bucket && isPlainObject(value) ? value.archives : value
      if (!Array.isArray(names) || !names.every(isDamagedArchiveName)) return { unavailable: `archive-history/${entry.name}: invalid archive list` }
      const digest = damagedArchiveDigest(names)
      if (bucket) {
        if (!isPlainObject(value) || value.digest !== digest) return { unavailable: `archive-history/${entry.name}: digest mismatch` }
        history.buckets.set(bucket, new Set(names))
        for (const name of names) history.bucketed.add(name)
      } else {
        if (entry.name !== digest + '.json') return { unavailable: `archive-history/${entry.name}: digest mismatch` }
        history.legacyFiles.push(filename)
      }
      for (const name of names) history.names.add(name)
    }
    return { history }
  } catch (error) {
    return { unavailable: `archive-history cannot be read (${String((error as NodeJS.ErrnoException).code)})` }
  }
}

export function rememberDamagedArchives(configDir: string, history: ArchiveHistory, archives: Iterable<string>): void {
  for (const archive of archives) history.names.add(archive)
  const changed = new Set<string>()
  for (const archive of history.names) {
    if (history.bucketed.has(archive)) continue
    const bucket = createHash('sha256').update(archive).digest('hex').slice(0, 2)
    const entries = history.buckets.get(bucket) ?? new Set<string>()
    entries.add(archive)
    history.buckets.set(bucket, entries)
    changed.add(bucket)
  }
  for (const bucket of changed) {
    const entries = [...history.buckets.get(bucket)!].sort()
    writeWorklogJson(path.join(archiveHistoryDir(configDir), `bucket-${bucket}.json`), {
      archives: entries, digest: damagedArchiveDigest(entries),
    })
    for (const entry of entries) history.bucketed.add(entry)
  }
  // Old chunks remain authoritative until all corresponding buckets are durable.
  for (const file of history.legacyFiles) fs.rmSync(file, { force: true })
  history.legacyFiles.length = 0
}

export function writeDamagedReceiptRefs(configDir: string, refs: ReadonlySet<string>, history: ArchiveHistory, pendingArchive?: string): void {
  writeWorklogJson(damagedRefsPath(configDir), {
    refs: [...refs], archiveDigest: damagedArchiveDigest([...history.names]), pendingArchive,
  })
}

export function countDamagedWorklogReceipts(configDir: string): number {
  return damagedWorklogEntries(configDir).filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.damaged$/.test(entry.name)).length
}

const SHA256 = /^[a-f0-9]{64}$/

function readDamagedReceiptIndex(configDir: string, archives: string[]): {
  refs?: Set<string>; unavailable?: string; pendingArchive?: string
} {
  const result = readSmallJsonFile(damagedRefsPath(configDir), MAX_DAMAGED_REFS_BYTES)
  if (result.status === 'missing') return { refs: archives.length ? undefined : new Set() }
  // A failed read says nothing about the contents: keep the index and pause instead of rebuilding it.
  if (result.status !== 'ok') return result.unreadable ? { unavailable: `damaged-event-refs.json: ${result.error}` } : {}
  const value = result.value
  let pendingArchive: string | undefined
  if (isPlainObject(value)) {
    if (typeof value.archiveDigest === 'string' && SHA256.test(value.archiveDigest)) {
      pendingArchive = isDamagedArchiveName(value.pendingArchive) ? value.pendingArchive : undefined
      if (value.archiveDigest !== damagedArchiveDigest(archives)) {
        // Only a recorded, interrupted append may change a fingerprint without
        // proving that part of the history is missing.
        if (!pendingArchive || value.archiveDigest !== damagedArchiveDigest(archives.filter(name => name !== pendingArchive))) {
          return { unavailable: 'damaged-event-refs.json does not match the archive history' }
        }
      }
    } else if (value.archiveDigest !== undefined) {
      // A malformed fingerprint is a damaged index, not evidence of missing history.
      return {}
    } else {
      if (!Array.isArray(value.archives) || !value.archives.every(isDamagedArchiveName)) return {}
      const savedArchives = new Set(value.archives)
      const observed = new Set(archives)
      if ([...savedArchives].some(archive => !observed.has(archive))) {
        return { unavailable: 'damaged-event-refs.json names archives that are missing' }
      }
      if (savedArchives.size !== observed.size) return {}
    }
  }
  // Legacy bare lists cannot prove which archived receipts they cover.
  const refs = Array.isArray(value) && archives.length === 0 ? value : isPlainObject(value) ? value.refs : undefined
  if (!Array.isArray(refs) ||
      !refs.every((entry): entry is string => typeof entry === 'string' && WORKLOG_EVENT_FILE.test(entry))) return {}
  return { refs: new Set(refs), pendingArchive }
}

/**
 * The hold list and the archive history together. `history` is undefined when they cannot be trusted:
 * new uploads must then pause, and `unavailableReason` says why.
 */
export function damagedReceiptState(configDir: string): {
  history?: ArchiveHistory; unavailableReason?: string; archives: string[]; refs?: Set<string>; pendingArchive?: string
} {
  const read = readArchiveHistory(configDir)
  if ('unavailable' in read) return { unavailableReason: read.unavailable, archives: [] }
  const { history } = read
  const archives = damagedReceiptArchives(configDir)
  const index = readDamagedReceiptIndex(configDir, [...new Set([...history.names, ...archives])])
  if (index.unavailable) return { unavailableReason: index.unavailable, archives }
  return { history, archives, refs: index.refs, pendingArchive: index.pendingArchive }
}

export function readDamagedReceiptStatus(configDir: string) {
  const { history, refs, unavailableReason } = damagedReceiptState(configDir)
  return { historyUnavailable: !history, unavailableReason, refs }
}

/** Event files that a damaged receipt may refer to. Undefined when that cannot be told, including when the archive history is unavailable. */
export function readDamagedReceiptRefs(configDir: string): Set<string> | undefined {
  const { historyUnavailable, refs } = readDamagedReceiptStatus(configDir)
  return historyUnavailable ? undefined : refs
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
    if (!records) {
      const cause = readDamagedReceiptStatus(configDir).historyUnavailable
        ? 'the list of archived damaged receipts (archive-history) cannot be read' : 'a sync receipt is damaged'
      throw new Error(`Nothing was deleted: cannot tell which records are being sent because ${cause}`)
    }
    for (const file of records.unsent) fs.rmSync(file, { force: true })
    for (const tool of ['claude_code', 'codex'] as const) forgetTranscriptEvidence(tool, sessionId, configDir)
    forgetArtifactState(configDir, sessionId)
    return records
  } finally {
    release()
  }
}
