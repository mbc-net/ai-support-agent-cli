import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'

const LOCK_BUSY = 75

/** Lock an inherited copy of the descriptor so the kernel releases it when the caller exits. */
export function acquireWorklogSyncLock(filePath: string): () => void {
  const utility = process.platform === 'darwin' ? '/usr/bin/lockf' : '/usr/bin/flock'
  const args = process.platform === 'darwin' ? ['-s', '-t', '0', '3'] : ['-n', '-E', String(LOCK_BUSY), '3']
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('Worklog synchronization requires macOS or Linux file locking')
  }

  const { O_RDWR, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const fd = fs.openSync(filePath, O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600)
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Worklog sync lock must be a regular file')
    const result = spawnSync(utility, args, { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 })
    if (result.status === LOCK_BUSY) throw new Error('Worklog sync is already locked')
    if (result.status !== 0) throw new Error(`Unable to acquire the worklog sync lock using ${utility}`)
    // Keep the inode in place so every worker locks the same open file.
    return () => fs.closeSync(fd)
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}
