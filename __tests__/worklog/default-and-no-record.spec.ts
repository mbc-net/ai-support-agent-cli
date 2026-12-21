import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { decideDestination, resolveDestination, type DestinationSources } from '../../src/worklog/destination'
import { validateRuleFile, type DestinationRuleFile } from '../../src/worklog/destination-config'
import { lookupSessionTarget, readSessionTargets, setSessionTarget } from '../../src/worklog/session-targets'
import { sessionTargetsPath, userConfigPath, writeWorklogJson } from '../../src/worklog/worklog-files'

const fallback = { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'EXAMPLE' } as const
const ctx = { cwd: '/work/example-app', resumedElsewhere: false }
const user = (file: Partial<DestinationRuleFile>): DestinationSources => ({
  sessionTarget: { status: 'none' },
  userConfig: { status: 'ok', file: { version: 1, rules: [], ...file } },
  repositoryConfig: { status: 'missing' },
})
const repository = (trusted: boolean, tenant = 'repo_t') => ({
  status: 'ok' as const, path: '/r', sha256: 'h', trusted,
  file: { version: 1 as const, rules: [{ visibility: 'internal' as const, subjectTenantCode: tenant }] },
})

describe('default destination', () => {
  it('is used when no rule matches, also when unmatched is hold or internal', () => {
    for (const unmatched of [undefined, 'hold', 'internal'] as const) {
      expect(decideDestination(user({ default: fallback, unmatched }), ctx))
        .toEqual({ status: 'resolved', destination: fallback, source: 'default', resolvedResumedElsewhere: false })
    }
  })

  it('comes after the session target, the user rules and the repository rules', () => {
    const sources = user({ default: fallback, rules: [{ match: { path: '/work/example-app' }, visibility: 'internal', subjectTenantCode: 'user_t' }] })
    expect(decideDestination({ ...sources, sessionTarget: { status: 'ok', entry: { visibility: 'internal' } } }, ctx)).toMatchObject({ source: 'session' })
    expect(decideDestination({ ...sources, repositoryConfig: repository(true) }, ctx)).toMatchObject({ source: 'user' })
    expect(decideDestination({ ...user({ default: fallback }), repositoryConfig: repository(true) }, ctx)).toMatchObject({ source: 'repository' })
  })

  it('does not resolve resumed sessions or unusable repository settings', () => {
    expect(decideDestination(user({ default: fallback }), { ...ctx, resumedElsewhere: true })).toMatchObject({ pendingReason: 'resumed_elsewhere' })
    expect(decideDestination({ ...user({ default: fallback }), repositoryConfig: repository(false) }, ctx)).toMatchObject({ pendingReason: 'repository_untrusted' })
    expect(decideDestination({ ...user({ default: fallback }), repositoryConfig: { status: 'invalid', path: '/r', error: 'e' } }, ctx))
      .toMatchObject({ pendingReason: 'invalid_repository_config' })
  })

  it('holds unmatched records when neither default nor unmatched is set', () => {
    expect(decideDestination(user({}), ctx)).toMatchObject({ status: 'pending', pendingReason: 'no_matching_rule', source: 'unmatched' })
  })

  it('sends unclassified records only with unmatched: internal', () => {
    expect(decideDestination(user({ unmatched: 'internal' }), ctx)).toMatchObject({ status: 'resolved', destination: { visibility: 'internal' }, source: 'unmatched' })
  })

  it.each([
    [{ ...fallback, visibility: 'tenant' }, 'default: visibility must be internal'],
    [{ visibility: 'internal', subjectTenantCode: 'example' }, 'default: subjectTenantCode and subjectProjectCode are required'],
    [{ visibility: 'internal' }, 'default: subjectTenantCode and subjectProjectCode are required'],
    [{ ...fallback, match: { path: '/x' } }, 'default: unknown key "match"'],
    [{ record: false }, 'default: unknown key "record"'],
    [null, 'default: destination must be an object'],
  ])('rejects %j', (value, error) => {
    expect(validateRuleFile({ version: 1, rules: [], default: value }, true)).toEqual({ ok: false, error })
  })

  it('is read from the user settings only', () => {
    expect(validateRuleFile({ version: 1, default: fallback }, true)).toEqual({ ok: true, value: { version: 1, rules: [], default: fallback } })
    expect(validateRuleFile({ version: 1, default: { broken: true } }, false)).toEqual({ ok: true, value: { version: 1, rules: [] } })
  })
})

describe('unmatched: skip', () => {
  const inside = { match: { path: '/work' }, visibility: 'internal' as const }
  const skip = (rules: DestinationRuleFile['rules'] = [inside]) => user({ rules, unmatched: 'skip' })

  it('skips what no user rule matches, before repository rules and holds', () => {
    expect(decideDestination(skip(), ctx)).toMatchObject({ status: 'resolved', source: 'user' })
    for (const repositoryConfig of [repository(true), repository(false), { status: 'invalid', path: '/r', error: 'e' } as const]) {
      for (const resumedElsewhere of [true, false]) {
        expect(decideDestination({ ...skip(), repositoryConfig }, { cwd: '/elsewhere', resumedElsewhere })).toEqual({ status: 'skipped', source: 'unmatched' })
      }
    }
    expect(decideDestination({ ...skip(), sessionTarget: { status: 'invalid', error: 'e' } }, { ...ctx, cwd: '/elsewhere' })).toEqual({ status: 'skipped', source: 'unmatched' })
    expect(decideDestination(skip([{ match: { path: '/work' }, record: false }, inside]), ctx)).toEqual({ status: 'skipped', source: 'user' })
  })

  it('leaves matching records and explicit session targets as they are', () => {
    expect(decideDestination(skip(), { ...ctx, resumedElsewhere: true })).toMatchObject({ pendingReason: 'resumed_elsewhere' })
    expect(decideDestination({ ...skip([]), sessionTarget: { status: 'ok', entry: { visibility: 'internal' } } }, ctx)).toMatchObject({ source: 'session' })
  })

  describe('with gitRemote rules', () => {
    const gitRemote = 'https://git.example.com/example/app.git'
    const byRemote = { match: { gitRemote }, visibility: 'internal' as const, subjectTenantCode: 'remote_t' }
    const byBoth = { ...byRemote, match: { gitRemote, path: '/work/example-app' } }
    const unknown = { cwd: '/elsewhere', resumedElsewhere: false, gitRemoteUnknown: true }

    it('holds what could match when the remote could not be read', () => {
      expect(decideDestination(skip([byRemote]), unknown)).toMatchObject({ status: 'pending', pendingReason: 'no_matching_rule', detail: expect.stringContaining('Git remote') })
      expect(decideDestination(skip([byBoth]), { ...unknown, cwd: '/work/example-app' })).toMatchObject({ status: 'pending' })
      expect(decideDestination(skip([byRemote]), { ...unknown, resumedElsewhere: true })).toMatchObject({ status: 'pending' })
    })

    it('skips when it is certain that no rule matches', () => {
      expect(decideDestination(skip([byRemote]), { ...unknown, gitRemoteUnknown: false })).toEqual({ status: 'skipped', source: 'unmatched' })
      expect(decideDestination(skip([byBoth, inside]), unknown)).toEqual({ status: 'skipped', source: 'unmatched' })
      expect(decideDestination(skip([byRemote]), { ...unknown, gitRemoteUnknown: false, gitRemote: 'https://git.example.com/other.git' })).toEqual({ status: 'skipped', source: 'unmatched' })
    })

    const held = { status: 'pending', pendingReason: 'no_matching_rule', unverified: true, detail: expect.stringContaining('worklog target --session') }

    it.each([{ default: fallback }, { unmatched: 'internal' }, { unmatched: 'hold' }, { unmatched: 'skip' }, {}] as const)('holds what may match a rule before %j applies', (rest) => {
      const settings = (rules: DestinationRuleFile['rules']) => user({ rules, ...rest })
      expect(decideDestination(settings([byRemote]), unknown)).toMatchObject(held)
      expect(decideDestination(settings([byBoth]), { ...unknown, cwd: '/work/example-app' })).toMatchObject(held)
      // The first match counts, and an earlier rule may be one.
      expect(decideDestination(settings([byRemote, inside]), { ...unknown, cwd: '/work' })).toMatchObject(held)
      expect(decideDestination({ ...settings([byRemote]), repositoryConfig: repository(true) }, unknown)).toMatchObject(held)
    })

    it('uses a rule or a session target that applies whatever the remote is', () => {
      const settings = user({ rules: [inside, byRemote], default: fallback })
      expect(decideDestination(settings, { ...unknown, cwd: '/work' })).toMatchObject({ status: 'resolved', source: 'user' })
      expect(decideDestination({ ...settings, sessionTarget: { status: 'ok', entry: { visibility: 'internal' } } }, unknown)).toMatchObject({ source: 'session' })
    })

    it('uses the default when no rule needs the remote', () => {
      for (const rules of [[], [inside], [byBoth]]) {
        expect(decideDestination(user({ rules, default: fallback }), unknown)).toMatchObject({ status: 'resolved', source: 'default' })
      }
      expect(decideDestination(user({ rules: [byRemote], default: fallback }), { ...unknown, gitRemoteUnknown: false })).toMatchObject({ source: 'default' })
    })

    it('holds what a rule of the repository may match', () => {
      const sources = user({ default: fallback })
      const file = { version: 1 as const, rules: [byRemote] }
      expect(decideDestination({ ...sources, repositoryConfig: { ...repository(true), file } }, unknown)).toMatchObject(held)
      expect(decideDestination({ ...sources, repositoryConfig: { status: 'unknown' } }, { ...unknown, gitRemoteUnknown: false })).toMatchObject(held)
    })
  })

  it('cannot be combined with default', () => {
    expect(validateRuleFile({ version: 1, unmatched: 'skip', default: fallback }, true)).toEqual({ ok: false, error: 'unmatched: skip cannot be combined with default' })
    expect(validateRuleFile({ version: 1, unmatched: 'skip' }, true)).toEqual({ ok: true, value: { version: 1, rules: [], unmatched: 'skip' } })
  })
})

describe('record: false', () => {
  const rule = { match: { path: '/work' }, record: false } as const

  it('is accepted in user rules only and not together with a destination', () => {
    expect(validateRuleFile({ version: 1, rules: [rule] }, true)).toEqual({ ok: true, value: { version: 1, rules: [rule] } })
    expect(validateRuleFile({ version: 1, rules: [rule] }, false)).toEqual({ ok: false, error: 'rules[0]: unknown key "record"' })
    expect(validateRuleFile({ version: 1, rules: [{ ...rule, visibility: 'internal' }] }, true)).toMatchObject({ ok: false, error: expect.stringContaining('record cannot be combined') })
    expect(validateRuleFile({ version: 1, rules: [{ ...rule, record: true }] }, true)).toEqual({ ok: false, error: 'rules[0]: record must be false' })
    expect(validateRuleFile({ version: 1, rules: [{ record: false }] }, true)).toEqual({ ok: false, error: 'rules[0]: match is required' })
  })

  it('skips matching records before default, repository rules and the resumed-session hold', () => {
    const sources = { ...user({ rules: [rule], default: fallback }), repositoryConfig: repository(true) }
    expect(decideDestination(sources, ctx)).toEqual({ status: 'skipped', source: 'user' })
    expect(decideDestination(sources, { ...ctx, resumedElsewhere: true })).toEqual({ status: 'skipped', source: 'user' })
    expect(decideDestination(sources, { ...ctx, cwd: '/elsewhere' })).toMatchObject({ source: 'repository' })
  })

  it('wins over every other rule and hold in any order; only an explicit session target wins over it', () => {
    const inner = { match: { path: '/work/example-app' }, visibility: 'internal' as const }
    for (const rules of [[inner, rule], [rule, inner]]) {
      const sources = { ...user({ rules, unmatched: 'internal' }), repositoryConfig: repository(false) }
      expect(decideDestination(sources, ctx)).toEqual({ status: 'skipped', source: 'user' })
      expect(decideDestination(sources, { ...ctx, resumedElsewhere: true })).toEqual({ status: 'skipped', source: 'user' })
      expect(decideDestination({ ...sources, sessionTarget: { status: 'invalid', error: 'e' } }, ctx)).toEqual({ status: 'skipped', source: 'user' })
      expect(decideDestination({ ...sources, sessionTarget: { status: 'ok', entry: { visibility: 'internal' } } }, ctx))
        .toMatchObject({ status: 'resolved', source: 'session' })
    }
  })

  it('refuses gitRemote, which does not match when Git cannot be read', () => {
    const gitRemote = 'git@git.example.com:example/app.git'
    for (const match of [{ gitRemote }, { gitRemote, path: '/work' }]) {
      expect(validateRuleFile({ version: 1, rules: [{ match, record: false }] }, true))
        .toEqual({ ok: false, error: 'rules[0]: record: false can only be used with match.path, not with match.gitRemote' })
    }
  })

  it('holds, rather than skips, when the settings cannot be read', () => {
    expect(decideDestination({ ...user({}), sessionTarget: { status: 'invalid', error: 'e' } }, ctx)).toMatchObject({ pendingReason: 'invalid_session_target' })
    expect(decideDestination({ ...user({}), userConfig: { status: 'invalid', error: 'e' } }, ctx)).toMatchObject({ pendingReason: 'invalid_user_config' })
  })

  describe('on disk', () => {
    let dir: string
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-no-record-')) })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

    it('also matches the real path of a folder reached through a symbolic link', () => {
      const real = path.join(fs.realpathSync(dir), 'real')
      const link = path.join(dir, 'link')
      fs.mkdirSync(path.join(real, 'sub'), { recursive: true })
      fs.symlinkSync(real, link)
      const input = { sessionId: 's', configDir: dir, resumedElsewhere: false }
      writeWorklogJson(userConfigPath(dir), { version: 1, rules: [{ match: { path: link }, record: false }] })
      expect(resolveDestination({ ...input, cwd: path.join(real, 'sub') })).toMatchObject({ status: 'skipped' })
      writeWorklogJson(userConfigPath(dir), { version: 1, rules: [{ match: { path: real }, record: false }] })
      expect(resolveDestination({ ...input, cwd: path.join(link, 'sub') })).toMatchObject({ status: 'skipped' })
      expect(resolveDestination({ ...input, cwd: path.join(dir, 'gone') })).toMatchObject({ status: 'pending' })
    })

    describe('with other rules written with the real path', () => {
      let real: string
      let link: string
      const destination = { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'EXAMPLE' }
      const decide = (cwd: string) => resolveDestination({ sessionId: 's', configDir: dir, resumedElsewhere: false, cwd })

      beforeEach(() => {
        real = path.join(fs.realpathSync(dir), 'volume', 'work')
        link = path.join(dir, 'work')
        fs.mkdirSync(path.join(real, 'app'), { recursive: true })
        fs.symlinkSync(real, link)
      })
      afterEach(() => jest.restoreAllMocks())

      it('skips the folder however it is reached and written', () => {
        for (const [ruleFolder, noRecordFolder] of [[real, link], [link, real]]) {
          writeWorklogJson(userConfigPath(dir), { version: 1, default: destination, rules: [
            { match: { path: path.join(ruleFolder, 'app') }, ...destination }, { match: { path: noRecordFolder }, record: false },
          ] })
          for (const cwd of [real, link]) expect(decide(path.join(cwd, 'app'))).toEqual({ status: 'skipped', source: 'user' })
        }
      })

      it('uses the first rule of a registered folder that is reached by another name before unmatched: skip', () => {
        const wide = { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'WIDE' }
        for (const [ruleFolder, cwd] of [[real, link], [link, real]]) {
          writeWorklogJson(userConfigPath(dir), { version: 1, unmatched: 'skip', rules: [
            { match: { path: path.join(ruleFolder, 'app') }, ...destination }, { match: { path: ruleFolder }, ...wide },
          ] })
          expect(decide(path.join(cwd, 'app'))).toMatchObject({ status: 'resolved', destination, source: 'user' })
          expect(decide(cwd)).toMatchObject({ status: 'resolved', destination: wide })
          expect(decide(path.join(dir, 'elsewhere'))).toEqual({ status: 'skipped', source: 'unmatched' })
          expect(resolveDestination({ sessionId: 's', configDir: dir, resumedElsewhere: true, cwd })).toMatchObject({ pendingReason: 'resumed_elsewhere' })
        }
      })

      it('holds the record when a registered folder cannot be compared before unmatched: skip', () => {
        fs.symlinkSync(path.join(dir, 'b'), path.join(dir, 'a'))
        fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'))
        writeWorklogJson(userConfigPath(dir), { version: 1, unmatched: 'skip', rules: [
          { match: { path: path.join(dir, 'a') }, ...destination }, { match: { path: real }, ...destination },
        ] })
        // The first rule might be the right one, so a later match does not decide.
        for (const cwd of [link, path.join(dir, 'elsewhere')]) {
          expect(decide(cwd)).toMatchObject({ status: 'pending', pendingReason: 'invalid_user_config', detail: expect.stringContaining(path.join(dir, 'a')) })
        }
        expect(decide(real)).toMatchObject({ status: 'resolved' })
      })

      it('still follows a link whose target is not available any more', () => {
        writeWorklogJson(userConfigPath(dir), { version: 1, default: destination, rules: [{ match: { path: link }, record: false }] })
        fs.rmSync(real, { recursive: true })
        expect(decide(path.join(real, 'app'))).toEqual({ status: 'skipped', source: 'user' })
        fs.mkdirSync(path.join(dir, 'elsewhere'))
        expect(decide(path.join(dir, 'elsewhere'))).toMatchObject({ status: 'resolved' })
        // A folder that is gone may have been a link to the one that is not recorded.
        expect(decide(path.join(dir, 'gone'))).toMatchObject({ status: 'pending', unverified: true })
      })

      it('holds the record when the folder cannot be compared', () => {
        writeWorklogJson(userConfigPath(dir), { version: 1, default: destination, rules: [
          { match: { path: '/' }, ...destination }, { match: { path: '/denied/folder' }, record: false }, { match: { path: link }, record: false },
        ] })
        const native = fs.realpathSync.native
        jest.spyOn(fs.realpathSync, 'native').mockImplementation(((value: string) => {
          if (value.startsWith('/denied')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
          return native(value)
        }) as typeof native)
        expect(decide(os.tmpdir())).toMatchObject({ status: 'pending', pendingReason: 'invalid_user_config', detail: expect.stringContaining('/denied/folder') })
        // Another rule that certainly matches still decides.
        expect(decide(path.join(link, 'app'))).toEqual({ status: 'skipped', source: 'user' })
        expect(decide('/denied/other')).toMatchObject({ status: 'pending' })
        expect(decide('/denied/folder/app')).toEqual({ status: 'skipped', source: 'user' })
      })

      it('holds the record when links form a loop', () => {
        fs.symlinkSync(path.join(dir, 'b'), path.join(dir, 'a'))
        fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'))
        writeWorklogJson(userConfigPath(dir), { version: 1, default: destination, rules: [{ match: { path: path.join(dir, 'a') }, record: false }] })
        expect(decide(real)).toMatchObject({ status: 'pending', pendingReason: 'invalid_user_config' })
      })
    })

    it('can be set for one session', () => {
      expect(setSessionTarget('s1', { record: false }, { configDir: dir })).toMatchObject({ record: false })
      expect(lookupSessionTarget(readSessionTargets(dir), 's1')).toMatchObject({ status: 'ok', entry: { record: false } })
      expect(resolveDestination({ sessionId: 's1', cwd: dir, configDir: dir, resumedElsewhere: true })).toEqual({ status: 'skipped', source: 'session' })
      writeWorklogJson(sessionTargetsPath(dir), { version: 1, sessions: { s1: { record: false, visibility: 'internal' }, s2: { record: true } } })
      for (const id of ['s1', 's2']) expect(lookupSessionTarget(readSessionTargets(dir), id)).toMatchObject({ status: 'invalid' })
    })
  })
})
