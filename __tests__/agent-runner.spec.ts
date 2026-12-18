import * as os from 'os'

import {
  startAgent,
  startProjectAgent,
  setupShutdownHandlers,
  resolveAutoUpdateConfig,
  extractTokenId,
} from '../src/agent-runner'
import type { ProjectRegistration } from '../src/types'
import { AppSyncSubscriber } from '../src/appsync-subscriber'
import { AGENT_VERSION, ENV_VARS } from '../src/constants'
import { getSystemInfo, getLocalIpAddress } from '../src/system-info'
import { ApiClient } from '../src/api-client'
import { ProjectAgent } from '../src/project-agent'
import { executeCommand } from '../src/commands'
import { loadConfig, getProjectList, saveConfig } from '../src/config-manager'
import { logger } from '../src/logger'
import { detectChannelFromVersion } from '../src/update-checker'

jest.mock('../src/api-client')
jest.mock('../src/commands')
jest.mock('../src/config-manager')
jest.mock('../src/logger')
jest.mock('../src/pid-manager', () => ({
  writePidFile: jest.fn(),
  removePidFile: jest.fn(),
  isAlreadyRunning: jest.fn().mockReturnValue(false),
  readPidFile: jest.fn().mockReturnValue(null),
}))

const mockForkProject = jest.fn()
const mockStopAll = jest.fn().mockResolvedValue(undefined)
const mockSendUpdateToAll = jest.fn()
const mockSendTokenUpdate = jest.fn()
const mockGetRunningCount = jest.fn().mockReturnValue(0)
const mockIsAnyBusy = jest.fn().mockResolvedValue(false)
jest.mock('../src/child-process-manager', () => ({
  ChildProcessManager: jest.fn().mockImplementation(() => ({
    forkProject: mockForkProject,
    stopAll: mockStopAll,
    sendUpdateToAll: mockSendUpdateToAll,
    sendTokenUpdate: mockSendTokenUpdate,
    getRunningCount: mockGetRunningCount,
    isAnyBusy: mockIsAnyBusy,
  })),
}))
jest.mock('../src/sentry', () => ({
  initSentry: jest.fn().mockResolvedValue(undefined),
  captureException: jest.fn(),
  flushSentry: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('../src/auto-updater', () => ({
  startAutoUpdater: jest.fn().mockReturnValue({ stop: jest.fn() }),
}))
jest.mock('../src/chat-mode-detector', () => ({
  ...jest.requireActual('../src/chat-mode-detector'),
  detectAvailableChatModes: jest.fn().mockResolvedValue([]),
  resolveActiveChatMode: jest.fn().mockReturnValue(undefined),
}))
jest.mock('../src/appsync-subscriber', () => ({
  AppSyncSubscriber: jest.fn().mockImplementation(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    subscribe: jest.fn(),
    onReconnect: jest.fn(),
    onPersistentFailure: jest.fn(),
    disconnect: jest.fn(),
  })),
}))
jest.mock('../src/project-dir', () => ({
  initProjectDir: jest.fn().mockReturnValue('/tmp/test-project'),
}))
jest.mock('../src/project-config-sync', () => ({
  syncProjectConfig: jest.fn().mockResolvedValue({
    config: {
      configHash: 'default-hash',
      project: { projectCode: 'test-proj', projectName: 'Test' },
      agent: { agentEnabled: true, builtinAgentEnabled: true, builtinFallbackEnabled: true, externalAgentEnabled: true, allowedTools: [] },
    },
    fromCache: false,
  }),
}))
jest.mock('../src/aws-profile', () => ({
  writeAwsConfig: jest.fn(),
}))
jest.mock('../src/ecs/launcher-capability', () => ({
  detectEcsLauncherCapability: jest.fn().mockResolvedValue(false),
}))
jest.mock('../src/pending-result-store', () => ({
  savePendingResult: jest.fn(),
  removePendingResult: jest.fn(),
  submitPendingResults: jest.fn().mockResolvedValue(undefined),
  // Returns a timer handle that ProjectAgent.stopWork() passes to clearInterval.
  // A plain object is fine — clearInterval ignores non-Timeout values.
  startPendingResultFlush: jest.fn(() => ({ unref: jest.fn() })),
  // Re-export the real constant: project-agent imports it from this module, and a
  // mock that omits it silently disables the double-submit guard (minAgeMs -> undefined).
  PENDING_RESULT_MIN_RETRY_AGE_MS: jest.requireActual('../src/pending-result-store')
    .PENDING_RESULT_MIN_RETRY_AGE_MS,
}))

const mockConfigWatcherStop = jest.fn()
let capturedConfigCallbacks: {
  onTokenUpdate?: (projectCode: string, newToken: string) => void
  onProjectAdded?: (project: unknown) => void
  onProjectRemoved?: (projectCode: string) => void
} = {}
jest.mock('../src/config-watcher', () => ({
  startConfigWatcher: jest.fn().mockImplementation(
    (_projects: unknown, callbacks: typeof capturedConfigCallbacks) => {
      capturedConfigCallbacks = callbacks
      return { stop: mockConfigWatcherStop }
    },
  ),
  startTokenWatcher: jest.fn().mockImplementation(
    (_projects: unknown, callback: (projectCode: string, newToken: string) => void) => {
      capturedConfigCallbacks = { onTokenUpdate: callback }
      return { stop: mockConfigWatcherStop }
    },
  ),
}))
jest.mock('os', () => {
  const actual = jest.requireActual<typeof os>('os')
  return {
    ...actual,
    cpus: jest.fn(actual.cpus),
    networkInterfaces: jest.fn(actual.networkInterfaces),
  }
})

jest.mock('../src/terminal/terminal-session', () => ({
  TerminalSession: {
    cleanupStaleSandboxes: jest.fn().mockReturnValue(0),
  },
}))

jest.mock('../src/rdp/rdp-trusted-ca', () => ({
  ...jest.requireActual('../src/rdp/rdp-trusted-ca'),
  prepareRdpTrustedCaStore: jest.fn().mockReturnValue(false),
}))

jest.mock('../src/server-setup/server-setup-runner', () => ({
  cleanupStaleServerSetupDirs: jest.fn().mockReturnValue(0),
}))

const MockApiClient = ApiClient as jest.MockedClass<typeof ApiClient>
const mockedLoadConfig = loadConfig as jest.MockedFunction<typeof loadConfig>
const mockedGetProjectList = getProjectList as jest.MockedFunction<typeof getProjectList>
const mockedSaveConfig = saveConfig as jest.MockedFunction<typeof saveConfig>
const mockedExecuteCommand = executeCommand as jest.MockedFunction<typeof executeCommand>
const mockedCpus = os.cpus as jest.MockedFunction<typeof os.cpus>
const mockedNetworkInterfaces = os.networkInterfaces as jest.MockedFunction<typeof os.networkInterfaces>

const ENV_KEYS = [ENV_VARS.TOKEN, ENV_VARS.API_URL] as const

function withEnvVars(
  vars: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  fn: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    const saved: Record<string, string | undefined> = {}
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key]
    }
    for (const key of ENV_KEYS) {
      if (key in vars) {
        process.env[key] = vars[key]
      } else {
        delete process.env[key]
      }
    }
    try {
      await fn()
    } finally {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  }
}

describe('agent-runner', () => {
  let exitSpy: jest.Spied<typeof process.exit>
  const processHandlers = new Map<string, Function[]>()

  beforeEach(() => {
    jest.clearAllMocks()
    const { TerminalSession } = require('../src/terminal/terminal-session')
    TerminalSession.cleanupStaleSandboxes.mockReturnValue(0)
    const { cleanupStaleServerSetupDirs } = require('../src/server-setup/server-setup-runner')
    cleanupStaleServerSetupDirs.mockReturnValue(0)
    const { isAlreadyRunning, readPidFile } = require('../src/pid-manager')
    isAlreadyRunning.mockReturnValue(false)
    readPidFile.mockReturnValue(null)
    capturedConfigCallbacks = {}
    processHandlers.clear()

    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called')
    })
    jest.spyOn(process, 'on').mockImplementation(((event: string, handler: (...args: unknown[]) => void) => {
      const handlers = processHandlers.get(event) ?? []
      handlers.push(handler)
      processHandlers.set(event, handlers)
      return process
    }) as typeof process.on)

    // Default: ApiClient mock setup
    const mockInstance = {
      register: jest.fn().mockResolvedValue({ agentId: 'test-id', tenantCode: 'test-tenant', appsyncUrl: 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql', appsyncApiKey: 'da2-testkey123', transportMode: 'realtime' }),
      heartbeat: jest.fn().mockResolvedValue({ success: true }),
      getPendingCommands: jest.fn().mockResolvedValue([]),
      getCommand: jest.fn(),
      submitResult: jest.fn(),
      getAssignmentGeneration: jest.fn(),
      getServerSetupInstanceId: jest.fn(),
      clearAssignment: jest.fn(),
      getVersionInfo: jest.fn().mockResolvedValue({ latestVersion: '0.0.1', minimumVersion: '0.0.0', channel: 'latest', channels: {} }),
      getConfig: jest.fn().mockResolvedValue({ chatMode: 'agent', defaultAgentChatMode: 'claude_code' }),
      updateToken: jest.fn(),
      setTenantCode: jest.fn(),
      setProjectCode: jest.fn(),
      releaseSelf: jest.fn().mockResolvedValue({ released: true }),
    }
    MockApiClient.mockImplementation(() => mockInstance as unknown as ApiClient)

    // Prevent real timers from firing
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('作業記録の印（AI_SUPPORT_WORKLOG_DISABLED）', () => {
    const MARKER = ENV_VARS.WORKLOG_DISABLED
    let original: string | undefined

    beforeEach(() => {
      original = process.env[MARKER]
      delete process.env[MARKER]
    })

    afterEach(() => {
      if (original === undefined) delete process.env[MARKER]
      else process.env[MARKER] = original
    })

    it('startAgent の最初（Sentry の初期化より前）で process.env に付ける', async () => {
      const { initSentry } = require('../src/sentry')
      let seenAtInit: string | undefined
      initSentry.mockImplementationOnce(async () => {
        seenAtInit = process.env[MARKER]
      })
      mockedLoadConfig.mockReturnValue(null)

      const promise = startAgent({ token: 'cli-token', apiUrl: 'http://cli-api' })
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(seenAtInit).toBe('1')
      expect(process.env[MARKER]).toBe('1')
    })

    it('runSingleProject の形（プロセスの中で動かす）でも、エージェントの起動時に印が見える', async () => {
      let seenAtClient: string | undefined
      const base = MockApiClient.getMockImplementation()!
      MockApiClient.mockImplementation((...args: ConstructorParameters<typeof ApiClient>) => {
        seenAtClient = process.env[MARKER]
        return base(...args)
      })
      mockedLoadConfig.mockReturnValue(null)

      const promise = startAgent({ token: 'cli-token', apiUrl: 'http://cli-api' })
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(seenAtClient).toBe('1')
    })

    it('ワーカーを fork する形でも、fork の時点で印が process.env にある（ワーカーが引き継ぐ）', async () => {
      const seenAtFork: Array<string | undefined> = []
      mockForkProject.mockImplementation(() => {
        seenAtFork.push(process.env[MARKER])
      })
      const mockConfig = {
        agentId: 'multi-agent',
        createdAt: '2024-01-01',
        projects: [
          { tenantCode: 'tenant-a', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
          { tenantCode: 'tenant-a', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
        ],
      }
      mockedLoadConfig.mockReturnValue(mockConfig)
      mockedGetProjectList.mockReturnValue(mockConfig.projects)

      const promise = startAgent({})
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(seenAtFork).toEqual(['1', '1'])
      mockForkProject.mockReset()
    })
  })

  it('should use CLI token/apiUrl and call runSingleProject', async () => {
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })

    // Let async registerAndStart run
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(MockApiClient).toHaveBeenCalledWith('http://cli-api', 'cli-token')
    expect(mockedSaveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ lastConnected: expect.any(String) }),
    )
  })

  it('should start directly from an agent-scoped PAT with --token and --project (no --api-url)', async () => {
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'mbc:pat-token-id:pat-raw-secret',
      project: 'mbc/MBC_01',
    })

    await jest.advanceTimersByTimeAsync(100)
    await promise

    // apiUrl defaults to the production URL; the PAT is passed through unchanged.
    expect(MockApiClient).toHaveBeenCalledWith(
      'https://api.ai-support-agent.com',
      'mbc:pat-token-id:pat-raw-secret',
    )
    // The resolved connection target is logged (i18n runs uninitialized in this
    // suite, so t() returns the message key). The actual apiUrl interpolation of
    // these keys is asserted in __tests__/i18n.spec.ts.
    expect(logger.info).toHaveBeenCalledWith('runner.directConnecting')
    // A dedicated notice must fire when --api-url was omitted and the default was used.
    expect(logger.info).toHaveBeenCalledWith('runner.directDefaultApiUrl')
    expect(mockedSaveConfig).toHaveBeenCalledWith(
      expect.objectContaining({ lastConnected: expect.any(String) }),
    )
  })

  it('should honor an explicit --api-url alongside --token and --project (PAT flow)', async () => {
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'mbc:pat-token-id:pat-raw-secret',
      apiUrl: 'http://cli-api',
      project: 'mbc/MBC_01',
    })

    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(MockApiClient).toHaveBeenCalledWith('http://cli-api', 'mbc:pat-token-id:pat-raw-secret')
    // The connection target is still logged...
    expect(logger.info).toHaveBeenCalledWith('runner.directConnecting')
    // ...but the "using the default" notice must NOT fire when --api-url is given.
    expect(logger.info).not.toHaveBeenCalledWith('runner.directDefaultApiUrl')
  })

  it('should call process.exit(1) when the PAT tenant does not match --project tenant', async () => {
    mockedLoadConfig.mockReturnValue(null)

    await expect(
      startAgent({
        token: 'mbc:pat-token-id:pat-raw-secret',
        project: 'jcci/JCCI_01',
      }),
    ).rejects.toThrow('process.exit called')
    expect(exitSpy).toHaveBeenCalledWith(1)
    // ApiClient must never be constructed for a rejected mismatch.
    expect(MockApiClient).not.toHaveBeenCalled()
  })

  it('should call process.exit(1) when --project is missing the tenant/project separator', async () => {
    mockedLoadConfig.mockReturnValue(null)

    await expect(
      startAgent({
        token: 'mbc:pat-token-id:pat-raw-secret',
        project: 'MBC_01',
      }),
    ).rejects.toThrow('process.exit called')
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(MockApiClient).not.toHaveBeenCalled()
  })

  it('should fall back to env vars when no config and no CLI args', withEnvVars(
    { [ENV_VARS.TOKEN]: 'env-token', [ENV_VARS.API_URL]: 'http://env-api' },
    async () => {
      mockedLoadConfig.mockReturnValue(null)

      const promise = startAgent({})
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(MockApiClient).toHaveBeenCalledWith('http://env-api', 'env-token')
    },
  ))

  it('should use tenantCode/projectCode from --project flag when falling back to env vars', withEnvVars(
    { [ENV_VARS.TOKEN]: 'env-token', [ENV_VARS.API_URL]: 'http://env-api' },
    async () => {
      mockedLoadConfig.mockReturnValue(null)

      const promise = startAgent({ project: 'mytenant/MYPROJECT' })
      await jest.advanceTimersByTimeAsync(100)
      await promise

      // ApiClient is called with the env API URL and token
      expect(MockApiClient).toHaveBeenCalledWith('http://env-api', 'env-token')
    },
  ))

  it('should call process.exit(1) when no config and no env vars', withEnvVars(
    {},
    async () => {
      mockedLoadConfig.mockReturnValue(null)

      await expect(startAgent({})).rejects.toThrow('process.exit called')
      expect(exitSpy).toHaveBeenCalledWith(1)
    },
  ))

  it('should use ChildProcessManager for multi-project config (2+ projects)', async () => {
    const { ChildProcessManager } = require('../src/child-process-manager')
    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
        { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(ChildProcessManager).toHaveBeenCalled()
    expect(mockForkProject).toHaveBeenCalledTimes(2)
    expect(mockForkProject).toHaveBeenCalledWith(
      mockConfig.projects[0],
      'multi-agent',
      expect.objectContaining({ pollInterval: expect.any(Number), heartbeatInterval: expect.any(Number) }),
    )
    expect(mockForkProject).toHaveBeenCalledWith(
      mockConfig.projects[1],
      'multi-agent',
      expect.objectContaining({ pollInterval: expect.any(Number), heartbeatInterval: expect.any(Number) }),
    )
    // ApiClient is created for auto-updater with first project's credentials
    expect(MockApiClient).toHaveBeenCalledWith('http://api-a', 'token-a', {
      // 自動更新用クライアントは登録しないため、レプリカ識別子を送らない。
      withoutReplicaIdentity: true,
    })
    expect(mockedSaveConfig).toHaveBeenCalled()
  })

  it('should derive a distinct agentId per project from its own token, not a shared one (regression: Agent ID does not match the token binding)', async () => {
    const mockConfig = {
      agentId: 'fallback-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'mbc:token-id-a:raw-secret-a', apiUrl: 'http://api-a' },
        { tenantCode: 'jcci', projectCode: 'proj-b', token: 'jcci:token-id-b:raw-secret-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(mockForkProject).toHaveBeenCalledTimes(2)
    // Each project must authenticate its own WebSocket connections (terminal-ws/vscode-ws)
    // with the agentId bound to ITS OWN token's tokenId, not another project's.
    expect(mockForkProject).toHaveBeenCalledWith(
      mockConfig.projects[0],
      'token-id-a',
      expect.any(Object),
    )
    expect(mockForkProject).toHaveBeenCalledWith(
      mockConfig.projects[1],
      'token-id-b',
      expect.any(Object),
    )
  })

  it('should warn when a project token has no extractable tokenId, since projects sharing the fallback agentId can hit the same binding mismatch', async () => {
    const mockConfig = {
      agentId: 'fallback-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-without-colons-a', apiUrl: 'http://api-a' },
        { tenantCode: 'jcci', projectCode: 'proj-b', token: 'token-without-colons-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    // Both projects fall back to the same config.agentId, and each should be warned about individually.
    expect(mockForkProject).toHaveBeenCalledWith(mockConfig.projects[0], 'fallback-agent', expect.any(Object))
    expect(mockForkProject).toHaveBeenCalledWith(mockConfig.projects[1], 'fallback-agent', expect.any(Object))
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('mbc/proj-a'))
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('jcci/proj-b'))
    expect(jest.mocked(logger.warn).mock.calls.filter(([msg]) => typeof msg === 'string' && msg.includes('falling back to a shared agentId')).length).toBe(2)
  })

  it('should use ChildProcessManager even for single project from config (hot-add support)', async () => {
    const { ChildProcessManager } = require('../src/child-process-manager')
    const mockConfig = {
      agentId: 'single-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(ChildProcessManager).toHaveBeenCalled()
    expect(mockForkProject).toHaveBeenCalledTimes(1)
    expect(MockApiClient).toHaveBeenCalledWith('http://api-a', 'token-a', {
      // 自動更新用クライアントは登録しないため、レプリカ識別子を送らない。
      withoutReplicaIdentity: true,
    })
    expect(mockedSaveConfig).toHaveBeenCalled()
  })

  it('should call logger.setVerbose(true) when verbose option is true', withEnvVars(
    { [ENV_VARS.TOKEN]: 'test-token', [ENV_VARS.API_URL]: 'http://test-api' },
    async () => {
      mockedLoadConfig.mockReturnValue(null)

      const promise = startAgent({ verbose: true })
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(logger.setVerbose).toHaveBeenCalledWith(true)
    },
  ))

  it('should call process.exit(1) when CLI apiUrl is invalid', async () => {
    mockedLoadConfig.mockReturnValue(null)

    await expect(startAgent({
      token: 'cli-token',
      apiUrl: 'not-a-url',
    })).rejects.toThrow('process.exit called')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('should call process.exit(1) when env apiUrl is invalid', withEnvVars(
    { [ENV_VARS.TOKEN]: 'env-token', [ENV_VARS.API_URL]: 'not-a-url' },
    async () => {
      mockedLoadConfig.mockReturnValue(null)

      await expect(startAgent({})).rejects.toThrow('process.exit called')
      expect(exitSpy).toHaveBeenCalledWith(1)
    },
  ))

  it('should not start auto-updater when --no-auto-update is passed', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
      autoUpdate: false,
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).not.toHaveBeenCalled()
  })

  it('should start auto-updater with custom channel for single project from config', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({ autoUpdate: true, updateChannel: 'beta' })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ channel: 'beta' }),
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      // 実行可否ゲート（毎回のチェックでサーバー設定を再評価する）
      expect.any(Function),
    )
  })

  it('should start auto-updater with ChildProcessManager for multi-project config', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
        { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({ autoUpdate: true, updateChannel: 'beta' })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ channel: 'beta' }),
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
      // 実行可否ゲート（毎回のチェックでサーバー設定を再評価する）
      expect.any(Function),
    )
  })

  it('should invoke auto-updater stopAllAgents and sendUpdateError callbacks (single project)', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    // Make heartbeat reject to cover .catch(() => {}) branch
    const mockInstance = {
      register: jest.fn().mockResolvedValue({ agentId: 'test-id', tenantCode: 'test-tenant', appsyncUrl: 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql', appsyncApiKey: 'da2-testkey123', transportMode: 'realtime' }),
      heartbeat: jest.fn().mockRejectedValue(new Error('heartbeat failed')),
      getPendingCommands: jest.fn().mockResolvedValue([]),
      getCommand: jest.fn(),
      submitResult: jest.fn(),
      getAssignmentGeneration: jest.fn(),
      getServerSetupInstanceId: jest.fn(),
      clearAssignment: jest.fn(),
      getVersionInfo: jest.fn().mockResolvedValue({ latestVersion: '0.0.1', minimumVersion: '0.0.0', channel: 'latest', channels: {} }),
      getConfig: jest.fn().mockResolvedValue({ chatMode: 'agent', defaultAgentChatMode: 'claude_code' }),
      setTenantCode: jest.fn(),
      setProjectCode: jest.fn(),
      releaseSelf: jest.fn().mockResolvedValue({ released: true }),
    }
    MockApiClient.mockImplementation(() => mockInstance as unknown as ApiClient)

    // The auto-update restart path must use the graceful, draining
    // shutdown() (which — once the slot is held — calls releaseSelf()) rather
    // than the old synchronous stop(), which never releases the slot and
    // falls back to the slower heartbeat-timeout-based reclaim. Spy on the
    // real shutdown() (mocked to resolve immediately) rather than asserting
    // on releaseSelf() directly: stopAll() below fires before this test's
    // fake-timer advance gives the register/admission flow a chance to run,
    // so slotHeld may still be false when shutdown() is invoked — the point
    // being verified is which method is called, not the slot's state.
    const shutdownSpy = jest.spyOn(ProjectAgent.prototype, 'shutdown').mockResolvedValue(undefined)

    // Make startAutoUpdater call the callbacks to verify they work
    startAutoUpdater.mockImplementation(
      async (_clients: unknown[], _config: unknown, stopAll: () => void | Promise<void>, sendError?: (err: string) => void) => {
        await stopAll()
        sendError?.('test error')
        return { stop: jest.fn() }
      },
    )

    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      autoUpdate: true,
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalled()
    expect(shutdownSpy).toHaveBeenCalled()

    // Reset mocks to default behavior
    shutdownSpy.mockRestore()
    startAutoUpdater.mockReturnValue({ stop: jest.fn() })
  })

  it('should invoke auto-updater stopAllAgents and sendUpdateError callbacks (single project from config)', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    // Make heartbeat reject to cover .catch(() => {}) branch
    const mockInstance = {
      register: jest.fn().mockResolvedValue({ agentId: 'test-id', tenantCode: 'test-tenant', appsyncUrl: 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql', appsyncApiKey: 'da2-testkey123', transportMode: 'realtime' }),
      heartbeat: jest.fn().mockRejectedValue(new Error('heartbeat failed')),
      getPendingCommands: jest.fn().mockResolvedValue([]),
      getCommand: jest.fn(),
      submitResult: jest.fn(),
      getAssignmentGeneration: jest.fn(),
      getServerSetupInstanceId: jest.fn(),
      clearAssignment: jest.fn(),
      getVersionInfo: jest.fn().mockResolvedValue({ latestVersion: '0.0.1', minimumVersion: '0.0.0', channel: 'latest', channels: {} }),
      getConfig: jest.fn().mockResolvedValue({ chatMode: 'agent', defaultAgentChatMode: 'claude_code' }),
      setTenantCode: jest.fn(),
      setProjectCode: jest.fn(),
      releaseSelf: jest.fn().mockResolvedValue({ released: true }),
    }
    MockApiClient.mockImplementation(() => mockInstance as unknown as ApiClient)

    startAutoUpdater.mockImplementation(
      async (_clients: unknown[], _config: unknown, stopAll: () => void | Promise<void>, sendError?: (err: string) => void) => {
        await stopAll()
        sendError?.('test error')
        return { stop: jest.fn() }
      },
    )

    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({ autoUpdate: true })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalled()
    // Note: config-based startup (no --token/--apiUrl) always goes through
    // the multi-project ChildProcessManager path, even for a single project —
    // runSingleProject (Finding 5's fix target) is only used by the direct
    // --token/--apiUrl invocation, covered by the CLI-token variant above.
    // This path's stopAllAgents (`() => processManager.stopAll()`) was
    // already graceful before this fix; ChildProcessManager forwards it to
    // the worker's own shutdown() via IPC (see project-worker.ts).
    expect(mockStopAll).toHaveBeenCalled()
    startAutoUpdater.mockReturnValue({ stop: jest.fn() })
  })

  it('should invoke auto-updater callbacks with ChildProcessManager (multi project)', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    // Make heartbeat reject to cover .catch(() => {}) branch
    const mockInstance = {
      register: jest.fn().mockResolvedValue({ agentId: 'test-id', tenantCode: 'test-tenant', appsyncUrl: 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql', appsyncApiKey: 'da2-testkey123', transportMode: 'realtime' }),
      heartbeat: jest.fn().mockRejectedValue(new Error('heartbeat failed')),
      getPendingCommands: jest.fn().mockResolvedValue([]),
      getCommand: jest.fn(),
      submitResult: jest.fn(),
      getAssignmentGeneration: jest.fn(),
      getServerSetupInstanceId: jest.fn(),
      clearAssignment: jest.fn(),
      getVersionInfo: jest.fn().mockResolvedValue({ latestVersion: '0.0.1', minimumVersion: '0.0.0', channel: 'latest', channels: {} }),
      getConfig: jest.fn().mockResolvedValue({ chatMode: 'agent', defaultAgentChatMode: 'claude_code' }),
      setTenantCode: jest.fn(),
      setProjectCode: jest.fn(),
    }
    MockApiClient.mockImplementation(() => mockInstance as unknown as ApiClient)

    startAutoUpdater.mockImplementation(
      (_clients: unknown[], _config: unknown, stopAll: () => void, sendError?: (err: string) => void) => {
        stopAll()
        sendError?.('test error')
        return { stop: jest.fn() }
      },
    )

    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
        { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({ autoUpdate: true })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalled()
    // stopAll callback should call processManager.stopAll()
    expect(mockStopAll).toHaveBeenCalled()

    // Reset mock to default behavior
    startAutoUpdater.mockReturnValue({ stop: jest.fn() })
  })

  it('should set onUpdateComplete on processManager and exit with DOCKER_UPDATE_EXIT_CODE in Docker mode', async () => {
    const originalEnv = process.env[ENV_VARS.IN_DOCKER]
    process.env[ENV_VARS.IN_DOCKER] = '1'
    const mockExit = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
        { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
      ],
    }

    // Capture the processManager instance to access onUpdateComplete
    let capturedManager: any = null
    const { ChildProcessManager } = require('../src/child-process-manager')
    ChildProcessManager.mockImplementationOnce(() => {
      capturedManager = {
        forkProject: mockForkProject,
        stopAll: mockStopAll,
        sendUpdateToAll: mockSendUpdateToAll,
        sendTokenUpdate: mockSendTokenUpdate,
        getRunningCount: mockGetRunningCount,
        isAnyBusy: mockIsAnyBusy,
        stopProject: jest.fn(),
        onUpdateComplete: undefined as ((project: ProjectRegistration) => void) | undefined,
      }
      return capturedManager
    })

    try {
      mockedLoadConfig.mockReturnValue(mockConfig)
      mockedGetProjectList.mockReturnValue(mockConfig.projects)

      const promise = startAgent({})
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(capturedManager).not.toBeNull()
      expect(typeof capturedManager.onUpdateComplete).toBe('function')

      capturedManager.onUpdateComplete({ tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' })
      await jest.advanceTimersByTimeAsync(100)
      await Promise.resolve()

      expect(mockStopAll).toHaveBeenCalled()
      expect(mockExit).toHaveBeenCalledWith(42)
    } finally {
      mockExit.mockRestore()
      if (originalEnv === undefined) {
        delete process.env[ENV_VARS.IN_DOCKER]
      } else {
        process.env[ENV_VARS.IN_DOCKER] = originalEnv
      }
    }
  })

  it('should start config watcher and handle token update callback', async () => {
    const { startConfigWatcher } = require('../src/config-watcher')
    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
        { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startConfigWatcher).toHaveBeenCalledWith(
      mockConfig.projects,
      expect.objectContaining({
        onTokenUpdate: expect.any(Function),
        onProjectAdded: expect.any(Function),
        onProjectRemoved: expect.any(Function),
      }),
    )

    // Invoke the token update callback
    expect(capturedConfigCallbacks.onTokenUpdate).toBeDefined()
    capturedConfigCallbacks.onTokenUpdate!('proj-a', 'new-token')
    expect(mockSendTokenUpdate).toHaveBeenCalledWith('proj-a', 'new-token')
  })

  it('should hot-add project when config watcher detects new project', async () => {
    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    // Simulate new project added via config watcher
    const newProject = { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' }
    capturedConfigCallbacks.onProjectAdded!(newProject)

    expect(mockForkProject).toHaveBeenCalledWith(
      newProject,
      'multi-agent',
      expect.objectContaining({ pollInterval: expect.any(Number), heartbeatInterval: expect.any(Number) }),
    )
  })

  it('should hot-add project with its own token-derived agentId, not the initial project agentId (regression: Agent ID does not match the token binding)', async () => {
    const mockConfig = {
      agentId: 'fallback-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'mbc:token-id-a:raw-secret-a', apiUrl: 'http://api-a' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    // Simulate a second project hot-added via config watcher, with its own distinct tokenId
    const newProject = { tenantCode: 'jcci', projectCode: 'proj-b', token: 'jcci:token-id-b:raw-secret-b', apiUrl: 'http://api-b' }
    capturedConfigCallbacks.onProjectAdded!(newProject)

    expect(mockForkProject).toHaveBeenCalledWith(
      newProject,
      'token-id-b',
      expect.objectContaining({ pollInterval: expect.any(Number), heartbeatInterval: expect.any(Number) }),
    )
  })

  it('should not start config watcher for CLI direct token', async () => {
    const { startConfigWatcher } = require('../src/config-watcher')
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startConfigWatcher).not.toHaveBeenCalled()
  })

  it('should call process.exit(1) when config exists but has no projects', async () => {
    const mockConfig = {
      agentId: 'empty-agent',
      createdAt: '2024-01-01',
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue([])

    await expect(startAgent({})).rejects.toThrow('process.exit called')
    expect(exitSpy).toHaveBeenCalledWith(1)
  })

  it('should register uncaughtException handler that calls captureException and exits', async () => {
    const { captureException } = require('../src/sentry')
    mockedLoadConfig.mockReturnValue(null)

    // Use a non-throwing exit mock for this test
    exitSpy.mockRestore()
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    const handlers = processHandlers.get('uncaughtException') ?? []
    expect(handlers.length).toBeGreaterThan(0)

    const error = new Error('test uncaught')
    handlers[0](error)
    await jest.advanceTimersByTimeAsync(100)

    expect(captureException).toHaveBeenCalledWith(error, { handler: 'uncaughtException' })
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('test uncaught'))
  })

  it('should register unhandledRejection handler that calls captureException', async () => {
    const { captureException } = require('../src/sentry')
    mockedLoadConfig.mockReturnValue(null)

    // Use a non-throwing exit mock for this test
    exitSpy.mockRestore()
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    const handlers = processHandlers.get('unhandledRejection') ?? []
    expect(handlers.length).toBeGreaterThan(0)

    handlers[0]('rejected reason')

    expect(captureException).toHaveBeenCalledWith('rejected reason', { handler: 'unhandledRejection' })
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('rejected reason'))
  })

  describe('--project flag filtering', () => {
    it('should filter to matching tenantCode/projectCode when --project is set', async () => {
      const mockConfig = {
        agentId: 'multi-agent',
        createdAt: '2024-01-01',
        projects: [
          { tenantCode: 'mbc', projectCode: 'PROJ_A', token: 'token-a', apiUrl: 'http://api-a' },
          { tenantCode: 'mbc', projectCode: 'PROJ_B', token: 'token-b', apiUrl: 'http://api-b' },
        ],
      }
      mockedLoadConfig.mockReturnValue(mockConfig)
      mockedGetProjectList.mockReturnValue(mockConfig.projects)

      const promise = startAgent({ project: 'mbc/PROJ_A' })
      await jest.advanceTimersByTimeAsync(100)
      await promise

      // Only PROJ_A should be forked
      expect(mockForkProject).toHaveBeenCalledTimes(1)
      expect(mockForkProject).toHaveBeenCalledWith(
        expect.objectContaining({ projectCode: 'PROJ_A', tenantCode: 'mbc' }),
        expect.any(String),
        expect.any(Object),
      )
    })

    it('should call process.exit(1) when --project has no slash (tenantCode is required)', async () => {
      const mockConfig = {
        agentId: 'multi-agent',
        createdAt: '2024-01-01',
        projects: [
          { tenantCode: 'mbc', projectCode: 'PROJ_A', token: 'token-a', apiUrl: 'http://api-a' },
          { tenantCode: 'mbc', projectCode: 'PROJ_B', token: 'token-b', apiUrl: 'http://api-b' },
        ],
      }
      mockedLoadConfig.mockReturnValue(mockConfig)
      mockedGetProjectList.mockReturnValue(mockConfig.projects)

      await expect(startAgent({ project: 'PROJ_A' })).rejects.toThrow('process.exit called')
      expect(exitSpy).toHaveBeenCalledWith(1)
    })

    it('should call process.exit(1) when --project has no matching project', async () => {
      const mockConfig = {
        agentId: 'multi-agent',
        createdAt: '2024-01-01',
        projects: [
          { tenantCode: 'mbc', projectCode: 'PROJ_A', token: 'token-a', apiUrl: 'http://api-a' },
        ],
      }
      mockedLoadConfig.mockReturnValue(mockConfig)
      mockedGetProjectList.mockReturnValue(mockConfig.projects)

      await expect(startAgent({ project: 'mbc/NONEXISTENT' })).rejects.toThrow('process.exit called')
      expect(exitSpy).toHaveBeenCalledWith(1)
    })
  })

  it('should call process.exit(1) when agent is already running', async () => {
    const { isAlreadyRunning, readPidFile } = require('../src/pid-manager')
    isAlreadyRunning.mockReturnValue(true)
    readPidFile.mockReturnValue({ pid: 12345, startedAt: new Date().toISOString() })

    await expect(startAgent({})).rejects.toThrow('process.exit called')

    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('12345'),
    )
  })

  it('should log info message when cleanupStaleSandboxes removes at least one dir', async () => {
    const { TerminalSession } = require('../src/terminal/terminal-session')
    TerminalSession.cleanupStaleSandboxes.mockReturnValue(3)
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Cleaned up 3 stale terminal-sandbox dir(s)'),
    )
  })

  it('should log warning when cleanupStaleSandboxes throws', async () => {
    const { TerminalSession } = require('../src/terminal/terminal-session')
    TerminalSession.cleanupStaleSandboxes.mockImplementation(() => { throw new Error('cleanup failed') })
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clean up stale terminal-sandbox dirs'),
    )
  })

  // Regression test for the ENOSPC bug: agent-runner's startup sequence must
  // also sweep orphaned server-setup temp dirs (which hold SSH private
  // keys), the same way it already does for `terminal-sandbox-*` above.
  // Without this, a resident agent process killed mid-`server_setup_exec`
  // (SIGKILL/OOM/crash) leaves its private-key-holding temp dir behind
  // forever, and these accumulate across the agent's long uptime until /tmp
  // runs out of space (mkdtemp then fails with ENOSPC).
  it('★ 起動時、エージェントやワーカーを起動する（＝能力を申告する）前に RDP の信頼ストアを用意する', async () => {
    const { prepareRdpTrustedCaStore } = require('../src/rdp/rdp-trusted-ca')
    prepareRdpTrustedCaStore.mockClear()
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(prepareRdpTrustedCaStore).toHaveBeenCalledTimes(1)
    expect(prepareRdpTrustedCaStore.mock.invocationCallOrder[0]).toBeLessThan(
      mockedLoadConfig.mock.invocationCallOrder[0],
    )
  })

  it('RDP の信頼ストアの用意で例外が出ても起動を続ける', async () => {
    const { prepareRdpTrustedCaStore } = require('../src/rdp/rdp-trusted-ca')
    prepareRdpTrustedCaStore.mockImplementationOnce(() => { throw new Error('boom') })
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to prepare the RDP trust store: boom'))
  })

  it('should call cleanupStaleServerSetupDirs on startup', async () => {
    const { cleanupStaleServerSetupDirs } = require('../src/server-setup/server-setup-runner')
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(cleanupStaleServerSetupDirs).toHaveBeenCalled()
  })

  it('should log info message when cleanupStaleServerSetupDirs removes at least one dir', async () => {
    const { cleanupStaleServerSetupDirs } = require('../src/server-setup/server-setup-runner')
    cleanupStaleServerSetupDirs.mockReturnValue(2)
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Cleaned up 2 stale server-setup dir(s)'),
    )
  })

  it('should log warning when cleanupStaleServerSetupDirs throws', async () => {
    const { cleanupStaleServerSetupDirs } = require('../src/server-setup/server-setup-runner')
    cleanupStaleServerSetupDirs.mockImplementation(() => { throw new Error('cleanup failed') })
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Failed to clean up stale server-setup dirs'),
    )
  })

  it('should hot-remove project when config watcher detects removed project', async () => {
    const mockStopProject = jest.fn().mockResolvedValue(undefined)
    const { ChildProcessManager } = require('../src/child-process-manager')
    ChildProcessManager.mockImplementation(() => ({
      forkProject: mockForkProject,
      stopAll: mockStopAll,
      stopProject: mockStopProject,
      sendUpdateToAll: jest.fn(),
      sendTokenUpdate: mockSendTokenUpdate,
      getRunningCount: jest.fn().mockReturnValue(0),
      isAnyBusy: jest.fn().mockResolvedValue(false),
    }))

    const mockConfig = {
      agentId: 'multi-agent',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'token-a', apiUrl: 'http://api-a' },
        { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    const removedProject = { tenantCode: 'mbc', projectCode: 'proj-b', token: 'token-b', apiUrl: 'http://api-b' }
    capturedConfigCallbacks.onProjectRemoved!(removedProject as unknown as string)

    expect(mockStopProject).toHaveBeenCalledWith(removedProject)
  })

  it('invokes stopWithWatcher (lines 176-177) when shutdown signal fires after runSingleProject', async () => {
    // runSingleProject registers stopWithWatcher as the shutdown callback.
    // We need to fire the SIGINT handler that was registered by setupShutdownHandlers
    // so that stopWithWatcher() runs, covering lines 176-177.
    mockedLoadConfig.mockReturnValue(null)

    // Non-throwing exit so the shutdown promise resolves normally
    exitSpy.mockRestore()
    exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    const promise = startAgent({
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    // Fire the SIGINT handler — this calls shutdown() → stopWithWatcher() → lines 176-177
    const sigintHandlers = processHandlers.get('SIGINT') ?? []
    expect(sigintHandlers.length).toBeGreaterThan(0)
    sigintHandlers.forEach((h) => void h())

    // Allow the async shutdown to flush (fake timers are active — use microtask flush)
    await jest.advanceTimersByTimeAsync(0)
    await Promise.resolve()

    expect(exitSpy).toHaveBeenCalledWith(0)
  })
})

describe('getSystemInfo', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('should return system info with valid fields', () => {
    const info = getSystemInfo()
    expect(info.platform).toBe(os.platform())
    expect(info.arch).toBe(os.arch())
    expect(typeof info.cpuUsage).toBe('number')
    expect(info.cpuUsage).toBeGreaterThanOrEqual(0)
    expect(typeof info.memoryUsage).toBe('number')
    expect(info.memoryUsage).toBeGreaterThan(0)
    expect(info.memoryUsage).toBeLessThanOrEqual(100)
    expect(typeof info.uptime).toBe('number')
    expect(info.uptime).toBeGreaterThan(0)
  })

  it('should handle zero CPUs gracefully', () => {
    mockedCpus.mockReturnValue([])
    const info = getSystemInfo()
    expect(info.cpuUsage).toBe(0)
  })
})

describe('getLocalIpAddress', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('should return undefined when only internal interfaces exist', () => {
    mockedNetworkInterfaces.mockReturnValue({
      lo: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
    })
    expect(getLocalIpAddress()).toBeUndefined()
  })

  it('should skip IPv6 interfaces', () => {
    mockedNetworkInterfaces.mockReturnValue({
      eth0: [
        {
          address: 'fe80::1',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          mac: '00:00:00:00:00:01',
          internal: false,
          cidr: 'fe80::1/64',
          scopeid: 0,
        },
      ],
    })
    expect(getLocalIpAddress()).toBeUndefined()
  })
})

describe('startProjectAgent', () => {
  let mockClient: {
    register: jest.Mock
    heartbeat: jest.Mock
    getPendingCommands: jest.Mock
    getCommand: jest.Mock
    submitResult: jest.Mock
    getVersionInfo: jest.Mock
    getConfig: jest.Mock
    updateToken: jest.Mock
    setTenantCode: jest.Mock
    setProjectCode: jest.Mock
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockClient = {
      register: jest.fn().mockResolvedValue({ agentId: 'test-id', tenantCode: 'test-tenant', appsyncUrl: 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql', appsyncApiKey: 'da2-testkey123', transportMode: 'realtime' }),
      heartbeat: jest.fn().mockResolvedValue({ success: true }),
      getPendingCommands: jest.fn().mockResolvedValue([]),
      getCommand: jest.fn(),
      submitResult: jest.fn().mockResolvedValue(undefined),
      getAssignmentGeneration: jest.fn(),
      getServerSetupInstanceId: jest.fn(),
      clearAssignment: jest.fn(),
      getVersionInfo: jest.fn().mockResolvedValue({ latestVersion: '0.0.1', minimumVersion: '0.0.0', channel: 'latest', channels: {} }),
      getConfig: jest.fn().mockResolvedValue({ chatMode: 'agent', defaultAgentChatMode: 'claude_code' }),
      updateToken: jest.fn(),
      setTenantCode: jest.fn(),
      setProjectCode: jest.fn(),
    }
    ;(ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(
      () => mockClient as unknown as ApiClient,
    )
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const project = { tenantCode: 'mbc', projectCode: 'test-proj', token: 'tok', apiUrl: 'http://api' }
  const intervals = { pollInterval: 5000, heartbeatInterval: 30000 }

  it('should log retry warning and keep heartbeat dormant when registration fails', async () => {
    mockClient.register.mockRejectedValue(new Error('Network error'))

    const agent = startProjectAgent(project, 'agent-1', intervals)

    // Let registerAndStart run
    await jest.advanceTimersByTimeAsync(100)

    // t() returns the key when translations are not loaded (logger is mocked)
    expect(logger.warn).toHaveBeenCalledWith('runner.registerStartedFailing')

    // Heartbeat/poll must stay dormant while registration has not succeeded yet.
    mockClient.heartbeat.mockClear()
    mockClient.getPendingCommands.mockClear()
    await jest.advanceTimersByTimeAsync(30_000)

    expect(mockClient.heartbeat).not.toHaveBeenCalled()
    expect(mockClient.getPendingCommands).not.toHaveBeenCalled()

    agent.stop()
  })

  it('should log warning when heartbeat fails', async () => {
    mockClient.heartbeat.mockRejectedValue(new Error('Heartbeat timeout'))

    const agent = startProjectAgent(project, 'agent-1', intervals)

    // Let registerAndStart run (includes initial heartbeat)
    await jest.advanceTimersByTimeAsync(100)

    expect(logger.warn).toHaveBeenCalledWith('runner.heartbeatFailed')

    agent.stop()
  })

  it('should execute commands via subscription and submit results', async () => {
    mockClient.getCommand.mockResolvedValue({
      commandId: 'cmd-1',
      type: 'execute_command',
      payload: { command: 'echo hi' },
    })
    mockedExecuteCommand.mockResolvedValue({ success: true, data: 'hi' })

    const agent = startProjectAgent(project, 'agent-1', intervals)

    // Let registerAndStart run
    await jest.advanceTimersByTimeAsync(100)

    // Get the subscriber mock instance and trigger a notification
    const MockAppSyncSubscriber = AppSyncSubscriber as jest.MockedClass<typeof AppSyncSubscriber>
    const subscriberInstance = MockAppSyncSubscriber.mock.results[0]?.value
    const onMessage = subscriberInstance.subscribe.mock.calls[0][1] as (notification: Record<string, unknown>) => void
    onMessage({
      id: 'notif-1',
      table: 'commands',
      pk: 'CMD#123',
      sk: 'CMD#123',
      tenantCode: 'test-tenant',
      action: 'agent-command',
      content: { commandId: 'cmd-1', type: 'execute_command', tenantCode: 'test-tenant', projectCode: 'test-proj' },
    })

    await jest.advanceTimersByTimeAsync(100)

    expect(mockClient.getCommand).toHaveBeenCalledWith('cmd-1', 'test-id')
    expect(mockedExecuteCommand).toHaveBeenCalledWith('execute_command', { command: 'echo hi' }, expect.objectContaining({ commandId: 'cmd-1', client: mockClient, serverConfig: expect.any(Object), agentId: 'test-id' }))
    expect(mockClient.submitResult).toHaveBeenCalledWith('cmd-1', { success: true, data: 'hi' }, 'test-id')

    agent.stop()
  })

  it('keeps the real result queued when submitting it fails (never overwrites it with a transport error)', async () => {
    // The outer catch turns whatever it receives into `{success:false, error}`
    // and persists it. If the success path rethrew a transport error, that
    // failure would overwrite the real result on disk and make it
    // unrecoverable even after a restart.
    const { savePendingResult } = require('../src/pending-result-store')
    ;(savePendingResult as jest.Mock).mockClear()
    mockClient.getCommand.mockResolvedValue({
      commandId: 'cmd-keep',
      type: 'execute_command',
      payload: { command: 'echo hi' },
    })
    mockClient.submitResult.mockRejectedValue(new Error('network down'))

    const agent = startProjectAgent(project, 'agent-1', intervals)
    await jest.advanceTimersByTimeAsync(100)

    const MockAppSyncSubscriber = AppSyncSubscriber as jest.MockedClass<typeof AppSyncSubscriber>
    const subscriberInstance = MockAppSyncSubscriber.mock.results[0]?.value
    const onMessage = subscriberInstance.subscribe.mock.calls[0][1] as (notification: Record<string, unknown>) => void
    onMessage({
      id: 'notif-keep',
      table: 'commands',
      pk: 'CMD#keep',
      sk: 'CMD#keep',
      tenantCode: 'test-tenant',
      action: 'agent-command',
      content: { commandId: 'cmd-keep', type: 'execute_command', tenantCode: 'test-tenant', projectCode: 'test-proj' },
    })
    await jest.advanceTimersByTimeAsync(200)

    const saved = (savePendingResult as jest.Mock).mock.calls.filter(
      (c) => c[0] === 'cmd-keep',
    )
    expect(saved.length).toBeGreaterThan(0)
    // Every persisted result for this command must be the real one — never a
    // synthesized transport failure.
    for (const call of saved) {
      expect(call[2]).not.toMatchObject({ success: false, error: 'network down' })
    }

    agent.stop()
  })

  it('should handle command execution error and log resultSendFailed', async () => {
    mockClient.getCommand.mockRejectedValue(new Error('Command fetch failed'))
    mockClient.submitResult.mockRejectedValue(new Error('Submit failed'))

    const agent = startProjectAgent(project, 'agent-1', intervals)

    await jest.advanceTimersByTimeAsync(100)

    // Get the subscriber mock instance and trigger a notification
    const MockAppSyncSubscriber = AppSyncSubscriber as jest.MockedClass<typeof AppSyncSubscriber>
    const subscriberInstance = MockAppSyncSubscriber.mock.results[0]?.value
    const onMessage = subscriberInstance.subscribe.mock.calls[0][1] as (notification: Record<string, unknown>) => void
    onMessage({
      id: 'notif-err',
      table: 'commands',
      pk: 'CMD#123',
      sk: 'CMD#123',
      tenantCode: 'test-tenant',
      action: 'agent-command',
      content: { commandId: 'cmd-2', type: 'execute_command', tenantCode: 'test-tenant', projectCode: 'test-proj' },
    })

    await jest.advanceTimersByTimeAsync(100)

    expect(logger.error).toHaveBeenCalledWith('runner.commandError')
    expect(logger.error).toHaveBeenCalledWith('runner.resultSendFailed')

    agent.stop()
  })

  it('should clear timers on stop()', async () => {
    const agent = startProjectAgent(project, 'agent-1', intervals)

    await jest.advanceTimersByTimeAsync(100)

    agent.stop()

    // Reset mocks after stop
    mockClient.heartbeat.mockClear()
    mockClient.getPendingCommands.mockClear()

    // Advance past intervals — should NOT fire
    await jest.advanceTimersByTimeAsync(60000)

    expect(mockClient.heartbeat).not.toHaveBeenCalled()
    expect(mockClient.getPendingCommands).not.toHaveBeenCalled()
  })
})

describe('setupShutdownHandlers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('should register SIGINT and SIGTERM handlers', () => {
    const processOnSpy = jest.spyOn(process, 'on')
    const agents = [{ stop: jest.fn() }]

    setupShutdownHandlers({ kind: 'agents', agents })

    expect(processOnSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function))
    expect(processOnSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function))

    processOnSpy.mockRestore()
  })

  it('should only execute shutdown once when both SIGINT and SIGTERM fire', async () => {
    let sigintHandler: (() => void) | undefined
    let sigtermHandler: (() => void) | undefined
    const processOnSpy = jest.spyOn(process, 'on').mockImplementation((event, handler) => {
      if (event === 'SIGINT') {
        sigintHandler = handler as () => void
      } else if (event === 'SIGTERM') {
        sigtermHandler = handler as () => void
      }
      return process
    })
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    const agents = [{ stop: jest.fn() }]
    setupShutdownHandlers({ kind: 'agents', agents })

    // Fire both signals simultaneously
    sigintHandler!()
    sigtermHandler!()

    // Wait for async shutdown
    await new Promise((resolve) => setTimeout(resolve, 10))

    // stop should be called only once
    expect(agents[0].stop).toHaveBeenCalledTimes(1)
    expect(exitSpy).toHaveBeenCalledTimes(1)

    processOnSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('should call stop on all agents and exit(0) when signal fires', async () => {
    let sigintHandler: (() => void) | undefined
    const processOnSpy = jest.spyOn(process, 'on').mockImplementation((event, handler) => {
      if (event === 'SIGINT') {
        sigintHandler = handler as () => void
      }
      return process
    })
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    const agents = [{ stop: jest.fn() }, { stop: jest.fn() }]
    setupShutdownHandlers({ kind: 'agents', agents })

    // Invoke the SIGINT handler (now wraps an async function)
    expect(sigintHandler).toBeDefined()
    sigintHandler!()

    // Wait for the async shutdown to complete
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(agents[0].stop).toHaveBeenCalled()
    expect(agents[1].stop).toHaveBeenCalled()
    expect(exitSpy).toHaveBeenCalledWith(0)

    processOnSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('should call processManager.stopAll when processManager is provided', async () => {
    const { ChildProcessManager } = require('../src/child-process-manager')
    const pm = new ChildProcessManager()

    let sigintHandler: (() => void) | undefined
    const processOnSpy = jest.spyOn(process, 'on').mockImplementation((event, handler) => {
      if (event === 'SIGINT') {
        sigintHandler = handler as () => void
      }
      return process
    })
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => undefined as never)

    setupShutdownHandlers({ kind: 'processManager', processManager: pm })

    sigintHandler!()

    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(mockStopAll).toHaveBeenCalled()
    expect(exitSpy).toHaveBeenCalledWith(0)

    processOnSpy.mockRestore()
    exitSpy.mockRestore()
  })
})

describe('自動アップデートの起動判定', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  const K8S_ENV = 'KUBERNETES_SERVICE_HOST'
  let originalK8sHost: string | undefined

  beforeEach(() => {
    originalK8sHost = process.env[K8S_ENV]
    delete process.env[K8S_ENV]
  })

  afterEach(() => {
    if (originalK8sHost === undefined) {
      delete process.env[K8S_ENV]
    } else {
      process.env[K8S_ENV] = originalK8sHost
    }
  })

  it('単一プロジェクト起動でもローカル設定の有効化が反映される', async () => {
    // 以前は runSingleProject が initAutoUpdater へ config を渡さず undefined 固定だったため、
    // --token / 環境変数起動（＝コンテナ経路）ではローカル設定が一切効かなかった。
    const { startAutoUpdater } = require('../src/auto-updater')
    mockedLoadConfig.mockReturnValue({
      agentId: 'agent-1',
      createdAt: '2024-01-01',
      autoUpdate: { enabled: true, autoRestart: true, channel: 'latest' },
      projects: [],
    })

    const promise = startAgent({ token: 'cli-token', apiUrl: 'http://cli-api' })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalled()
    const gate = (startAutoUpdater as jest.Mock).mock.calls[0][5] as () => Promise<boolean>
    // サーバー設定は取得できない（自動モック）ため、ローカル設定の有効化が効く。
    await expect(gate()).resolves.toBe(true)
  })

  it('ローカル設定が無効なら、ゲートは実行を許可しない', async () => {
    // タイマー自体は作る（サーバー設定を毎回読み直し、管理画面で ON にされたら
    // 再起動なしで反映するため）。実際に更新するかどうかはゲートが決める。
    const { startAutoUpdater } = require('../src/auto-updater')
    mockedLoadConfig.mockReturnValue({
      agentId: 'agent-1',
      createdAt: '2024-01-01',
      autoUpdate: { enabled: false, autoRestart: true, channel: 'latest' },
      projects: [],
    })

    const promise = startAgent({ token: 'cli-token', apiUrl: 'http://cli-api' })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).toHaveBeenCalled()
    const gate = (startAutoUpdater as jest.Mock).mock.calls[0][5] as () => Promise<boolean>
    // サーバー設定を返さないクライアント（自動モック）なので、サーバー層は
    // 「未設定＝無効」と判定され、ローカル設定の無効と合わせて実行されない。
    await expect(gate()).resolves.toBe(false)
  })

  it('CLI で明示的に無効化されていればタイマーごと作らない', async () => {
    const { startAutoUpdater } = require('../src/auto-updater')
    mockedLoadConfig.mockReturnValue({
      agentId: 'agent-1',
      createdAt: '2024-01-01',
      autoUpdate: { enabled: true, autoRestart: true, channel: 'latest' },
      projects: [],
    })

    const promise = startAgent({
      autoUpdate: false,
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).not.toHaveBeenCalled()
  })

  it('Kubernetes 上では、明示的に有効化されていても自動アップデートを起動しない', async () => {
    process.env[K8S_ENV] = '10.43.0.1'
    const { startAutoUpdater } = require('../src/auto-updater')
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      autoUpdate: true,
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(startAutoUpdater).not.toHaveBeenCalled()
  })

  it('Kubernetes 上で有効化されていた場合は、理由を警告ログに残す', async () => {
    process.env[K8S_ENV] = '10.43.0.1'
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      autoUpdate: true,
      token: 'cli-token',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    const warned = (logger.warn as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n')
    expect(warned).toMatch(/Kubernetes/)
    expect(warned).toMatch(/image tag/i)
  })

  it('Kubernetes 上でも、そもそも無効なら警告は出さない', async () => {
    process.env[K8S_ENV] = '10.43.0.1'
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({ token: 'cli-token', apiUrl: 'http://cli-api' })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    const warned = (logger.warn as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n')
    expect(warned).not.toMatch(/Kubernetes/)
  })
})

describe('resolveAutoUpdateConfig', () => {
  it('should use detected channel from AGENT_VERSION when no explicit channel', () => {
    const expectedChannel = detectChannelFromVersion(AGENT_VERSION)
    const result = resolveAutoUpdateConfig({})
    expect(result.channel).toBe(expectedChannel)
    expect(result.autoRestart).toBe(true)
  })

  it('自動アップデートは既定で無効（opt-in）', () => {
    expect(resolveAutoUpdateConfig({}).enabled).toBe(false)
  })

  it('ローカル設定で明示的に有効化されていれば有効', () => {
    const result = resolveAutoUpdateConfig(
      {},
      { autoUpdate: { enabled: true, autoRestart: true, channel: 'latest' } },
    )
    expect(result.enabled).toBe(true)
  })

  it('ローカル設定で明示的に無効化されていれば無効', () => {
    const result = resolveAutoUpdateConfig(
      {},
      { autoUpdate: { enabled: false, autoRestart: true, channel: 'latest' } },
    )
    expect(result.enabled).toBe(false)
  })

  it('CLI の --auto-update はローカル設定の無効化より優先される', () => {
    const result = resolveAutoUpdateConfig(
      { autoUpdate: true },
      { autoUpdate: { enabled: false, autoRestart: true, channel: 'latest' } },
    )
    expect(result.enabled).toBe(true)
  })

  it('CLI の --no-auto-update はローカル設定の有効化より優先される', () => {
    const result = resolveAutoUpdateConfig(
      { autoUpdate: false },
      { autoUpdate: { enabled: true, autoRestart: true, channel: 'latest' } },
    )
    expect(result.enabled).toBe(false)
  })

  it('should prefer CLI updateChannel over detected channel', () => {
    const result = resolveAutoUpdateConfig({ updateChannel: 'beta' })
    expect(result.channel).toBe('beta')
  })

  it('should prefer config channel over detected channel', () => {
    const result = resolveAutoUpdateConfig({}, { autoUpdate: { enabled: true, autoRestart: true, channel: 'alpha' } })
    expect(result.channel).toBe('alpha')
  })

  it('should prefer CLI updateChannel over config channel', () => {
    const result = resolveAutoUpdateConfig(
      { updateChannel: 'beta' },
      { autoUpdate: { enabled: true, autoRestart: true, channel: 'alpha' } },
    )
    expect(result.channel).toBe('beta')
  })

  it('should disable auto-update when autoUpdate is false', () => {
    const result = resolveAutoUpdateConfig({ autoUpdate: false })
    expect(result.enabled).toBe(false)
  })
})

describe('extractTokenId', () => {
  it('should extract tokenId from valid token format', () => {
    expect(extractTokenId('mbc:abc-123-uuid:raw-secret-token')).toBe('abc-123-uuid')
  })

  it('should return undefined when token has more than 3 parts (invalid format)', () => {
    expect(extractTokenId('tenant:token-id:raw:token:with:colons')).toBeUndefined()
  })

  it('should return undefined when token has fewer than 3 parts', () => {
    expect(extractTokenId('tenant:tokenId')).toBeUndefined()
  })

  it('should return undefined when token has no colons', () => {
    expect(extractTokenId('invalidtoken')).toBeUndefined()
  })

  it('should return empty string when tokenId part is empty', () => {
    expect(extractTokenId('tenant::rawtoken')).toBe('')
  })
})

describe('startAgent tokenId-based agentId', () => {
  let mockRegister: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('process.exit called')
    })
    jest.spyOn(process, 'on').mockImplementation((() => process) as typeof process.on)
    jest.useFakeTimers()

    mockRegister = jest.fn().mockResolvedValue({ agentId: 'test-id', tenantCode: 'test-tenant', appsyncUrl: 'https://example.appsync-api.ap-northeast-1.amazonaws.com/graphql', appsyncApiKey: 'da2-testkey123', transportMode: 'realtime' })
    const mockInstance = {
      register: mockRegister,
      heartbeat: jest.fn().mockResolvedValue({ success: true }),
      getPendingCommands: jest.fn().mockResolvedValue([]),
      getCommand: jest.fn(),
      submitResult: jest.fn(),
      getAssignmentGeneration: jest.fn(),
      getServerSetupInstanceId: jest.fn(),
      clearAssignment: jest.fn(),
      getVersionInfo: jest.fn().mockResolvedValue({ latestVersion: '0.0.1', minimumVersion: '0.0.0', channel: 'latest', channels: {} }),
      getConfig: jest.fn().mockResolvedValue({ chatMode: 'agent', defaultAgentChatMode: 'claude_code' }),
      updateToken: jest.fn(),
      setTenantCode: jest.fn(),
      setProjectCode: jest.fn(),
    }
    ;(ApiClient as jest.MockedClass<typeof ApiClient>).mockImplementation(() => mockInstance as unknown as ApiClient)
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('should use tokenId from CLI token as agentId in register call', async () => {
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'mbc:cli-token-id:raw-secret',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    // register is called with tokenId as agentId
    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'cli-token-id' }),
    )
  })

  it('should use tokenId from env token as agentId in register call', async () => {
    const saved = process.env[ENV_VARS.TOKEN]
    const savedUrl = process.env[ENV_VARS.API_URL]
    process.env[ENV_VARS.TOKEN] = 'tenant:env-token-id:raw-secret'
    process.env[ENV_VARS.API_URL] = 'http://env-api'
    try {
      mockedLoadConfig.mockReturnValue(null)

      const promise = startAgent({})
      await jest.advanceTimersByTimeAsync(100)
      await promise

      expect(mockRegister).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: 'env-token-id' }),
      )
    } finally {
      if (saved === undefined) delete process.env[ENV_VARS.TOKEN]
      else process.env[ENV_VARS.TOKEN] = saved
      if (savedUrl === undefined) delete process.env[ENV_VARS.API_URL]
      else process.env[ENV_VARS.API_URL] = savedUrl
    }
  })

  it('should use tokenId from config project token as agentId in forkProject', async () => {
    const mockConfig = {
      agentId: 'ignored-agent-id',
      createdAt: '2024-01-01',
      projects: [
        { tenantCode: 'mbc', projectCode: 'proj-a', token: 'mbc:config-token-id:raw-secret', apiUrl: 'http://api-a' },
      ],
    }
    mockedLoadConfig.mockReturnValue(mockConfig)
    mockedGetProjectList.mockReturnValue(mockConfig.projects)

    const promise = startAgent({})
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(mockForkProject).toHaveBeenCalledWith(
      expect.any(Object),
      'config-token-id',
      expect.any(Object),
    )
  })

  it('should fall back to hostname when CLI token has no colons', async () => {
    mockedLoadConfig.mockReturnValue(null)

    const promise = startAgent({
      token: 'legacy-token-without-colons',
      apiUrl: 'http://cli-api',
    })
    await jest.advanceTimersByTimeAsync(100)
    await promise

    expect(mockRegister).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: os.hostname() }),
    )
  })
})
