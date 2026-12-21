import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { DestinationRuleFile } from '../../src/worklog/destination-config'
import {
  decideDestination,
  DestinationSources,
  loadDestinationSources,
  loadRepositoryConfig,
  loadUserConfig,
  resolveDestination,
} from '../../src/worklog/destination'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { readTrust, recordTrust, sha256Hex } from '../../src/worklog/trust'
import { repoConfigPath, sessionTargetsPath, userConfigPath } from '../../src/worklog/worklog-files'

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs')
  return { ...actual, realpathSync: jest.fn(actual.realpathSync) }
})

const REMOTE = 'git@git.example.com:example-org/example-app.git'
const rules = (...list: DestinationRuleFile['rules']): DestinationRuleFile => ({ version: 1, rules: list })

const none: DestinationSources = {
  sessionTarget: { status: 'none' },
  userConfig: { status: 'missing' },
  repositoryConfig: { status: 'missing' },
}
const ctx = { cwd: '/work/example-app', gitRemote: REMOTE, resumedElsewhere: false }

describe('decideDestination (rules 0-4)', () => {
  it('rule 4: unclassified internal when nothing applies', () => {
    expect(decideDestination(none, ctx)).toEqual({ status: 'resolved', destination: { visibility: 'internal' }, source: 'default', resolvedResumedElsewhere: false })
  })

  describe('unmatched: hold', () => {
    const hold: DestinationSources = { ...none, userConfig: { status: 'ok', file: { ...rules(), unmatched: 'hold' } } }

    it('holds the record when no rule matches', () => {
      expect(decideDestination(hold, ctx)).toMatchObject({ status: 'pending', pendingReason: 'no_matching_rule', source: 'default' })
    })

    it('does not affect records decided by rules 1 to 3', () => {
      expect(decideDestination({ ...hold, sessionTarget: { status: 'ok', entry: { visibility: 'internal' } } }, ctx))
        .toMatchObject({ status: 'resolved', source: 'session' })
      expect(decideDestination({
        ...hold, userConfig: { status: 'ok', file: { ...rules({ match: { gitRemote: REMOTE }, visibility: 'internal' }), unmatched: 'hold' } },
      }, ctx)).toMatchObject({ status: 'resolved', source: 'user' })
      expect(decideDestination({
        ...hold, repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: true, file: rules({ visibility: 'internal' }) },
      }, ctx)).toMatchObject({ status: 'resolved', source: 'repository' })
    })

    it('keeps the reason of a resumed session', () => {
      expect(decideDestination(hold, { ...ctx, resumedElsewhere: true })).toMatchObject({ pendingReason: 'resumed_elsewhere' })
    })

    it('sends unclassified records when the setting is internal', () => {
      expect(decideDestination({ ...none, userConfig: { status: 'ok', file: { ...rules(), unmatched: 'internal' } } }, ctx))
        .toMatchObject({ status: 'resolved', source: 'default' })
    })
  })

  it('rule 1: the session target wins over the other rules', () => {
    const decision = decideDestination({
      ...none,
      sessionTarget: { status: 'ok', entry: { visibility: 'internal', subjectTenantCode: 'session_t', subjectProjectCode: 'SESSION_P', updatedAt: 'x' } },
      userConfig: { status: 'ok', file: rules({ match: { gitRemote: REMOTE }, visibility: 'internal', subjectTenantCode: 'user_t' }) },
    }, ctx)
    expect(decision).toEqual({
      status: 'resolved',
      destination: { visibility: 'internal', subjectTenantCode: 'session_t', subjectProjectCode: 'SESSION_P' },
      source: 'session',
      resolvedResumedElsewhere: false,
    })
  })

  it('rule 1: tenant visibility resolves without falling through', () => {
    const decision = decideDestination({
      ...none,
      sessionTarget: { status: 'ok', entry: { visibility: 'tenant', subjectTenantCode: 't' } },
      userConfig: { status: 'ok', file: rules({ match: { gitRemote: REMOTE }, visibility: 'internal' }) },
    }, ctx)
    expect(decision).toMatchObject({ status: 'resolved', destination: { visibility: 'tenant', subjectTenantCode: 't' }, source: 'session' })
  })

  it('rule 1: an unreadable session target is pending and does not fall through', () => {
    expect(decideDestination({ ...none, sessionTarget: { status: 'invalid', error: 'e' } }, ctx))
      .toEqual({ status: 'pending', pendingReason: 'invalid_session_target', source: 'session', detail: 'e' })
  })

  describe('rule 0: resumed elsewhere', () => {
    const resumed = { ...ctx, resumedElsewhere: true }
    const everything: DestinationSources = {
      sessionTarget: { status: 'none' },
      userConfig: { status: 'ok', file: rules({ match: { gitRemote: REMOTE }, visibility: 'internal', subjectTenantCode: 'user_t' }) },
      repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: true, file: rules({ visibility: 'internal', subjectTenantCode: 'repo_t' }) },
    }

    it('stays pending even when rules 2-4 would apply', () => {
      expect(decideDestination(everything, resumed)).toMatchObject({ status: 'pending', pendingReason: 'resumed_elsewhere' })
      expect(decideDestination(none, resumed)).toMatchObject({ status: 'pending', pendingReason: 'resumed_elsewhere' })
    })

    it('is resolved only by rule 1 and reports it', () => {
      const decision = decideDestination({ ...everything, sessionTarget: { status: 'ok', entry: { visibility: 'internal', subjectTenantCode: 'session_t' } } }, resumed)
      expect(decision).toEqual({ status: 'resolved', destination: { visibility: 'internal', subjectTenantCode: 'session_t' }, source: 'session', resolvedResumedElsewhere: true })
    })

    it('an explicit tenant target resolves a resumed session', () => {
      expect(decideDestination({ ...everything, sessionTarget: { status: 'ok', entry: { visibility: 'tenant', subjectTenantCode: 't' } } }, resumed))
        .toMatchObject({ status: 'resolved', destination: { visibility: 'tenant', subjectTenantCode: 't' }, resolvedResumedElsewhere: true })
    })
  })

  it('rule 2: first matching user rule', () => {
    const decision = decideDestination({
      ...none,
      userConfig: { status: 'ok', file: rules(
        { match: { path: '/elsewhere' }, visibility: 'internal', subjectTenantCode: 'no' },
        { match: { gitRemote: REMOTE }, visibility: 'internal', subjectTenantCode: 'user_t', subjectProjectCode: 'USER_P' },
        { match: { path: '/work' }, visibility: 'internal', subjectTenantCode: 'later' },
      ) },
      repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: true, file: rules({ visibility: 'internal', subjectTenantCode: 'repo_t' }) },
    }, ctx)
    expect(decision).toEqual({ status: 'resolved', destination: { visibility: 'internal', subjectTenantCode: 'user_t', subjectProjectCode: 'USER_P' }, source: 'user', resolvedResumedElsewhere: false })
  })

  it('rule 2: a user rule without subjects is unclassified internal', () => {
    expect(decideDestination({ ...none, userConfig: { status: 'ok', file: rules({ match: { path: '/work' }, visibility: 'internal' }) } }, ctx))
      .toEqual({ status: 'resolved', destination: { visibility: 'internal' }, source: 'user', resolvedResumedElsewhere: false })
  })

  it('rule 2: tenant visibility resolves without falling through', () => {
    const decision = decideDestination({
      ...none,
      userConfig: { status: 'ok', file: rules({ match: { gitRemote: REMOTE }, visibility: 'tenant', subjectTenantCode: 't' }) },
      repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: true, file: rules({ visibility: 'internal' }) },
    }, ctx)
    expect(decision).toMatchObject({ status: 'resolved', destination: { visibility: 'tenant', subjectTenantCode: 't' }, source: 'user' })
  })

  it('rule 2: an unreadable user config is pending', () => {
    expect(decideDestination({ ...none, userConfig: { status: 'invalid', error: 'e' } }, ctx))
      .toEqual({ status: 'pending', pendingReason: 'invalid_user_config', source: 'user', detail: 'e' })
  })

  it('rule 3: trusted repository rule when no user rule matches', () => {
    const decision = decideDestination({
      ...none,
      userConfig: { status: 'ok', file: rules({ match: { path: '/elsewhere' }, visibility: 'internal' }) },
      repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: true, file: rules({ visibility: 'internal', subjectTenantCode: 'repo_t' }) },
    }, ctx)
    expect(decision).toEqual({ status: 'resolved', destination: { visibility: 'internal', subjectTenantCode: 'repo_t' }, source: 'repository', resolvedResumedElsewhere: false })
  })

  it('rule 3: an untrusted repository rule is pending', () => {
    const decision = decideDestination({
      ...none,
      repositoryConfig: { status: 'ok', path: '/r/.ai-support-agent/worklog.json', sha256: 'h', trusted: false, file: rules({ visibility: 'internal', subjectTenantCode: 'repo_t' }) },
    }, ctx)
    expect(decision).toMatchObject({ status: 'pending', pendingReason: 'repository_untrusted', source: 'repository' })
  })

  it('rule 3: a trusted tenant rule resolves', () => {
    expect(decideDestination({
      ...none,
      repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: true, file: rules({ visibility: 'tenant', subjectTenantCode: 't' }) },
    }, ctx)).toMatchObject({ status: 'resolved', destination: { visibility: 'tenant', subjectTenantCode: 't' }, source: 'repository' })
  })

  it('rule 3: an untrusted repository config whose rules do not match falls to rule 4', () => {
    expect(decideDestination({
      ...none,
      repositoryConfig: { status: 'ok', path: '/r', sha256: 'h', trusted: false, file: rules({ match: { path: '/elsewhere' }, visibility: 'internal' }) },
    }, ctx)).toMatchObject({ status: 'resolved', source: 'default' })
  })

  it('rule 3: an unreadable repository config is pending', () => {
    expect(decideDestination({ ...none, repositoryConfig: { status: 'invalid', path: '/r', error: 'e' } }, ctx))
      .toEqual({ status: 'pending', pendingReason: 'invalid_repository_config', source: 'repository', detail: 'e' })
  })
})

describe('loading the settings', () => {
  let tmp: string
  let configDir: string
  let repoRoot: string
  const writeFile = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-dest-')))
    configDir = path.join(tmp, 'config')
    repoRoot = path.join(tmp, 'repo')
    fs.mkdirSync(repoRoot, { recursive: true })
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('loadUserConfig', () => {
    expect(loadUserConfig(configDir)).toEqual({ status: 'missing' })
    writeFile(userConfigPath(configDir), '{')
    expect(loadUserConfig(configDir)).toEqual({ status: 'invalid', error: 'worklog.json: not valid JSON' })
    writeFile(userConfigPath(configDir), JSON.stringify({ version: 1, rules: [{ visibility: 'internal' }] }))
    expect(loadUserConfig(configDir)).toEqual({ status: 'invalid', error: 'worklog.json: rules[0]: match is required' })
    writeFile(userConfigPath(configDir), JSON.stringify({ version: 1, rules: [{ match: { path: '/x' }, visibility: 'internal' }] }))
    expect(loadUserConfig(configDir)).toEqual({ status: 'ok', file: rules({ match: { path: '/x' }, visibility: 'internal' }) })
  })

  it('holds every record that depends on worklog.json when unmatched is invalid', () => {
    writeFile(userConfigPath(configDir), JSON.stringify({ version: 1, unmatched: 'drop' }))
    expect(resolveDestination({ sessionId: 's1', cwd: repoRoot, configDir, resumedElsewhere: false }))
      .toMatchObject({ status: 'pending', pendingReason: 'invalid_user_config' })
  })

  it('loadRepositoryConfig: missing, invalid, untrusted, trusted', () => {
    expect(loadRepositoryConfig(undefined, { status: 'missing' })).toEqual({ status: 'missing' })
    expect(loadRepositoryConfig(repoRoot, { status: 'missing' })).toEqual({ status: 'missing' })
    const file = repoConfigPath(repoRoot)
    writeFile(file, '[')
    expect(loadRepositoryConfig(repoRoot, { status: 'missing' })).toEqual({ status: 'invalid', path: file, error: `${file}: not valid JSON` })
    writeFile(file, JSON.stringify({ version: 2 }))
    expect(loadRepositoryConfig(repoRoot, { status: 'missing' })).toEqual({ status: 'invalid', path: file, error: `${file}: version must be 1` })
    const content = JSON.stringify({ version: 1, rules: [{ visibility: 'internal', subjectTenantCode: 'repo_t' }] })
    writeFile(file, content)
    expect(loadRepositoryConfig(repoRoot, readTrust(configDir))).toMatchObject({ status: 'ok', path: file, sha256: sha256Hex(content), trusted: false })
    recordTrust(file, sha256Hex(content), { configDir })
    expect(loadRepositoryConfig(repoRoot, readTrust(configDir))).toMatchObject({ status: 'ok', trusted: true })
    writeFile(file, content + '\n')
    expect(loadRepositoryConfig(repoRoot, readTrust(configDir))).toMatchObject({ status: 'ok', trusted: false })
  })

  it('loadRepositoryConfig: trust uses the real path (symlinked repository directory)', () => {
    const content = JSON.stringify({ version: 1, rules: [{ visibility: 'internal' }] })
    writeFile(repoConfigPath(repoRoot), content)
    const link = path.join(tmp, 'link')
    fs.symlinkSync(repoRoot, link)
    recordTrust(repoConfigPath(repoRoot), sha256Hex(content), { configDir })
    expect(loadRepositoryConfig(link, readTrust(configDir))).toMatchObject({ status: 'ok', path: repoConfigPath(repoRoot), trusted: true })
  })

  it('loadRepositoryConfig: a symlinked config file is refused', () => {
    writeFile(path.join(tmp, 'other.json'), JSON.stringify({ version: 1 }))
    fs.mkdirSync(path.dirname(repoConfigPath(repoRoot)), { recursive: true })
    fs.symlinkSync(path.join(tmp, 'other.json'), repoConfigPath(repoRoot))
    expect(loadRepositoryConfig(repoRoot, { status: 'missing' })).toMatchObject({ status: 'invalid', error: expect.stringContaining('symbolic link is not allowed') })
  })

  it('loadRepositoryConfig: keeps the given path when realpath fails', () => {
    writeFile(repoConfigPath(repoRoot), JSON.stringify({ version: 1 }))
    ;(fs.realpathSync as unknown as jest.Mock).mockImplementationOnce(() => {
      throw new Error('gone')
    })
    expect(loadRepositoryConfig(repoRoot, { status: 'missing' })).toMatchObject({ status: 'ok', path: repoConfigPath(repoRoot) })
  })

  it('resolveDestination reads every source', () => {
    writeFile(userConfigPath(configDir), JSON.stringify({ version: 1, rules: [{ match: { gitRemote: REMOTE }, visibility: 'internal', subjectTenantCode: 'user_t' }] }))
    const input = { sessionId: 's1', cwd: repoRoot, gitRemote: REMOTE, repoRoot, configDir, resumedElsewhere: false }
    expect(resolveDestination(input)).toMatchObject({ status: 'resolved', source: 'user', destination: { subjectTenantCode: 'user_t' } })

    setSessionTarget('s1', { visibility: 'internal', subjectTenantCode: 'session_t' }, { configDir })
    expect(resolveDestination(input)).toMatchObject({ status: 'resolved', source: 'session', destination: { subjectTenantCode: 'session_t' } })
    expect(resolveDestination({ ...input, resumedElsewhere: true })).toMatchObject({ status: 'resolved', resolvedResumedElsewhere: true })
    expect(resolveDestination({ ...input, sessionId: 's2', resumedElsewhere: true })).toMatchObject({ status: 'pending', pendingReason: 'resumed_elsewhere' })

    fs.writeFileSync(sessionTargetsPath(configDir), '{')
    expect(resolveDestination(input)).toMatchObject({ status: 'pending', pendingReason: 'invalid_session_target' })
  })

  it('loadDestinationSources defaults to the CLI config directory', () => {
    const sources = loadDestinationSources({ sessionId: 's' })
    expect(sources.repositoryConfig).toEqual({ status: 'missing' })
  })
})
