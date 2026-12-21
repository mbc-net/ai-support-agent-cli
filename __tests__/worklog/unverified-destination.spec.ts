import { execFileSync } from 'node:child_process'
import fs = require('node:fs')
import * as os from 'node:os'
import * as path from 'node:path'

import { initI18n } from '../../src/i18n'
import { saveWorklogLink } from '../../src/worklog/conversation-link'
import { runWorklogHook } from '../../src/worklog/hook-command'
import { worklogHookNotice } from '../../src/worklog/hook-notice'
import { decidePendingRecord, discardUnrecordedPending, refreshUnreadRepositories } from '../../src/worklog/pending-records'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { recordTrust, sha256Hex } from '../../src/worklog/trust'
import { deferredSyncDir, repoConfigPath, sessionsDir, spoolIncomingDir, syncStatePath, userConfigPath, writeWorklogJson } from '../../src/worklog/worklog-files'

const sessionId = '11111111-2222-4333-8444-555555555555'
const gitRemote = 'https://git.example.com/example/app.git'
const to = (project: string) => ({ visibility: 'internal' as const, subjectTenantCode: 'example', subjectProjectCode: project })
const byRemote = { match: { gitRemote }, ...to('APP') }

describe('a conversation whose rule cannot be checked', () => {
  let root: string
  let configDir: string
  let folder: string
  const previousEnv = process.env

  beforeEach(async () => {
    // The Git settings of the machine must not matter.
    process.env = { ...previousEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-unverified-')))
    configDir = path.join(root, 'config')
    folder = path.join(root, 'app')
    createRepository()
    initI18n('en')
  })
  afterEach(() => {
    jest.restoreAllMocks()
    process.env = previousEnv
    fs.rmSync(root, { recursive: true, force: true })
  })

  function createRepository() {
    execFileSync('git', ['init', '-q', folder])
    execFileSync('git', ['-C', folder, 'remote', 'add', 'origin', gitRemote])
  }
  const configure = (extra: object) => writeWorklogJson(userConfigPath(configDir), {
    version: 1, rules: [], default: to('DEFAULT'), hookSource: { claude_code: 'example' }, ...extra,
  })
  const remove = () => fs.rmSync(folder, { recursive: true })
  function breakGit(script = 'exit 128') {
    fs.writeFileSync(path.join(root, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    process.env.PATH = `${root}${path.delimiter}${previousEnv.PATH}`
  }
  const repairGit = () => { process.env.PATH = previousEnv.PATH }
  const repositorySettings = (trusted: boolean, target = folder) => {
    const file = repoConfigPath(target)
    writeWorklogJson(file, { version: 1, rules: [to('REPO')] })
    if (trusted) recordTrust(file, sha256Hex(fs.readFileSync(file)), { configDir })
  }
  const files = () => fs.readdirSync(spoolIncomingDir(configDir)).filter(name => !name.startsWith('transcript-gap')).sort()
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(spoolIncomingDir(configDir), name), 'utf8'))
  const hook = (event: string, extra: object = {}) => runWorklogHook('example', {
    session_id: sessionId, cwd: folder, hook_event_name: event, transcript_path: path.join(root, `${sessionId}.jsonl`), ...extra,
  }, configDir)
  async function begin() {
    await hook('SessionStart', { source: 'startup' })
    await hook('UserPromptSubmit', { prompt: 'go' })
  }
  /** The record of a reply, after `change` happened since the prompt. */
  async function reply(change: () => void, cwd = folder) {
    await begin()
    const before = files()
    change()
    const outcome = await hook('Stop', { last_assistant_message: 'done', cwd })
    const [name] = files().filter(file => !before.includes(file))
    return { outcome, name, event: read(name) }
  }
  const held = { pendingReason: 'no_matching_rule', routingContext: { unverified: true } }
  const decide = (name: string) => decidePendingRecord(configDir, read(name))

  describe('when it is recorded', () => {
    it.each<[string, () => void]>([
      ['the folder is gone', remove], ['git fails', breakGit], ['git takes too long', () => breakGit('exec sleep 5')],
    ])('is held when %s and a gitRemote rule may match', async (_label, change) => {
      configure({ rules: [byRemote] })
      const { event } = await reply(change)
      expect(event).toMatchObject(held)
      expect(event).not.toHaveProperty('destination')
      expect(read(files()[0]).destination).toEqual(to('APP'))
    })

    it.each<[string, () => void]>([['the folder is gone', remove], ['git fails', breakGit]])('goes to the default when %s and nothing else can apply', async (_label, change) => {
      configure({ rules: [{ match: { path: '/elsewhere' }, ...to('APP') }] })
      expect((await reply(change)).event).toMatchObject({ destination: to('DEFAULT') })
    })

    it('follows a rule for the folder and a target of the session', async () => {
      configure({ rules: [{ match: { path: folder }, ...to('FOLDER') }, byRemote] })
      expect((await reply(remove)).event).toMatchObject({ destination: to('FOLDER') })
      configure({ rules: [byRemote] })
      setSessionTarget(sessionId, to('SESSION'), { configDir })
      await hook('Stop', { last_assistant_message: 'done' })
      expect(files().map(name => read(name).destination)).toContainEqual(to('SESSION'))
    })

    it.each([['failed', 'exit 128'], ['did not report the root', `case "$*" in *rev-parse*) exit 128;; esac; echo ${gitRemote}`]])('is held when git %s and the repository has settings', async (_label, script) => {
      configure({})
      repositorySettings(false)
      expect((await reply(() => breakGit(script))).event).toMatchObject(held)
    })

    it('is held when the folder is gone and the user has confirmed settings of a repository', async () => {
      configure({})
      repositorySettings(true)
      const { event } = await reply(remove)
      expect(read(files()[0]).destination).toEqual(to('REPO'))
      expect(event).toMatchObject(held)
    })

    it.each([['unconfirmed', () => repositorySettings(false)], ['invalid', () => writeWorklogJson(repoConfigPath(folder), { version: 2 })]])('is held when the folder is gone after a prompt that found %s settings', async (_label, prepare) => {
      configure({})
      prepare()
      const { event } = await reply(remove)
      expect(event).toMatchObject(held)
      const names = fs.readdirSync(sessionsDir(configDir))
      for (const file of names) expect(file + fs.readFileSync(path.join(sessionsDir(configDir), file), 'utf8')).not.toContain(folder)
    })

    it('is held when the folder is gone after a session start that found settings', async () => {
      configure({})
      repositorySettings(false)
      await hook('SessionStart', { source: 'startup' })
      remove()
      await hook('UserPromptSubmit', { prompt: 'go' })
      expect(read(files()[0])).toMatchObject(held)
    })

    it('is held when a folder below a repository with settings is gone', async () => {
      configure({})
      repositorySettings(false)
      const below = path.join(folder, 'below')
      expect((await reply(() => undefined, below)).event).toMatchObject(held)
    })

    describe('with a folder that is not recorded', () => {
      let link: string
      const noRecord = { match: { path: '' }, record: false }
      beforeEach(() => {
        link = path.join(root, 'link')
        fs.symlinkSync(folder, link)
        noRecord.match.path = folder
      })
      /** The records of a prompt in another folder and of a reply in the link, which is gone by then. */
      const replyInGoneLink = async () => {
        await hook('SessionStart', { source: 'startup', cwd: root })
        await hook('UserPromptSubmit', { prompt: 'go', cwd: root })
        fs.rmSync(link)
        await hook('Stop', { last_assistant_message: 'done', cwd: link })
        const name = files().find(file => read(file).kind === 'final')
        return { name: name!, event: name && read(name) }
      }

      it.each<[string, () => object]>([
        ['the default', () => ({ rules: [noRecord] })],
        ['unmatched: internal', () => ({ rules: [noRecord], default: undefined, unmatched: 'internal' })],
        ['another rule', () => ({ rules: [{ match: { path: link }, ...to('LINK') }, noRecord] })],
        ['a registered folder with unmatched: skip', () => ({ rules: [noRecord, { match: { path: link }, ...to('LINK') }], default: undefined, unmatched: 'skip' })],
      ])('is held before %s applies when the folder is gone and may have been a link to it', async (_label, settings) => {
        configure(settings())
        const { name, event } = await replyInGoneLink()
        expect(event).toMatchObject(held)
        expect(event).not.toHaveProperty('destination')
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
        // A new folder with the same name does not show what the old one was.
        fs.mkdirSync(link)
        await refreshUnreadRepositories(configDir)
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
        setSessionTarget(sessionId, to('CHOSEN'), { configDir })
        expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('CHOSEN') })
      })

      it('is not recorded when the path as written is enough, or when nothing is registered for it', async () => {
        configure({ rules: [{ match: { path: link }, record: false }] })
        expect((await replyInGoneLink()).event).toBeUndefined()
        configure({ rules: [noRecord], default: undefined, unmatched: 'skip' })
        await hook('Stop', { last_assistant_message: 'done', cwd: link })
        expect(files().filter(file => read(file).kind === 'final')).toEqual([])
      })

      it('follows a target of the session, and changes nothing while the folder exists or without such a rule', async () => {
        configure({ rules: [noRecord] })
        setSessionTarget(sessionId, to('SESSION'), { configDir })
        expect((await replyInGoneLink()).event).toMatchObject({ destination: to('SESSION') })
        const final = async (session_id: string, cwd: string) => {
          await hook('SessionStart', { source: 'startup', session_id, cwd: root, transcript_path: path.join(root, `${session_id}.jsonl`) })
          await hook('UserPromptSubmit', { prompt: 'go', session_id, cwd: root, transcript_path: path.join(root, `${session_id}.jsonl`) })
          await hook('Stop', { last_assistant_message: 'done', session_id, cwd })
          return files().map(read).find(event => event.sessionId === session_id && event.kind === 'final')
        }
        expect(await final('exists', root)).toMatchObject({ destination: to('DEFAULT') })
        configure({ rules: [{ match: { path: '/elsewhere' }, ...to('APP') }] })
        expect(await final('no-rule', link)).toMatchObject({ destination: to('DEFAULT') })
      })
    })
  })

  describe('when it is decided again', () => {
    it('stays held while the folder is gone, until the user chooses a destination', async () => {
      configure({ rules: [byRemote] })
      const { name } = await reply(remove)
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      // Another folder with the same name is not proof of what the old one was.
      fs.mkdirSync(folder)
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      setSessionTarget(sessionId, to('CHOSEN'), { configDir })
      expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('CHOSEN') })
    })

    it('gets the right destination once git can read the repository, also when the folder is gone after that', async () => {
      configure({ rules: [byRemote] })
      const { name } = await reply(breakGit)
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'pending' })
      repairGit()
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('APP') })
      remove()
      expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('APP') })
    })

    it('goes to the default once it is known that no rule matches', async () => {
      configure({ rules: [{ ...byRemote, match: { gitRemote: 'https://git.example.com/example/other.git' } }] })
      const { name } = await reply(breakGit)
      repairGit()
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'resolved', source: 'default' })
    })

    it('uses the settings of the repository once they can be found, and never skips them', async () => {
      configure({})
      repositorySettings(false)
      const { name } = await reply(breakGit)
      repairGit()
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'pending', pendingReason: 'repository_untrusted' })
      const settings = fs.readFileSync(repoConfigPath(folder))
      remove()
      expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      createRepository()
      fs.mkdirSync(path.dirname(repoConfigPath(folder)), { recursive: true })
      fs.writeFileSync(repoConfigPath(folder), settings)
      recordTrust(repoConfigPath(folder), sha256Hex(settings), { configDir })
      // Even the same repository made again is not proof.
      expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
    })

    it('uses the settings that were found once the user confirms them', async () => {
      configure({})
      repositorySettings(false)
      const { name } = await reply(() => undefined)
      repositorySettings(true)
      expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('REPO') })
    })

    describe('and another repository is at the same path', () => {
      const replace = (target = folder) => {
        fs.rmSync(target, { recursive: true, force: true })
        execFileSync('git', ['init', '-q', target])
        execFileSync('git', ['-C', target, 'remote', 'add', 'origin', 'https://git.example.com/example/new.git'])
      }
      const expectHeld = async (name: string) => {
        for (let sync = 0; sync < 2; sync++) {
          await refreshUnreadRepositories(configDir)
          expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
        }
        setSessionTarget(sessionId, to('CHOSEN'), { configDir })
        expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('CHOSEN') })
      }

      it('stays held when the folder was gone', async () => {
        configure({ rules: [byRemote] })
        const { name } = await reply(remove)
        replace()
        await expectHeld(name)
      })

      it('stays held when the folder was a link to one that is not recorded', async () => {
        const link = path.join(root, 'link')
        fs.symlinkSync(folder, link)
        configure({ rules: [{ match: { path: folder }, record: false }] })
        await hook('SessionStart', { source: 'startup', cwd: root })
        await hook('UserPromptSubmit', { prompt: 'go', cwd: root })
        fs.rmSync(link)
        await hook('Stop', { last_assistant_message: 'done', cwd: link })
        replace(link)
        await expectHeld(files().find(file => read(file).kind === 'final')!)
      })

      it('stays held when a plain folder is now inside it', async () => {
        const inner = path.join(root, 'outer', 'app')
        execFileSync('git', ['init', '-q', inner])
        configure({ rules: [byRemote] })
        const { name } = await reply(() => fs.rmSync(path.join(root, 'outer'), { recursive: true }), inner)
        replace(path.join(root, 'outer'))
        fs.mkdirSync(inner)
        await expectHeld(name)
      })

      it('stays held when git had failed', async () => {
        configure({ rules: [byRemote] })
        const { name } = await reply(breakGit)
        repairGit()
        replace()
        await expectHeld(name)
      })

      it.each([['without settings', false], ['with confirmed settings', true]])('stays held for unconfirmed settings when the new one is %s', async (_label, settings) => {
        configure({})
        repositorySettings(false)
        const { name } = await reply(() => undefined)
        replace()
        if (settings) repositorySettings(true)
        await expectHeld(name)
      })

      it('stays held when the rules were added later', async () => {
        configure({ default: undefined })
        const { name, event } = await reply(remove)
        expect(event.routingContext).not.toHaveProperty('unverified')
        configure({ rules: [byRemote] })
        replace()
        await expectHeld(name)
      })

      it('still goes to the default when neither a remote nor settings matter', async () => {
        configure({ default: undefined })
        const { name } = await reply(remove)
        configure({ rules: [{ match: { path: '/elsewhere' }, ...to('APP') }] })
        replace()
        await refreshUnreadRepositories(configDir)
        expect(decide(name)).toMatchObject({ status: 'resolved', source: 'default' })
      })

      it('does not use a repository that appears while git reads it', async () => {
        configure({ rules: [byRemote] })
        const { name } = await reply(breakGit)
        fs.renameSync(folder, `${folder}-new`)
        createRepository()
        fs.renameSync(folder, `${folder}-other`)
        fs.renameSync(`${folder}-new`, folder)
        breakGit(`mv ${folder} ${folder}-old 2>/dev/null; mv ${folder}-other ${folder} 2>/dev/null; echo ${folder}`)
        await refreshUnreadRepositories(configDir)
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      })
    })

    describe('on a volume that does not store when a folder was made', () => {
      beforeEach(() => {
        const { statSync } = fs
        // Another volume at the same mount point can have the same inode number.
        jest.spyOn(fs, 'statSync').mockImplementation(((file: string, options?: fs.StatSyncOptions) => {
          const stat = statSync(file, options)
          return options?.bigint && stat ? Object.assign(stat, { ino: 1n, birthtimeNs: 0n }) : stat
        }) as typeof statSync)
      })

      it('records as usual while git can read the folder', async () => {
        configure({ rules: [byRemote, { match: { path: '/elsewhere' }, record: false }] })
        expect((await reply(() => undefined)).event).toMatchObject({ destination: to('APP') })
        configure({ rules: [{ match: { path: '/elsewhere' }, record: false }] })
        await hook('Stop', { last_assistant_message: 'done' })
        expect(files().map(name => read(name).destination)).toContainEqual(to('DEFAULT'))
      })

      it('does not take the folder for the same one later', async () => {
        configure({ rules: [byRemote] })
        const { name, event } = await reply(breakGit)
        expect(event.routingContext).not.toHaveProperty('folderMissing')
        repairGit()
        await refreshUnreadRepositories(configDir)
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      })

      it('does not use settings that are confirmed later', async () => {
        configure({})
        repositorySettings(false)
        const { name } = await reply(() => undefined)
        repositorySettings(true)
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      })
    })

    describe('and the folder was a link that leads elsewhere now', () => {
      const [registered, other] = ['registered', 'other'].map(name => () => path.join(root, name))
      let link: string
      beforeEach(() => {
        link = path.join(root, 'link')
        fs.mkdirSync(registered())
        fs.mkdirSync(other())
        fs.symlinkSync(registered(), link)
      })
      const lead = (target: string) => {
        fs.rmSync(link)
        fs.symlinkSync(target, link)
      }
      /** Held because the settings are damaged, which `sync` may delete when the corrected ones do not record it. */
      const holdInLink = async () => {
        configure({ unmatched: 'broken' })
        return (await reply(() => undefined, link)).name
      }
      const skip = (rules: object[]) => configure({ default: undefined, unmatched: 'skip', rules })
      const inFolder = (folderPath: string, project: string) => ({ match: { path: folderPath }, ...to(project) })

      it('stays held instead of using the rule of the other folder', async () => {
        const name = await holdInLink()
        skip([inFolder(other(), 'OTHER'), inFolder(registered(), 'REGISTERED')])
        expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('REGISTERED') })
        lead(other())
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      })

      it.each<[string, () => object[]]>([
        ['is not registered', () => [inFolder(registered(), 'REGISTERED')]],
        ['is not recorded', () => [inFolder(registered(), 'REGISTERED'), { match: { path: other() }, record: false }]],
      ])('is not deleted when the other folder %s', async (_label, rules) => {
        const name = await holdInLink()
        skip(rules())
        lead(other())
        // Only the prompt, which was in a folder that is certainly not registered.
        expect(discardUnrecordedPending(configDir).deleted).toBe(1)
        expect(files()).toEqual([name])
        expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      })

      it('still follows the path as written, and deletes what is certainly not registered', async () => {
        const name = await holdInLink()
        skip([inFolder(link, 'LINK')])
        lead(other())
        expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('LINK') })
        lead(registered())
        skip([inFolder(other(), 'OTHER')])
        expect(discardUnrecordedPending(configDir).deleted).toBe(2)
      })
    })

    it('decides records of earlier versions by the remote they have, and does not guess one', async () => {
      configure({ rules: [byRemote] })
      const { name } = await reply(remove)
      createRepository()
      const file = path.join(spoolIncomingDir(configDir), name)
      const earlier = (routingContext: object) => writeWorklogJson(file, { ...read(name), pendingReason: 'no_matching_rule', routingContext: { cwd: folder, resumedElsewhere: false, ...routingContext } })
      earlier({})
      await refreshUnreadRepositories(configDir)
      expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
      earlier({ repoRoot: folder, gitRemote })
      expect(decide(name)).toMatchObject({ status: 'resolved', destination: to('APP') })
      earlier({ repoRoot: folder, gitRemote: 'https://git.example.com/example/other.git' })
      expect(decide(name)).toMatchObject({ status: 'resolved', source: 'default' })
    })

    it('reads each folder once for all its records', async () => {
      configure({ rules: [byRemote] })
      await begin()
      breakGit()
      for (let i = 0; i < 20; i++) await hook('Stop', { last_assistant_message: 'done' })
      breakGit(`echo x >> ${root}/calls; exit 128`)
      await refreshUnreadRepositories(configDir)
      expect(fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n')).toHaveLength(2)
    })

    it('stays held when unconfirmed settings disappear with their repository, but not when only they are removed', async () => {
      configure({})
      repositorySettings(false)
      const { name, event } = await reply(() => undefined)
      expect(event.pendingReason).toBe('repository_untrusted')
      fs.rmSync(repoConfigPath(folder))
      expect(decide(name)).toMatchObject({ status: 'resolved', source: 'default' })
      remove()
      expect(decide(name)).toMatchObject({ status: 'pending', unverified: true })
    })

    it.each<[string, () => void]>([
      ['is in a batch that is being sent', () => writeWorklogJson(syncStatePath(configDir), { refs: files().map(file => ({ file, hash: 'a'.repeat(64) })) })],
      ['may be in a batch', () => { fs.mkdirSync(deferredSyncDir(configDir), { recursive: true }); fs.writeFileSync(syncStatePath(configDir), '{') }],
    ])('does not change a record that %s', async (_label, prepare) => {
      configure({ rules: [byRemote] })
      const { name, event } = await reply(breakGit)
      repairGit()
      prepare()
      await refreshUnreadRepositories(configDir)
      expect(read(name)).toEqual(event)
    })
  })

  it('tells the user why it is held and what to do', async () => {
    configure({ rules: [byRemote], showLink: true })
    saveWorklogLink(configDir, { webUrl: 'https://app.example.test', operatorTenantCode: 'operator' })
    const { outcome } = await reply(remove)
    const notice = outcome && worklogHookNotice(outcome, configDir)
    expect(notice).toMatch(/on hold.*the folder is gone or Git could not read it/)
    expect(notice).toContain(`worklog target --session ${sessionId} --tenant`)
    const start = await hook('SessionStart', { source: 'resume', session_id: 'another' })
    expect(start?.decision).toMatchObject({ pendingReason: 'resumed_elsewhere' })
    fs.rmSync(sessionsDir(configDir), { recursive: true })
    const fresh = await hook('SessionStart', { source: 'startup' })
    initI18n('ja')
    expect(fresh && worklogHookNotice(fresh, configDir)).toMatch(/保留中（.*フォルダーが無いか、Git で読めない.*\n.*worklog target --session/s)
    initI18n('en')
  })
})
