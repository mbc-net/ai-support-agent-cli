import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { isTrusted, parseTrustFile, readTrust, recordTrust, sha256Hex } from '../../src/worklog/trust'
import { trustPath } from '../../src/worklog/worklog-files'

describe('trust', () => {
  let configDir: string
  const hash = sha256Hex('content')
  const now = new Date('2026-06-01T00:00:00.000Z')

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-trust-'))
  })
  afterEach(() => {
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  it('hashes with SHA-256', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex(Buffer.from('content'))).toBe(hash)
  })

  it('records trust bound to path and hash, with mode 0600', () => {
    expect(readTrust(configDir)).toEqual({ status: 'missing' })
    expect(isTrusted(readTrust(configDir), '/repo/a', hash)).toBe(false)
    expect(recordTrust('/repo/a', hash, { configDir, now })).toEqual({ sha256: hash, trustedAt: now.toISOString() })
    recordTrust('/repo/b', hash, { configDir, now })
    const read = readTrust(configDir)
    expect(isTrusted(read, '/repo/a', hash)).toBe(true)
    expect(isTrusted(read, '/repo/a', sha256Hex('changed'))).toBe(false)
    expect(isTrusted(read, '/repo/c', hash)).toBe(false)
    expect(isTrusted(read, 'constructor', hash)).toBe(false)
    expect(fs.statSync(trustPath(configDir)).mode & 0o777).toBe(0o600)
  })

  it('rejects an invalid hash', () => {
    expect(() => recordTrust('/repo/a', 'ABC', { configDir })).toThrow('Invalid SHA-256 hash')
  })

  it('an unreadable file trusts nothing and is replaced on record', () => {
    fs.mkdirSync(path.dirname(trustPath(configDir)), { recursive: true })
    fs.writeFileSync(trustPath(configDir), '{broken')
    expect(isTrusted(readTrust(configDir), '/repo/a', hash)).toBe(false)
    recordTrust('/repo/a', hash, { configDir })
    expect(isTrusted(readTrust(configDir), '/repo/a', hash)).toBe(true)
  })

  it('drops invalid entries and keeps __proto__ as a plain key', () => {
    const parsed = parseTrustFile(JSON.parse(JSON.stringify({
      version: 1,
      repositories: {
        good: { sha256: hash },
        badHash: { sha256: 'x' },
        notObject: 'x',
      },
    }).replace('"notObject"', '"__proto__"')))
    expect(parsed.status).toBe('ok')
    if (parsed.status !== 'ok') return
    expect(Object.keys(parsed.file.repositories)).toEqual(['good'])
    expect(parsed.file.repositories.good).toEqual({ sha256: hash, trustedAt: '' })
    const withProto = parseTrustFile(JSON.parse(`{"version":1,"repositories":{"__proto__":{"sha256":"${hash}"}}}`))
    expect(isTrusted(withProto, '__proto__', hash)).toBe(true)
  })

  it.each([
    ['not an object', null, 'the file must contain a JSON object'],
    ['bad version', { version: 0 }, 'version must be 1'],
  ])('rejects %s', (_name, value, error) => {
    expect(parseTrustFile(value)).toEqual({ status: 'invalid', error })
  })

  it('accepts a file without repositories', () => {
    expect(parseTrustFile({ version: 1 })).toEqual({ status: 'ok', file: { version: 1, repositories: {} } })
  })
})
