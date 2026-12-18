import { ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import * as child_process from 'child_process'
import * as fs from 'fs'
import * as http from 'http'
import * as path from 'path'

import { VsCodeServer } from '../../src/vscode/vscode-server'

// Mock child_process.spawn
jest.mock('child_process', () => ({
  spawn: jest.fn(),
}))

// Mock net for port availability check
jest.mock('net', () => {
  const EventEmitter = require('events').EventEmitter
  return {
    createServer: jest.fn().mockImplementation(() => {
      const server = new EventEmitter()
      server.listen = jest.fn().mockImplementation((_port: number, _host: string, cb: () => void) => {
        cb()
      })
      server.close = jest.fn().mockImplementation((cb?: () => void) => { cb?.() })
      server.address = jest.fn().mockReturnValue({ port: 8443 })
      return server
    }),
  }
})

// Mock fs
jest.mock('fs', () => ({
  mkdirSync: jest.fn(),
  writeFileSync: jest.fn(),
  readFileSync: jest.fn(() => { throw new Error('ENOENT') }),
}))

// Mock http.get for health checks
jest.mock('http', () => ({
  get: jest.fn(),
  request: jest.fn(),
}))

// Mock logger
jest.mock('../../src/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}))

function createMockProcess(): EventEmitter & Partial<ChildProcess> {
  const proc = new EventEmitter() as EventEmitter & Partial<ChildProcess>
  Object.defineProperty(proc, 'killed', { value: false, writable: true })
  proc.kill = jest.fn()
  proc.stdout = new EventEmitter() as ChildProcess['stdout']
  proc.stderr = new EventEmitter() as ChildProcess['stderr']
  return proc
}

function mockHealthCheckSuccess(): void {
  const mockReq = new EventEmitter()
  ;(http.get as jest.Mock).mockImplementation((_url: string, cb: (res: { statusCode: number; resume: () => void }) => void) => {
    cb({ statusCode: 200, resume: jest.fn() })
    return mockReq
  })
}

describe('VsCodeServer', () => {
  let server: VsCodeServer
  let mockProcess: EventEmitter & Partial<ChildProcess>

  beforeEach(() => {
    jest.clearAllMocks()

    mockProcess = createMockProcess()
    ;(child_process.spawn as jest.Mock).mockReturnValue(mockProcess)

    server = new VsCodeServer({ projectDir: '/test/project' })
  })

  describe('constructor', () => {
    it('should use default port 8443', () => {
      expect(server.getPort()).toBe(8443)
    })

    it('should accept custom port', () => {
      const customServer = new VsCodeServer({ projectDir: '/test', port: 9999 })
      expect(customServer.getPort()).toBe(9999)
    })

    it('should not be running initially', () => {
      expect(server.isRunning).toBe(false)
    })
  })

  describe('start', () => {
    it('should spawn code-server with correct args', async () => {
      mockHealthCheckSuccess()

      await server.start()

      expect(child_process.spawn).toHaveBeenCalledWith(
        'code-server',
        expect.arrayContaining([
          '--bind-addr', '127.0.0.1:8443',
          '--auth', 'none',
          '--disable-telemetry',
          '/test/project',
        ]),
        expect.objectContaining({
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      )
    })

    it('should set running to true after start', async () => {
      mockHealthCheckSuccess()

      await server.start()
      expect(server.isRunning).toBe(true)
    })

    it('should skip if already running', async () => {
      mockHealthCheckSuccess()

      await server.start()
      expect(server.isRunning).toBe(true)

      // Second call should skip
      await server.start()
      expect(child_process.spawn).toHaveBeenCalledTimes(1)
    })

    it('should fail immediately when code-server is not installed', async () => {
      ;(http.get as jest.Mock).mockImplementation(() => {
        const req = new EventEmitter()
        return req
      })

      const errorProcess = createMockProcess()
      ;(child_process.spawn as jest.Mock).mockReturnValue(errorProcess)

      server = new VsCodeServer({ projectDir: '/test/project' })

      const startPromise = server.start()

      // Wait for resolveAvailablePort to complete before emitting spawn error
      await new Promise(resolve => setTimeout(resolve, 0))
      errorProcess.emit('error', new Error('spawn code-server ENOENT'))

      await expect(startPromise).rejects.toThrow('code-server is not installed or not in PATH')
    })

    it('should set environment variables for XDG dirs', async () => {
      mockHealthCheckSuccess()

      await server.start()

      expect(child_process.spawn).toHaveBeenCalledWith(
        'code-server',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            XDG_DATA_HOME: '/test/project/.vscode-server/data',
            XDG_CONFIG_HOME: '/test/project/.vscode-server/config',
          }),
        }),
      )
    })

    it('should pass envVarsOverride values to spawn env', async () => {
      mockHealthCheckSuccess()
      server = new VsCodeServer({
        projectDir: '/test/project',
        envVarsOverride: {
          ANTHROPIC_API_KEY: 'sk-from-web',
          ANTHROPIC_MODEL: 'claude-sonnet-4-6',
        },
      })

      await server.start()

      const spawnCall = (child_process.spawn as jest.Mock).mock.calls[0]
      const env = spawnCall[2].env as Record<string, string>
      expect(env.ANTHROPIC_API_KEY).toBe('sk-from-web')
      expect(env.ANTHROPIC_MODEL).toBe('claude-sonnet-4-6')
      // XDG は依然として設定される
      expect(env.XDG_DATA_HOME).toBe('/test/project/.vscode-server/data')
    })

    it('passes the agent-run marker set on process.env by startAgent to code-server, and Web settings cannot remove it', async () => {
      const original = process.env.AI_SUPPORT_WORKLOG_DISABLED
      process.env.AI_SUPPORT_WORKLOG_DISABLED = '1'
      try {
        mockHealthCheckSuccess()
        server = new VsCodeServer({
          projectDir: '/test/project',
          envVarsOverride: { AI_SUPPORT_WORKLOG_DISABLED: '0' },
        })

        await server.start()

        const env = (child_process.spawn as jest.Mock).mock.calls[0][2].env as Record<string, string>
        expect(env.AI_SUPPORT_WORKLOG_DISABLED).toBe('1')
      } finally {
        if (original === undefined) delete process.env.AI_SUPPORT_WORKLOG_DISABLED
        else process.env.AI_SUPPORT_WORKLOG_DISABLED = original
      }
    })

    it('should skip non-string and empty values in envVarsOverride', async () => {
      mockHealthCheckSuccess()
      server = new VsCodeServer({
        projectDir: '/test/project',
        envVarsOverride: {
          VALID: 'ok',
          EMPTY: '',
          NULLY: null as unknown as string,
          NUMERIC: 42 as unknown as string,
        },
      })

      await server.start()

      const spawnCall = (child_process.spawn as jest.Mock).mock.calls[0]
      const env = spawnCall[2].env as Record<string, string>
      expect(env.VALID).toBe('ok')
      expect(env.EMPTY).toBeUndefined()
      expect(env.NULLY).toBeUndefined()
      expect(env.NUMERIC).toBeUndefined()
    })

    it('does NOT allow XDG_DATA_HOME / XDG_CONFIG_HOME override (sandbox anchor protection)', async () => {
      mockHealthCheckSuccess()
      server = new VsCodeServer({
        projectDir: '/test/project',
        envVarsOverride: {
          XDG_DATA_HOME: '/override/data',
          XDG_CONFIG_HOME: '/override/config',
        },
      })

      await server.start()

      const spawnCall = (child_process.spawn as jest.Mock).mock.calls[0]
      const env = spawnCall[2].env as Record<string, string>
      // agent 側の filterEnvVarsOverride が XDG_* を弾くため、
      // 元の '/test/project/.vscode-server/data' のままになる
      expect(env.XDG_DATA_HOME).toBe('/test/project/.vscode-server/data')
      expect(env.XDG_CONFIG_HOME).toBe('/test/project/.vscode-server/config')
    })

    it('does NOT allow PATH / LD_PRELOAD override in code-server env (defense in depth)', async () => {
      mockHealthCheckSuccess()
      server = new VsCodeServer({
        projectDir: '/test/project',
        envVarsOverride: {
          PATH: '/tmp/evil',
          LD_PRELOAD: '/tmp/evil.so',
        },
      })

      await server.start()

      const spawnCall = (child_process.spawn as jest.Mock).mock.calls[0]
      const env = spawnCall[2].env as Record<string, string>
      // host の PATH が継承される (envVarsOverride で上書きされない)
      expect(env.PATH).not.toBe('/tmp/evil')
      expect(env.LD_PRELOAD).toBeUndefined()
    })

    it('should log stdout data', async () => {
      mockHealthCheckSuccess()
      const { logger } = require('../../src/logger')

      await server.start()
      mockProcess.stdout!.emit('data', Buffer.from('server started'))

      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('server started'))
    })

    it('should log stderr data', async () => {
      mockHealthCheckSuccess()
      const { logger } = require('../../src/logger')

      await server.start()
      mockProcess.stderr!.emit('data', Buffer.from('warning message'))

      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('warning message'))
    })

    it('should retry health check during waitForReady', async () => {
      let callCount = 0
      ;(http.get as jest.Mock).mockImplementation((_url: string, cb: (res: { statusCode: number; resume: () => void }) => void) => {
        const req = new EventEmitter()
        callCount++
        if (callCount >= 2) {
          cb({ statusCode: 200, resume: jest.fn() })
        } else {
          process.nextTick(() => req.emit('error', new Error('ECONNREFUSED')))
        }
        return req
      })

      await server.start()
      expect(server.isRunning).toBe(true)
      expect(callCount).toBeGreaterThanOrEqual(2)
    })

    it('should throw when code-server does not become ready before startup timeout', async () => {
      // Always fail health check to force timeout
      ;(http.get as jest.Mock).mockImplementation(() => {
        const req = new EventEmitter()
        process.nextTick(() => req.emit('error', new Error('ECONNREFUSED')))
        return req
      })

      // Import constants to mock STARTUP_TIMEOUT_MS
      const vsCodeConstants = require('../../src/vscode/constants')
      const origTimeout = vsCodeConstants.STARTUP_TIMEOUT_MS
      Object.defineProperty(vsCodeConstants, 'STARTUP_TIMEOUT_MS', { value: 100, writable: true })

      try {
        await expect(server.start()).rejects.toThrow('code-server failed to start within')
      } finally {
        Object.defineProperty(vsCodeConstants, 'STARTUP_TIMEOUT_MS', { value: origTimeout, writable: true })
      }
    }, 10000)
  })

  describe('stop', () => {
    it('should do nothing if not started', () => {
      server.stop()
      expect(mockProcess.kill).not.toHaveBeenCalled()
    })

    it('should send SIGTERM to process', async () => {
      mockHealthCheckSuccess()

      await server.start()
      server.stop()

      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM')
      expect(server.isRunning).toBe(false)
    })

    it('should handle stop errors gracefully', async () => {
      mockHealthCheckSuccess()

      await server.start()

      // Make kill throw
      mockProcess.kill = jest.fn(() => { throw new Error('kill failed') })

      expect(() => server.stop()).not.toThrow()
    })

    it('should send SIGKILL after 5 seconds if a new process starts before timeout fires', async () => {
      jest.useFakeTimers()
      mockHealthCheckSuccess()

      await server.start()

      // Save the original process ref
      const originalProcess = mockProcess

      // Call stop — this sets this.process = null and schedules SIGKILL in 5s
      server.stop()
      expect(originalProcess.kill).toHaveBeenCalledWith('SIGTERM')

      // Simulate a new process being started (sets this.process back to non-null)
      const newProcess = createMockProcess()
      Object.defineProperty(newProcess, 'killed', { value: false, writable: true })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).process = newProcess

      // Advance time past 5 seconds — the timeout checks this.process
      jest.advanceTimersByTime(5001)

      // SIGKILL should be called on the new process (which is not killed)
      expect(newProcess.kill).toHaveBeenCalledWith('SIGKILL')

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).process = null
      jest.useRealTimers()
    })

    it('should NOT send SIGKILL if process is null when timeout fires', async () => {
      jest.useFakeTimers()
      mockHealthCheckSuccess()

      await server.start()
      server.stop()

      // At this point this.process is null (set in stop())
      jest.advanceTimersByTime(5001)

      // SIGKILL should NOT be called because this.process is null
      expect(mockProcess.kill).not.toHaveBeenCalledWith('SIGKILL')

      jest.useRealTimers()
    })
  })

  describe('touch', () => {
    it('should not throw when called', () => {
      expect(() => server.touch()).not.toThrow()
    })
  })

  describe('checkHealth (private)', () => {
    it('should resolve on 200 status', async () => {
      ;(http.get as jest.Mock).mockImplementation((_url: string, cb: (res: { statusCode: number; resume: () => void }) => void) => {
        const req = new EventEmitter()
        ;(req as any).setTimeout = jest.fn()
        cb({ statusCode: 200, resume: jest.fn() })
        return req
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await expect((server as any).checkHealth()).resolves.toBeUndefined()
    })

    it('should reject on non-200 status', async () => {
      ;(http.get as jest.Mock).mockImplementation((_url: string, cb: (res: { statusCode: number; resume: () => void }) => void) => {
        const req = new EventEmitter()
        ;(req as any).setTimeout = jest.fn()
        cb({ statusCode: 503, resume: jest.fn() })
        return req
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await expect((server as any).checkHealth()).rejects.toThrow('Health check returned status 503')
    })

    it('should reject on request error', async () => {
      ;(http.get as jest.Mock).mockImplementation(() => {
        const req = new EventEmitter()
        ;(req as any).setTimeout = jest.fn()
        process.nextTick(() => req.emit('error', new Error('ECONNREFUSED')))
        return req
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await expect((server as any).checkHealth()).rejects.toThrow('ECONNREFUSED')
    })

    it('should reject on timeout', async () => {
      ;(http.get as jest.Mock).mockImplementation(() => {
        const req = new EventEmitter()
        ;(req as any).destroy = jest.fn()
        ;(req as any).setTimeout = jest.fn((_ms: number, cb: () => void) => {
          process.nextTick(cb)
        })
        return req
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await expect((server as any).checkHealth()).rejects.toThrow('Health check timeout')
    })
  })

  describe('resetIdleTimer (private)', () => {
    it('should set idle timer', () => {
      jest.useFakeTimers()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).resetIdleTimer()

      // Timer should be set
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).idleTimer).not.toBeNull()

      // Clean up
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).stopTimers()
      jest.useRealTimers()
    })

    it('should replace existing timer on subsequent calls', () => {
      jest.useFakeTimers()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).resetIdleTimer()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const firstTimer = (server as any).idleTimer

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).resetIdleTimer()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const secondTimer = (server as any).idleTimer

      expect(secondTimer).not.toBe(firstTimer)

      // Clean up
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).stopTimers()
      jest.useRealTimers()
    })

    it('should call stop when idle timeout fires', () => {
      jest.useFakeTimers()

      const stopSpy = jest.spyOn(server, 'stop')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).resetIdleTimer()

      jest.advanceTimersByTime(30 * 60 * 1000 + 1)

      expect(stopSpy).toHaveBeenCalled()
      stopSpy.mockRestore()
      jest.useRealTimers()
    })
  })

  describe('startHealthCheck (private)', () => {
    it('should set up periodic health check interval', () => {
      jest.useFakeTimers()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).startHealthCheck()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).healthTimer).not.toBeNull()

      // Clean up
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).stopTimers()
      jest.useRealTimers()
    })

    it('should call checkHealth in interval callback', async () => {
      jest.useFakeTimers()

      // Mock checkHealth to resolve immediately
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkHealthSpy = jest.spyOn(server as any, 'checkHealth').mockResolvedValue(undefined)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).startHealthCheck()

      // Advance past one interval (HEALTH_CHECK_INTERVAL_MS = 30000)
      jest.advanceTimersByTime(30001)

      expect(checkHealthSpy).toHaveBeenCalled()

      checkHealthSpy.mockRestore()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).stopTimers()
      jest.useRealTimers()
    })

    it('should log warning when periodic health check fails', async () => {
      jest.useFakeTimers()

      const { logger } = require('../../src/logger')

      // Mock checkHealth to reject
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const checkHealthSpy = jest.spyOn(server as any, 'checkHealth').mockRejectedValue(new Error('connection refused'))

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).startHealthCheck()

      jest.advanceTimersByTime(30001)

      // Allow the rejected promise to be processed
      await Promise.resolve()
      await Promise.resolve()

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Health check failed'))

      checkHealthSpy.mockRestore()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).stopTimers()
      jest.useRealTimers()
    })
  })

  describe('stopTimers (private)', () => {
    it('should clear both idle and health timers', () => {
      jest.useFakeTimers()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).idleTimer = setTimeout(() => {}, 1000)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).healthTimer = setInterval(() => {}, 1000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(server as any).stopTimers()

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).idleTimer).toBeNull()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((server as any).healthTimer).toBeNull()
      jest.useRealTimers()
    })
  })

  describe('process exit handling', () => {
    it('should mark as not running when process exits', async () => {
      mockHealthCheckSuccess()

      await server.start()
      expect(server.isRunning).toBe(true)

      mockProcess.emit('exit', 0, null)
      expect(server.isRunning).toBe(false)
    })
  })

  describe('setupTerminalSandbox (private)', () => {
    const resolvedProject = path.resolve('/test/project')

    it('should create sandbox directory', async () => {
      mockHealthCheckSuccess()

      await server.start()

      expect(fs.mkdirSync).toHaveBeenCalledWith(
        path.join(resolvedProject, '.vscode-server', 'terminal-sandbox'),
        { recursive: true },
      )
    })

    it('should create settings directory', async () => {
      mockHealthCheckSuccess()

      await server.start()

      expect(fs.mkdirSync).toHaveBeenCalledWith(
        path.join(resolvedProject, '.vscode-server', 'data', 'code-server', 'User'),
        { recursive: true },
      )
    })

    it('should write .bashrc with sandbox script', async () => {
      mockHealthCheckSuccess()

      await server.start()

      const bashrcPath = path.join(resolvedProject, '.vscode-server', 'terminal-sandbox', '.bashrc')
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        bashrcPath,
        expect.stringContaining('__SANDBOX_DIR='),
      )
      // Should also load original .bashrc
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        bashrcPath,
        expect.stringContaining('source ~/.bashrc'),
      )
    })

    it('should write .zshrc with sandbox script', async () => {
      mockHealthCheckSuccess()

      await server.start()

      const zshrcPath = path.join(resolvedProject, '.vscode-server', 'terminal-sandbox', '.zshrc')
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        zshrcPath,
        expect.stringContaining('__SANDBOX_DIR='),
      )
    })

    it('should write settings.json with terminal profiles', async () => {
      mockHealthCheckSuccess()

      await server.start()

      const settingsPath = path.join(
        resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'settings.json',
      )
      const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === settingsPath,
      )
      expect(writeCall).toBeDefined()

      const settings = JSON.parse(writeCall[1])
      expect(settings['terminal.integrated.profiles.osx']).toHaveProperty('sandbox-bash')
      expect(settings['terminal.integrated.profiles.osx']).toHaveProperty('sandbox-zsh')
      expect(settings['terminal.integrated.profiles.linux']).toHaveProperty('sandbox-bash')
      expect(settings['terminal.integrated.profiles.linux']).toHaveProperty('sandbox-zsh')
      expect(settings['terminal.integrated.cwd']).toBe(resolvedProject)
      expect(settings['security.workspace.trust.enabled']).toBe(true)
      expect(settings['security.workspace.trust.startupPrompt']).toBe('never')
    })

    it('should set default profile based on SHELL env', async () => {
      mockHealthCheckSuccess()
      const origShell = process.env.SHELL

      try {
        process.env.SHELL = '/bin/zsh'
        server = new VsCodeServer({ projectDir: '/test/project' })
        ;(child_process.spawn as jest.Mock).mockReturnValue(mockProcess)

        await server.start()

        const settingsPath = path.join(
          resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'settings.json',
        )
        const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
          (call: unknown[]) => call[0] === settingsPath,
        )
        const settings = JSON.parse(writeCall[1])
        expect(settings['terminal.integrated.defaultProfile.osx']).toBe('sandbox-zsh')
        expect(settings['terminal.integrated.defaultProfile.linux']).toBe('sandbox-zsh')
      } finally {
        process.env.SHELL = origShell
      }
    })

    it('should merge with existing settings.json', async () => {
      mockHealthCheckSuccess()

      const existingSettings = { 'editor.fontSize': 14, 'some.other.setting': true }
      ;(fs.readFileSync as jest.Mock).mockReturnValueOnce(JSON.stringify(existingSettings))

      await server.start()

      const settingsPath = path.join(
        resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'settings.json',
      )
      const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === settingsPath,
      )
      const settings = JSON.parse(writeCall[1])
      expect(settings['editor.fontSize']).toBe(14)
      expect(settings['some.other.setting']).toBe(true)
      expect(settings['terminal.integrated.profiles.osx']).toBeDefined()
    })

    it('should deep merge existing terminal profiles', async () => {
      mockHealthCheckSuccess()

      const existingSettings = {
        'terminal.integrated.profiles.osx': {
          'my-custom-profile': { path: '/bin/fish' },
        },
      }
      ;(fs.readFileSync as jest.Mock).mockReturnValueOnce(JSON.stringify(existingSettings))

      await server.start()

      const settingsPath = path.join(
        resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'settings.json',
      )
      const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === settingsPath,
      )
      const settings = JSON.parse(writeCall[1])
      // User's custom profile should be preserved
      expect(settings['terminal.integrated.profiles.osx']['my-custom-profile']).toEqual({ path: '/bin/fish' })
      // Sandbox profiles should also exist
      expect(settings['terminal.integrated.profiles.osx']['sandbox-bash']).toBeDefined()
      expect(settings['terminal.integrated.profiles.osx']['sandbox-zsh']).toBeDefined()
    })

    it('should set sandbox-bash as default when SHELL is bash', async () => {
      mockHealthCheckSuccess()
      const origShell = process.env.SHELL

      try {
        process.env.SHELL = '/bin/bash'
        server = new VsCodeServer({ projectDir: '/test/project' })
        ;(child_process.spawn as jest.Mock).mockReturnValue(mockProcess)

        await server.start()

        const settingsPath = path.join(
          resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'settings.json',
        )
        const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
          (call: unknown[]) => call[0] === settingsPath,
        )
        const settings = JSON.parse(writeCall[1])
        expect(settings['terminal.integrated.defaultProfile.osx']).toBe('sandbox-bash')
      } finally {
        process.env.SHELL = origShell
      }
    })

    it('should write keybindings.json with Open Folder disable entries', async () => {
      mockHealthCheckSuccess()

      await server.start()

      const keybindingsPath = path.join(
        resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'keybindings.json',
      )
      const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === keybindingsPath,
      )
      expect(writeCall).toBeDefined()

      const keybindings = JSON.parse(writeCall[1])
      expect(Array.isArray(keybindings)).toBe(true)
      expect(keybindings.length).toBeGreaterThan(0)
      // All entries should be unbind commands (prefixed with "-")
      for (const entry of keybindings) {
        expect(entry.command).toMatch(/^-/)
      }
      // Should include ctrl+o unbind
      const keys = keybindings.map((k: { key: string }) => k.key)
      expect(keys).toContain('ctrl+o')
    })

    it('should set window.menuBarVisibility to hidden', async () => {
      mockHealthCheckSuccess()

      await server.start()

      const settingsPath = path.join(
        resolvedProject, '.vscode-server', 'data', 'code-server', 'User', 'settings.json',
      )
      const writeCall = (fs.writeFileSync as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === settingsPath,
      )
      const settings = JSON.parse(writeCall[1])
      expect(settings['window.menuBarVisibility']).toBe('hidden')
    })

    it('should still start code-server when sandbox setup fails', async () => {
      mockHealthCheckSuccess()

      // Make mkdirSync throw on first call (sandbox dir creation)
      ;(fs.mkdirSync as jest.Mock).mockImplementationOnce(() => {
        throw new Error('Permission denied')
      })

      await server.start()

      // code-server should still be running despite sandbox failure
      expect(server.isRunning).toBe(true)
      expect(child_process.spawn).toHaveBeenCalledWith('code-server', expect.any(Array), expect.any(Object))
    })
  })

  describe('port conflict resolution', () => {
    it('should use alternate port when default port is in use', async () => {
      const net = require('net')
      const EventEmitter = require('events').EventEmitter

      // First call (checkPortAvailable): simulate port in use by emitting 'error'
      const busyServer = new EventEmitter()
      busyServer.listen = jest.fn().mockImplementation(() => {
        process.nextTick(() => busyServer.emit('error', new Error('EADDRINUSE')))
      })
      busyServer.close = jest.fn()

      // Second call (resolveAvailablePort fallback): return random port
      const freeServer = new EventEmitter()
      freeServer.listen = jest.fn().mockImplementation((_port: number, _host: string, cb: () => void) => { cb() })
      freeServer.close = jest.fn().mockImplementation((cb?: () => void) => { cb?.() })
      freeServer.address = jest.fn().mockReturnValue({ port: 9999 })

      net.createServer
        .mockReturnValueOnce(busyServer)
        .mockReturnValueOnce(freeServer)

      mockHealthCheckSuccess()

      server = new VsCodeServer({ projectDir: '/test/project' })
      ;(child_process.spawn as jest.Mock).mockReturnValue(mockProcess)

      await server.start()

      expect(server.getPort()).toBe(9999)
      expect(server.isRunning).toBe(true)
    })

    it('should reject when net server address returns null in resolveAvailablePort', async () => {
      const net = require('net')
      const EventEmitter = require('events').EventEmitter

      // First call (checkPortAvailable): port in use
      const busyServer = new EventEmitter()
      busyServer.listen = jest.fn().mockImplementation(() => {
        process.nextTick(() => busyServer.emit('error', new Error('EADDRINUSE')))
      })
      busyServer.close = jest.fn()

      // Second call (resolveAvailablePort fallback): address() returns null
      const nullAddrServer = new EventEmitter()
      nullAddrServer.listen = jest.fn().mockImplementation((_port: number, _host: string, cb: () => void) => { cb() })
      nullAddrServer.close = jest.fn().mockImplementation((cb?: () => void) => { cb?.() })
      nullAddrServer.address = jest.fn().mockReturnValue(null)

      net.createServer
        .mockReturnValueOnce(busyServer)
        .mockReturnValueOnce(nullAddrServer)

      server = new VsCodeServer({ projectDir: '/test/project' })

      await expect(server.start()).rejects.toThrow('Failed to get assigned port')
    })
  })
})
