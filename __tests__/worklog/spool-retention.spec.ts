import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { getConfigDir } from '../../src/config-manager'
import { observeServerClock, projectCaptureTime } from '../../src/worklog/clock'
import { pruneWorklogSpool, readWorklogRetention, withinWorklogSendAge } from '../../src/worklog/spool-retention'
import { deferredSyncDir, spoolIncomingDir, spoolPendingDir, syncStatePath, writeWorklogJson } from '../../src/worklog/worklog-files'

jest.mock('../../src/config-manager', () => ({ getConfigDir: jest.fn() }))

const day = 24 * 60 * 60 * 1000
const now = 1_800_000_000_000

describe('worklog spool retention', () => {
  let directory: string

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-retention-'))
    jest.mocked(getConfigDir).mockReturnValue(directory)
  })

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

  function record(folder: string, sequence: number, age: number): string {
    const id = `00000000-0000-7000-8000-${String(sequence).padStart(12, '0')}.json`
    const file = path.join(folder, id)
    writeWorklogJson(file, { occurredAt: new Date(now - age).toISOString() })
    fs.utimesSync(file, new Date(now - age), new Date(now - age))
    return file
  }

  it('expires the oldest log records across queued, pending and rejected folders', () => {
    const incoming = spoolIncomingDir()
    const rejected = path.join(path.dirname(incoming), 'rejected')
    const expired = [incoming, spoolPendingDir(), rejected].map((folder, index) => record(folder, index, 30 * day + 1))
    const kept = record(incoming, 10, 30 * day)
    pruneWorklogSpool(now)
    expect(expired.every(file => !fs.existsSync(file))).toBe(true)
    expect(fs.existsSync(kept)).toBe(true)
    expect(readWorklogRetention()).toEqual({ expired: 3, capacity: 0 })
    pruneWorklogSpool(now)
    expect(readWorklogRetention()).toEqual({ expired: 3, capacity: 0 })
  })

  it('does not mix Linux boot uptime with older monotonic samples', () => {
    const linuxClock = { bootId: 'test-boot', source: 'linux-uptime' as const, elapsedMs: 1_000 }
    const serverClock = { serverTime: now, captureClock: linuxClock }
    expect(projectCaptureTime(serverClock, { bootId: linuxClock.bootId, elapsedMs: 500 })).toBeUndefined()
    expect(projectCaptureTime(serverClock, { ...linuxClock, elapsedMs: 1_500 })).toBe(now + 500)
  })

  it('expires a record with a trusted capture time even if its file time is in the future', () => {
    const file = record(spoolIncomingDir(), 1, 30 * day + 1)
    const captured = now - 30 * day - 1
    writeWorklogJson(file, { occurredAt: new Date(captured).toISOString(), trustedCaptureTime: captured })
    const future = new Date(now + day)
    fs.utimesSync(file, future, future)
    pruneWorklogSpool(now, undefined, directory)
    expect(fs.existsSync(file)).toBe(false)
  })

  it('does not renew the unverified expiry grace period while the clock remains behind', () => {
    const file = record(spoolIncomingDir(), 1, 31 * day)
    const wall = jest.spyOn(Date, 'now').mockReturnValue(now - day)
    const capture = { bootId: 'test-boot', elapsedMs: 1_000 }
    try {
      expect(observeServerClock(directory, now, capture).unverifiedExpiryUntil).toBe(now + 30 * day)
      pruneWorklogSpool(now, undefined, directory)
      expect(fs.existsSync(file)).toBe(true)

      const later = now + 31 * day
      wall.mockReturnValue(later - day)
      expect(observeServerClock(directory, later, capture).unverifiedExpiryUntil).toBe(now + 30 * day)
      pruneWorklogSpool(later, undefined, directory)
      expect(fs.existsSync(file)).toBe(false)
    } finally {
      wall.mockRestore()
    }
  })

  it('keeps an event from a previous boot after clock correction until its server-observed retention expires', () => {
    const file = record(spoolIncomingDir(), 1, 35 * day)
    writeWorklogJson(file, {
      occurredAt: new Date(now - 35 * day).toISOString(),
      captureClock: { bootId: 'previous', elapsedMs: 2000 },
    })
    const incorrectFileTime = new Date(now - 35 * day)
    fs.utimesSync(file, incorrectFileTime, incorrectFileTime)
    const wall = jest.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const capture = { bootId: 'after-reboot', elapsedMs: 2000 }
      expect(observeServerClock(directory, now, capture).unverifiedExpiryUntil).toBeUndefined()
      pruneWorklogSpool(now, undefined, directory, false)
      expect(fs.existsSync(file)).toBe(true)
      expect(fs.existsSync(path.join(directory, 'worklog', 'spool-first-observed.json'))).toBe(false)
      pruneWorklogSpool(now, undefined, directory)
      expect(fs.existsSync(file)).toBe(true)
      for (const time of [now + 29 * day, now + 30 * day + 1]) {
        wall.mockReturnValue(time)
        observeServerClock(directory, time, capture)
        pruneWorklogSpool(time, undefined, directory)
        expect(fs.existsSync(file)).toBe(time < now + 30 * day)
      }
    } finally {
      wall.mockRestore()
    }
  })

  it('renews the grace period for new skew after a confirmed correction and reboot', () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now - 35 * day)
    try {
      observeServerClock(directory, now, { bootId: 'first', elapsedMs: 1000 })
      const later = now + 31 * day
      clock.mockReturnValue(later)
      observeServerClock(directory, later, { bootId: 'second', elapsedMs: 1000 })
      const next = later + day
      clock.mockReturnValue(next - 35 * day)
      const file = record(spoolIncomingDir(), 1, 34 * day)
      const event = JSON.parse(fs.readFileSync(file, 'utf8'))
      fs.writeFileSync(file, JSON.stringify({ ...event, captureClock: { bootId: 'second', elapsedMs: 5000 } }))
      expect(observeServerClock(directory, next, { bootId: 'third', elapsedMs: 1000 }).unverifiedExpiryUntil).toBe(next + 30 * day)
      pruneWorklogSpool(next, undefined, directory)
      expect(fs.existsSync(file)).toBe(true)
    } finally {
      clock.mockRestore()
    }
  })

  it.each([
    ['active', () => syncStatePath()],
    ['deferred', () => path.join(deferredSyncDir(), '00000000-0000-4000-8000-111111111111.json')],
  ])('protects a %s receipt from capacity pruning', (_name, receiptPath) => {
    const incoming = spoolIncomingDir()
    const protectedFile = record(incoming, 1, 25 * day)
    const oldest = record(spoolPendingDir(), 2, 20 * day)
    const newest = record(incoming, 3, 3 * day)
    writeWorklogJson(receiptPath(), { refs: [{ file: path.basename(protectedFile) }] })
    pruneWorklogSpool(now, 2)
    expect(fs.existsSync(protectedFile)).toBe(true)
    expect(fs.existsSync(newest)).toBe(true)
    expect(fs.existsSync(oldest)).toBe(false)
    expect(readWorklogRetention()).toEqual({ expired: 0, capacity: 1 })
  })

  it('does not traverse a symbolic link in the spool', () => {
    const target = path.join(directory, 'outside')
    const oldRecord = record(target, 1, 31 * day)
    const incoming = spoolIncomingDir()
    fs.mkdirSync(path.dirname(incoming), { recursive: true })
    fs.symlinkSync(target, incoming)
    expect(() => pruneWorklogSpool(now)).toThrow('without symbolic links')
    expect(fs.existsSync(oldRecord)).toBe(true)
  })

  it('keeps the receipt but expires its event after the 30-day storage limit', () => {
    const expired = record(spoolIncomingDir(), 1, 30 * day + 1)
    const receipt = { refs: [{ file: path.basename(expired) }] }
    writeWorklogJson(syncStatePath(), receipt)
    pruneWorklogSpool(now)
    expect(fs.existsSync(expired)).toBe(false)
    expect(JSON.parse(fs.readFileSync(syncStatePath(), 'utf8'))).toEqual(receipt)
    expect(readWorklogRetention()).toEqual({ expired: 1, capacity: 0 })
  })

  it('allows exactly 29 days but rejects older or missing timestamps', () => {
    expect(withinWorklogSendAge(new Date(now - 29 * day).toISOString(), now)).toBe(true)
    expect(withinWorklogSendAge(new Date(now - 29 * day - 1).toISOString(), now)).toBe(false)
    expect(withinWorklogSendAge(undefined, now)).toBe(false)
  })
})
