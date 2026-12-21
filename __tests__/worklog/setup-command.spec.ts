import { execFileSync } from 'child_process'
import * as fs from 'node:fs'
import os = require('node:os')
import * as path from 'node:path'
import { Readable } from 'node:stream'

import * as worklogAccount from '../../src/worklog/account'
import { CredentialStore } from '../../src/vault/credential-store'
import { getConfigDir } from '../../src/config-manager'
import { acquireWorklogSyncLock } from '../../src/worklog/sync-lock'
import { endpointPath, readSmallJsonFile, schedulePath, spoolIncomingDir, syncStatePath, userConfigPath, worklogDir, writeWorklogJson } from '../../src/worklog/worklog-files'
import { buildWorklogLaunchAgent, runWorklogInstall, runWorklogLogin, runWorklogStatus, runWorklogUninstall } from '../../src/worklog/setup-command'
import { addUnrecorded } from '../../src/worklog/unrecorded'
import { worklogApiOrigin } from '../../src/worklog/sync-command'

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execFileSync: jest.fn() }))
jest.mock('../../src/config-manager', () => ({ getConfigDir: jest.fn() }))
jest.mock('../../src/worklog/sync-lock', () => ({ acquireWorklogSyncLock: jest.fn() }))

describe('worklog setup', () => {
  it('normalizes HTTPS origins and rejects URLs that cannot be used as a credential scope', () => {
    expect(worklogApiOrigin('https://api.example.com/')).toBe('https://api.example.com')
    for (const value of ['http://api.example.com', 'https://user@api.example.com', 'https://api.example.com/path', 'https://api.example.com/?query']) {
      expect(() => worklogApiOrigin(value)).toThrow()
    }
  })

  it('runs the CLI with fixed configuration directories and a five-minute interval', () => {
    const plist = buildWorklogLaunchAgent(['/bin/node', '/cli & tools/index.js'], {
      AI_SUPPORT_AGENT_CONFIG_DIR: '/config',
      CLAUDE_CONFIG_DIR: '/claude',
      CODEX_HOME: '/codex',
    })
    expect(plist).toContain('<string>/cli &amp; tools/index.js</string>')
    expect(plist).toContain('<string>worklog</string><string>sync</string>')
    expect(plist).toContain('<key>StartInterval</key><integer>300</integer>')
    expect(plist).toContain('<key>CODEX_HOME</key><string>/codex</string>')
  })
})

describe('worklog launch agent lifecycle', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  let folder: string
  let configDir: string
  let plist: string
  let loaded: boolean
  let missingStatus: number

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-setup-'))
    configDir = path.join(folder, 'first')
    plist = path.join(folder, 'Library', 'LaunchAgents', 'com.ai-support-agent.worklog.sync.plist')
    loaded = false
    missingStatus = 113
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
    jest.spyOn(os, 'homedir').mockReturnValue(folder)
    jest.mocked(getConfigDir).mockImplementation(() => configDir)
    jest.mocked(acquireWorklogSyncLock).mockReturnValue(() => {})
    jest.mocked(execFileSync).mockImplementation((command, args) => {
      if (command === '/usr/bin/plutil') {
        const xml = fs.readFileSync(plist, 'utf8')
        const owner = xml.match(/<key>AI_SUPPORT_AGENT_CONFIG_DIR<\/key><string>([^<]+)<\/string>/)?.[1]
        return JSON.stringify({ Label: 'com.ai-support-agent.worklog.sync', EnvironmentVariables: { AI_SUPPORT_AGENT_CONFIG_DIR: owner } })
      }
      if (args?.[0] === 'print' && !loaded) throw Object.assign(new Error('service or domain not found'), { status: missingStatus })
      if (args?.[0] === 'bootstrap') loaded = true
      if (args?.[0] === 'bootout') loaded = false
      return Buffer.alloc(0)
    })
    writeWorklogJson(endpointPath(), { apiUrl: 'https://example.test' })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
    jest.restoreAllMocks()
    jest.clearAllMocks()
    fs.rmSync(folder, { force: true, recursive: true })
  })

  it('stops collection and sync, preserves the queue, and permits installing a new profile', () => {
    runWorklogInstall('test-hook')
    const first = configDir
    const queued = path.join(spoolIncomingDir(), '00000000-0000-7000-8000-111111111111.json')
    writeWorklogJson(queued, { text: 'synthetic' })

    configDir = path.join(folder, 'second')
    writeWorklogJson(endpointPath(), { apiUrl: 'https://second.example.test' })
    expect(() => runWorklogInstall('test-hook')).toThrow('worklog uninstall')
    runWorklogUninstall()
    expect(loaded).toBe(true)
    expect(fs.existsSync(plist)).toBe(true)

    configDir = first
    runWorklogUninstall()
    runWorklogUninstall()
    expect(loaded).toBe(false)
    expect(fs.existsSync(plist)).toBe(false)
    expect(fs.existsSync(schedulePath())).toBe(false)
    expect(readSmallJsonFile(userConfigPath())).toMatchObject({ value: { version: 1, rules: [] } })
    expect(JSON.parse(fs.readFileSync(userConfigPath(), 'utf8'))).not.toHaveProperty('hookSource')
    expect(fs.existsSync(queued)).toBe(true)
    expect(fs.existsSync(endpointPath())).toBe(true)

    configDir = path.join(folder, 'second')
    runWorklogInstall('test-hook')
    expect(loaded).toBe(true)
  })

  it('keeps default, showLink and folders that are not recorded when installing and uninstalling', () => {
    const settings = {
      version: 1, rules: [{ match: { path: '/work/private' }, record: false }], showLink: true,
      default: { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'EXAMPLE' },
    }
    writeWorklogJson(userConfigPath(), settings)
    runWorklogInstall('test-hook')
    expect(readSmallJsonFile(userConfigPath())).toMatchObject({ value: settings })
    runWorklogUninstall()
    expect(JSON.parse(fs.readFileSync(userConfigPath(), 'utf8'))).toEqual(settings)
  })

  it('forgets the reading positions of transcripts when uninstalling', () => {
    const state = path.join(worklogDir(), 'artifacts', 'state', 'claude_code-session.json')
    writeWorklogJson(state, {})
    runWorklogUninstall()
    expect(fs.existsSync(path.join(worklogDir(), 'artifacts'))).toBe(false)
  })

  it('keeps the unmatched setting when installing and uninstalling', () => {
    writeWorklogJson(userConfigPath(), { version: 1, rules: [], unmatched: 'hold' })
    runWorklogInstall('test-hook')
    expect(readSmallJsonFile(userConfigPath())).toMatchObject({ value: { unmatched: 'hold', hookSource: { claude_code: 'test-hook' } } })
    runWorklogUninstall()
    expect(JSON.parse(fs.readFileSync(userConfigPath(), 'utf8'))).toEqual({ version: 1, rules: [], unmatched: 'hold' })
  })

  it('reports pending reasons and the directories that no rule matches', () => {
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true)
    const status = () => {
      runWorklogStatus()
      return JSON.parse(String(stdout.mock.lastCall?.[0]))
    }
    expect(status()).toMatchObject({ pending: 0, pendingReasons: {}, unmatchedDirectories: [], unmatchedDirectoriesOmitted: 0, defaultConfigured: false, unmatched: null, unrecorded: 0 })
    writeWorklogJson(userConfigPath(), { version: 1, default: { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'EXAMPLE' } })
    addUnrecorded(configDir)
    addUnrecorded(configDir)
    expect(status()).toMatchObject({ defaultConfigured: true, unmatched: 'default', unrecorded: 2, artifactLinksDropped: 0 })
    writeWorklogJson(userConfigPath(), { version: 1, unmatched: 'skip' })
    expect(status()).toMatchObject({ defaultConfigured: false, unmatched: 'skip' })
    writeWorklogJson(userConfigPath(), { version: 1, unmatched: 'broken' })
    expect(status()).toMatchObject({ unmatched: null })
    writeWorklogJson(userConfigPath(), { version: 1 })

    let id = 0
    const hold = (pendingReason: string, cwd: unknown) => writeWorklogJson(
      path.join(spoolIncomingDir(), `00000000-0000-7000-8000-${String(++id).padStart(12, '0')}.json`),
      { pendingReason, routingContext: { cwd } },
    )
    hold('no_matching_rule', '/work/b')
    hold('no_matching_rule', '/work/a')
    hold('no_matching_rule', '/work/b')
    hold('no_matching_rule', '/work/\u001b[31m\u009b')
    hold('no_matching_rule', undefined)
    hold('resumed_elsewhere', '/work/resumed')
    expect(status()).toMatchObject({
      queued: 0,
      pending: 6,
      pendingReasons: { no_matching_rule: 5, resumed_elsewhere: 1 },
      unmatchedDirectories: ['/work/?[31m?', '/work/a', '/work/b'],
      unmatchedDirectoriesOmitted: 0,
    })

    expect(status()).toMatchObject({ unverifiedDirectories: [], unverifiedDirectoriesOmitted: 0 })
    writeWorklogJson(path.join(spoolIncomingDir(), '00000000-0000-7000-8000-999999999999.json'), { pendingReason: 'no_matching_rule', routingContext: { cwd: '/work/gone', unverified: true } })
    expect(status()).toMatchObject({ pending: 7, unverifiedDirectories: ['/work/gone'], unmatchedDirectories: ['/work/?[31m?', '/work/a', '/work/b'] })

    for (let i = 0; i < 20; i++) hold('no_matching_rule', `/work/more-${i}`)
    const limited = status()
    expect(limited.unmatchedDirectories).toHaveLength(20)
    expect(limited.unmatchedDirectoriesOmitted).toBe(3)
  })

  it('reports and stops the same launch agent through a directory alias', () => {
    runWorklogInstall('test-hook')
    const alias = path.join(folder, 'alias')
    fs.symlinkSync(configDir, alias, 'dir')
    configDir = alias
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true)
    runWorklogStatus()
    expect(JSON.parse(String(stdout.mock.lastCall?.[0])).scheduleConfigured).toBe(true)
    runWorklogUninstall()
    expect(loaded).toBe(false)
    expect(fs.existsSync(plist)).toBe(false)
  })

  it('registers the real configuration path when installing through a directory alias', () => {
    const real = fs.realpathSync(configDir)
    const alias = path.join(folder, 'alias')
    fs.symlinkSync(configDir, alias, 'dir')
    configDir = alias
    runWorklogInstall('test-hook')
    expect(fs.readFileSync(plist, 'utf8')).toContain(`<key>AI_SUPPORT_AGENT_CONFIG_DIR</key><string>${real}</string>`)
  })

  it('excludes a competing first login until the endpoint is bound', async () => {
    configDir = path.join(folder, 'new-profile')
    const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false })
    jest.spyOn(process.stdin, 'setEncoding').mockImplementation(() =>
      Readable.from(['synthetic-test-only-token']) as typeof process.stdin)
    let locked = false
    jest.mocked(acquireWorklogSyncLock).mockImplementation(() => {
      if (locked) throw new Error('Worklog sync is already locked')
      locked = true
      return () => { locked = false }
    })
    let releaseStore!: () => void
    let enteredStore!: () => void
    const pendingStore = new Promise<void>(resolve => { releaseStore = resolve })
    const entered = new Promise<void>(resolve => { enteredStore = resolve })
    const save = jest.spyOn(CredentialStore.prototype, 'saveSecret').mockImplementation(() => {
      enteredStore()
      return pendingStore
    })
    jest.spyOn(worklogAccount, 'fetchWorklogIdentity').mockImplementation(async () => ({ userId: 'user-a', tokenId: 'token-a', serverTime: Date.now() }))
    const identity = jest.mocked(worklogAccount.fetchWorklogIdentity)
    const first = runWorklogLogin('https://first.example.test')
    try {
      await entered
      await expect(runWorklogLogin('https://second.example.test')).rejects.toThrow('already locked')
      releaseStore()
      await first
      await expect(runWorklogLogin('https://second.example.test')).rejects.toThrow('separate configuration directory')
      expect(readSmallJsonFile(endpointPath())).toMatchObject({ value: { apiUrl: 'https://first.example.test' } })
      identity.mockImplementationOnce(async () => ({ userId: 'user-b', tokenId: 'token-b', serverTime: Date.now() }))
      await expect(runWorklogLogin('https://first.example.test')).rejects.toThrow('different worklog account')
      expect(save).toHaveBeenCalledTimes(1)
      identity.mockImplementationOnce(async () => ({ userId: 'user-a', tokenId: 'rotated-token', serverTime: Date.now() }))
      await runWorklogLogin('https://first.example.test')
      expect(save).toHaveBeenCalledTimes(2)

      configDir = path.join(folder, 'legacy-profile')
      writeWorklogJson(endpointPath(), { apiUrl: 'https://first.example.test' })
      writeWorklogJson(path.join(spoolIncomingDir(), 'legacy.json'), { text: 'legacy work' })
      jest.spyOn(CredentialStore.prototype, 'loadSecret').mockResolvedValue('previous-profile-token')
      await expect(runWorklogLogin('https://first.example.test')).rejects.toThrow('queue ownership is unconfirmed')
      expect(save).toHaveBeenCalledTimes(2)

      identity
        .mockImplementationOnce(async () => ({ userId: 'user-b', tokenId: 'token-b', serverTime: Date.now() }))
        .mockImplementationOnce(async () => ({ userId: 'user-a', tokenId: 'old-token', serverTime: Date.now() }))
      await expect(runWorklogLogin('https://first.example.test', undefined, true)).rejects.toThrow('different worklog account')
      expect(worklogAccount.readWorklogOwner(configDir, 'https://first.example.test')).toBeUndefined()
      expect(save).toHaveBeenCalledTimes(2)

      await runWorklogLogin('https://first.example.test', undefined, true)
      expect(worklogAccount.readWorklogOwner(configDir, 'https://first.example.test')).toBe('user-a')
      expect(save).toHaveBeenCalledTimes(3)

      configDir = path.join(folder, 'expired-legacy-profile')
      writeWorklogJson(endpointPath(), { apiUrl: 'https://first.example.test' })
      writeWorklogJson(path.join(spoolIncomingDir(), 'legacy.json'), { text: 'legacy work' })
      identity
        .mockImplementationOnce(async () => ({ userId: 'user-a', tokenId: 'replacement-id', serverTime: Date.now() }))
        .mockRejectedValueOnce(new worklogAccount.WorklogIdentityError(401))
      await expect(runWorklogLogin('https://first.example.test', undefined, true)).rejects.toThrow('--legacy-owner')
      expect(worklogAccount.readWorklogOwner(configDir, 'https://first.example.test')).toBeUndefined()

      await expect(runWorklogLogin('https://first.example.test', undefined, true, 'user-b')).rejects.toThrow('must match')
      identity
        .mockImplementationOnce(async () => ({ userId: 'user-a', tokenId: 'replacement-id', serverTime: Date.now() }))
        .mockRejectedValueOnce(new worklogAccount.WorklogIdentityError(401))
      await runWorklogLogin('https://first.example.test', undefined, true, 'user-a')
      expect(worklogAccount.readWorklogOwner(configDir, 'https://first.example.test')).toBe('user-a')
      expect(save).toHaveBeenCalledTimes(4)

      configDir = path.join(folder, 'missing-legacy-credential')
      writeWorklogJson(endpointPath(), { apiUrl: 'https://first.example.test' })
      writeWorklogJson(path.join(spoolIncomingDir(), 'legacy.json'), { text: 'legacy work' })
      jest.mocked(CredentialStore.prototype.loadSecret).mockRejectedValue(new Error('not found'))
      await expect(runWorklogLogin('https://first.example.test', undefined, true)).rejects.toThrow('credential unavailable')
      await runWorklogLogin('https://first.example.test', undefined, true, 'user-a')
      expect(worklogAccount.readWorklogOwner(configDir, 'https://first.example.test')).toBe('user-a')
      expect(save).toHaveBeenCalledTimes(5)
    } finally {
      releaseStore()
      await first
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty)
      else Reflect.deleteProperty(process.stdin, 'isTTY')
    }
  })

  it('removes a saved agent when the GUI domain is absent', () => {
    runWorklogInstall('test-hook')
    loaded = false
    missingStatus = 112
    runWorklogUninstall()
    expect(fs.existsSync(plist)).toBe(false)
  })

  it('reports actual registration, event count, and the active receipt', () => {
    runWorklogInstall('test-hook')
    writeWorklogJson(path.join(spoolIncomingDir(), 'transcript-gap-example.json'), { gap: true })
    writeWorklogJson(path.join(spoolIncomingDir(), '00000000-0000-7000-8000-111111111111.json'), { text: 'synthetic' })
    writeWorklogJson(syncStatePath(), { batchId: '00000000-0000-4000-8000-222222222222' })
    const stdout = jest.spyOn(process.stdout, 'write').mockReturnValue(true)
    runWorklogStatus()
    expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({ scheduleConfigured: true, queued: 1, batches: 1 })
    loaded = false
    runWorklogStatus()
    expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({ scheduleConfigured: false })
    loaded = true
    jest.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('launchctl failed') })
    runWorklogStatus()
    expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({ scheduleConfigured: null, queued: 1, batches: 1 })
  })
})
