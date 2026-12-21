import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { readWorklogRepository } from '../../src/worklog/git-repository'

const remote = 'https://git.example.com/example/app.git'

describe('readWorklogRepository', () => {
  let dir: string
  let plain: string
  let repo: string
  const previousEnv = process.env

  beforeEach(() => {
    // The Git settings of the machine must not matter: GitHub runners trust every owner (safe.directory = *).
    process.env = { ...previousEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-git-')))
    plain = path.join(dir, 'plain')
    repo = path.join(dir, 'repo')
    fs.mkdirSync(plain)
    execFileSync('git', ['init', '-q', repo])
    fs.mkdirSync(path.join(repo, 'sub'))
  })
  afterEach(() => {
    process.env = previousEnv
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const useGit = (script: string) => {
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    process.env.PATH = `${dir}${path.delimiter}${previousEnv.PATH}`
  }

  it('reads the repository, and knows when there is no remote', async () => {
    expect(await readWorklogRepository(path.join(repo, 'sub'))).toEqual({ repoRoot: repo, gitRemote: undefined, gitRemoteUnknown: false })
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote])
    expect(await readWorklogRepository(path.join(repo, 'sub'))).toEqual({ repoRoot: repo, gitRemote: remote, gitRemoteUnknown: false })
  })

  it('knows that a folder outside Git has no remote, also when git fails or is slow', async () => {
    const none = { repoRoot: undefined, gitRemote: undefined, gitRemoteUnknown: false }
    expect(await readWorklogRepository(plain)).toEqual(none)
    useGit('exit 128')
    expect(await readWorklogRepository(plain)).toEqual(none)
    useGit('exec sleep 5')
    expect(await readWorklogRepository(plain)).toEqual(none)
  })

  it.each([['a failure', 'exit 128'], ['a timeout', 'exec sleep 5']])('does not know the remote of a repository after %s', async (_label, script) => {
    useGit(script)
    expect(await readWorklogRepository(path.join(repo, 'sub'))).toMatchObject({ gitRemote: undefined, gitRemoteUnknown: true })
    const link = path.join(dir, 'link')
    fs.symlinkSync(path.join(repo, 'sub'), link)
    expect(await readWorklogRepository(link)).toMatchObject({ gitRemoteUnknown: true })
  })

  it('does not know the remote of a repository that git refuses or a folder that is gone', async () => {
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', remote])
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1'
    expect(await readWorklogRepository(repo)).toMatchObject({ gitRemote: undefined, gitRemoteUnknown: true })
    expect(await readWorklogRepository(path.join(dir, 'gone'))).toMatchObject({ gitRemoteUnknown: true })
  })
})
