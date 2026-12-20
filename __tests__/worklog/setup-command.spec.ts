import { execFileSync } from 'child_process'
import * as fs from 'node:fs'
import os = require('node:os')
import * as path from 'node:path'

import { getConfigDir } from '../../src/config-manager'
import { acquireWorklogSyncLock } from '../../src/worklog/sync-lock'
import { endpointPath, readSmallJsonFile, schedulePath, spoolIncomingDir, syncStatePath, userConfigPath, writeWorklogJson } from '../../src/worklog/worklog-files'
import { buildWorklogLaunchAgent, runWorklogInstall, runWorklogStatus, runWorklogUninstall } from '../../src/worklog/setup-command'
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
    jest.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('invalid plist') })
    runWorklogStatus()
    expect(JSON.parse(String(stdout.mock.lastCall?.[0]))).toMatchObject({ scheduleConfigured: null, queued: 1, batches: 1 })
  })
})
