import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
  isSessionTargetExpired,
  isValidSessionId,
  lookupSessionTarget,
  parseSessionTargetEntry,
  parseSessionTargetsFile,
  pruneSessionTargets,
  readSessionTargets,
  removeSessionTarget,
  SESSION_TARGET_TTL_MS,
  setSessionTarget,
} from '../../src/worklog/session-targets'
import { sessionTargetsPath } from '../../src/worklog/worklog-files'

const DAY = 24 * 60 * 60 * 1000

describe('session-targets', () => {
  let configDir: string
  const now = new Date('2026-06-01T00:00:00.000Z')
  const file = () => sessionTargetsPath(configDir)
  const writeRaw = (value: unknown) => {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), typeof value === 'string' ? value : JSON.stringify(value))
  }
  const readRaw = () => JSON.parse(fs.readFileSync(file(), 'utf-8')) as { sessions: Record<string, unknown> }

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-targets-'))
  })
  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  it('validates session IDs', () => {
    expect(isValidSessionId('123e4567-e89b-12d3-a456-426614174000')).toBe(true)
    expect(isValidSessionId('')).toBe(false)
    expect(isValidSessionId('a/b')).toBe(false)
    expect(isValidSessionId(1)).toBe(false)
  })

  it('writes, reads and removes a session target with mode 0600', () => {
    expect(readSessionTargets(configDir)).toEqual({ status: 'missing' })
    const entry = setSessionTarget('s1', { visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: 'EXAMPLE_01' }, { configDir, now })
    expect(entry).toEqual({ visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: 'EXAMPLE_01', updatedAt: now.toISOString() })
    setSessionTarget('s2', { visibility: 'internal' }, { configDir, now })
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(file())).mode & 0o777).toBe(0o700)
    const read = readSessionTargets(configDir)
    expect(lookupSessionTarget(read, 's1')).toEqual({ status: 'ok', entry })
    expect(lookupSessionTarget(read, 's2')).toEqual({ status: 'ok', entry: { visibility: 'internal', updatedAt: now.toISOString() } })
    expect(lookupSessionTarget(read, 's3')).toEqual({ status: 'none' })
    expect(removeSessionTarget('s1', { configDir })).toBe(true)
    expect(removeSessionTarget('s1', { configDir })).toBe(false)
    expect(Object.keys(readRaw().sessions)).toEqual(['s2'])
  })

  it('removeSessionTarget on a missing file', () => {
    expect(removeSessionTarget('s1', { configDir })).toBe(false)
  })

  it('stores __proto__ as a plain key', () => {
    setSessionTarget('__proto__', { visibility: 'internal', subjectTenantCode: 'example_corp' }, { configDir, now })
    const read = readSessionTargets(configDir)
    expect(lookupSessionTarget(read, '__proto__')).toMatchObject({ status: 'ok' })
    expect(lookupSessionTarget(read, 'constructor')).toEqual({ status: 'none' })
  })

  it('rejects invalid input to setSessionTarget', () => {
    expect(() => setSessionTarget('a b', { visibility: 'internal' }, { configDir })).toThrow('Invalid session ID')
    expect(() => setSessionTarget('s', { visibility: 'internal', subjectProjectCode: 'P' }, { configDir })).toThrow('Invalid destination')
    expect(setSessionTarget('s', { visibility: 'tenant', subjectTenantCode: 'example_corp' }, { configDir })).toMatchObject({ visibility: 'tenant', subjectTenantCode: 'example_corp' })
  })

  it('does not overwrite an unreadable file', () => {
    writeRaw('{broken')
    expect(() => setSessionTarget('s', { visibility: 'internal' }, { configDir })).toThrow('Invalid session-targets.json: not valid JSON')
    expect(() => removeSessionTarget('s', { configDir })).toThrow('Invalid session-targets.json')
    expect(fs.readFileSync(file(), 'utf-8')).toBe('{broken')
  })

  it('an unreadable file makes every session invalid', () => {
    writeRaw('{broken')
    expect(lookupSessionTarget(readSessionTargets(configDir), 'any')).toEqual({ status: 'invalid', error: 'session-targets.json: not valid JSON' })
  })

  it('a broken entry only affects its own session', () => {
    writeRaw({ version: 1, sessions: { bad: { visibility: 'internal', subjectProjectCode: 'P' }, good: { visibility: 'internal' } } })
    const read = readSessionTargets(configDir)
    expect(lookupSessionTarget(read, 'bad')).toEqual({ status: 'invalid', error: 'session-targets.json: subjectProjectCode requires subjectTenantCode' })
    expect(lookupSessionTarget(read, 'good')).toEqual({ status: 'ok', entry: { visibility: 'internal' } })
  })

  it.each([
    ['not an object', [], 'the file must contain a JSON object'],
    ['bad version', { version: 2 }, 'version must be 1'],
    ['sessions not object', { version: 1, sessions: [] }, 'sessions must be an object'],
  ])('parseSessionTargetsFile rejects %s', (_name, value, error) => {
    expect(parseSessionTargetsFile(value)).toEqual({ status: 'invalid', error })
  })

  it('parseSessionTargetsFile accepts a file without sessions', () => {
    expect(parseSessionTargetsFile({ version: 1 })).toEqual({ status: 'ok', file: { version: 1, sessions: {} } })
  })

  it.each([
    ['not an object', 'x', 'entry must be an object'],
    ['bad updatedAt', { visibility: 'internal', updatedAt: 'yesterday' }, 'updatedAt must be an ISO 8601 date'],
    ['non-string updatedAt', { visibility: 'internal', updatedAt: 1 }, 'updatedAt must be an ISO 8601 date'],
    ['unknown key', { visibility: 'internal', note: 'x' }, 'unknown key "note"'],
  ])('parseSessionTargetEntry rejects %s', (_name, value, error) => {
    expect(parseSessionTargetEntry(value)).toEqual({ ok: false, error })
  })

  describe('expiry (30 days after the last event)', () => {
    it.each([
      ['no times known', undefined, undefined, false],
      ['last event 30 days ago', undefined, new Date(now.getTime() - SESSION_TARGET_TTL_MS), false],
      ['last event 31 days ago', undefined, new Date(now.getTime() - 31 * DAY), true],
      ['set recently, old last event', new Date(now.getTime() - DAY).toISOString(), new Date(now.getTime() - 40 * DAY), false],
      ['set 31 days ago, no events', new Date(now.getTime() - 31 * DAY).toISOString(), undefined, true],
      ['unparseable updatedAt', 'x', undefined, false],
    ])('%s', (_name, updatedAt, lastEventAt, expired) => {
      expect(isSessionTargetExpired(updatedAt, lastEventAt, now)).toBe(expired)
    })

    it('prunes expired entries and stamps entries without a time', () => {
      const old = new Date(now.getTime() - 31 * DAY).toISOString()
      writeRaw({
        version: 1,
        sessions: {
          expired: { visibility: 'internal', updatedAt: old },
          active: { visibility: 'internal', updatedAt: old },
          noTime: { visibility: 'internal' },
          badTime: { visibility: 'internal', updatedAt: 'x' },
          brokenEntry: 'x',
        },
      })
      const removed = pruneSessionTargets({
        configDir,
        now,
        lastEventAt: (id) => (id === 'active' ? new Date(now.getTime() - DAY) : undefined),
      })
      expect(removed).toEqual(['expired'])
      const sessions = readRaw().sessions
      expect(Object.keys(sessions).sort()).toEqual(['active', 'badTime', 'brokenEntry', 'noTime'])
      expect(sessions.noTime).toEqual({ visibility: 'internal', updatedAt: now.toISOString() })
      expect(sessions.badTime).toEqual({ visibility: 'internal', updatedAt: now.toISOString() })
      expect(sessions.active).toEqual({ visibility: 'internal', updatedAt: old })
    })

    it('does not rewrite the file when nothing changes', () => {
      writeRaw({ version: 1, sessions: { s: { visibility: 'internal', updatedAt: now.toISOString() } } })
      const before = fs.statSync(file()).mtimeMs
      fs.utimesSync(file(), new Date(0), new Date(0))
      expect(pruneSessionTargets({ configDir, now, lastEventAt: () => undefined })).toEqual([])
      expect(fs.statSync(file()).mtimeMs).not.toBe(before)
      expect(fs.statSync(file()).mtimeMs).toBe(0)
    })

    it('handles a missing or unreadable file', () => {
      expect(pruneSessionTargets({ configDir, lastEventAt: () => undefined })).toEqual([])
      writeRaw('{broken')
      expect(() => pruneSessionTargets({ configDir, lastEventAt: () => undefined })).toThrow('Invalid session-targets.json')
    })
  })
})
