import * as fs from 'node:fs'
import * as path from 'node:path'

import { ensureWorklogDir, WORKLOG_FILE_MODE, worklogDir } from './worklog-files'

/**
 * Number of prompts and replies that were not recorded because of a
 * `record: false` rule. The file has one byte for each of them: appending needs
 * no lock between concurrent hooks and stores nothing about the record.
 */
function countPath(configDir: string): string {
  return path.join(worklogDir(configDir), 'unrecorded-count')
}

export function addUnrecorded(configDir: string): void {
  ensureWorklogDir(worklogDir(configDir))
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(countPath(configDir), O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, WORKLOG_FILE_MODE)
  try {
    fs.writeSync(fd, '.')
  } finally {
    fs.closeSync(fd)
  }
}

export function countUnrecorded(configDir: string): number {
  const stat = fs.lstatSync(countPath(configDir), { throwIfNoEntry: false })
  return stat?.isFile() ? stat.size : 0
}
