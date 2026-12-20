import { spawn } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { acquireWorklogSyncLock } from '../../src/worklog/sync-lock'

const describeSupported = process.platform === 'darwin' || process.platform === 'linux' ? describe : describe.skip

describeSupported('worklog sync lock', () => {
  let directory: string
  let lockPath: string

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-sync-lock-'))
    lockPath = path.join(directory, 'sync.lock')
  })

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

  it('blocks concurrent sync and releases the lock after SIGKILL', async () => {
    const holder = spawn(process.execPath, [
      '-r', require.resolve('ts-node/register/transpile-only'),
      '-e',
      'require("./src/worklog/sync-lock").acquireWorklogSyncLock(process.argv[1]); process.stdout.write("ready"); setInterval(() => {}, 1000)',
      lockPath,
    ], { stdio: ['ignore', 'pipe', 'inherit'] })
    const closed = once(holder, 'close')
    try {
      const ready = await Promise.race([
        once(holder.stdout, 'data').then(([chunk]) => String(chunk)),
        closed.then(() => { throw new Error('Lock holder exited before it acquired the lock') }),
      ])
      expect(ready.trim()).toBe('ready')
      expect(() => acquireWorklogSyncLock(lockPath)).toThrow('Worklog sync is already locked')
    } finally {
      holder.kill('SIGKILL')
      await closed
    }
    expect(fs.existsSync(lockPath)).toBe(true)
    const release = acquireWorklogSyncLock(lockPath)
    release()
  })

  it('rejects a symbolic link at the lock path', () => {
    const target = path.join(directory, 'other')
    fs.writeFileSync(target, 'preserve')
    fs.symlinkSync(target, lockPath)
    expect(() => acquireWorklogSyncLock(lockPath)).toThrow()
    expect(fs.readFileSync(target, 'utf8')).toBe('preserve')
  })
})
