import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { lookupSessionTarget, readSessionTargets } from '../../src/worklog/session-targets'
import { formatDecision, formatDestination, runWorklogTarget, WorklogTargetContext } from '../../src/worklog/target-command'
import { isTrusted, readTrust, sha256Hex } from '../../src/worklog/trust'
import { repoConfigPath, sessionTargetsPath, trustPath, userConfigPath } from '../../src/worklog/worklog-files'

describe('runWorklogTarget', () => {
  let tmp: string
  let configDir: string
  let repoRoot: string
  let lines: string[]
  let confirm: jest.Mock<Promise<boolean>, [string]>
  const now = new Date('2026-06-01T00:00:00.000Z')

  const context = (extra: Partial<WorklogTargetContext> = {}): WorklogTargetContext => ({
    cwd: repoRoot,
    repoRoot,
    gitRemote: 'git@git.example.com:example-org/example-app.git',
    configDir,
    now,
    out: (line) => lines.push(line),
    confirm,
    ...extra,
  })
  const writeFile = (file: string, content: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
  const repoContent = JSON.stringify({
    version: 1,
    rules: [
      { visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: 'EXAMPLE_01' },
      { match: { gitRemote: 'git@git.example.com:example-org/other.git', path: '/srv/example' }, visibility: 'internal' },
    ],
  })

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-target-')))
    configDir = path.join(tmp, 'config')
    repoRoot = path.join(tmp, 'repo')
    fs.mkdirSync(repoRoot, { recursive: true })
    lines = []
    confirm = jest.fn<Promise<boolean>, [string]>().mockResolvedValue(true)
  })
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('explains that no rule matches when unmatched is hold', async () => {
    writeFile(userConfigPath(configDir), JSON.stringify({ version: 1, rules: [], unmatched: 'hold' }))
    expect(await runWorklogTarget({}, context())).toBe(0)
    expect(lines).toEqual(['Destination for this directory: pending: no_matching_rule - add a rule for this directory or a default to worklog.json'])
  })

  describe('--session', () => {
    it('writes the session target (default visibility internal)', async () => {
      expect(await runWorklogTarget({ session: 's1', tenant: 'example_corp', project: 'EXAMPLE_01' }, context())).toBe(0)
      expect(lines).toEqual(['Session s1: visibility=internal tenant=example_corp project=EXAMPLE_01'])
      expect(lookupSessionTarget(readSessionTargets(configDir), 's1')).toEqual({
        status: 'ok',
        entry: { visibility: 'internal', subjectTenantCode: 'example_corp', subjectProjectCode: 'EXAMPLE_01', updatedAt: now.toISOString() },
      })
      expect(fs.statSync(sessionTargetsPath(configDir)).mode & 0o777).toBe(0o600)
    })

    it('can set an unclassified target with --visibility internal', async () => {
      expect(await runWorklogTarget({ session: 's1', visibility: 'internal' }, context())).toBe(0)
      expect(lines).toEqual(['Session s1: visibility=internal tenant=- project=-'])
    })

    it('shows the current entry', async () => {
      await runWorklogTarget({ session: 's1', tenant: 'example_corp' }, context())
      lines = []
      await runWorklogTarget({ session: 's1' }, context())
      await runWorklogTarget({ session: 's2' }, context())
      expect(lines).toEqual(['Session s1: visibility=internal tenant=example_corp project=-', 'Session s2 has no target.'])
    })

    it('shows a broken entry', async () => {
      writeFile(sessionTargetsPath(configDir), JSON.stringify({ version: 1, sessions: { s1: { visibility: 'x' } } }))
      await runWorklogTarget({ session: 's1' }, context())
      expect(lines[0]).toContain('Session s1: session-targets.json: visibility must be one of')
    })

    it('clears the entry', async () => {
      await runWorklogTarget({ session: 's1', tenant: 'example_corp' }, context())
      lines = []
      expect(await runWorklogTarget({ session: 's1', clear: true }, context())).toBe(0)
      expect(await runWorklogTarget({ session: 's1', clear: true }, context())).toBe(0)
      expect(lines).toEqual(['Removed the target of session s1.', 'Session s1 has no target.'])
    })

    it.each([
      [{ session: 'bad id' }, 'Error: Invalid session ID'],
      [{ session: 's1', clear: true, tenant: 'x' }, 'Error: --clear cannot be combined'],
      [{ session: 's1', visibility: 'public' }, 'Error: --visibility must be one of internal, tenant'],
      [{ session: 's1', visibility: 'tenant' }, 'Error: Invalid destination: tenant visibility requires subjectTenantCode'],
      [{ session: 's1', project: 'EXAMPLE_01' }, 'Error: Invalid destination: subjectProjectCode requires subjectTenantCode'],
      [{ session: 's1', tenant: 'a\u001b[2J' }, 'Error: Invalid destination: subjectTenantCode must match'],
    ])('rejects %j', async (options, message) => {
      expect(await runWorklogTarget(options, context())).toBe(1)
      expect(lines[0]).toContain(message)
      expect(lines[0]).not.toContain('\u001b')
    })

    it('reports a non-Error failure', async () => {
      writeFile(sessionTargetsPath(configDir), '{"version":1}')
      const spy = jest.spyOn(JSON, 'stringify').mockImplementationOnce(() => {
        throw 'boom' // eslint-disable-line no-throw-literal
      })
      expect(await runWorklogTarget({ session: 's1', tenant: 'example_corp' }, context())).toBe(1)
      spy.mockRestore()
      expect(lines).toEqual(['Error: boom'])
    })
  })

  describe('repository settings', () => {
    it('shows the destination when there is no repository config', async () => {
      expect(await runWorklogTarget({}, context({ repoRoot: undefined }))).toBe(0)
      expect(lines).toEqual(['Destination for this directory: pending: no_matching_rule - add a rule for this directory or a default to worklog.json'])
      expect(confirm).not.toHaveBeenCalled()
    })

    it('shows unreadable settings', async () => {
      writeFile(userConfigPath(configDir), '{')
      writeFile(repoConfigPath(repoRoot), '{')
      expect(await runWorklogTarget({}, context())).toBe(0)
      expect(lines).toEqual([
        'User settings: worklog.json: not valid JSON',
        `Repository settings: ${repoConfigPath(repoRoot)}: not valid JSON`,
        'Destination for this directory: pending: invalid_user_config - worklog.json: not valid JSON',
      ])
    })

    it('asks to confirm an unconfirmed repository config and records its hash', async () => {
      writeFile(repoConfigPath(repoRoot), repoContent)
      expect(await runWorklogTarget({}, context())).toBe(0)
      expect(confirm).toHaveBeenCalledWith('Use these repository settings for the AI work log?')
      const file = repoConfigPath(repoRoot)
      expect(lines).toEqual([
        `Destination for this directory: pending: repository_untrusted - confirm ${file} with worklog target`,
        `Repository settings ${file} are not confirmed yet. Rules:`,
        '  whole repository -> visibility=internal tenant=example_corp project=EXAMPLE_01',
        '  gitRemote=git@git.example.com:example-org/other.git path=/srv/example -> visibility=internal tenant=- project=-',
        `  sha256: ${sha256Hex(repoContent)}`,
        `Confirmed ${file}.`,
      ])
      expect(isTrusted(readTrust(configDir), file, sha256Hex(repoContent))).toBe(true)
      expect(fs.statSync(trustPath(configDir)).mode & 0o777).toBe(0o600)

      lines = []
      expect(await runWorklogTarget({}, context())).toBe(0)
      expect(lines).toEqual([
        'Destination for this directory: visibility=internal tenant=example_corp project=EXAMPLE_01 (rule: repository)',
        `Repository settings ${file} are confirmed.`,
      ])
    })

    it('shows an empty rule list and skips the question with --yes', async () => {
      writeFile(repoConfigPath(repoRoot), JSON.stringify({ version: 1 }))
      expect(await runWorklogTarget({ yes: true }, context())).toBe(0)
      expect(confirm).not.toHaveBeenCalled()
      expect(lines).toContain('  (no rules)')
      expect(lines[lines.length - 1]).toBe(`Confirmed ${repoConfigPath(repoRoot)}.`)
    })

    it('does not record trust when the user declines', async () => {
      writeFile(repoConfigPath(repoRoot), repoContent)
      confirm.mockResolvedValue(false)
      expect(await runWorklogTarget({}, context())).toBe(0)
      expect(lines[lines.length - 1]).toBe('Not confirmed. Records that match these rules stay pending.')
      expect(fs.existsSync(trustPath(configDir))).toBe(false)
    })

    it('does not record trust when the file changed while confirming', async () => {
      writeFile(repoConfigPath(repoRoot), repoContent)
      confirm.mockImplementation(async () => {
        fs.writeFileSync(repoConfigPath(repoRoot), JSON.stringify({ version: 1, rules: [{ visibility: 'internal', subjectTenantCode: 'changed' }] }))
        return true
      })
      expect(await runWorklogTarget({}, context())).toBe(1)
      expect(lines[lines.length - 1]).toBe('Error: The repository settings changed while confirming. Run worklog target again.')
      expect(fs.existsSync(trustPath(configDir))).toBe(false)
    })

    it('does not record trust when the file was removed while confirming', async () => {
      writeFile(repoConfigPath(repoRoot), repoContent)
      confirm.mockImplementation(async () => {
        fs.rmSync(repoConfigPath(repoRoot))
        return true
      })
      expect(await runWorklogTarget({}, context())).toBe(1)
      expect(fs.existsSync(trustPath(configDir))).toBe(false)
    })

    it('rejects destination options without --session', async () => {
      for (const options of [{ tenant: 'x' }, { project: 'X' }, { visibility: 'internal' }, { clear: true }]) {
        expect(await runWorklogTarget(options, context())).toBe(1)
      }
      expect(lines).toEqual([
        'Error: --tenant, --project, --visibility and --no-record need --session or --folder',
        'Error: Invalid destination: subjectProjectCode requires subjectTenantCode',
        'Error: --tenant, --project, --visibility and --no-record need --session or --folder',
        'Error: --clear needs --session',
      ])
    })
  })

  it('formatDestination / formatDecision', () => {
    expect(formatDecision({ status: 'skipped', source: 'user' })).toBe('not recorded (rule: user)')
    expect(formatDestination({ visibility: 'internal' })).toBe('visibility=internal tenant=- project=-')
    expect(formatDecision({ status: 'pending', pendingReason: 'resumed_elsewhere' })).toBe('pending: resumed_elsewhere')
    expect(formatDecision({ status: 'pending', pendingReason: 'invalid_user_config', detail: 'a\u0007b' })).toBe('pending: invalid_user_config - a?b')
  })

  it('uses the CLI config directory by default (read only)', async () => {
    expect(await runWorklogTarget({ session: 'worklog-spec-no-such-session' }, { ...context(), configDir: undefined })).toBe(0)
  })
})
