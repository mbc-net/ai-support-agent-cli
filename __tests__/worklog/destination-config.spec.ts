import * as os from 'os'

import {
  findMatchingRule,
  ruleMatches,
  toDestinationSpec,
  validateDestinationSpec,
  validateRuleFile,
} from '../../src/worklog/destination-config'

describe('validateDestinationSpec', () => {
  it('accepts internal with and without subjects', () => {
    expect(validateDestinationSpec({ visibility: 'internal' })).toEqual({ ok: true, value: { visibility: 'internal' } })
    expect(validateDestinationSpec({ visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: 'EXAMPLE_01' }))
      .toEqual({ ok: true, value: { visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: 'EXAMPLE_01' } })
  })

  it('accepts tenant (its use is decided by the rules)', () => {
    expect(validateDestinationSpec({ visibility: 'tenant', subjectTenantCode: 'example_corp' }).ok).toBe(true)
  })

  it('accepts a 100-character project code without expanding the tenant code limit', () => {
    const code = 'A'.repeat(100)
    expect(validateDestinationSpec({ visibility: 'tenant', subjectTenantCode: 'tenant-a', subjectProjectCode: code }).ok).toBe(true)
    expect(validateDestinationSpec({ visibility: 'tenant', subjectTenantCode: code }).ok).toBe(false)
  })

  it.each([
    ['not an object', 'internal', 'destination must be an object'],
    ['unknown key', { visibility: 'internal', extra: 1 }, 'unknown key "extra"'],
    ['bad visibility', { visibility: 'public' }, 'visibility must be one of internal, tenant'],
    ['missing visibility', {}, 'visibility must be one of'],
    ['bad tenant code', { visibility: 'internal', subjectTenantCode: 'bad code' }, 'subjectTenantCode must match'],
    ['non-string tenant code', { visibility: 'internal', subjectTenantCode: 1 }, 'subjectTenantCode must match'],
    ['header injection', { visibility: 'internal', subjectTenantCode: 'a\r\nx: y' }, 'subjectTenantCode must match'],
    ['bad project code', { visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: '' }, 'subjectProjectCode must match'],
    ['project without tenant', { visibility: 'internal', subjectProjectCode: 'EXAMPLE_01' }, 'subjectProjectCode requires subjectTenantCode'],
  ])('rejects %s', (_name, value, error) => {
    const result = validateDestinationSpec(value)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain(error)
  })
})

describe('validateRuleFile', () => {
  it.each(['hold', 'internal'])('accepts unmatched: %s in the user settings', (unmatched) => {
    expect(validateRuleFile({ version: 1, unmatched }, true)).toEqual({ ok: true, value: { version: 1, rules: [], unmatched } })
    expect(validateRuleFile({ version: 1, rules: [], unmatched }, true)).toEqual({ ok: true, value: { version: 1, rules: [], unmatched } })
  })

  it.each(['drop', '', null, true, ['hold']])('rejects unmatched: %j in the user settings', (unmatched) => {
    expect(validateRuleFile({ version: 1, unmatched }, true)).toEqual({ ok: false, error: 'unmatched must be one of internal, hold' })
  })

  it('ignores unmatched in a repository config, like other unknown top-level keys', () => {
    expect(validateRuleFile({ version: 1, rules: [], unmatched: 'hold' }, false)).toEqual({ ok: true, value: { version: 1, rules: [] } })
    expect(validateRuleFile({ version: 1, rules: [], unmatched: 'drop' }, false)).toEqual({ ok: true, value: { version: 1, rules: [] } })
  })

  const remote = 'git@git.example.com:example-org/example-app.git'

  it('accepts a user config and normalizes gitRemote', () => {
    const result = validateRuleFile({
      version: 1,
      hookSource: { claude_code: 'example-plugin' },
      rules: [
        { match: { gitRemote: 'https://user:EXAMPLEtoken@git.example.com/example-org/example-app.git?x' }, visibility: 'internal', subjectTenantCode: 'example_corp' },
        { match: { path: '~/work/example' }, visibility: 'internal' },
        { match: { path: '/srv/example', gitRemote: remote }, visibility: 'tenant', subjectTenantCode: 'example_corp' },
      ],
    }, true)
    expect(result).toEqual({
      ok: true,
      value: {
        version: 1,
        rules: [
          { match: { gitRemote: 'https://git.example.com/example-org/example-app.git' }, visibility: 'internal', subjectTenantCode: 'example_corp' },
          { match: { path: '~/work/example' }, visibility: 'internal' },
          { match: { path: '/srv/example', gitRemote: remote }, visibility: 'tenant', subjectTenantCode: 'example_corp' },
        ],
      },
    })
  })

  it('treats missing rules as no rules', () => {
    expect(validateRuleFile({ version: 1 }, true)).toEqual({ ok: true, value: { version: 1, rules: [] } })
  })

  it('allows a rule without match only in a repository config', () => {
    const file = { version: 1, rules: [{ visibility: 'internal', subjectTenantCode: 'example_corp' }] }
    expect(validateRuleFile(file, false).ok).toBe(true)
    expect(validateRuleFile(file, true)).toEqual({ ok: false, error: 'rules[0]: match is required' })
  })

  it.each([
    ['not an object', [], 'the file must contain a JSON object'],
    ['bad version', { version: 2 }, 'version must be 1'],
    ['rules not array', { version: 1, rules: {} }, 'rules must be an array'],
    ['too many rules', { version: 1, rules: new Array(1001).fill({ match: { path: '/x' }, visibility: 'internal' }) }, 'at most 1000 rules'],
    ['rule not object', { version: 1, rules: ['x'] }, 'rules[0]: rule must be an object'],
    ['unknown rule key', { version: 1, rules: [{ match: { path: '/x' }, visibility: 'internal', note: 'x' }] }, 'unknown key "note"'],
    ['bad destination', { version: 1, rules: [{ match: { path: '/x' }, visibility: 'x' }] }, 'visibility must be one of'],
    ['match not object', { version: 1, rules: [{ match: 'x', visibility: 'internal' }] }, 'match must be an object'],
    ['unknown match key', { version: 1, rules: [{ match: { branch: 'x' }, visibility: 'internal' }] }, 'unknown match key "branch"'],
    ['empty match', { version: 1, rules: [{ match: {}, visibility: 'internal' }] }, 'match needs gitRemote or path'],
    ['bad gitRemote', { version: 1, rules: [{ match: { gitRemote: 'a b' }, visibility: 'internal' }] }, 'match.gitRemote must be'],
    ['non-string gitRemote', { version: 1, rules: [{ match: { gitRemote: 1 }, visibility: 'internal' }] }, 'match.gitRemote must be'],
    ['relative path', { version: 1, rules: [{ match: { path: 'work' }, visibility: 'internal' }] }, 'match.path must be'],
    ['non-string path', { version: 1, rules: [{ match: { path: 1 }, visibility: 'internal' }] }, 'match.path must be'],
    ['control character in path', { version: 1, rules: [{ match: { path: '/x\u001b[2J' }, visibility: 'internal' }] }, 'match.path must be'],
  ])('rejects %s', (_name, value, error) => {
    const result = validateRuleFile(value, true)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toContain(error)
  })
})

describe('ruleMatches / findMatchingRule', () => {
  const home = '/home/example'
  const rules = validateRuleFile({
    version: 1,
    rules: [
      { match: { gitRemote: 'git@git.example.com:example-org/a.git', path: '/srv/a' }, visibility: 'internal', subjectTenantCode: 'both' },
      { match: { gitRemote: 'git@git.example.com:example-org/a.git' }, visibility: 'internal', subjectTenantCode: 'remote' },
      { match: { path: '~/work' }, visibility: 'internal', subjectTenantCode: 'home' },
      { match: { path: '/srv' }, visibility: 'internal', subjectTenantCode: 'srv' },
    ],
  }, true)
  if (!rules.ok) throw new Error('fixture')

  it.each([
    [{ cwd: '/srv/a/sub', gitRemote: 'git@git.example.com:example-org/a.git' }, 'both'],
    [{ cwd: '/other', gitRemote: 'git@git.example.com:example-org/a.git' }, 'remote'],
    [{ cwd: '/home/example/work' }, 'home'],
    [{ cwd: '/home/example/work/x/y' }, 'home'],
    [{ cwd: '/home/example/workspace' }, undefined],
    [{ cwd: '/srv' }, 'srv'],
    [{ cwd: '/srv/..x' }, 'srv'],
    [{ cwd: '/srvx' }, undefined],
    [{ cwd: '/', gitRemote: 'git@git.example.com:example-org/b.git' }, undefined],
  ])('%j -> %s', (context, tenant) => {
    expect(findMatchingRule(rules.value, { ...context, homeDir: home })?.subjectTenantCode).toBe(tenant)
  })

  it('compares the normalized remote of the event', () => {
    const file = validateRuleFile({ version: 1, rules: [{ match: { gitRemote: 'https://git.example.com/o/r.git' }, visibility: 'internal' }] }, true)
    if (!file.ok) throw new Error('fixture')
    expect(ruleMatches(file.value.rules[0], { cwd: '/', gitRemote: 'https://u:EXAMPLEtoken@GIT.example.com/o/r.git#x' })).toBe(true)
    expect(ruleMatches(file.value.rules[0], { cwd: '/' })).toBe(false)
  })

  it('uses the real home directory by default and matches a rule without match', () => {
    const file = validateRuleFile({ version: 1, rules: [{ match: { path: '~/' }, visibility: 'internal' }] }, true)
    if (!file.ok) throw new Error('fixture')
    expect(ruleMatches(file.value.rules[0], { cwd: os.homedir() })).toBe(true)
    expect(ruleMatches({ visibility: 'internal' }, { cwd: '/anywhere' })).toBe(true)
  })

  it('toDestinationSpec drops match', () => {
    expect(toDestinationSpec({ visibility: 'internal', subjectTenantCode: 't', subjectProjectCode: 'P', match: { path: '/x' } } as never))
      .toEqual({ visibility: 'internal', subjectTenantCode: 't', subjectProjectCode: 'P' })
    expect(toDestinationSpec({ visibility: 'internal' })).toEqual({ visibility: 'internal' })
  })
})
