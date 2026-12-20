import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { getConfigDir } from '../../src/config-manager'
import { pruneWorklogSpool, readWorklogRetention, withinWorklogSendAge } from '../../src/worklog/spool-retention'
import { spoolIncomingDir, spoolPendingDir, syncStatePath, writeWorklogJson } from '../../src/worklog/worklog-files'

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

  it('drops the oldest eligible records first and protects an active receipt from capacity pruning', () => {
    const incoming = spoolIncomingDir()
    const protectedFile = record(incoming, 1, 25 * day)
    const oldest = record(spoolPendingDir(), 2, 20 * day)
    const newest = record(incoming, 3, 3 * day)
    writeWorklogJson(syncStatePath(), { refs: [{ file: path.basename(protectedFile) }] })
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
