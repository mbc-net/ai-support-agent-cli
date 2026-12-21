import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { limitCwdLabel, MAX_CWD_LABEL_CODE_POINTS, worklogCwdLabel } from '../../src/worklog/cwd-label'

describe('worklogCwdLabel', () => {
  it.each([
    ['/Users/ab', '~'],
    ['/Users/ab/', '~'],
    ['/Users/ab/code/example/app', '~/code/example/app'],
    ['/Users/ab/code/example/app/', '~/code/example/app'],
    ['/Users/ab/code/../work/./app', '~/work/app'],
    ['/Users/ab/..hidden', '~/..hidden'],
  ])('replaces the home directory in %s', (cwd, expected) => {
    expect(worklogCwdLabel(cwd, '/Users/ab')).toBe(expected)
    expect(worklogCwdLabel(cwd, '/Users/ab/')).toBe(expected)
  })

  it.each([
    ['/Users/abc/code/app', 'app'],
    ['/Users/ab/../abc/app', 'app'],
    ['/Users', 'Users'],
    ['/srv/example/app/', 'app'],
    ['/', ''],
  ])('keeps only the last name of %s, which is outside the home directory', (cwd, expected) => {
    expect(worklogCwdLabel(cwd, '/Users/ab')).toBe(expected)
  })

  it.each(['/', '', 'relative'])('does not treat %j as a home directory', (home) => {
    expect(worklogCwdLabel('/Users/ab/code/app', home)).toBe('app')
    expect(worklogCwdLabel(path.join(process.cwd(), 'app'), home)).toBe('app')
  })

  it('recognizes the real path of a home directory reached through a symbolic link', () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-cwd-')))
    try {
      const home = path.join(tmp, 'real-user')
      const link = path.join(tmp, 'link')
      fs.mkdirSync(path.join(home, 'code', 'app'), { recursive: true })
      fs.symlinkSync(home, link)
      expect(worklogCwdLabel(path.join(home, 'code', 'app'), link)).toBe('~/code/app')
      expect(worklogCwdLabel(path.join(link, 'code', 'app'), link)).toBe('~/code/app')
      expect(worklogCwdLabel(home, link)).toBe('~')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('limitCwdLabel', () => {
  it('keeps a label within the limit, counted in code points', () => {
    const label = `~/${'\u{1F600}'.repeat(MAX_CWD_LABEL_CODE_POINTS - 2)}`
    expect(limitCwdLabel(label)).toBe(label)
  })

  it('omits leading folders so that the last ones survive', () => {
    const label = limitCwdLabel(`~/${'parent/'.repeat(60)}example/app`)
    expect(Array.from(label).length).toBeLessThanOrEqual(MAX_CWD_LABEL_CODE_POINTS)
    expect(label).toMatch(/^…\/parent\/.*\/parent\/example\/app$/)
  })

  it('keeps the end of a single name that is too long', () => {
    const label = limitCwdLabel(`~/${'\u{1F600}'.repeat(300)}z`)
    expect(label).toBe(`…${'\u{1F600}'.repeat(MAX_CWD_LABEL_CODE_POINTS - 2)}z`)
  })
})
