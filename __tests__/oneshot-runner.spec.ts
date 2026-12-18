/**
 * Tests for src/oneshot-runner.ts
 *
 * The oneshot runner is the ECS-container entry flow:
 *   getCommand -> executeCommand -> submitResult -> exit code
 * with no register/heartbeat/AppSync involvement.
 */

jest.mock('../src/logger', () => ({
  logger: {
    info: jest.fn(),
    success: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}))

const mockGetCommand = jest.fn()
const mockSubmitResult = jest.fn()
const mockRestoreServerSetupInstance = jest.fn()
const mockSetTenantCode = jest.fn()
const mockSetProjectCode = jest.fn()
const mockApiClientCtor = jest.fn()

jest.mock('../src/api-client', () => ({
  ApiClient: class {
    getCommand = mockGetCommand
    submitResult = mockSubmitResult
    getServerSetupInstanceId = jest.fn(() => "setup-instance")
    restoreServerSetupInstance = mockRestoreServerSetupInstance
    setTenantCode = mockSetTenantCode
    setProjectCode = mockSetProjectCode
    constructor(...args: unknown[]) {
      mockApiClientCtor(...args)
    }
  },
}))

const mockExecuteCommand = jest.fn()
jest.mock('../src/commands', () => ({
  executeCommand: (...args: unknown[]) => mockExecuteCommand(...args),
}))

const mockLoadPendingResults = jest.fn(() => [])
const mockSavePendingResult = jest.fn(() => true)
const mockRemovePendingResult = jest.fn()
jest.mock('../src/pending-result-store', () => ({
  loadPendingResults: () => mockLoadPendingResults(),
  savePendingResult: (...args: unknown[]) => mockSavePendingResult(...args),
  removePendingResult: (...args: unknown[]) => mockRemovePendingResult(...args),
}))

import { readOneshotEnv, runOneshot, runOneshotFromEnv } from '../src/oneshot-runner'
import { logger } from '../src/logger'

const SECRET_TOKEN = 'oneshot-token-secret'

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    COMMAND_ID: 'cmd-123',
    AGENT_ID: 'ecs-agent-1',
    TENANT_CODE: 'mbc',
    PROJECT_CODE: 'MBC_01',
    API_BASE_URL: 'https://api.example.com',
    AGENT_ONESHOT_TOKEN: SECRET_TOKEN,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetCommand.mockResolvedValue({
    commandId: 'cmd-123',
    type: 'execute_command',
    payload: { command: 'echo hello' },
    status: 'PENDING',
    createdAt: 1,
  })
  mockExecuteCommand.mockResolvedValue({ success: true, data: { stdout: 'hello' } })
  mockSubmitResult.mockResolvedValue(undefined)
})

describe('readOneshotEnv', () => {
  it('returns the parsed environment', () => {
    expect(readOneshotEnv(validEnv())).toEqual({
      commandId: 'cmd-123',
      agentId: 'ecs-agent-1',
      tenantCode: 'mbc',
      projectCode: 'MBC_01',
      apiBaseUrl: 'https://api.example.com',
      token: SECRET_TOKEN,
    })
  })

  it('throws listing every missing variable', () => {
    expect(() => readOneshotEnv(validEnv({ COMMAND_ID: undefined, AGENT_ONESHOT_TOKEN: '' })))
      .toThrow('Oneshot mode requires environment variables: COMMAND_ID, AGENT_ONESHOT_TOKEN')
  })
})

describe('runOneshot', () => {
  it('persists server setup results and retries completion without executing again', async () => {
    mockGetCommand.mockResolvedValueOnce({commandId: 'cmd-123', type: 'server_setup_exec', payload: {}})
    const result = {success: true, data: 'done', serverSetupConfigurationCompletion: {executionId: 'exec-1', evidence: {kind: 'completed', sshHostId: 'host-1', processClosed: true}}}
    mockExecuteCommand.mockResolvedValueOnce(result)
    mockSubmitResult.mockRejectedValueOnce(new Error('lost completion response')).mockResolvedValueOnce(undefined)
    expect(await runOneshot(validEnv())).toBe(0)
    expect(mockSavePendingResult).toHaveBeenCalledWith('cmd-123', 'ecs-agent-1', result, 'https://api.example.com', SECRET_TOKEN, 'mbc', undefined, 'setup-instance')
    expect(mockSubmitResult).toHaveBeenCalledTimes(2)
    expect(mockExecuteCommand).toHaveBeenCalledTimes(1)
    expect(mockRemovePendingResult).toHaveBeenCalledWith('cmd-123')
  })
  it('recovers a persisted oneshot result before attempting command retrieval', async () => {
    const result = {success: true, data: 'done'}
    mockLoadPendingResults.mockReturnValueOnce([{commandId: 'cmd-123', agentId: 'ecs-agent-1', tenantCode: 'mbc', apiUrl: 'https://api.example.com', token: SECRET_TOKEN, serverSetupInstanceId: 'old-instance', result}] as never)
    expect(await runOneshot(validEnv())).toBe(0)
    expect(mockGetCommand).not.toHaveBeenCalled()
    expect(mockRestoreServerSetupInstance).toHaveBeenCalledWith('cmd-123', 'old-instance')
    expect(mockExecuteCommand).not.toHaveBeenCalled()
    expect(mockSubmitResult).toHaveBeenCalledWith('cmd-123', result, 'ecs-agent-1')
  })

  it('fetches, executes, submits, and returns 0 on success', async () => {
    const code = await runOneshot(validEnv())

    expect(code).toBe(0)
    // oneshot は稼働枠を持たないため、レプリカ識別ヘッダーを送らないクライアントを使う
    // （送るとサーバー側のクレーム機構に巻き込まれ、コマンド取得が常に 409 になる）
    expect(mockApiClientCtor).toHaveBeenCalledWith(
      'https://api.example.com',
      SECRET_TOKEN,
      { withoutReplicaIdentity: true },
    )
    expect(mockSetTenantCode).toHaveBeenCalledWith('mbc')
    expect(mockSetProjectCode).toHaveBeenCalledWith('MBC_01')
    expect(mockGetCommand).toHaveBeenCalledWith('cmd-123', 'ecs-agent-1')
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      'execute_command',
      // cwd is pinned to the container working dir when the payload omits it
      { command: 'echo hello', cwd: '/workspace' },
      expect.objectContaining({
        commandId: 'cmd-123',
        agentId: 'ecs-agent-1',
        tenantCode: 'mbc',
        // e2e_test persists under the agent's own project; it must not depend
        // on a config sync (which oneshot never performs).
        projectCode: 'MBC_01',
      }),
    )
    expect(mockSubmitResult).toHaveBeenCalledWith(
      'cmd-123',
      { success: true, data: { stdout: 'hello' } },
      'ecs-agent-1',
    )
  })

  it('returns 1 with a clear fatal error when env vars are missing', async () => {
    const code = await runOneshot(validEnv({ API_BASE_URL: undefined }))

    expect(code).toBe(1)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('API_BASE_URL'))
    expect(mockApiClientCtor).not.toHaveBeenCalled()
    expect(mockGetCommand).not.toHaveBeenCalled()
  })

  it('preserves an explicit cwd from the command payload', async () => {
    mockGetCommand.mockResolvedValue({
      commandId: 'cmd-123',
      type: 'execute_command',
      payload: { command: 'ls', cwd: '/srv/app' },
      status: 'PENDING',
      createdAt: 1,
    })

    await runOneshot(validEnv())

    expect(mockExecuteCommand).toHaveBeenCalledWith(
      'execute_command',
      { command: 'ls', cwd: '/srv/app' },
      expect.anything(),
    )
  })

  it('allows server_setup_exec (Phase 3: server setup execution via ECS oneshot)', async () => {
    mockGetCommand.mockResolvedValue({
      commandId: 'cmd-123',
      type: 'server_setup_exec',
      payload: { executionId: 'exec-1', sshHostId: 'host-1', steps: [] },
      status: 'PENDING',
      createdAt: 1,
    })

    const code = await runOneshot(validEnv())

    expect(code).toBe(0)
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      'server_setup_exec',
      expect.objectContaining({ executionId: 'exec-1', sshHostId: 'host-1' }),
      expect.objectContaining({ commandId: 'cmd-123', agentId: 'ecs-agent-1' }),
    )
  })

  it('allows ssh_exec (Tailscale SSH support via ECS oneshot — see admin-docs ssh-tailscale-support.md)', async () => {
    mockGetCommand.mockResolvedValue({
      commandId: 'cmd-123',
      type: 'ssh_exec',
      payload: { sshHostId: 'host-1', command: 'uptime' },
      status: 'PENDING',
      createdAt: 1,
    })

    const code = await runOneshot(validEnv())

    expect(code).toBe(0)
    expect(mockExecuteCommand).toHaveBeenCalledWith(
      'ssh_exec',
      expect.objectContaining({ sshHostId: 'host-1', command: 'uptime' }),
      expect.objectContaining({ commandId: 'cmd-123', agentId: 'ecs-agent-1' }),
    )
  })

  it.each(['chat', 'e2e_test', 'file_read', 'ecs_launch'])(
    'rejects the unsupported command type "%s" up front and returns 1',
    async (type) => {
      mockGetCommand.mockResolvedValue({
        commandId: 'cmd-123',
        type,
        payload: {},
        status: 'PENDING',
        createdAt: 1,
      })

      const code = await runOneshot(validEnv())

      expect(code).toBe(1)
      expect(mockExecuteCommand).not.toHaveBeenCalled()
      expect(mockSubmitResult).toHaveBeenCalledWith(
        'cmd-123',
        expect.objectContaining({
          success: false,
          error: expect.stringContaining(`Command type "${type}" is not supported in ECS oneshot mode`),
        }),
        'ecs-agent-1',
      )
    },
  )

  it('submits a failed result and returns 1 when execution fails', async () => {
    mockExecuteCommand.mockResolvedValue({ success: false, error: 'command failed' })

    const code = await runOneshot(validEnv())

    expect(code).toBe(1)
    expect(mockSubmitResult).toHaveBeenCalledWith(
      'cmd-123',
      { success: false, error: 'command failed' },
      'ecs-agent-1',
    )
  })

  it('submits a best-effort failed result and returns 1 when getCommand fails', async () => {
    mockGetCommand.mockRejectedValue(new Error('403 forbidden'))

    const code = await runOneshot(validEnv())

    expect(code).toBe(1)
    expect(mockExecuteCommand).not.toHaveBeenCalled()
    expect(mockSubmitResult).toHaveBeenCalledWith(
      'cmd-123',
      expect.objectContaining({ success: false, error: expect.stringContaining('403 forbidden') }),
      'ecs-agent-1',
    )
  })

  it('returns 1 even when the best-effort submit after getCommand failure also fails', async () => {
    mockGetCommand.mockRejectedValue(new Error('network down'))
    mockSubmitResult.mockRejectedValue(new Error('network down'))

    const code = await runOneshot(validEnv())

    expect(code).toBe(1)
  })

  it('returns 1 when submitResult fails after a successful execution', async () => {
    mockSubmitResult.mockRejectedValue(new Error('500'))

    const code = await runOneshot(validEnv())

    expect(code).toBe(1)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to submit result'))
  })

  it('returns 1 when the API client constructor throws (e.g. invalid URL)', async () => {
    mockApiClientCtor.mockImplementationOnce(() => {
      throw new Error('API URL uses HTTP')
    })

    const code = await runOneshot(validEnv())

    expect(code).toBe(1)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to initialize API client'))
    expect(mockGetCommand).not.toHaveBeenCalled()
  })

  it('never logs the oneshot token value', async () => {
    await runOneshot(validEnv())

    const mocked = logger as unknown as Record<string, jest.Mock>
    const allText = ['info', 'success', 'error', 'warn', 'debug']
      .flatMap((m) => mocked[m].mock.calls)
      .map((args) => args.map(String).join(' '))
      .join('\n')
    expect(allText).not.toContain(SECRET_TOKEN)
  })
})

describe('runOneshotFromEnv', () => {
  const originalEnv = process.env

  afterEach(() => {
    process.env = originalEnv
  })

  it('exits the process with the oneshot exit code', async () => {
    process.env = { ...originalEnv, ...validEnv() } as NodeJS.ProcessEnv
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await runOneshotFromEnv()

    expect(exitSpy).toHaveBeenCalledWith(0)
    exitSpy.mockRestore()
  })

  it('marks the process as an agent run before the command runs (oneshot does not go through startAgent)', async () => {
    process.env = { ...originalEnv } as NodeJS.ProcessEnv
    delete process.env.AI_SUPPORT_WORKLOG_DISABLED
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    let seenByRunner: string | undefined

    await runOneshotFromEnv(async () => {
      seenByRunner = process.env.AI_SUPPORT_WORKLOG_DISABLED
      return 0
    })

    expect(seenByRunner).toBe('1')
    exitSpy.mockRestore()
  })

  it('logs and exits 1 when the runner rejects unexpectedly', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await runOneshotFromEnv(() => Promise.reject(new Error('unexpected crash')))

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('unexpected crash'))
    expect(exitSpy).toHaveBeenCalledWith(1)
    exitSpy.mockRestore()
  })
})
