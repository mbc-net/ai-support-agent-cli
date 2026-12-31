import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { getConfigDir } from '../../src/config-manager'
import {
  isPlainObject,
  readSmallFile,
  readSmallJsonFile,
  repoConfigPath,
  sessionTargetsPath,
  trustPath,
  userConfigPath,
  worklogDir,
  writeWorklogJson,
} from '../../src/worklog/worklog-files'

describe('worklog-files', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-files-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('builds the paths under the config directory', () => {
    expect(worklogDir('/cfg')).toBe('/cfg/worklog')
    expect(userConfigPath('/cfg')).toBe('/cfg/worklog.json')
    expect(sessionTargetsPath('/cfg')).toBe('/cfg/worklog/session-targets.json')
    expect(trustPath('/cfg')).toBe('/cfg/worklog/trust.json')
    expect(repoConfigPath('/repo')).toBe('/repo/.ai-support-agent/worklog.json')
  })

  it('defaults to the CLI config directory', () => {
    expect(worklogDir()).toBe(path.join(getConfigDir(), 'worklog'))
    expect(userConfigPath()).toBe(path.join(getConfigDir(), 'worklog.json'))
    expect(sessionTargetsPath()).toBe(path.join(getConfigDir(), 'worklog', 'session-targets.json'))
    expect(trustPath()).toBe(path.join(getConfigDir(), 'worklog', 'trust.json'))
  })

  it('writes JSON with file mode 0600 in a 0700 directory', () => {
    const file = path.join(dir, 'cfg', 'worklog', 'x.json')
    writeWorklogJson(file, { a: 1 })
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ a: 1 })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
  })

  it('reads a missing file as missing (also below a file)', () => {
    expect(readSmallFile(path.join(dir, 'none.json'))).toEqual({ status: 'missing' })
    fs.writeFileSync(path.join(dir, 'file'), 'x')
    expect(readSmallFile(path.join(dir, 'file', 'below.json'))).toEqual({ status: 'missing' })
  })

  it('refuses a symbolic link', () => {
    fs.writeFileSync(path.join(dir, 'real.json'), '{}')
    fs.symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'link.json'))
    expect(readSmallFile(path.join(dir, 'link.json'))).toEqual({ status: 'invalid', error: 'symbolic link is not allowed' })
  })

  it('refuses a directory and a too large file', () => {
    expect(readSmallFile(dir)).toEqual({ status: 'invalid', error: 'not a regular file' })
    fs.writeFileSync(path.join(dir, 'big.json'), 'x'.repeat(11))
    expect(readSmallFile(path.join(dir, 'big.json'), 10)).toEqual({ status: 'invalid', error: 'larger than 10 bytes' })
  })

  it('reports other open errors', () => {
    const file = path.join(dir, 'secret.json')
    fs.writeFileSync(file, '{}')
    fs.chmodSync(file, 0o000)
    const expected = process.getuid?.() === 0
      ? { status: 'ok', raw: Buffer.from('{}') }
      : { status: 'invalid', error: 'cannot open (EACCES)', unreadable: true }
    expect(readSmallFile(file)).toEqual(expected)
  })

  it('reads an empty file and JSON content', () => {
    fs.writeFileSync(path.join(dir, 'empty'), '')
    expect(readSmallFile(path.join(dir, 'empty'))).toEqual({ status: 'ok', raw: Buffer.alloc(0) })
    fs.writeFileSync(path.join(dir, 'ok.json'), '{"a":1}')
    const ok = readSmallJsonFile(path.join(dir, 'ok.json'))
    expect(ok).toMatchObject({ status: 'ok', value: { a: 1 } })
    fs.writeFileSync(path.join(dir, 'bad.json'), '{')
    expect(readSmallJsonFile(path.join(dir, 'bad.json'))).toEqual({ status: 'invalid', error: 'not valid JSON' })
    expect(readSmallJsonFile(path.join(dir, 'none.json'))).toEqual({ status: 'missing' })
  })

  it('isPlainObject', () => {
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject('x')).toBe(false)
  })
})
