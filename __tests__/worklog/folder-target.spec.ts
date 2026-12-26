import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { resolveDestination } from '../../src/worklog/destination'
import { acquireWorklogSyncLock } from '../../src/worklog/sync-lock'
import { runWorklogTarget, type WorklogTargetOptions } from '../../src/worklog/target-command'
import { listTranscriptEvidence, recordTranscriptEvent } from '../../src/worklog/transcript-evidence'
import {
  deferredSyncDir, ensureWorklogDir, spoolIncomingDir, spoolPendingDir, spoolRejectedDir, syncLockPath, syncStatePath, userConfigPath, worklogDir, writeWorklogJson,
} from '../../src/worklog/worklog-files'

describe('worklog target --folder and --no-record', () => {
  let dir: string
  let lines: string[]
  const target = { tenant: 'example', project: 'NEW' }
  const spec = (project: string) => ({ visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: project })
  const run = (options: WorklogTargetOptions) => {
    lines = []
    return runWorklogTarget(options, { cwd: dir, configDir: dir, out: line => lines.push(line), confirm: async () => false })
  }
  const configure = (rules: object[], extra: object = {}) => writeWorklogJson(userConfigPath(dir), { version: 1, rules, ...extra })
  const settings = () => JSON.parse(fs.readFileSync(userConfigPath(dir), 'utf8'))
  const project = (cwd: string, gitRemote?: string) => {
    const decision = resolveDestination({ sessionId: 'none', cwd, gitRemote, configDir: dir, resumedElsewhere: false })
    return decision.status === 'resolved' ? decision.destination.subjectProjectCode : decision.status
  }

  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-folder-'))) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  it('adds a rule, keeps other settings and one previous version', async () => {
    configure([], { hookSource: { claude_code: 'x' }, showLink: true, custom: 1 })
    const before = fs.readFileSync(userConfigPath(dir), 'utf8')
    expect(await run({ folder: '/work/app/', ...target })).toBe(0)
    expect(lines).toEqual(['Folder /work/app: visibility=internal tenant=example project=NEW'])
    expect(settings()).toEqual({ version: 1, rules: [{ match: { path: '/work/app' }, ...spec('NEW') }], hookSource: { claude_code: 'x' }, showLink: true, custom: 1 })
    const backup = `${userConfigPath(dir)}.bak`
    expect(fs.readFileSync(backup, 'utf8')).toBe(before)
    expect(fs.statSync(backup).mode & 0o777).toBe(0o600)
    expect(await run({ folder: '/work/app', record: false })).toBe(0)
    expect(lines).toEqual(['Folder /work/app: not recorded'])
    expect(settings().rules).toEqual([{ match: { path: '/work/app' }, record: false }])
    expect(JSON.parse(fs.readFileSync(backup, 'utf8')).rules[0]).toMatchObject(spec('NEW'))
  })

  it('places the rule before broader rules and after narrower ones', async () => {
    configure([
      { match: { path: '/work/app/inner' }, ...spec('INNER') },
      { match: { path: '/other' }, ...spec('OTHER') },
      { match: { path: '/work' }, ...spec('WIDE') },
    ])
    await run({ folder: '/work/app', ...target })
    expect(settings().rules.map((entry: { match: { path: string } }) => entry.match.path)).toEqual(['/work/app/inner', '/other', '/work/app', '/work'])
    expect([project('/work/app/inner'), project('/work/app'), project('/work/x')]).toEqual(['INNER', 'NEW', 'WIDE'])
  })

  it('replaces the rule of the same folder in place, also when written with ~/', async () => {
    const inHome = path.join(os.homedir(), 'example-folder')
    configure([
      { match: { path: '~/example-folder' }, ...spec('OLD') },
      { match: { path: '~/example-folder/inner' }, ...spec('INNER') },
      { match: { path: inHome }, ...spec('DUPLICATE') },
    ])
    await run({ folder: inHome, ...target })
    expect(settings().rules).toEqual([{ match: { path: inHome }, ...spec('NEW') }, { match: { path: '~/example-folder/inner' }, ...spec('INNER') }])
    await run({ folder: '~/example-folder', record: false })
    expect(settings().rules[0]).toEqual({ match: { path: '~/example-folder' }, record: false })
  })

  it('moves a rule that a broader rule had hidden, and wins over remote rules without hiding narrower ones', async () => {
    const gitRemote = 'git@git.example.com:example/app.git'
    configure([{ match: { path: '/work' }, ...spec('WIDE') }, { match: { path: '/work/app' }, ...spec('HIDDEN') }])
    await run({ folder: '/work/app', ...target })
    expect(project('/work/app')).toBe('NEW')
    expect(settings().rules).toHaveLength(2)
    configure([{ match: { gitRemote }, ...spec('REMOTE') }, { match: { path: '/work/app/inner' }, ...spec('INNER') }])
    await run({ folder: '/work/app', ...target })
    expect([project('/work/app', gitRemote), project('/work/app/inner'), project('/x', gitRemote)]).toEqual(['NEW', 'INNER', 'REMOTE'])
  })

  it('does not mistake a folder outside the home directory for one inside', async () => {
    configure([])
    await run({ folder: '~/../elsewhere', ...target })
    await run({ folder: '~/', ...target })
    expect(settings().rules.map((entry: { match: { path: string } }) => entry.match.path)).toEqual([path.join(os.homedir(), '..', 'elsewhere'), '~/'])
  })

  it('refuses a project for a folder that a broader rule keeps out of the work log', async () => {
    const real = path.join(dir, 'real')
    const link = path.join(dir, 'link')
    fs.mkdirSync(path.join(real, 'app'), { recursive: true })
    fs.symlinkSync(real, link)
    for (const [broad, folder] of [['/work', '/work/app'], [link, path.join(real, 'app')], [real, link]]) {
      configure([{ match: { path: broad }, record: false }])
      const before = fs.readFileSync(userConfigPath(dir), 'utf8')
      expect(await run({ folder, session: 's1', ...target })).toBe(1)
      expect(lines).toEqual([expect.stringContaining(`${broad} is not recorded (record: false)`)])
      expect(fs.readFileSync(userConfigPath(dir), 'utf8')).toBe(before)
      expect(fs.existsSync(`${userConfigPath(dir)}.bak`)).toBe(false)
      expect(resolveDestination({ sessionId: 's1', cwd: '/x', configDir: dir, resumedElsewhere: false })).toMatchObject({ status: 'pending' })
    }
  })

  it('makes a folder recorded that unmatched: skip kept out, before a broader rule', async () => {
    configure([{ match: { path: '/work' }, ...spec('WIDE') }], { unmatched: 'skip' })
    expect([project('/work/app'), project('/other/app')]).toEqual(['WIDE', 'skipped'])
    await run({ folder: '/work/app', ...target })
    await run({ folder: '/other/app', ...target })
    expect([project('/work/app/sub'), project('/work/x'), project('/other/app'), project('/other')]).toEqual(['NEW', 'WIDE', 'NEW', 'skipped'])
    expect(settings().unmatched).toBe('skip')
  })

  it('changes a folder that is not recorded itself, and keeps inner ones out', async () => {
    // The folders exist: with a record: false rule, records of a folder that is gone are held.
    const [app, inner] = [path.join(dir, 'app'), path.join(dir, 'app', 'inner')]
    fs.mkdirSync(inner, { recursive: true })
    configure([{ match: { path: inner }, record: false }, { match: { path: app }, record: false }, { match: { path: dir }, ...spec('WIDE') }])
    expect(await run({ folder: app, ...target })).toBe(0)
    expect([project(app), project(inner), project(dir), project(path.join(dir, 'gone'))]).toEqual(['NEW', 'skipped', 'WIDE', 'pending'])
  })

  it('targets the current folder without a path, whatever its name is', async () => {
    const folder = path.join(dir, 'a $HOME `id` "b"')
    fs.mkdirSync(folder)
    configure([{ match: { path: dir }, ...spec('WIDE') }])
    lines = []
    const context = { cwd: folder, configDir: dir, out: (line: string) => lines.push(line), confirm: async () => false }
    expect(await runWorklogTarget({ currentFolder: true, session: 's1', record: false }, context)).toBe(0)
    expect(lines).toEqual([`Folder ${folder}: not recorded`, 'Session s1: not recorded'])
    expect(project(folder)).toBe('skipped')
    expect(await run({ currentFolder: true, folder: '/work', record: false })).toBe(1)
    expect(lines).toEqual(['Error: --current-folder cannot be combined with --folder'])
  })

  it('applies to the session as well', async () => {
    configure([])
    expect(await run({ folder: '/work/app', session: 's1', ...target })).toBe(0)
    expect(lines).toEqual(['Folder /work/app: visibility=internal tenant=example project=NEW', 'Session s1: visibility=internal tenant=example project=NEW'])
  })

  it.each<[WorklogTargetOptions, string]>([
    [{ folder: 'relative', tenant: 'example' }, 'absolute path'],
    [{ folder: '/work' }, '--folder needs'],
    [{ folder: '/work', clear: true }, '--clear'],
    [{ folder: '/work', record: false, tenant: 'x' }, '--no-record cannot be combined'],
    [{ folder: '/work', project: 'X' }, 'subjectProjectCode requires subjectTenantCode'],
    [{ session: 's1', record: false, clear: true }, '--clear cannot be combined'],
    [{ session: 's1', discardUnsent: true }, '--discard-unsent needs --session and --no-record'],
    [{ folder: '/work', record: false, discardUnsent: true }, '--discard-unsent needs --session and --no-record'],
    [{ record: false }, 'need --session or --folder'],
  ])('rejects %j without changing the settings', async (options, message) => {
    configure([])
    const before = fs.readFileSync(userConfigPath(dir), 'utf8')
    expect(await run(options)).toBe(1)
    expect(lines[0]).toContain(message)
    expect(fs.readFileSync(userConfigPath(dir), 'utf8')).toBe(before)
  })

  it('does not create or overwrite settings that are missing or invalid', async () => {
    expect(await run({ folder: '/work', ...target })).toBe(1)
    expect(lines[0]).toContain('worklog install')
    fs.writeFileSync(userConfigPath(dir), '{')
    expect(await run({ folder: '/work', ...target })).toBe(1)
    expect(fs.readFileSync(userConfigPath(dir), 'utf8')).toBe('{')
  })

  describe('--no-record for one session', () => {
    const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`
    const write = (directory: string, n: number, sessionId: string, extra: object = {}) =>
      writeWorklogJson(path.join(directory, `${id(n)}.json`), { eventId: id(n), sessionId, text: 'x', ...extra })
    const names = (directory: string) => fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => /^0000/.test(name)).sort() : []

    beforeEach(() => {
      write(spoolIncomingDir(dir), 1, 's1')
      write(spoolIncomingDir(dir), 2, 's1', { pendingReason: 'no_matching_rule' })
      write(spoolIncomingDir(dir), 3, 's2')
      write(spoolIncomingDir(dir), 4, 's1')
      write(spoolIncomingDir(dir), 5, 's1')
      write(spoolPendingDir(dir), 6, 's1')
      write(spoolRejectedDir(dir), 7, 's1')
      writeWorklogJson(syncStatePath(dir), { batchId: id(90), refs: [{ file: `${id(4)}.json`, hash: 'a'.repeat(64) }] })
      writeWorklogJson(path.join(deferredSyncDir(dir), `${id(91)}.json`), { batchId: id(91), refs: [{ file: `${id(5)}.json`, hash: 'a'.repeat(64) }] })
    })

    it('stops the transcript and keeps unsent records by default', async () => {
      recordTranscriptEvent('claude_code', 's1', { eventId: id(1), kind: 'prompt', occurredAt: 1 }, '/t/s1.jsonl', true, false, dir)
      expect(listTranscriptEvidence(dir)).toHaveLength(1)
      expect(await run({ session: 's1', record: false })).toBe(0)
      expect(lines).toEqual(['Session s1: not recorded', 'Unsent records of this session: 3 (add --discard-unsent to delete them)'])
      expect(names(spoolIncomingDir(dir))).toHaveLength(5)
      expect(listTranscriptEvidence(dir)).toEqual([])
      await run({ session: 's1' })
      expect(lines).toEqual(['Session s1: not recorded', 'Unsent records of this session: 3'])
    })

    it('discards only the unsent records of that session', async () => {
      expect(await run({ session: 's1', record: false, discardUnsent: true })).toBe(0)
      expect(lines).toEqual([
        'Session s1: not recorded', 'Discarded 3 unsent records of this session.',
        '2 records of this session are in a batch being sent and were not changed.',
        '1 record that the server did not accept remains on this device.',
      ])
      expect(names(spoolIncomingDir(dir))).toEqual([3, 4, 5].map(n => `${id(n)}.json`))
      expect(names(spoolPendingDir(dir))).toEqual([])
      expect(names(spoolRejectedDir(dir))).toEqual([`${id(7)}.json`])
      expect(fs.existsSync(syncStatePath(dir))).toBe(true)
    })

    it.each([
      ['the receipt is damaged', () => fs.writeFileSync(syncStatePath(dir), '{')],
      ['a deferred receipt has no usable refs', () => writeWorklogJson(path.join(deferredSyncDir(dir), `${id(91)}.json`), { refs: [{}] })],
      ['the hold list is damaged', () => fs.writeFileSync(path.join(deferredSyncDir(dir), 'damaged-event-refs.json'), '{')],
    ])('discards nothing when %s', async (_label, damage) => {
      damage()
      expect(await run({ session: 's1', record: false, discardUnsent: true })).toBe(1)
      expect(lines.join('\n')).toContain('cannot tell which records are being sent')
      expect(names(spoolIncomingDir(dir))).toHaveLength(5)
    })

    it('keeps records held by a damaged receipt', async () => {
      writeWorklogJson(path.join(deferredSyncDir(dir), 'damaged-event-refs.json'), [`${id(1)}.json`])
      await run({ session: 's1', record: false, discardUnsent: true })
      expect(names(spoolIncomingDir(dir))).toContain(`${id(1)}.json`)
      expect(names(spoolIncomingDir(dir))).not.toContain(`${id(2)}.json`)
    })

    it('keeps records held by a hold list that records the archive history', async () => {
      const emptyHistory = createHash('sha256').update(JSON.stringify([])).digest('hex')
      writeWorklogJson(path.join(deferredSyncDir(dir), 'damaged-event-refs.json'), { refs: [`${id(1)}.json`], archiveDigest: emptyHistory })
      expect(await run({ session: 's1', record: false, discardUnsent: true })).toBe(0)
      expect(names(spoolIncomingDir(dir))).toContain(`${id(1)}.json`)
      expect(names(spoolIncomingDir(dir))).not.toContain(`${id(2)}.json`)
    })

    it.each([
      ['the archive history cannot be read', () => fs.writeFileSync(path.join(deferredSyncDir(dir), 'archive-history'), '')],
      ['the hold list was written for another archive history', () => writeWorklogJson(
        path.join(deferredSyncDir(dir), 'damaged-event-refs.json'), { refs: [], archiveDigest: '0'.repeat(64) })],
    ])('discards nothing when %s', async (_label, damage) => {
      ensureWorklogDir(deferredSyncDir(dir))
      damage()
      expect(await run({ session: 's1', record: false, discardUnsent: true })).toBe(1)
      expect(lines.join('\n')).toContain('cannot tell which records are being sent because the list of archived damaged receipts')
      expect(names(spoolIncomingDir(dir))).toHaveLength(5)
    })

    it('does not run while a sync holds the queue, but still stops recording', async () => {
      ensureWorklogDir(worklogDir(dir))
      const release = acquireWorklogSyncLock(syncLockPath(dir))
      try {
        expect(await run({ session: 's1', record: false, discardUnsent: true })).toBe(1)
      } finally {
        release()
      }
      expect(lines).toEqual(['Session s1: not recorded', expect.stringContaining('already locked')])
      expect(names(spoolIncomingDir(dir))).toHaveLength(5)
    })
  })
})
