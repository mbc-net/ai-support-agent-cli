/**
 * Tests for src/server-setup/server-setup-runner.ts (git-artifact-platform model).
 *
 * The payload is now `{ executionId, sshHostId, body }` where `body` is a
 * top-level YAML list of Ansible tasks. Covers: payload validation + the
 * authoritative body guard, route-mode resolution (ecs strict / resident
 * lenient), the SSH-credential JIT fetch, the ansible-playbook invocation
 * (args/env), per-task result parsing, and — critically — that the temp
 * directory holding the private key is always removed on both success and
 * failure paths.
 *
 * `fs`'s sync methods are non-configurable getters under Jest's Node
 * environment, so the whole `fs` module is mocked with pass-through jest.fn()s
 * (real behavior by default, overridable per test).
 */

jest.mock('../../src/logger', () => ({
  logger: {
    info: jest.fn(),
    success: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}))

const mockExecFile = jest.fn()
jest.mock('child_process', () => ({
  execFile: (...args: unknown[]) => mockExecFile(...args),
}))

const actualFs = jest.requireActual('fs') as typeof import('fs')
const mockMkdtempSync = jest.fn((...args: Parameters<typeof actualFs.mkdtempSync>) => actualFs.mkdtempSync(...args))
const mockWriteFileSync = jest.fn((...args: Parameters<typeof actualFs.writeFileSync>) => actualFs.writeFileSync(...args))
const mockRmSync = jest.fn((...args: Parameters<typeof actualFs.rmSync>) => actualFs.rmSync(...args))
const mockExistsSync = jest.fn((...args: Parameters<typeof actualFs.existsSync>) => actualFs.existsSync(...args))

jest.mock('fs', () => {
  const actual = jest.requireActual('fs')
  return {
    ...actual,
    mkdtempSync: (...args: unknown[]) => mockMkdtempSync(...(args as Parameters<typeof actual.mkdtempSync>)),
    writeFileSync: (...args: unknown[]) => mockWriteFileSync(...(args as Parameters<typeof actual.writeFileSync>)),
    rmSync: (...args: unknown[]) => mockRmSync(...(args as Parameters<typeof actual.rmSync>)),
    existsSync: (...args: unknown[]) => mockExistsSync(...(args as Parameters<typeof actual.existsSync>)),
  }
})

const KNOWN_HOSTS_PATH = '/fake-config-dir/server-setup/known-hosts/acme__host-1'
const mockResolveKnownHostsPath = jest.fn().mockReturnValue(KNOWN_HOSTS_PATH)
jest.mock('../../src/utils/known-hosts-store', () => ({
  resolveKnownHostsPath: (...args: unknown[]) => mockResolveKnownHostsPath(...args),
}))

import * as path from 'path'
import { EventEmitter } from 'events'

import { dump, load } from 'js-yaml'

import {
  cleanupStaleServerSetupDirs,
  executeServerSetupAnsible,
  fetchServerSetupVariables,
  generatePlaybook,
  parseAnsibleOutput,
  redactSecretValues,
  resolveAnsibleTimeoutMs,
  resolveRouteMode,
  resolveTargetOs,
  runServerSetup,
  SELF_INSTANCE_ID_VAR,
  SELF_RESTART_ACK_VAR,
  SELF_RESTART_MARKER_VAR,
  SUDO_PROBE_REGISTER_VAR,
  validateCredentialForTargetOs,
  WIN_WHOAMI_REGISTER_VAR,
} from '../../src/server-setup/server-setup-runner'
import { ENV_VARS } from '../../src/constants'
import { cancelProcess } from '../../src/commands/process-manager'
import { resetInstanceIdCacheForTest } from '../../src/replica-identity'
import { logger } from '../../src/logger'
import type { ApiClient } from '../../src/api-client'
import type { ServerSetupExecPayload, ServerSetupVariablesResponse, SshCredentials } from '../../src/types'

const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-KEY-MATERIAL\n-----END OPENSSH PRIVATE KEY-----\n'

// authType mirrors the real api enum (api/src/project/dto/ssh-config.dto.ts:
// `enum: ['password', 'privateKey']`) so tests reflect an actual server
// response shape rather than an arbitrary "not password" placeholder.
const CREDENTIAL: SshCredentials = {
  hostId: 'host-1',
  hostname: '203.0.113.10',
  port: 22,
  username: 'ubuntu',
  authType: 'privateKey',
  privateKey: PRIVATE_KEY,
}

// Two include_role built-in steps — valid in both ecs and resident modes.
// Task names are quoted because they contain a `: ` (YAML would otherwise
// parse that as a nested mapping).
const DEFAULT_BODY = `
- name: "os_init : Update apt cache"
  include_role:
    name: os_init
- name: "docker : Install Docker Engine and compose plugin"
  include_role:
    name: docker
`

function makePayload(overrides: Partial<ServerSetupExecPayload> = {}): ServerSetupExecPayload {
  return {
    executionId: 'exec-1',
    sshHostId: 'host-1',
    body: DEFAULT_BODY,
    ...overrides,
  }
}

const NO_VARIABLES: ServerSetupVariablesResponse = { variables: {}, secretNames: [] }

function makeClient(
  overrides: Partial<
    Record<
      | 'getServerSetupSshCredential'
      | 'getServerSetupVariables'
      | 'getTenantCode'
      | 'submitServerSetupProgress',
      jest.Mock
    >
  > = {},
): ApiClient {
  return {
    getServerSetupControl: jest.fn().mockResolvedValue({stopRequested: false}),
    getServerSetupSshCredential: overrides.getServerSetupSshCredential ?? jest.fn().mockResolvedValue(CREDENTIAL),
    getServerSetupVariables: overrides.getServerSetupVariables ?? jest.fn().mockResolvedValue(NO_VARIABLES),
    getTenantCode: overrides.getTenantCode ?? jest.fn().mockReturnValue('acme'),
    submitServerSetupProgress: overrides.submitServerSetupProgress ?? jest.fn().mockResolvedValue(undefined),
  } as unknown as ApiClient
}

function ansibleJsonOutput(
  tasks: Array<{ name: string; changed?: boolean; failed?: boolean; skipped?: boolean; unreachable?: boolean; msg?: string }>,
): string {
  return JSON.stringify({
    plays: [
      {
        tasks: tasks.map((t) => ({
          task: { name: t.name },
          hosts: {
            '203.0.113.10': {
              changed: t.changed ?? false,
              failed: t.failed ?? false,
              skipped: t.skipped ?? false,
              ...(t.unreachable !== undefined && { unreachable: t.unreachable }),
              ...(t.msg !== undefined && { msg: t.msg }),
            },
          },
        })),
      },
    ],
  })
}

/** Default happy-path ansible output: precheck + the two default body steps. */
function defaultOutput(): string {
  return ansibleJsonOutput([
    { name: 'precheck : Verify supported OS', skipped: true },
    { name: 'os_init : Update apt cache', changed: true },
    { name: 'docker : Install Docker Engine and compose plugin', changed: true },
  ])
}

function resolveExecFile(exitCode: number, stdout: string, stderr = ''): void {
  const call = mockExecFile.mock.calls[mockExecFile.mock.calls.length - 1]
  const callback = call[call.length - 1] as (error: unknown, stdout: string, stderr: string) => void
  if (exitCode === 0) {
    callback(null, stdout, stderr)
  } else {
    const error: NodeJS.ErrnoException & { code?: number } = Object.assign(
      new Error(`Command failed with code ${exitCode}`),
      { code: exitCode },
    )
    callback(error, stdout, stderr)
  }
  mockExecFile.mock.results.at(-1)?.value?.emit?.('close', exitCode, null)
}

function resolveExecFileWithError(
  error: NodeJS.ErrnoException & { killed?: boolean; signal?: string | null },
  stdout = '',
  stderr = '',
): void {
  const call = mockExecFile.mock.calls[mockExecFile.mock.calls.length - 1]
  const callback = call[call.length - 1] as (error: unknown, stdout: string, stderr: string) => void
  callback(error, stdout, stderr)
  mockExecFile.mock.results.at(-1)?.value?.emit?.('close', null, error.signal ?? null)
}

async function flushUntilExecFileCalled(): Promise<void> {
  for (let i = 0; i < 50 && mockExecFile.mock.calls.length === 0; i++) {
    await Promise.resolve()
  }
}

function allLoggedText(): string {
  const mocked = logger as unknown as Record<string, jest.Mock>
  return ['info', 'success', 'error', 'warn', 'debug']
    .flatMap((m) => mocked[m].mock.calls)
    .map((args) => args.map(String).join(' '))
    .join('\n')
}

function writtenFile(suffix: string): string | undefined {
  const call = mockWriteFileSync.mock.calls.find((c) => String(c[0]).endsWith(suffix))
  return call?.[1] as string | undefined
}

beforeEach(() => {
  jest.clearAllMocks()
  mockExecFile.mockReturnValue(Object.assign(new EventEmitter(), {kill: jest.fn()}))
  mockMkdtempSync.mockImplementation((...args: Parameters<typeof actualFs.mkdtempSync>) => actualFs.mkdtempSync(...args))
  mockWriteFileSync.mockImplementation((...args: Parameters<typeof actualFs.writeFileSync>) => actualFs.writeFileSync(...args))
  mockRmSync.mockImplementation((...args: Parameters<typeof actualFs.rmSync>) => actualFs.rmSync(...args))
  mockExistsSync.mockImplementation((...args: Parameters<typeof actualFs.existsSync>) => actualFs.existsSync(...args))
  mockResolveKnownHostsPath.mockReturnValue(KNOWN_HOSTS_PATH)
})

describe('configuration completion proof', () => {
  it('does not infer process closure from an execFile callback before close', async () => {
    const pending = runServerSetup(makePayload({body: '- debug:\n    msg: done'}), {commandId: 'cmd-1', client: makeClient()})
    await flushUntilExecFileCalled()
    const call = mockExecFile.mock.calls.at(-1)!
    call.at(-1)(Object.assign(new Error('kill EPERM'), {code: 'EPERM', killed: true}), 'partial output', '')
    const result = await pending
    expect(result.serverSetupConfigurationCompletion).toBeUndefined()
    expect(result.data).toBeUndefined()
  })

  it('requires close even when execFile reports successful synchronous output', async () => {
    const pending = runServerSetup(makePayload({body: '- debug:\n    msg: done'}), {commandId: 'cmd-1', client: makeClient()})
    await flushUntilExecFileCalled()
    mockExecFile.mock.calls.at(-1)!.at(-1)(null, ansibleJsonOutput([{name: 'debug'}]), '')
    const result = await pending
    expect(result.serverSetupConfigurationCompletion).toBeUndefined()
    expect((result.data as Record<string, unknown>).serverSetupLocalTermination).toBeUndefined()
  })

  it.each(['ansible.builtin.debug', 'debug'])('certifies synchronous %s after successful process completion', async module => {
    const pending = runServerSetup(makePayload({body: `- ${module}:\n    msg: done`}), {commandId: 'cmd-1', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([{name: 'debug'}]))
    expect((await pending).serverSetupConfigurationCompletion).toEqual({executionId: 'exec-1',
      evidence: {kind: 'completed', sshHostId: 'host-1', processClosed: true}})
  })
  it.each(['- ansible.builtin.shell: sleep 300 &', '- include_role:\n    name: ai_support_agent', '- ansible.builtin.copy:\n    content: data\n    dest: /tmp/proof-test\n    validate: /bin/sh -c %s'])('does not certify unbounded remote work: %s', async body => {
    const pending = runServerSetup(makePayload({body}), {commandId: 'cmd-1', client: makeClient()})
    await flushUntilExecFileCalled()
    if (mockExecFile.mock.calls.length) resolveExecFile(0, ansibleJsonOutput([{name: 'unbounded'}]))
    expect((await pending).serverSetupConfigurationCompletion).toBeUndefined()
  })
  it('does not certify transport failure', async () => {
    const pending = runServerSetup(makePayload({body: '- ansible.builtin.debug:\n    msg: done'}), {commandId: 'cmd-1', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(4, ansibleJsonOutput([{name: 'debug', unreachable: true}]))
    expect((await pending).serverSetupConfigurationCompletion).toBeUndefined()
  })
})

describe('resolveRouteMode', () => {
  // (1) Authoritative api dispatch hint always wins over the local env.
  it('maps payload.dispatchMode=resident_agent to the lenient "resident" mode', () => {
    expect(resolveRouteMode({ dispatchMode: 'resident_agent' }, {})).toBe('resident')
    // Wins even when AGENT_MODE would otherwise indicate ECS oneshot.
    expect(resolveRouteMode({ dispatchMode: 'resident_agent' }, { AGENT_MODE: 'oneshot' })).toBe(
      'resident',
    )
  })

  it('maps payload.dispatchMode=ecs_oneshot to the strict "ecs" mode', () => {
    expect(resolveRouteMode({ dispatchMode: 'ecs_oneshot' }, {})).toBe('ecs')
  })

  // (2) No dispatchMode: AGENT_MODE=oneshot still positively confirms ecs.
  it('falls back to AGENT_MODE=oneshot -> "ecs" when the payload carries no dispatchMode', () => {
    expect(resolveRouteMode({}, { AGENT_MODE: 'oneshot' })).toBe('ecs')
    expect(resolveRouteMode(undefined, { AGENT_MODE: 'oneshot' })).toBe('ecs')
  })

  // (3) Fail closed: anything not positively resolved to resident -> ecs.
  it('fails closed to "ecs" with no dispatchMode and an unset/non-oneshot AGENT_MODE', () => {
    expect(resolveRouteMode({}, {})).toBe('ecs')
    expect(resolveRouteMode(undefined, {})).toBe('ecs')
    expect(resolveRouteMode(null, {})).toBe('ecs')
    expect(resolveRouteMode({}, { AGENT_MODE: 'resident' })).toBe('ecs')
  })

  it('fails closed to "ecs" for an unknown dispatchMode value', () => {
    expect(
      resolveRouteMode(
        { dispatchMode: 'bogus' as unknown as 'ecs_oneshot' },
        { AGENT_MODE: 'oneshot' },
      ),
    ).toBe('ecs')
  })

  it('defaults to process.env when no env is passed', () => {
    expect(['ecs', 'resident']).toContain(resolveRouteMode())
  })
})

describe('runServerSetup - payload validation', () => {
  it.each(['first', 'later', 'wrong tag', 'wrong host', 'unreachable', 'interrupted', 'no close'])(
    'certifies only the terminal generated target preflight: %s', async (scenario) => {
      const client = makeClient()
      client.getRemediationPreflight = jest.fn().mockResolvedValue({
        measurement: {method: 'systemd-executable', unit: 'app.service'}, expectedDigest: 'sha256:' + 'a'.repeat(64),
        bootGeneration: 'b'.repeat(32), expiresAtMs: Date.now() + 120000,
      })
      const pending = runServerSetup(makePayload({
        ...(scenario === 'first' ? {body: '- include_role:\n    name: sentry\n  vars:\n    sentry_operation: diagnose\n'} : {}),
        remediation: {preflightVersion: 1, operationId: 'operation'},
      }), {commandId: 'cmd-1', client})
      await flushUntilExecFileCalled()
      const env = (mockExecFile.mock.calls[0][2] as { env: NodeJS.ProcessEnv }).env
      const tag = env.AI_SUPPORT_AGENT_PREFLIGHT_TAG
      expect(tag).toMatch(/^aisa_preflight_[0-9a-f]{32}$/)
      expect(writtenFile('generated-playbook.yml')).toContain(tag)
      const entry = {
        task: {name: 'precheck : Verify the approved live service before changes'},
        preflightFailureTag: scenario === 'wrong tag' ? 'foreign' : tag,
        hosts: {[scenario === 'wrong host' ? 'other' : CREDENTIAL.hostname]: {
          changed: false, failed: true, skipped: false, unreachable: scenario === 'unreachable',
        }},
      }
      const stdout = JSON.stringify({plays: [{tasks: scenario === 'later' ? [entry, entry] : [entry]}]})
      if (scenario === 'no close') {
        mockExecFile.mock.calls[0].at(-1)(Object.assign(new Error('no close'), {code: 2}), stdout, '')
      } else {
        resolveExecFile(scenario === 'interrupted' ? 1 : 2, stdout)
      }
      const result = await pending
      expect(result.success).toBe(false)
      const data = typeof result.data === 'string' ? JSON.parse(result.data) : result.data
      if (scenario === 'first') {
        expect(data).toMatchObject({serverSetupPreflightAborted: {phase: 'target-task', operationId: 'operation',
          executionId: 'exec-1', sshHostId: 'host-1'}, serverSetupLocalTermination: {processClosed: true}})
        expect(data.stepResults).toEqual([expect.objectContaining({status: 'failed'})])
        expect(mockExecFile).toHaveBeenCalledTimes(1)
      } else {
        expect(data?.serverSetupPreflightAborted).toBeUndefined()
      }
    },
  )
  it('checks the current registry after credential resolution and prefixes the live target check before every provisioning task', async () => {
    const client = makeClient()
    const proof = { measurement: {method: 'systemd-executable', unit: 'app.service'}, expectedDigest: 'sha256:' + 'a'.repeat(64),
      bootGeneration: 'b'.repeat(32), expiresAtMs: Date.now() + 120000 }
    client.getRemediationPreflight = jest.fn().mockResolvedValue(proof)
    const pending = runServerSetup(makePayload({remediation: {preflightVersion: 1, operationId: 'operation'}}), {commandId:'cmd-1',client})
    await flushUntilExecFileCalled()
    expect(client.getRemediationPreflight).toHaveBeenCalledWith('cmd-1','')
    const text = writtenFile('generated-playbook.yml') as string
    expect(text.indexOf('Verify the approved live service')).toBeGreaterThan(0)
    expect(text.indexOf('Verify the approved live service')).toBeLessThan(text.indexOf('Gather facts'))
    expect(text).toContain(Buffer.from(JSON.stringify({expectedDigest:proof.expectedDigest,bootGeneration:proof.bootGeneration,
      expiresAtMs:proof.expiresAtMs,measurement:proof.measurement})).toString('base64url'))
    resolveExecFile(1, '', '')
    await expect(pending).resolves.toMatchObject({success:false})
  })
  it('refuses to spawn the recipe if the current registry rejects the post-receipt check', async () => {
    const client = makeClient()
    client.getRemediationPreflight = jest.fn().mockRejectedValue(new Error('runtime changed'))
    await expect(runServerSetup(makePayload({remediation: {preflightVersion:1, operationId:'op'}}), {commandId:'cmd-1',client}))
      .resolves.toMatchObject({success:false, error:expect.stringMatching(/runtime changed/), data:{
        serverSetupPreflightAborted: {operationId:'op',executionId:'exec-1',sshHostId:'host-1'},
      }})
    expect(mockExecFile).not.toHaveBeenCalled()
  })
  it('blocks managed recipes from an API that cannot supply a live preflight', async () => {
    const client = makeClient()
    const result = await runServerSetup(
      { ...makePayload(), remediation: { operationId: 'old-operation' } } as ServerSetupExecPayload,
      { commandId: 'cmd-1', client },
    )
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/preflight/i) })
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
  }, 1_000)

  it.each([
    ['executionId missing', { executionId: '' }, 'executionId is required for server_setup_exec'],
    ['sshHostId missing', { sshHostId: '' }, 'sshHostId is required for server_setup_exec'],
    ['body missing', { body: undefined as unknown as string }, 'body (non-empty Ansible task list YAML) is required for server_setup_exec'],
    ['body empty', { body: '   ' }, 'body (non-empty Ansible task list YAML) is required for server_setup_exec'],
  ])('rejects an invalid payload: %s', async (_label, overrides, expectedError) => {
    const client = makeClient()
    const result = await runServerSetup(makePayload(overrides), { commandId: 'cmd-1', client })

    expect(result).toEqual({ success: false, error: expectedError })
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
  })

  it('rejects a body that fails the guard (forbidden task key) before any credential fetch', async () => {
    const client = makeClient()
    const body = `
- name: Escape to another host
  ansible.builtin.debug:
    msg: hi
  delegate_to: localhost
`
    const result = await runServerSetup(makePayload({ body }), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('server_setup_exec: recipe body rejected')
      expect(result.error).toContain('delegate_to')
    }
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
    expect(client.getServerSetupVariables).not.toHaveBeenCalled()
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it('rejects a body that is a play (hosts/tasks), not a task list', async () => {
    const client = makeClient()
    const body = `
hosts: all
tasks:
  - name: x
    ansible.builtin.debug:
      msg: hi
`
    const result = await runServerSetup(makePayload({ body }), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('recipe body rejected')
      expect(result.error).toContain('top-level must be a list of tasks, not a play')
    }
  })

  it('rejects an include_role referencing a role outside the allowed bundled roles', async () => {
    const client = makeClient()
    const body = `
- name: rootkit
  include_role:
    name: rootkit
`
    const result = await runServerSetup(makePayload({ body }), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('recipe body rejected')
      expect(result.error).toContain('include_role name is not one of the allowed bundled roles')
    }
  })
})

describe('runServerSetup - route mode (ecs strict vs resident lenient)', () => {
  const ORIGINAL_ENV = process.env
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV }
  })
  afterEach(() => {
    process.env = ORIGINAL_ENV
  })

  // ansible.builtin.uri is on the resident-only extra allowlist.
  const URI_BODY = `
- name: Call an API
  ansible.builtin.uri:
    url: https://example.com
`

  it('rejects a resident-only module (uri) under dispatchMode=ecs_oneshot', async () => {
    delete process.env.AGENT_MODE
    const client = makeClient()
    const result = await runServerSetup(
      makePayload({ body: URI_BODY, dispatchMode: 'ecs_oneshot' }),
      { commandId: 'cmd-1', client },
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('recipe body rejected')
      expect(result.error).toContain('module not in allowlist')
    }
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
  })

  it('fails closed: rejects a resident-only module (uri) when the payload carries no dispatchMode and AGENT_MODE is unset', async () => {
    // The previous env-derived default treated "no AGENT_MODE" as resident
    // (fail-open); it now fails closed to the strict ecs allowlist.
    delete process.env.AGENT_MODE
    const client = makeClient()
    const result = await runServerSetup(makePayload({ body: URI_BODY }), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('recipe body rejected')
      expect(result.error).toContain('module not in allowlist')
    }
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
  })

  it('accepts a resident-only module (uri) under dispatchMode=resident_agent', async () => {
    delete process.env.AGENT_MODE
    const client = makeClient()
    const runPromise = runServerSetup(
      makePayload({ body: URI_BODY, dispatchMode: 'resident_agent' }),
      { commandId: 'cmd-1', client },
    )
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([
      { name: 'precheck : Verify supported OS', skipped: true },
      { name: 'Call an API', changed: true },
    ]))
    const result = await runPromise

    expect(result.success).toBe(true)
    expect(client.getServerSetupSshCredential).toHaveBeenCalled()
  })
})

describe('runServerSetup - SSH credential fetch', () => {
  it('fetches the credential scoped to the commandId, using an empty agentId when none is provided', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    expect(client.getServerSetupSshCredential).toHaveBeenCalledWith('cmd-1', '')
  })

  it('passes the agentId through when provided', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client, agentId: 'agent-42' })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    expect(client.getServerSetupSshCredential).toHaveBeenCalledWith('cmd-1', 'agent-42')
  })

  it('returns an error result and never invokes ansible-playbook when the credential fetch fails', async () => {
    const client = makeClient({ getServerSetupSshCredential: jest.fn().mockRejectedValue(new Error('403 forbidden')) })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('Failed to fetch SSH credential')
      expect(result.error).toContain('403 forbidden')
    }
    expect(mockExecFile).not.toHaveBeenCalled()
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })
})

describe('runServerSetup - SSH credential validation', () => {
  it.each([
    ['contains a space', 'evil host'],
    ['contains an embedded inventory variable', 'host ansible_connection=local'],
    ['contains a quote', "host'name"],
    ['is empty', ''],
  ])('rejects a hostname that %s', async (_label, hostname) => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, hostname }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('hostname')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it.each([
    ['contains a space', 'evil user'],
    ['contains an embedded inventory variable', 'root ansible_become=true'],
  ])('rejects a username that %s', async (_label, username) => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, username }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('username')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it.each([0, -1, 65536, 1.5])('rejects an out-of-range port %d', async (port) => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, port }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('port')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })
})

describe('runServerSetup - bundled roles resolution', () => {
  it('returns an error result when the bundled roles directory cannot be found', async () => {
    const client = makeClient()
    mockExistsSync.mockReturnValueOnce(false)
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('Ansible roles directory not found')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })

  it('returns an error result when the bundled callback_plugins directory cannot be found (json stdout callback would otherwise be missing)', async () => {
    const client = makeClient()
    // roles/ exists (real check passes) but callback_plugins/ is missing —
    // packaging error must fail clearly before creating a temp dir / private key.
    // (Use `includes` so the bundled json.py under callback_plugins/ is also
    // treated as absent, matching a genuinely missing directory.)
    mockExistsSync.mockImplementation((...args: Parameters<typeof actualFs.existsSync>) => {
      const p = String(args[0])
      if (p.includes('callback_plugins')) return false
      return actualFs.existsSync(...args)
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('json stdout callback not found')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })

  it('returns an error result when callback_plugins/ exists but the bundled json.py callback file is missing (partial packaging must fail loudly, not after the temp dir/private key is created)', async () => {
    const client = makeClient()
    // The directory is present but the required json.py stdout callback file is
    // absent. Checking only the directory would let this through and reproduce
    // the original "Invalid callback for stdout specified: json" error after the
    // private key is already on disk. Guard must reject it up front.
    mockExistsSync.mockImplementation((...args: Parameters<typeof actualFs.existsSync>) => {
      const p = String(args[0])
      if (p.endsWith(`callback_plugins${require('path').sep}json.py`)) return false
      return actualFs.existsSync(...args)
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('json stdout callback not found')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })
})

describe('runServerSetup - success path', () => {
  it('writes the private key 0600, invokes ansible-playbook with the right args/env, and removes the temp dir', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    // Mirrors the *actual* system task list generatePlaybook() prepends
    // (fact gather, sudo probe, sudo assert, OS precheck) ahead of the body,
    // rather than only the OS-precheck-plus-body subset `defaultOutput()`
    // uses elsewhere — this is the one test that also asserts on the real
    // generated-playbook.yml content below, so it should reflect the true
    // task list end to end.
    resolveExecFile(0, ansibleJsonOutput([
      { name: 'precheck : Gather facts (no privilege escalation)', changed: false },
      { name: 'precheck : Probe passwordless sudo', changed: false },
      { name: 'precheck : Verify passwordless sudo', skipped: true },
      { name: 'precheck : Verify supported OS', skipped: true },
      { name: 'os_init : Update apt cache', changed: true },
      { name: 'docker : Install Docker Engine and compose plugin', changed: true },
    ]))
    const result = await runPromise

    expect(result.success).toBe(true)

    expect(mockMkdtempSync).toHaveBeenCalledTimes(1)
    const tmpDir = mockMkdtempSync.mock.results[0].value as string

    // Private key: 0600.
    const keyWriteCall = mockWriteFileSync.mock.calls.find((c) => String(c[0]).endsWith('id_rsa'))
    expect(keyWriteCall?.[0]).toBe(`${tmpDir}/id_rsa`)
    expect(keyWriteCall?.[1]).toBe(PRIVATE_KEY)
    expect(keyWriteCall?.[2]).toEqual({ mode: 0o600 })

    // ansible-playbook via execFile (never a shell); NO --tags; generated playbook.
    expect(mockExecFile).toHaveBeenCalledTimes(1)
    const [cmd, args, options] = mockExecFile.mock.calls[0]
    expect(cmd).toBe('ansible-playbook')
    expect(args[0]).toBe('-i')
    expect(args[1]).toBe(`${tmpDir}/inventory.yml`)
    expect(args[2]).toBe(`${tmpDir}/generated-playbook.yml`)
    expect(args[3]).toBe('-e')
    expect(args[4]).toBe(`@${tmpDir}/extra-vars.json`)
    expect(args).not.toContain('--tags')
    const env = (options as { env: NodeJS.ProcessEnv }).env
    expect(env.ANSIBLE_STDOUT_CALLBACK).toBe('json')
    expect(env.ANSIBLE_ROLES_PATH).toMatch(/ansible[/\\]roles$/)
    // The bundled `json` stdout callback lives at ansible/callback_plugins/json.py.
    // Ansible auto-discovers callback plugins only from a callback_plugins/ dir
    // next to the *running* playbook — but the generated playbook runs from a
    // temp dir, so the runner MUST point ANSIBLE_CALLBACK_PLUGINS at the bundled
    // callback_plugins/ dir (mirroring ANSIBLE_ROLES_PATH). Without it,
    // ansible-playbook aborts with "Invalid callback for stdout specified: json".
    expect(env.ANSIBLE_CALLBACK_PLUGINS).toMatch(/ansible[/\\]callback_plugins$/)
    expect((options as { timeout: number }).timeout).toBeGreaterThan(0)

    // extra-vars.json = project variables (empty here) plus the reserved
    // variables the ai_support_agent_k8s role needs (its own instance id and the
    // self-restart handshake paths), 0600.
    const extraVarsCall = mockWriteFileSync.mock.calls.find((c) => String(c[0]).endsWith('extra-vars.json'))
    expect(JSON.parse(extraVarsCall?.[1] as string)).toEqual({
      sentry_execution_id: 'exec-1',
      [SELF_INSTANCE_ID_VAR]: expect.any(String),
      [SELF_RESTART_MARKER_VAR]: expect.any(String),
      [SELF_RESTART_ACK_VAR]: expect.any(String),
    })
    expect(extraVarsCall?.[2]).toEqual({ mode: 0o600 })

    // generated-playbook.yml: single play with precheck + the body tasks.
    const generatedYaml = writtenFile('generated-playbook.yml') as string
    expect(generatedYaml).toContain('precheck : Verify supported OS')
    expect(generatedYaml).toContain('include_role')
    expect(generatedYaml).toContain('os_init')
    const play = (load(generatedYaml) as Array<Record<string, unknown>>)[0]
    expect(play.hosts).toBe('all')
    expect(play.become).toBe(true)
    // Facts are gathered explicitly (become:false) by a system task instead —
    // see the `generatePlaybook` describe block below for why.
    expect(play.gather_facts).toBe(false)

    // inventory.yml references the fetched host/port/user/key path with TOFU.
    const inventoryJson = JSON.parse(writtenFile('inventory.yml') as string) as {
      target: { hosts: Record<string, Record<string, unknown>> }
    }
    const hostVars = inventoryJson.target.hosts[CREDENTIAL.hostname]
    expect(hostVars.ansible_host).toBe(CREDENTIAL.hostname)
    expect(hostVars.ansible_port).toBe(CREDENTIAL.port)
    expect(hostVars.ansible_user).toBe(CREDENTIAL.username)
    expect(hostVars.ansible_ssh_private_key_file).toBe(`${tmpDir}/id_rsa`)
    expect(hostVars.ansible_ssh_common_args).toContain('StrictHostKeyChecking=accept-new')
    expect(hostVars.ansible_ssh_common_args).toContain(`UserKnownHostsFile=${KNOWN_HOSTS_PATH}`)
    expect(mockResolveKnownHostsPath).toHaveBeenCalledWith('acme', 'host-1')

    // Per-task results (facts gathered, sudo verified, OS precheck skipped, the two body steps changed).
    expect(result.data).toEqual({
      serverSetupLocalTermination: {processClosed: true, executionId: 'exec-1', sshHostId: 'host-1'},
      stepResults: [
        { name: 'precheck : Gather facts (no privilege escalation)', status: 'ok', changed: false, message: 'precheck : Gather facts (no privilege escalation) completed' },
        { name: 'precheck : Probe passwordless sudo', status: 'ok', changed: false, message: 'precheck : Probe passwordless sudo completed' },
        { name: 'precheck : Verify passwordless sudo', status: 'skipped', changed: false, message: 'precheck : Verify passwordless sudo skipped' },
        { name: 'precheck : Verify supported OS', status: 'skipped', changed: false, message: 'precheck : Verify supported OS skipped' },
        { name: 'os_init : Update apt cache', status: 'ok', changed: true, message: 'os_init : Update apt cache completed' },
        { name: 'docker : Install Docker Engine and compose plugin', status: 'ok', changed: true, message: 'docker : Install Docker Engine and compose plugin completed' },
      ],
    })

    // Temp dir removed on the real filesystem; known_hosts (outside tmpDir) is not.
    expect(mockRmSync).toHaveBeenCalledWith(tmpDir, { recursive: true, force: true })
    expect(actualFs.existsSync(tmpDir)).toBe(false)
    expect(mockRmSync.mock.calls.some((c) => c[0] === KNOWN_HOSTS_PATH)).toBe(false)

    // Private key never logged.
    expect(allLoggedText()).not.toContain(PRIVATE_KEY)
  })

  it('reports an unreachable task as failed', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([
      { name: 'precheck : Verify supported OS', skipped: true },
      { name: 'os_init : Update apt cache', unreachable: true, failed: true, msg: 'Connection timed out' },
      { name: 'docker : x', changed: true },
    ]))
    const result = await runPromise

    // exit 0 but a task marked failed → still success:true (exit code drives
    // overall success); the per-task entry carries the failure detail.
    expect(result.success).toBe(true)
    const stepResults = (result.data as { stepResults: Array<Record<string, unknown>> }).stepResults
    expect(stepResults[1]).toEqual({
      name: 'os_init : Update apt cache',
      status: 'failed',
      changed: false,
      message: 'Connection timed out',
    })
  })

  it('succeeds normally when passwordless sudo is configured (probe rc=0, assert skipped)', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([
      { name: 'precheck : Gather facts (no privilege escalation)', changed: false },
      { name: 'precheck : Probe passwordless sudo', changed: false },
      { name: 'precheck : Verify passwordless sudo', skipped: true },
      { name: 'precheck : Verify supported OS', skipped: true },
      { name: 'os_init : Update apt cache', changed: true },
    ]))
    const result = await runPromise

    expect(result.success).toBe(true)
    const stepResults = (result.data as { stepResults: Array<Record<string, unknown>> }).stepResults
    expect(stepResults.map((s) => s.name)).toEqual([
      'precheck : Gather facts (no privilege escalation)',
      'precheck : Probe passwordless sudo',
      'precheck : Verify passwordless sudo',
      'precheck : Verify supported OS',
      'os_init : Update apt cache',
    ])
    expect(stepResults.every((s) => s.status !== 'failed')).toBe(true)
  })

  it('fails the run when stdout is malformed (non-JSON), even though ansible-playbook exited 0', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, 'not valid json {{{')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('could not be parsed as JSON')
      expect(result.data).toEqual({serverSetupLocalTermination: {processClosed: true, executionId: 'exec-1', sshHostId: 'host-1'}})
    }
  })

  it('fails the run when stdout is empty, even though ansible-playbook exited 0', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, '')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('stdout')
      expect(result.error).toContain('was empty')
    }
  })

  it('fails the run when a 0 exit produced zero parsed tasks (truncated JSON stream)', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, JSON.stringify({ plays: [{ tasks: [] }] }))
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('produced no task output')
    }
  })
})

describe('runServerSetup - failure path', () => {
  it('returns a failed result (with per-task stepResults + failed task detail) and removes the temp dir on non-zero exit', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(
      2,
      ansibleJsonOutput([
        { name: 'os_init : Update apt cache', changed: true },
        { name: 'docker : Install Docker Engine and compose plugin', failed: true, msg: 'E: Unable to locate package docker-ce' },
      ]),
      'fatal: [203.0.113.10]: FAILED!',
    )
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('ansible-playbook exited with code 2')
      expect(result.error).toContain('fatal: [203.0.113.10]: FAILED!')
      expect(result.error).toContain('E: Unable to locate package docker-ce')
      expect(result.data).toEqual({
      serverSetupLocalTermination: {processClosed: true, executionId: 'exec-1', sshHostId: 'host-1'},
        stepResults: [
          { name: 'os_init : Update apt cache', status: 'ok', changed: true, message: 'os_init : Update apt cache completed' },
          { name: 'docker : Install Docker Engine and compose plugin', status: 'failed', changed: false, message: 'E: Unable to locate package docker-ce' },
        ],
      })
    }

    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(mockRmSync).toHaveBeenCalledWith(tmpDir, { recursive: true, force: true })
    expect(actualFs.existsSync(tmpDir)).toBe(false)
  })

  it('surfaces the precheck "Unsupported OS" failure message in the top-level error', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(
      2,
      ansibleJsonOutput([
        {
          name: 'precheck : Verify supported OS',
          failed: true,
          msg: 'Unsupported OS: Debian 12. Only Ubuntu 22.04/24.04/26.04 LTS are supported by server setup execution.',
        },
      ]),
      'fatal!',
    )
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('ansible-playbook exited with code 2')
      expect(result.error).toContain('Unsupported OS: Debian 12')
    }
  })

  it('surfaces a clear, actionable error when the target host lacks NOPASSWD sudo (regression: previously this bubbled up as the opaque "ansible.legacy.setup" gather_facts failure)', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(
      2,
      ansibleJsonOutput([
        { name: 'precheck : Gather facts (no privilege escalation)', changed: false },
        { name: 'precheck : Probe passwordless sudo', changed: false },
        {
          name: 'precheck : Verify passwordless sudo',
          failed: true,
          msg:
            "Passwordless (NOPASSWD) sudo is required for server setup, but the SSH user 'deploy' "
            + 'cannot escalate without a password on 203.0.113.10. Grant NOPASSWD sudo to this user '
            + '(e.g. a sudoers entry) and retry. Server setup does not support password-based sudo.',
        },
      ]),
      'fatal!',
    )
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('ansible-playbook exited with code 2')
      expect(result.error).toContain('Passwordless (NOPASSWD) sudo is required')
      expect(result.error).not.toContain('ansible.legacy.setup')
    }
  })

  it('does not include a failed-task suffix when nothing failed at task level', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(2, ansibleJsonOutput([{ name: 'os_init : Update apt cache', changed: true }]), 'fatal!')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toBe('ansible-playbook exited with code 2: fatal!')
    }
  })

  it('removes the temp dir even when an unexpected error is thrown mid-execution', async () => {
    const client = makeClient()
    mockWriteFileSync.mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('Server setup execution failed')
      expect(result.error).toContain('disk full')
    }
    expect(mockExecFile).not.toHaveBeenCalled()
    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(mockRmSync).toHaveBeenCalledWith(tmpDir, { recursive: true, force: true })
    expect(actualFs.existsSync(tmpDir)).toBe(false)
  })

  it('never logs the private key value even when the run fails', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(1, ansibleJsonOutput([{ name: 'os_init : Update apt cache', failed: true, msg: 'boom' }]), 'boom')
    await runPromise

    expect(allLoggedText()).not.toContain(PRIVATE_KEY)
  })

  it('marks the overall result as failed (even though the run succeeded) when temp-dir cleanup fails', async () => {
    const client = makeClient()
    mockRmSync.mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy')
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('Failed to remove temp dir')
      expect(result.error).toContain('SSH private key')
    }
    expect(allLoggedText()).toContain('Failed to remove temp dir')
    expect(allLoggedText()).toContain('EBUSY: resource busy')
  })

  it('combines the ansible failure and the cleanup failure into one error when both fail', async () => {
    const client = makeClient()
    mockRmSync.mockImplementationOnce(() => {
      throw new Error('EBUSY: resource busy')
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(2, ansibleJsonOutput([{ name: 'os_init : Update apt cache', failed: true, msg: 'E: apt lock held' }]), 'fatal!')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('ansible-playbook exited with code 2')
      expect(result.error).toContain('Failed to remove temp dir')
    }
  })
})

describe('runServerSetup - known_hosts resolution failure', () => {
  it('returns an error and never creates the temp dir when known_hosts cannot be resolved', async () => {
    const client = makeClient()
    mockResolveKnownHostsPath.mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied')
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('Failed to resolve known_hosts file')
      expect(result.error).toContain('EACCES: permission denied')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })
})

describe('runServerSetup - ansible-playbook timeout', () => {
  it('returns a timeout error without stepResults, and still removes the temp dir', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    const timeoutError = Object.assign(new Error('Command timed out after 1800000ms'), {
      killed: true,
      signal: 'SIGTERM' as const,
    })
    resolveExecFileWithError(timeoutError, '', '')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.toLowerCase()).toContain('timed out')
      expect(result.data).toEqual({serverSetupLocalTermination: {processClosed: true, executionId: 'exec-1', sshHostId: 'host-1'}})
    }
    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(mockRmSync).toHaveBeenCalledWith(tmpDir, { recursive: true, force: true })
    expect(actualFs.existsSync(tmpDir)).toBe(false)
  })

  it('passes a positive timeout option to execFile', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const [, , options] = mockExecFile.mock.calls[0]
    expect((options as { timeout: number }).timeout).toBeGreaterThanOrEqual(60_000)
  })
})

/**
 * 停止要求（`server_setup_cancel`）による中断は、タイムアウトと区別して報告される。
 *
 * 回帰対象: Node は execFile 自身の `timeout` で殺した子プロセスにも、`child.kill()`
 * で明示的に殺した子プロセスにも同じ `killed: true` を立てる。これを唯一の判定材料に
 * していたため、ユーザーが数秒で意図的に停止しても
 * 「ansible-playbook execution timed out after 1800s」という事実と異なるメッセージが
 * サーバーへ返っていた。
 */
describe('runServerSetup - cancellation is not a timeout', () => {
  afterEach(() => {
    // `mockReturnValue` は jest.clearAllMocks() では消えない（消えるのは呼び出し履歴
    // だけ）。他のテストへ子プロセスオブジェクトが漏れないよう明示的に落とす。
    mockExecFile.mockReset()
  })

  /** ProcessManager 経由で中断し、Node が返すのと同じ形の error でコールバックを呼ぶ。 */
  async function runAndCancel(errorMessage: string): Promise<string> {
    const kill = jest.fn()
    mockExecFile.mockReturnValue(Object.assign(new EventEmitter(), {kill}))
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-cancel', client })
    await flushUntilExecFileCalled()

    // server_setup_cancel は共有シングルトンの ProcessManager を通して中断する。
    expect(cancelProcess('cmd-cancel')).toBe(true)
    expect(kill).toHaveBeenCalledWith('SIGTERM')

    resolveExecFileWithError(
      Object.assign(new Error(errorMessage), {
        killed: true,
        signal: 'SIGTERM' as const,
      }),
    )
    const result = await runPromise
    expect(result.success).toBe(false)
    return result.success ? '' : result.error
  }

  it('reports the run as cancelled, not as a timeout', async () => {
    const error = await runAndCancel('Command failed: ansible-playbook')
    expect(error.toLowerCase()).not.toContain('timed out')
    expect(error.toLowerCase()).toContain('cancel')
  })

  it('prefers cancellation over the timeout when both could apply (user intent wins)', async () => {
    const error = await runAndCancel('Command timed out after 1800000ms')
    expect(error.toLowerCase()).not.toContain('timed out')
    expect(error.toLowerCase()).toContain('cancel')
  })
})

/**
 * 実行中エージェント自身の instance id を、予約済み extra-var として ansible へ渡す。
 *
 * `ai_support_agent_k8s` ロールはこれを使って「今デプロイしようとしている
 * StatefulSet は自分自身か」を判定し、自己ターゲットの `rollout restart` を
 * 全プロジェクトの処理が終わるまで後回しにする（自分を先に殺すと、後続の
 * プロジェクトが配置されないまま実行が滞留する）。
 */
describe('runServerSetup - reserved self-instance-id extra-var', () => {
  const INSTANCE_ID = 'ai-support-agent-mbc-0'
  let previousInstanceId: string | undefined

  beforeEach(() => {
    previousInstanceId = process.env[ENV_VARS.INSTANCE_ID]
    process.env[ENV_VARS.INSTANCE_ID] = INSTANCE_ID
    // resolveInstanceId() はプロセス全体でメモ化するため、env を差し替えたら破棄する。
    resetInstanceIdCacheForTest()
  })

  afterEach(() => {
    if (previousInstanceId === undefined) {
      delete process.env[ENV_VARS.INSTANCE_ID]
    } else {
      process.env[ENV_VARS.INSTANCE_ID] = previousInstanceId
    }
    resetInstanceIdCacheForTest()
  })

  async function extraVarsOfRun(client: ApiClient): Promise<Record<string, string>> {
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise
    expect(result.success).toBe(true)
    return JSON.parse(writtenFile('extra-vars.json') as string) as Record<string, string>
  }

  it("passes the running agent's instance id (resolveInstanceId)", async () => {
    const extraVars = await extraVarsOfRun(makeClient())
    expect(extraVars[SELF_INSTANCE_ID_VAR]).toBe(INSTANCE_ID)
  })

  it('cannot be shadowed by a project (ANSIBLE#) variable of the same name', async () => {
    // 同名の project 変数で上書きできると、レシピ側から「自分は自分ではない」と
    // 偽らせて自己再起動を先に走らせられる（＝この修正を無効化できる）。
    const client = makeClient({
      getServerSetupVariables: jest
        .fn()
        .mockResolvedValue({ variables: { [SELF_INSTANCE_ID_VAR]: 'someone-else-0' }, secretNames: [] }),
    })
    const extraVars = await extraVarsOfRun(client)
    expect(extraVars[SELF_INSTANCE_ID_VAR]).toBe(INSTANCE_ID)
  })

  it('uses the same variable name the ai_support_agent_k8s role declares in defaults', () => {
    // runner とロールで名前がずれると、ロールは既定値（空文字）を読み続け、
    // 自己判定が常に false になる（＝症状が元に戻る）ため両者を突き合わせる。
    const defaultsPath = path.join(
      __dirname,
      '..',
      '..',
      'ansible',
      'roles',
      'ai_support_agent_k8s',
      'defaults',
      'main.yml',
    )
    const defaults = load(actualFs.readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>
    expect(Object.prototype.hasOwnProperty.call(defaults, SELF_INSTANCE_ID_VAR)).toBe(true)
    expect(defaults[SELF_INSTANCE_ID_VAR]).toBe('')
  })
})

describe('runServerSetup - ansible-playbook spawn failure', () => {
  it('surfaces the spawn error message and omits stepResults when ansible-playbook cannot start (ENOENT)', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    const spawnError = Object.assign(new Error('spawn ansible-playbook ENOENT'), { code: 'ENOENT' })
    resolveExecFileWithError(spawnError, '', '')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('spawn ansible-playbook ENOENT')
      expect(result.data).toBeUndefined()
    }
    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(mockRmSync).toHaveBeenCalledWith(tmpDir, { recursive: true, force: true })
    expect(actualFs.existsSync(tmpDir)).toBe(false)
  })

  it('treats a numeric-but-nonzero exit with empty output as a normal failed run, not a spawn failure', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(1, '', '')
    const result = await runPromise

    // Empty stdout on a non-zero exit: no task output to parse, so
    // stepResults is an empty array (not omitted) and the error is the
    // exit-code message.
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('ansible-playbook exited with code 1')
      expect(result.data).toEqual({ stepResults: [], serverSetupLocalTermination: {processClosed: true, executionId: 'exec-1', sshHostId: 'host-1'} })
    }
  })
})

describe('runServerSetup - Tailscale connectionType', () => {
  const TAILSCALE_CREDENTIAL = {
    ...CREDENTIAL,
    connectionType: 'tailscale' as const,
    tailnetHostname: 'db-server-1.tailnet-abc.ts.net',
  }

  function inventoryHostVars(hostKey: string): Record<string, unknown> {
    const inventoryJson = JSON.parse(writtenFile('inventory.yml') as string) as {
      target: { hosts: Record<string, Record<string, unknown>> }
    }
    return inventoryJson.target.hosts[hostKey]
  }

  it('uses tailnetHostname as ansible_host and adds a SOCKS5 ProxyCommand', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue(TAILSCALE_CREDENTIAL),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    const hostVars = inventoryHostVars(TAILSCALE_CREDENTIAL.hostname)
    expect(hostVars.ansible_host).toBe(TAILSCALE_CREDENTIAL.tailnetHostname)
    const commonArgs = String(hostVars.ansible_ssh_common_args)
    expect(commonArgs).toContain('ProxyCommand')
    expect(commonArgs).toContain('127.0.0.1:1055')
    expect(commonArgs).toContain('StrictHostKeyChecking=accept-new')
  })

  it('uses a custom socksPort in the ProxyCommand when provided', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...TAILSCALE_CREDENTIAL, socksPort: 2080 }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const commonArgs = String(inventoryHostVars(TAILSCALE_CREDENTIAL.hostname).ansible_ssh_common_args)
    expect(commonArgs).toContain('127.0.0.1:2080')
    expect(commonArgs).not.toContain('127.0.0.1:1055')
  })

  it('does not add a ProxyCommand for a plain ssh connectionType', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, connectionType: 'ssh' as const }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const hostVars = inventoryHostVars(CREDENTIAL.hostname)
    expect(hostVars.ansible_host).toBe(CREDENTIAL.hostname)
    expect(String(hostVars.ansible_ssh_common_args)).not.toContain('ProxyCommand')
  })

  it('rejects a tailscale credential with a missing tailnetHostname before any temp dir is created', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({
        ...CREDENTIAL,
        connectionType: 'tailscale' as const,
        tailnetHostname: undefined,
      }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('tailnetHostname')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it.each([0, -1, 65536, 1.5])('rejects an out-of-range socksPort %s', async (socksPort) => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...TAILSCALE_CREDENTIAL, socksPort }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('socksPort')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })
})

// Regression coverage for the bug where a password-authenticated SSH host
// (authType: 'password') had its plaintext password written to a temp
// `id_rsa` file and pointed to by `ansible_ssh_private_key_file` — the same
// mistake `commands/ssh-executor.ts` already avoids (it branches on
// `credential.authType === 'password'` for `ssh_exec`). OpenSSH cannot parse
// a plaintext password as PEM/OpenSSH key material, so the target host
// rejected the connection with "Load key ...: error in libcrypto" /
// "Permission denied (publickey,password)".
describe('runServerSetup - password authentication (authType)', () => {
  const PASSWORD_CREDENTIAL = {
    ...CREDENTIAL,
    authType: 'password' as const,
    privateKey: 's3cret-pw', // overloaded field: holds the password when authType === 'password'
  }

  function inventoryHostVars(hostKey: string): Record<string, unknown> {
    const inventoryJson = JSON.parse(writtenFile('inventory.yml') as string) as {
      target: { hosts: Record<string, Record<string, unknown>> }
    }
    return inventoryJson.target.hosts[hostKey]
  }

  it('uses ansible_ssh_pass (not a private key file) and never writes id_rsa for a password credential', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue(PASSWORD_CREDENTIAL),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    expect(writtenFile('id_rsa')).toBeUndefined()
    const hostVars = inventoryHostVars(PASSWORD_CREDENTIAL.hostname)
    expect(hostVars.ansible_ssh_pass).toBe('s3cret-pw')
    expect(hostVars.ansible_ssh_private_key_file).toBeUndefined()
  })

  it('still writes id_rsa (0600) and sets ansible_ssh_private_key_file, with no ansible_ssh_pass, for a key credential', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    expect(writtenFile('id_rsa')).toBe(PRIVATE_KEY)
    const idRsaCall = mockWriteFileSync.mock.calls.find((c) => String(c[0]).endsWith('id_rsa'))
    expect(idRsaCall?.[2]).toEqual({ mode: 0o600 })
    const hostVars = inventoryHostVars(CREDENTIAL.hostname)
    expect(hostVars.ansible_ssh_private_key_file).toEqual(expect.stringContaining('id_rsa'))
    expect(hostVars.ansible_ssh_pass).toBeUndefined()
  })

  it('rejects a password credential with an empty password before any temp dir is created', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...PASSWORD_CREDENTIAL, privateKey: '' }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('privateKey')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it('rejects a credential with an unsupported authType before any temp dir is created', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, authType: 'kerberos' }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('authType')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it('combines password auth with a Tailscale ProxyCommand (ansible_ssh_pass set, no private key, ProxyCommand present)', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({
        ...PASSWORD_CREDENTIAL,
        connectionType: 'tailscale' as const,
        tailnetHostname: 'db-server-1.tailnet-abc.ts.net',
      }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    const hostVars = inventoryHostVars(PASSWORD_CREDENTIAL.hostname)
    expect(hostVars.ansible_ssh_pass).toBe('s3cret-pw')
    expect(hostVars.ansible_ssh_private_key_file).toBeUndefined()
    expect(String(hostVars.ansible_ssh_common_args)).toContain('ProxyCommand')
  })
})

// Regression coverage for the bug where an ed25519 (OpenSSH-format) private
// key pasted WITHOUT a trailing newline was written verbatim to the temp
// `id_rsa` file. OpenSSH's key parser (invoked by the `ssh` binary that
// ansible-playbook spawns) strictly rejects such a file with
// "Load key ...: error in libcrypto", after which the connection falls back to
// "Permission denied (publickey,password)". The store→retrieve path
// (Textarea → JSON.stringify → KMS → JSON.parse) preserves newlines
// losslessly, so nothing ever *added* the OpenSSH-required trailing newline —
// the writer emitted exactly what was stored. The fix normalizes the key at the
// write boundary: strip CR (CRLF paste) and guarantee exactly one trailing
// "\n". Passwords (authType: 'password') are never normalized — that branch
// does not write `id_rsa` at all (see the password describe block above).
describe('runServerSetup - private key file newline normalization', () => {
  // A well-formed OpenSSH-format key body with NO trailing newline.
  const KEY_BODY = '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-KEY-MATERIAL\n-----END OPENSSH PRIVATE KEY-----'

  async function runWithKey(privateKey: string): Promise<void> {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, privateKey }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise
    expect(result.success).toBe(true)
  }

  it('appends the OpenSSH-required trailing newline when the stored key lacks one', async () => {
    await runWithKey(KEY_BODY) // pasted without a final newline — the reported bug
    expect(writtenFile('id_rsa')).toBe(`${KEY_BODY}\n`)
  })

  it('normalizes CRLF line endings to LF and terminates with a single newline', async () => {
    const crlfKey = KEY_BODY.replace(/\n/g, '\r\n') // Windows-style paste, no trailing newline
    await runWithKey(crlfKey)
    const written = writtenFile('id_rsa') as string
    expect(written).not.toContain('\r')
    expect(written).toBe(`${KEY_BODY}\n`)
  })

  it('converts lone-CR line endings to LF without joining lines (RFC 7468 PEM)', async () => {
    const crOnlyKey = KEY_BODY.replace(/\n/g, '\r') // classic-Mac CR-only line endings
    await runWithKey(crOnlyKey)
    const written = writtenFile('id_rsa') as string
    expect(written).not.toContain('\r')
    // Lines must stay separated (not collapsed into one) — deleting bare CRs
    // would have produced a single joined line and a corrupt key.
    expect(written).toBe(`${KEY_BODY}\n`)
  })

  it('collapses redundant trailing newlines to exactly one', async () => {
    await runWithKey(`${KEY_BODY}\n\n\n`)
    expect(writtenFile('id_rsa')).toBe(`${KEY_BODY}\n`)
  })

  it('leaves a correctly-terminated key unchanged (exactly one trailing newline)', async () => {
    await runWithKey(`${KEY_BODY}\n`)
    expect(writtenFile('id_rsa')).toBe(`${KEY_BODY}\n`)
  })
})

describe('runServerSetup - server setup variables (project ANSIBLE# vars)', () => {
  it('fetches variables scoped to commandId/agentId and merges them into extra-vars.json', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({ variables: { DB_HOST: '10.0.0.5' }, secretNames: [] }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client, agentId: 'agent-9' })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    expect(client.getServerSetupVariables).toHaveBeenCalledWith('cmd-1', 'agent-9')
    expect(JSON.parse(writtenFile('extra-vars.json') as string)).toEqual({
      DB_HOST: '10.0.0.5',
      sentry_execution_id: 'exec-1',
      [SELF_INSTANCE_ID_VAR]: expect.any(String),
      [SELF_RESTART_MARKER_VAR]: expect.any(String),
      [SELF_RESTART_ACK_VAR]: expect.any(String),
    })
  })

  it('returns an error and never creates a temp dir when the variables fetch fails', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockRejectedValue(new Error('503 unavailable')),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('Failed to fetch server setup variables')
      expect(result.error).toContain('503 unavailable')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })

  it('rejects a project variable whose name collides with the internal sudo-probe register variable, before any temp dir is created (extra-vars always outrank a registered var in Ansible, which would silently corrupt the NOPASSWD precheck)', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: { [SUDO_PROBE_REGISTER_VAR]: 'attacker-controlled-or-accidental-value' },
        secretNames: [],
      }),
    })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain(SUDO_PROBE_REGISTER_VAR)
      expect(result.error).toContain('reserved')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })
})

describe('runServerSetup - secret redaction and no_log', () => {
  const SECRET_BODY = `
- name: Configure db password
  ansible.builtin.lineinfile:
    path: /etc/app.conf
    line: "password={{ DB_PASSWORD }}"
`

  it('annotates a secret-referencing task with no_log in the generated playbook', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: { DB_PASSWORD: 'sup3r-s3cr3t-value' },
        secretNames: ['DB_PASSWORD'],
      }),
    })
    const runPromise = runServerSetup(makePayload({ body: SECRET_BODY }), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([
      { name: 'precheck : Verify supported OS', skipped: true },
      { name: 'Configure db password', changed: true },
    ]))
    const result = await runPromise

    expect(result.success).toBe(true)
    const generatedYaml = writtenFile('generated-playbook.yml') as string
    expect(generatedYaml).toContain('no_log: true')
  })

  it('redacts a secret value that leaks into a step message via stdout', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: { DB_PASSWORD: 'sup3r-s3cr3t-value' },
        secretNames: ['DB_PASSWORD'],
      }),
    })
    const runPromise = runServerSetup(makePayload({ body: SECRET_BODY }), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(
      2,
      ansibleJsonOutput([{ name: 'Configure db password', failed: true, msg: 'leaked plaintext: sup3r-s3cr3t-value' }]),
      'fatal!',
    )
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(JSON.stringify(result.data)).not.toContain('sup3r-s3cr3t-value')
      expect(JSON.stringify(result.data)).toContain('***')
    }
  })

  it('redacts a secret value that leaks into stderr (surfaced in the top-level error)', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: { DB_PASSWORD: 'sup3r-s3cr3t-value' },
        secretNames: ['DB_PASSWORD'],
      }),
    })
    const runPromise = runServerSetup(makePayload({ body: SECRET_BODY }), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(
      2,
      ansibleJsonOutput([{ name: 'Configure db password', failed: true, msg: 'boom' }]),
      'fatal: password was sup3r-s3cr3t-value',
    )
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).not.toContain('sup3r-s3cr3t-value')
      expect(result.error).toContain('***')
    }
  })

  // Regression: the SSH password (credential.privateKey for authType:
  // 'password') never appears in secretNames (that only covers tenant
  // ANSIBLE# project variables), so it was previously excluded from the
  // belt-and-suspenders stdout/stderr redaction entirely — a leaked
  // ansible_ssh_pass value (e.g. via a task's fail_msg) would have surfaced
  // in plaintext in the top-level error.
  it('redacts the SSH password from a leaked message even though it is absent from secretNames', async () => {
    const client = makeClient({
      getServerSetupSshCredential: jest.fn().mockResolvedValue({
        ...CREDENTIAL,
        authType: 'password' as const,
        privateKey: 'sup3r-s3cr3t-ssh-password',
      }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(
      2,
      ansibleJsonOutput([{ name: 'Leak connection secret', failed: true, msg: 'boom' }]),
      'fatal: password was sup3r-s3cr3t-ssh-password',
    )
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).not.toContain('sup3r-s3cr3t-ssh-password')
      expect(result.error).toContain('***')
    }
  })
})

describe('runServerSetup - ansible verbosity is never inherited', () => {
  const ORIGINAL_ENV = process.env
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV }
  })
  afterEach(() => {
    process.env = ORIGINAL_ENV
  })

  // Ansible's `environment:` keyword is NOT a secret-safe channel: at -vvv the
  // connection plugin prints the EXEC line with every environment value in
  // cleartext, and `no_log: true` does not suppress it (verified with a real
  // ansible-playbook run — the value appears once at -vvv and never at the
  // default verbosity). Several bundled roles pass secrets that way (k3s's
  // K3S_TOKEN among them), so the runner must not let a verbose setting reach
  // ansible-playbook: the agent host's own ANSIBLE_VERBOSITY / ANSIBLE_DEBUG
  // would otherwise be inherited through `...process.env` and turn every run
  // into a secret-printing one.
  //
  // ANSIBLE_DIFF_ALWAYS is the same class of hazard for a different channel:
  // it turns on diff output globally, and a `copy` task's diff shows the new
  // file content — which for the roles that write a secret to a 0600 file IS
  // the secret (verified: the value is printed once with the variable set, and
  // not at all without it).
  it.each(['ANSIBLE_VERBOSITY', 'ANSIBLE_DEBUG', 'ANSIBLE_DIFF_ALWAYS'])(
    'strips %s from the environment passed to ansible-playbook',
    async (varName) => {
      process.env[varName] = '4'
      const client = makeClient()
      const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
      await flushUntilExecFileCalled()
      resolveExecFile(0, defaultOutput())
      await runPromise

      const [, , options] = mockExecFile.mock.calls[0]
      const env = (options as { env: NodeJS.ProcessEnv }).env
      expect(env[varName]).toBeUndefined()
    },
  )

  // Blocking the env vars alone is not enough: verbosity and diff are also ini
  // settings (`[defaults] verbosity`, `[defaults] debug`, `[diff] always`), and
  // ansible reads them from ANSIBLE_CONFIG or an ansible.cfg found in the cwd /
  // home / /etc. The runner therefore points ANSIBLE_CONFIG at its own locked
  // down config in the temp dir, so no inherited ini file can re-enable them.
  it('pins ANSIBLE_CONFIG to a generated config that disables verbosity and diff', async () => {
    process.env.ANSIBLE_CONFIG = '/somewhere/hostile/ansible.cfg'
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    const [, , options] = mockExecFile.mock.calls[0]
    const env = (options as { env: NodeJS.ProcessEnv }).env
    expect(env.ANSIBLE_CONFIG).toBe(`${tmpDir}/ansible.cfg`)

    const cfgCall = mockWriteFileSync.mock.calls.find((c) => String(c[0]).endsWith('ansible.cfg'))
    expect(cfgCall).toBeDefined()
    const cfg = String(cfgCall?.[1])
    expect(cfg).toMatch(/^\s*verbosity\s*=\s*0\s*$/m)
    expect(cfg).toMatch(/^\s*debug\s*=\s*False\s*$/m)
    expect(cfg).toMatch(/^\s*\[diff\]\s*$/m)
    expect(cfg).toMatch(/^\s*always\s*=\s*False\s*$/m)
  })

  it('still passes the callback settings the run depends on', async () => {
    process.env.ANSIBLE_VERBOSITY = '4'
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const [, , options] = mockExecFile.mock.calls[0]
    const env = (options as { env: NodeJS.ProcessEnv }).env
    expect(env.ANSIBLE_STDOUT_CALLBACK).toBe('json')
    expect(env.ANSIBLE_ROLES_PATH).toMatch(/ansible[/\\]roles$/)
  })
})

describe('runServerSetup - opt-in non-root ansible-playbook execution', () => {
  const ORIGINAL_ENV = process.env
  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV }
  })
  afterEach(() => {
    process.env = ORIGINAL_ENV
  })

  it('does not set uid/gid on execFile options by default', async () => {
    delete process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_UID
    delete process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_GID
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const [, , options] = mockExecFile.mock.calls[0]
    expect(options as Record<string, unknown>).not.toHaveProperty('uid')
    expect(options as Record<string, unknown>).not.toHaveProperty('gid')
  })

  it('sets uid/gid on execFile options when the opt-in env vars are set', async () => {
    process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_UID = '1500'
    process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_GID = '1500'
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const [, , options] = mockExecFile.mock.calls[0]
    expect((options as { uid?: number }).uid).toBe(1500)
    expect((options as { gid?: number }).gid).toBe(1500)
  })

  it('ignores a non-numeric uid override and omits the option entirely', async () => {
    process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_UID = 'not-a-number'
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise

    const [, , options] = mockExecFile.mock.calls[0]
    expect(options as Record<string, unknown>).not.toHaveProperty('uid')
  })
})

describe('fetchServerSetupVariables', () => {
  it("delegates to the client's getServerSetupVariables with the given commandId/agentId", async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({ variables: { FOO: 'bar' }, secretNames: [] }),
    })
    const result = await fetchServerSetupVariables(client, 'cmd-1', 'agent-1')

    expect(result).toEqual({ variables: { FOO: 'bar' }, secretNames: [] })
    expect(client.getServerSetupVariables).toHaveBeenCalledWith('cmd-1', 'agent-1')
  })

  it('propagates a rejection from the client', async () => {
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockRejectedValue(new Error('network error')),
    })
    await expect(fetchServerSetupVariables(client, 'cmd-1', 'agent-1')).rejects.toThrow('network error')
  })
})

describe('generatePlaybook', () => {
  it('always prepends the precheck task tagged "always"', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    expect(yaml).toContain('precheck : Verify supported OS')
    expect(yaml).toContain('tags: always')
  })

  // Regression: every bundled role that switches to an unprivileged
  // `become_user` (nvm/claude_cli/codex/ai_support_agent/database) fails with
  // "Failed to set permissions on the temporary files Ansible needs to create
  // when becoming an unprivileged user ... chmod: invalid operator ... found A"
  // unless `setfacl` (from the `acl` package) is available on the target. A
  // fresh Ubuntu host does not ship `acl`, and the runner sets no
  // pipelining/world-readable fallback, so the generated play MUST install
  // `acl` (as root, before the body) so the setfacl-based temp-file handoff
  // works for every subsequent become_user task, regardless of which roles the
  // recipe body includes.
  it('installs the `acl` package (as root) before the body tasks so become_user temp-file handoff works', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    const tasks = play.tasks as Array<Record<string, unknown>>

    const aclIndex = tasks.findIndex((t) => t.name === 'precheck : Ensure acl (setfacl) is installed')
    expect(aclIndex).toBeGreaterThanOrEqual(0)

    const aclTask = tasks[aclIndex]
    // apt install, name=acl, state=present. update_cache + cache_valid_time so
    // a role that already refreshed the cache in the same run (os_init/nvm)
    // isn't forced to `apt update` again.
    expect(aclTask['ansible.builtin.apt']).toEqual({
      name: 'acl',
      state: 'present',
      update_cache: true,
      cache_valid_time: 3600,
    })
    // Runs as root: it must inherit the play's become:true rather than carry
    // its own become key — the no-escalation precheck tasks set `become: false`,
    // so an absent become key here is what keeps this task at root (the level
    // the NOPASSWD-sudo assert above already verified is possible).
    expect(aclTask.become).toBeUndefined()
    expect(aclTask.tags).toBe('always')

    // Must run AFTER the OS precheck (so we never apt-install on an
    // unsupported OS) and BEFORE the first body task (so setfacl exists before
    // any body become_user step).
    const osPrecheckIndex = tasks.findIndex((t) => t.name === 'precheck : Verify supported OS')
    const bodyIndex = tasks.findIndex((t) => t.name === 'x')
    expect(osPrecheckIndex).toBeGreaterThanOrEqual(0)
    expect(aclIndex).toBeGreaterThan(osPrecheckIndex)
    expect(aclIndex).toBeLessThan(bodyIndex)
  })

  it('wraps the body tasks in a single play with fixed hosts/become, and disables the implicit gather_facts', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    expect(play.hosts).toBe('all')
    expect(play.become).toBe(true)
    // The implicit gather_facts task would run under become:true — which
    // fails outright (ansible.legacy.setup "interactive authentication is
    // required") on a host whose SSH user lacks NOPASSWD sudo. Facts are
    // gathered explicitly instead (see the system tasks below), so the play
    // itself must not gather facts implicitly.
    expect(play.gather_facts).toBe(false)
    const tasks = play.tasks as Array<Record<string, unknown>>
    // system tasks first (fact gather, then NOPASSWD sudo precheck, then OS
    // precheck, then the acl install), then the body task.
    expect(tasks[0].name).toBe('precheck : Gather facts (no privilege escalation)')
    expect(tasks[1].name).toBe('precheck : Probe passwordless sudo')
    expect(tasks[2].name).toBe('precheck : Verify passwordless sudo')
    expect(tasks[3].name).toBe('precheck : Verify supported OS')
    expect(tasks[4].name).toBe('precheck : Verify Sentry host has no unresolved operation')
    expect(tasks[5].name).toBe('precheck : Ensure acl (setfacl) is installed')
    expect(tasks[6].name).toBe('x')
  })

  it('gathers facts explicitly without privilege escalation (become:false), so gathering does not require NOPASSWD sudo', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    const tasks = play.tasks as Array<Record<string, unknown>>
    const gatherTask = tasks[0]
    expect(gatherTask['ansible.builtin.setup']).toBeDefined()
    expect(gatherTask.become).toBe(false)
    expect(gatherTask.tags).toBe('always')
  })

  it('probes passwordless sudo without privilege escalation and never fails the play by itself', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    const tasks = play.tasks as Array<Record<string, unknown>>
    const probeTask = tasks[1]
    expect(probeTask['ansible.builtin.command']).toEqual({ cmd: 'sudo -n true' })
    expect(probeTask.become).toBe(false)
    expect(probeTask.failed_when).toBe(false)
    expect(probeTask.changed_when).toBe(false)
    expect(probeTask.register).toBe(SUDO_PROBE_REGISTER_VAR)
    expect(probeTask.tags).toBe('always')
  })

  it('fails with a clear, actionable message when the passwordless-sudo probe reports a non-zero rc', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    const tasks = play.tasks as Array<Record<string, unknown>>
    const assertTask = tasks[2]
    const fail = assertTask['ansible.builtin.fail'] as { msg: string }
    expect(fail.msg).toContain('Passwordless (NOPASSWD) sudo is required')
    expect(fail.msg).toContain('password-based sudo')
    expect(assertTask.when).toBe(`${SUDO_PROBE_REGISTER_VAR}.rc | default(1) != 0`)
    expect(assertTask.become).toBe(false)
    expect(assertTask.tags).toBe('always')
  })

  it('produces valid, parseable YAML for an empty body', () => {
    const yaml = generatePlaybook([])
    const loaded = load(yaml) as unknown[]
    expect(Array.isArray(loaded)).toBe(true)
    const play = (loaded as Array<Record<string, unknown>>)[0]
    // 3 system precheck tasks (fact gather, sudo probe, sudo assert) + the OS
    // precheck + the acl install.
    expect((play.tasks as unknown[]).length).toBe(6)
  })

  it('allows Ubuntu 22.04, 24.04, and 26.04 in the OS precheck (fixed allowlist, not a general ">=22.04 LTS" rule)', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    const tasks = play.tasks as Array<Record<string, unknown>>
    const osPrecheckTask = tasks[3]
    expect(osPrecheckTask.name).toBe('precheck : Verify supported OS')
    const when = osPrecheckTask.when as string
    expect(when).toContain("not in ['22.04', '24.04', '26.04']")
  })

  it('still rejects an Ubuntu version outside the fixed allowlist (e.g. 27.04) via the OS precheck condition', () => {
    const yaml = generatePlaybook([{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }])
    const play = (load(yaml) as Array<Record<string, unknown>>)[0]
    const tasks = play.tasks as Array<Record<string, unknown>>
    const osPrecheckTask = tasks[3]
    const when = osPrecheckTask.when as string
    // '27.04' must not appear among the allowed values.
    expect(when).not.toContain("'27.04'")
    const fail = osPrecheckTask['ansible.builtin.fail'] as { msg: string }
    expect(fail.msg).toContain('Only Ubuntu 22.04/24.04/26.04 LTS are supported')
  })

  it('keeps the unused static ansible/playbook.yml\'s OS precheck in sync with generatePlaybook()\'s (a prior fix — PR #605 — let these drift once already)', () => {
    const path = require('path') as typeof import('path')
    const staticPlaybookYaml = actualFs.readFileSync(
      path.join(__dirname, '../../ansible/playbook.yml'),
      'utf-8',
    )
    const staticPlay = (load(staticPlaybookYaml) as Array<Record<string, unknown>>)[0]
    const staticOsPrecheck = (staticPlay.tasks as Array<Record<string, unknown>>).find(
      (t) => t.name === 'precheck : Verify supported OS',
    )
    expect(staticOsPrecheck).toBeDefined()

    const generatedYaml = generatePlaybook([])
    const generatedPlay = (load(generatedYaml) as Array<Record<string, unknown>>)[0]
    const generatedOsPrecheck = (generatedPlay.tasks as Array<Record<string, unknown>>).find(
      (t) => t.name === 'precheck : Verify supported OS',
    )
    expect(generatedOsPrecheck).toBeDefined()

    expect((staticOsPrecheck as Record<string, unknown>)['ansible.builtin.fail']).toEqual(
      (generatedOsPrecheck as Record<string, unknown>)['ansible.builtin.fail'],
    )
    expect((staticOsPrecheck as Record<string, unknown>).when).toBe(
      (generatedOsPrecheck as Record<string, unknown>).when,
    )
    expect((staticOsPrecheck as Record<string, unknown>).tags).toBe(
      (generatedOsPrecheck as Record<string, unknown>).tags,
    )
  })
})

describe('parseAnsibleOutput', () => {
  it('produces one result per task (ok/changed/skipped/failed)', () => {
    const { taskResults, outputUnparseable } = parseAnsibleOutput(ansibleJsonOutput([
      { name: 'a', changed: true },
      { name: 'b', skipped: true },
      { name: 'c', failed: true, msg: 'boom' },
    ]))
    expect(outputUnparseable).toBe(false)
    expect(taskResults).toEqual([
      { name: 'a', status: 'ok', changed: true, message: 'a completed' },
      { name: 'b', status: 'skipped', changed: false, message: 'b skipped' },
      { name: 'c', status: 'failed', changed: false, message: 'boom' },
    ])
  })

  it('folds unreachable into failed with a default message when no msg', () => {
    const { taskResults } = parseAnsibleOutput(JSON.stringify({
      plays: [{ tasks: [{ task: { name: 'Gathering Facts' }, hosts: { h: { unreachable: true, failed: true } } }] }] }))
    expect(taskResults[0]).toEqual({
      name: 'Gathering Facts',
      status: 'failed',
      changed: false,
      message: 'host unreachable',
    })
  })

  it('falls back to a generic "<name> failed" message for a failed task without msg', () => {
    const { taskResults } = parseAnsibleOutput(ansibleJsonOutput([{ name: 'setup step', failed: true }]))
    expect(taskResults[0].message).toBe('setup step failed')
  })

  it('names an unnamed task "task"', () => {
    const { taskResults } = parseAnsibleOutput(JSON.stringify({
      plays: [{ tasks: [{ hosts: { h: { changed: true } } }] }] }))
    expect(taskResults[0].name).toBe('task')
  })

  it('skips a task with neither a name nor host results', () => {
    const { taskResults } = parseAnsibleOutput(JSON.stringify({ plays: [{ tasks: [{}] }] }))
    expect(taskResults).toEqual([])
  })

  it('flags empty output as unparseable', () => {
    expect(parseAnsibleOutput('').outputUnparseable).toBe(true)
    expect(parseAnsibleOutput('   ').outputUnparseable).toBe(true)
  })

  it('flags non-JSON output as unparseable', () => {
    expect(parseAnsibleOutput('not json {{{').outputUnparseable).toBe(true)
  })
})

describe('redactSecretValues', () => {
  it('replaces every occurrence of each non-empty secret value with ***', () => {
    expect(redactSecretValues('a=SECRET and b=SECRET', ['SECRET'])).toBe('a=*** and b=***')
  })

  it('skips empty-string secret values (would corrupt the text)', () => {
    expect(redactSecretValues('hello', [''])).toBe('hello')
  })

  it('returns the text unchanged when there are no secrets', () => {
    expect(redactSecretValues('hello', [])).toBe('hello')
  })
})

// cleanupStaleServerSetupDirs の挙動を unit テストする。実ファイル操作は fs を
// spy する形ではなく、実ディレクトリを作って検証する（TerminalSession.
// cleanupStaleSandboxes と同じ設計）。ただし実行中の常駐エージェントが同一
// ホスト上で保持している本物の /tmp エントリを誤って巻き込まないよう、
// os.tmpdir() 配下に隔離用の scratch ディレクトリを都度作成し、baseDir引数
// でそこだけを対象にする（本物の /tmp は一切走査しない）。
const SERVER_SETUP_TMP_PREFIX = 'ai-support-agent-server-setup-'

describe('cleanupStaleServerSetupDirs', () => {
  const os = require('os') as typeof import('os')
  const path = require('path') as typeof import('path')

  let baseDir: string

  beforeEach(() => {
    baseDir = actualFs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-stale-server-setup-test-'))
  })

  afterEach(() => {
    actualFs.rmSync(baseDir, { recursive: true, force: true })
  })

  function makeStaleDir(name: string, mtimeMs: number): string {
    const fullPath = path.join(baseDir, name)
    actualFs.mkdirSync(fullPath, { recursive: true })
    // mtime を過去にする
    const t = new Date(mtimeMs)
    actualFs.utimesSync(fullPath, t, t)
    return fullPath
  }

  it('24 時間以上古いものを削除する', () => {
    const oldPath = makeStaleDir(
      SERVER_SETUP_TMP_PREFIX + 'jest-old-' + Math.random().toString(36).slice(2),
      Date.now() - 25 * 60 * 60 * 1000,
    )

    const removed = cleanupStaleServerSetupDirs(24 * 60 * 60 * 1000, baseDir)
    expect(removed).toBe(1)
    expect(actualFs.existsSync(oldPath)).toBe(false)
  })

  it('新しいもの (24 時間以内) は残す', () => {
    const freshPath = makeStaleDir(
      SERVER_SETUP_TMP_PREFIX + 'jest-fresh-' + Math.random().toString(36).slice(2),
      Date.now() - 1000, // 1 秒前
    )

    cleanupStaleServerSetupDirs(24 * 60 * 60 * 1000, baseDir)
    expect(actualFs.existsSync(freshPath)).toBe(true)
  })

  it('maxAgeMs=0 で全削除する', () => {
    const freshPath = makeStaleDir(
      SERVER_SETUP_TMP_PREFIX + 'jest-all-' + Math.random().toString(36).slice(2),
      Date.now() - 1000,
    )

    const removed = cleanupStaleServerSetupDirs(0, baseDir)
    expect(removed).toBe(1)
    expect(actualFs.existsSync(freshPath)).toBe(false)
  })

  it('プレフィックスが一致しないエントリには触れない', () => {
    const unrelatedPath = makeStaleDir(
      'unrelated-app-dir-' + Math.random().toString(36).slice(2),
      Date.now() - 25 * 60 * 60 * 1000,
    )

    const removed = cleanupStaleServerSetupDirs(24 * 60 * 60 * 1000, baseDir)
    expect(removed).toBe(0)
    expect(actualFs.existsSync(unrelatedPath)).toBe(true)
  })

  it('baseDir の readdirSync が失敗したら 0 を返す', () => {
    const nonexistentDir = path.join(baseDir, 'does-not-exist')
    expect(cleanupStaleServerSetupDirs(24 * 60 * 60 * 1000, nonexistentDir)).toBe(0)
  })

  it('個別の削除失敗はログに記録し、他のディレクトリの削除は継続する', () => {
    const badPath = makeStaleDir(
      SERVER_SETUP_TMP_PREFIX + 'jest-bad-' + Math.random().toString(36).slice(2),
      Date.now() - 25 * 60 * 60 * 1000,
    )
    const goodPath = makeStaleDir(
      SERVER_SETUP_TMP_PREFIX + 'jest-good-' + Math.random().toString(36).slice(2),
      Date.now() - 25 * 60 * 60 * 1000,
    )

    mockRmSync.mockImplementation((...args: Parameters<typeof actualFs.rmSync>) => {
      if (args[0] === badPath) {
        throw new Error('EACCES: permission denied')
      }
      return actualFs.rmSync(...args)
    })

    const removed = cleanupStaleServerSetupDirs(24 * 60 * 60 * 1000, baseDir)

    expect(removed).toBe(1)
    expect(actualFs.existsSync(badPath)).toBe(true)
    expect(actualFs.existsSync(goodPath)).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('EACCES: permission denied'),
    )
  })
})

/**
 * Mid-run progress reporting.
 *
 * `runAnsiblePlaybook` buffers stdout until the process exits, and the bundled
 * `json` stdout callback only emits its document at the very end, so a run used
 * to report nothing at all until it finished. The callback now also appends
 * NDJSON events to a side file (see ansible/callback_plugins/json.py) which the
 * runner tails and forwards to the API while ansible is still running.
 *
 * The tailer's polling behavior is covered in progress-tailer.spec.ts; what is
 * asserted here is the wiring: the file is created inside the run's temp dir and
 * handed to ansible, its events reach the API, secrets are redacted on the way,
 * and a failure to deliver never affects the run's own result.
 */
describe('runServerSetup - mid-run progress', () => {
  function progressFilePathFromLastRun(): string {
    const [, , options] = mockExecFile.mock.calls[mockExecFile.mock.calls.length - 1]
    const env = (options as { env: NodeJS.ProcessEnv }).env
    return env.AI_SUPPORT_AGENT_PROGRESS_FILE as string
  }

  function writeProgress(events: Record<string, unknown>[]): void {
    actualFs.appendFileSync(
      progressFilePathFromLastRun(),
      events.map((event) => JSON.stringify(event)).join('\n') + '\n',
    )
  }

  const SECRET_BODY = `
- name: Configure db password
  ansible.builtin.lineinfile:
    path: /etc/app.conf
    line: "password={{ DB_PASSWORD }}"
`

  // What the callback writes to the progress file...
  const START = { seq: 1, phase: 'start', name: 'os_init : Update apt cache' }
  const END = {
    seq: 2,
    phase: 'end',
    name: 'os_init : Update apt cache',
    host: 'target',
    result: { changed: true, failed: false, skipped: false },
  }
  // ...and what the agent sends on, mapped through the same `taskResultFrom`
  // the authoritative per-task results use.
  const SENT_START = { seq: 1, phase: 'start', name: 'os_init : Update apt cache' }
  const SENT_END = {
    seq: 2,
    phase: 'end',
    name: 'os_init : Update apt cache',
    status: 'ok',
    changed: true,
    message: 'os_init : Update apt cache completed',
  }

  it('points ansible at a progress file inside the run temp dir', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(progressFilePathFromLastRun()).toBe(`${tmpDir}/progress.ndjson`)

    resolveExecFile(0, defaultOutput())
    await runPromise
  })

  it('creates the progress file with 0600 before ansible starts', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    // 失敗タスクの msg は送信時に redaction されるが、ファイル上には素のまま
    // 書かれ得る。隣の extra-vars.json と同じ 0600 にそろえる（親ディレクトリが
    // 0700 でも、多層防御として権限を明示する）。
    const progressWrite = mockWriteFileSync.mock.calls.find((c) =>
      String(c[0]).endsWith('progress.ndjson'),
    )
    expect(progressWrite?.[2]).toEqual({ mode: 0o600 })

    resolveExecFile(0, defaultOutput())
    await runPromise
  })

  it('forwards progress events written during the run to the API', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), {
      commandId: 'cmd-1',
      client,
      agentId: 'agent-42',
    })
    await flushUntilExecFileCalled()

    writeProgress([START, END])
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    expect(submitServerSetupProgress).toHaveBeenCalledWith(
      'cmd-1',
      [SENT_START, SENT_END],
      'agent-42',
    )
  })

  it('redacts secret values that leak into a progress message', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({
      submitServerSetupProgress,
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: { DB_PASSWORD: 'sup3r-s3cr3t-value' },
        secretNames: ['DB_PASSWORD'],
      }),
    })
    const runPromise = runServerSetup(makePayload({ body: SECRET_BODY }), {
      commandId: 'cmd-1',
      client,
    })
    await flushUntilExecFileCalled()

    writeProgress([
      {
        seq: 1,
        phase: 'end',
        name: 'Configure db password',
        host: 'target',
        result: {
          changed: false,
          failed: true,
          skipped: false,
          msg: 'leaked plaintext: sup3r-s3cr3t-value',
        },
      },
    ])
    resolveExecFile(0, defaultOutput())
    await runPromise

    const sent = JSON.stringify(submitServerSetupProgress.mock.calls[0][1])
    expect(sent).not.toContain('sup3r-s3cr3t-value')
    expect(sent).toContain('***')
  })

  it('redacts a secret that leaks into a progress task name', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({
      submitServerSetupProgress,
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: { DB_PASSWORD: 'sup3r-s3cr3t-value' },
        secretNames: ['DB_PASSWORD'],
      }),
    })
    const runPromise = runServerSetup(makePayload({ body: SECRET_BODY }), {
      commandId: 'cmd-1',
      client,
    })
    await flushUntilExecFileCalled()

    writeProgress([
      { seq: 1, phase: 'start', name: 'echo sup3r-s3cr3t-value' },
    ])
    resolveExecFile(0, defaultOutput())
    await runPromise

    const sent = JSON.stringify(submitServerSetupProgress.mock.calls[0][1])
    expect(sent).not.toContain('sup3r-s3cr3t-value')
  })

  it('truncates an over-long failure message to the API limit', async () => {
    // API 側 DTO は message に @MaxLength(10000)。超えると ValidationPipe が
    // バッチ全体を 400 で拒否し、tailer はオフセットを進めているため
    // その区間の進捗が無言で消える。apt / シェル出力は容易に超える。
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    writeProgress([
      {
        seq: 1,
        phase: 'end',
        name: 'a : noisy',
        host: 'target',
        result: { changed: false, failed: true, skipped: false, msg: 'x'.repeat(20000) },
      },
    ])
    resolveExecFile(0, defaultOutput())
    await runPromise

    const sent = submitServerSetupProgress.mock.calls[0][1][0]
    expect(sent.message.length).toBeLessThanOrEqual(10000)
    // 切り捨てたことが分かるようにする（無言で消さない）。
    expect(sent.message).toContain('truncated')
  })

  it('truncates an over-long task name to the API limit', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    writeProgress([{ seq: 1, phase: 'start', name: 'n'.repeat(5000) }])
    resolveExecFile(0, defaultOutput())
    await runPromise

    const sent = submitServerSetupProgress.mock.calls[0][1][0]
    expect(sent.name.length).toBeLessThanOrEqual(1000)
  })

  it('leaves a normal-length message untouched', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    writeProgress([
      {
        seq: 1,
        phase: 'end',
        name: 'a : ok',
        host: 'target',
        result: { changed: false, failed: true, skipped: false, msg: 'permission denied' },
      },
    ])
    resolveExecFile(0, defaultOutput())
    await runPromise

    expect(submitServerSetupProgress.mock.calls[0][1][0].message).toBe(
      'permission denied',
    )
  })

  it('still succeeds when progress delivery fails', async () => {
    const submitServerSetupProgress = jest
      .fn()
      .mockRejectedValue(new Error('network down'))
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    writeProgress([START, END])
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    // Progress is a convenience channel; submitResult still carries the
    // authoritative per-task results.
    expect(result.success).toBe(true)
    expect(submitServerSetupProgress).toHaveBeenCalled()
  })

  it('delivers progress written after the last poll when the run ends', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    // Written immediately before the process exits, i.e. between two polls.
    writeProgress([END])
    resolveExecFile(0, defaultOutput())
    await runPromise

    expect(submitServerSetupProgress).toHaveBeenCalledTimes(1)
  })

  it('reports progress for a failed run too', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const client = makeClient({ submitServerSetupProgress })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    writeProgress([START])
    resolveExecFile(2, defaultOutput(), 'fatal!')
    const result = await runPromise

    expect(result.success).toBe(false)
    expect(submitServerSetupProgress).toHaveBeenCalledWith('cmd-1', [SENT_START], '')
  })

  it('does not write a progress file when no progress sink is wired (local dev run)', async () => {
    const client = makeClient()
    const runPromise = executeServerSetupAnsible({
      executionId: 'exec-1',
      body: makePayload().body,
      mode: 'resident',
      targetOs: 'linux',
      credential: CREDENTIAL,
      variables: {},
      secretNames: [],
      tenantCode: 'acme',
      sshHostId: 'host-1',
      client,
    })
    await flushUntilExecFileCalled()

    const [, , options] = mockExecFile.mock.calls[0]
    const env = (options as { env: NodeJS.ProcessEnv }).env
    expect(env.AI_SUPPORT_AGENT_PROGRESS_FILE).toBeUndefined()

    resolveExecFile(0, defaultOutput())
    await runPromise
  })
})

/**
 * 自己再起動待ちの申告（awaiting self restart）。
 *
 * `ai_support_agent_k8s` ロールがレシピの中に「このプレイを実行しているエージェント
 * 自身」を見つけた場合、全プロジェクトの配置を終えたあとで自分の StatefulSet を
 * apply / restart する。その時点で Pod が置き換わるため、この実行の結果は原理的に
 * 報告されない（サーバー側は running のまま滞留し、watchdog が回収するまで残る）。
 *
 * そこでロールは再起動へ進む**前**にマーカーファイルをコントローラ（＝このエージェント）
 * 側へ置き、エージェントの ack ファイルを待つ。ここで固定するのは配線:
 * 予約変数として両パスを extra-vars へ渡すこと、レシピから上書きできないこと、
 * そして申告がプレイの継続より先に完了することである。
 */
describe('runServerSetup - awaiting-self-restart declaration', () => {
  function extraVarsOfLastRun(): Record<string, string> {
    return JSON.parse(writtenFile('extra-vars.json') as string) as Record<string, string>
  }

  it('passes the reserved marker / ack paths inside the run temp dir', async () => {
    const client = makeClient()
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    const extraVars = extraVarsOfLastRun()
    expect(extraVars[SELF_RESTART_MARKER_VAR]).toBe(`${tmpDir}/self-restart.marker.json`)
    expect(extraVars[SELF_RESTART_ACK_VAR]).toBe(`${tmpDir}/self-restart.ack`)

    resolveExecFile(0, defaultOutput())
    await runPromise
  })

  it('cannot be shadowed by project (ANSIBLE#) variables of the same name', async () => {
    // ロールはこのパスへ `copy` する。レシピ側から差し替えられると、エージェント
    // ホストの任意のパスへ書き込ませる手段になる。
    const client = makeClient({
      getServerSetupVariables: jest.fn().mockResolvedValue({
        variables: {
          [SELF_RESTART_MARKER_VAR]: '/etc/cron.d/pwn',
          [SELF_RESTART_ACK_VAR]: '/etc/cron.d/pwn.ack',
        },
        secretNames: [],
      }),
    })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    const extraVars = extraVarsOfLastRun()
    expect(extraVars[SELF_RESTART_MARKER_VAR]).toBe(`${tmpDir}/self-restart.marker.json`)
    expect(extraVars[SELF_RESTART_ACK_VAR]).toBe(`${tmpDir}/self-restart.ack`)

    resolveExecFile(0, defaultOutput())
    await runPromise
  })

  it('hands the role empty paths when nothing is watching (local dev run)', async () => {
    // 監視していない経路で空でない値を渡すと、ロールは誰も答えない ack を待って
    // 無駄に止まる。キー自体は必ず書く（書かないとレシピ側の同名変数が生き残る）。
    const client = makeClient()
    const runPromise = executeServerSetupAnsible({
      executionId: 'exec-1',
      body: makePayload().body,
      mode: 'resident',
      targetOs: 'linux',
      credential: CREDENTIAL,
      variables: {},
      secretNames: [],
      tenantCode: 'acme',
      sshHostId: 'host-1',
      client,
    })
    await flushUntilExecFileCalled()

    const extraVars = extraVarsOfLastRun()
    expect(extraVars[SELF_RESTART_MARKER_VAR]).toBe('')
    expect(extraVars[SELF_RESTART_ACK_VAR]).toBe('')

    resolveExecFile(0, defaultOutput())
    await runPromise
  })

  it('uses the same variable names the ai_support_agent_k8s role declares in defaults', () => {
    const defaultsPath = path.join(
      __dirname,
      '..',
      '..',
      'ansible',
      'roles',
      'ai_support_agent_k8s',
      'defaults',
      'main.yml',
    )
    const defaults = load(actualFs.readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>
    for (const name of [SELF_RESTART_MARKER_VAR, SELF_RESTART_ACK_VAR]) {
      expect(Object.prototype.hasOwnProperty.call(defaults, name)).toBe(true)
      expect(defaults[name]).toBe('')
    }
  })
})

describe('runServerSetup - awaiting-self-restart declaration (mid-run)', () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  function reservedPath(name: string): string {
    const extraVars = JSON.parse(writtenFile('extra-vars.json') as string) as Record<string, string>
    return extraVars[name]
  }

  it('declares to the API and only then answers the role, while ansible is still running', async () => {
    // 順序が本体: ロールは ack を待ってから自分を再起動する。ack が申告より先に
    // 書かれると、申告が届く前に Pod が消えて機能そのものが無意味になる。
    let releaseDeclaration: (() => void) | undefined
    const declareServerSetupAwaitingSelfRestart = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDeclaration = resolve
        }),
    )
    const client = makeClient()
    ;(client as unknown as Record<string, unknown>).declareServerSetupAwaitingSelfRestart =
      declareServerSetupAwaitingSelfRestart
    const runPromise = runServerSetup(makePayload(), {
      commandId: 'cmd-1',
      client,
      agentId: 'agent-42',
    })
    await flushUntilExecFileCalled()

    // ロールが（自己ターゲットの apply へ進む直前に）置くマーカー。
    actualFs.writeFileSync(
      reservedPath(SELF_RESTART_MARKER_VAR),
      JSON.stringify({ targets: ['ai-support-agent'] }),
    )
    await jest.advanceTimersByTimeAsync(1000)

    expect(declareServerSetupAwaitingSelfRestart).toHaveBeenCalledWith('cmd-1', 'agent-42')
    // 申告が完了するまで ack は書かれない（＝ロールは待ち続ける）。
    expect(actualFs.existsSync(reservedPath(SELF_RESTART_ACK_VAR))).toBe(false)

    releaseDeclaration!()
    await jest.advanceTimersByTimeAsync(0)
    expect(actualFs.existsSync(reservedPath(SELF_RESTART_ACK_VAR))).toBe(true)

    // ansible はここまでずっと実行中（＝申告は再起動より前）。
    resolveExecFile(0, defaultOutput())
    const result = await runPromise
    expect(result.success).toBe(true)
  })

  it('does not declare anything when the role never signals a self restart', async () => {
    const declareServerSetupAwaitingSelfRestart = jest.fn().mockResolvedValue(undefined)
    const client = makeClient()
    ;(client as unknown as Record<string, unknown>).declareServerSetupAwaitingSelfRestart =
      declareServerSetupAwaitingSelfRestart
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    await jest.advanceTimersByTimeAsync(5000)
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    expect(declareServerSetupAwaitingSelfRestart).not.toHaveBeenCalled()
  })

  it('still finishes the run when the declaration fails', async () => {
    const declareServerSetupAwaitingSelfRestart = jest
      .fn()
      .mockRejectedValue(new Error('network down'))
    const client = makeClient()
    ;(client as unknown as Record<string, unknown>).declareServerSetupAwaitingSelfRestart =
      declareServerSetupAwaitingSelfRestart
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    actualFs.writeFileSync(reservedPath(SELF_RESTART_MARKER_VAR), '{}')
    await jest.advanceTimersByTimeAsync(1000)

    // 申告に失敗しても ack は書く（ロールを待たせ続けない）。失敗は握り潰さず
    // ログへ残る（self-restart-declaration.spec.ts が固定）。
    expect(actualFs.existsSync(reservedPath(SELF_RESTART_ACK_VAR))).toBe(true)

    resolveExecFile(0, defaultOutput())
    const result = await runPromise
    expect(result.success).toBe(true)
    expect(allLoggedText()).toContain('network down')
  })

  /**
   * 申告が失敗したことを**運用者が実際に見る場所**へ出す配線。
   *
   * エージェントのプロセスはこの直後に消えるため、標準出力のログ行は誰にも
   * 届かない。既存の進捗イベント経路に1件流し、実行詳細のタスクログに残す。
   */
  it('declares failure into the execution log through the progress channel', async () => {
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const declareServerSetupAwaitingSelfRestart = jest
      .fn()
      .mockRejectedValue(new Error('network down'))
    const client = makeClient({ submitServerSetupProgress })
    ;(client as unknown as Record<string, unknown>).declareServerSetupAwaitingSelfRestart =
      declareServerSetupAwaitingSelfRestart
    const runPromise = runServerSetup(makePayload(), {
      commandId: 'cmd-1',
      client,
      agentId: 'agent-42',
    })
    await flushUntilExecFileCalled()

    actualFs.writeFileSync(reservedPath(SELF_RESTART_MARKER_VAR), '{}')
    await jest.advanceTimersByTimeAsync(1000)

    const noticeCall = submitServerSetupProgress.mock.calls.find(
      (call: unknown[]) =>
        (call[1] as { status?: string }[]).some((e) => e.status === 'failed'),
    )
    expect(noticeCall).toBeDefined()
    expect(noticeCall![0]).toBe('cmd-1')
    expect(noticeCall![2]).toBe('agent-42')
    expect(String(noticeCall![1][0].message)).toContain('network down')

    resolveExecFile(0, defaultOutput())
    const result = await runPromise
    expect(result.success).toBe(true)
  })

  it('treats an unacknowledged 200 as a failed declaration', async () => {
    // 最も起きやすい経路: HTTP は成功しているのに反映されていない。
    const submitServerSetupProgress = jest.fn().mockResolvedValue(undefined)
    const declareServerSetupAwaitingSelfRestart = jest
      .fn()
      .mockResolvedValue({ acknowledged: false, outcome: 'not_found' })
    const client = makeClient({ submitServerSetupProgress })
    ;(client as unknown as Record<string, unknown>).declareServerSetupAwaitingSelfRestart =
      declareServerSetupAwaitingSelfRestart
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()

    actualFs.writeFileSync(reservedPath(SELF_RESTART_MARKER_VAR), '{}')
    await jest.advanceTimersByTimeAsync(1000)

    const noticeCall = submitServerSetupProgress.mock.calls.find(
      (call: unknown[]) =>
        (call[1] as { status?: string }[]).some((e) => e.status === 'failed'),
    )
    expect(noticeCall).toBeDefined()
    expect(String(noticeCall![1][0].message)).toContain('not_found')

    // 失敗として扱っても ack は書く（ロールを 60 秒待たせ続けない）。
    const ack = JSON.parse(
      actualFs.readFileSync(reservedPath(SELF_RESTART_ACK_VAR), 'utf8') as string,
    ) as Record<string, unknown>
    expect(ack.declared).toBe(false)

    resolveExecFile(0, defaultOutput())
    const result = await runPromise
    expect(result.success).toBe(true)
  })
})


describe('Sentry supervised execution', () => {
  const body = (operation = 'install') => `- include_role:\n    name: sentry\n  vars:\n    sentry_operation: ${operation}\n`
  const remoteOutput = (value: Record<string, unknown>) => JSON.stringify({
    plays: [{tasks: [{hosts: {host: {stdout: JSON.stringify(value)}}}]}],
  })
  async function waitForProbe() {
    for (let i = 0; i < 100 && mockExecFile.mock.calls.length < 2; i++) await Promise.resolve()
    expect(mockExecFile).toHaveBeenCalledTimes(2)
  }
  afterEach(() => mockExecFile.mockReset())

  it.each(['stop', 'diagnose', 'verify'])('does not install packages before %s', operation => {
    const plays = load(generatePlaybook([{include_role: {name: 'sentry'}, vars: {sentry_operation: operation}}])) as Array<{tasks: Record<string, unknown>[]}>
    expect(plays[0].tasks.some(task => 'ansible.builtin.apt' in task)).toBe(false)
  })

  it('uses bounded Sentry timeouts, trusted operation and authoritative outcome', async () => {
    const client = makeClient({getServerSetupVariables: jest.fn().mockResolvedValue({
      variables: {sentry_operation: 'stop', sentry_execution_id: 'other', SENTRY_DOMAIN: 'sentry.example.com'}, secretNames: [],
    })})
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-1', client})
    await flushUntilExecFileCalled()
    expect(mockExecFile.mock.calls[0][2].timeout).toBe(100 * 60 * 1000)
    const extra = JSON.parse(writtenFile('extra-vars.json')!)
    expect(extra.sentry_operation).toBeUndefined()
    expect(extra.sentry_execution_id).toBe('exec-1')
    expect(extra.SENTRY_DOMAIN).toBe('sentry.example.com')
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : installation'}]))
    await waitForProbe()
    expect(mockExecFile.mock.calls[1][2].timeout).toBe(7 * 60 * 1000)
    resolveExecFile(0, remoteOutput({run_id: 'exec-1', phase: 'complete', settled: true, active: false, publication: 'pending'}))
    const result = await pending
    expect(result.success).toBe(true)
    expect(JSON.parse(result.data as string).sentry).toMatchObject({settled: true, publicationState: 'pending'})
    expect(result.serverSetupConfigurationCompletion).toEqual({executionId: 'exec-1', evidence: {kind: 'sentry-settled', sshHostId: 'host-1', runId: 'exec-1', settled: true, active: false}})
  })

  it.each([
    {run_id: 'exec-1', settled: true},
    {run_id: 'exec-1', settled: true, active: true},
    {run_id: 'other-install', settled: true, active: false},
    {run_id: 'exec-1', settled: false, active: false},
  ])('rejects incomplete or mismatched authoritative evidence: %j', async remote => {
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-2', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : installation'}]))
    await waitForProbe()
    resolveExecFile(0, remoteOutput(remote))
    expect((await pending).serverSetupConfigurationCompletion).toBeUndefined()
  })

  it.each([
    ['upgrade', '    sentry_target_version: "26.11.0"\n'],
    ['restore', '    sentry_restore_backup: exec-0\n'],
  ])('gives %s the extended cap and never certifies another run as its outcome', async (operation, extra) => {
    const pending = runServerSetup(makePayload({body: body(operation) + extra}), {commandId: 'sentry-long', client: makeClient()})
    await flushUntilExecFileCalled()
    expect(mockExecFile.mock.calls[0][2].timeout).toBe(140 * 60 * 1000)
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : upgrade'}]))
    await waitForProbe()
    resolveExecFile(0, remoteOutput({run_id: 'older-run', phase: 'complete', settled: true, active: false}))
    const result = await pending
    expect(result.serverSetupConfigurationCompletion).toBeUndefined()
    expect(JSON.parse(result.data as string).sentry).toEqual({settled: false, stopState: 'unconfirmed'})
  })

  it('still lets a diagnosis certify the settled run it observed', async () => {
    const pending = runServerSetup(makePayload({body: body('diagnose')}), {commandId: 'sentry-diag', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : diagnose'}]))
    await waitForProbe()
    resolveExecFile(0, remoteOutput({run_id: 'older-run', phase: 'complete', settled: true, active: false}))
    const result = await pending
    expect(result.serverSetupConfigurationCompletion).toMatchObject({evidence: {kind: 'sentry-settled', runId: 'older-run'}})
  })

  it('does not certify a settled remote when the main child never closed', async () => {
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-no-close', client: makeClient()})
    await flushUntilExecFileCalled()
    mockExecFile.mock.calls.at(-1)!.at(-1)(Object.assign(new Error('kill EPERM'), {killed: true}), '', '')
    await waitForProbe()
    resolveExecFile(0, remoteOutput({run_id: 'exec-1', settled: true, active: false}))
    const result = await pending
    expect(result.serverSetupConfigurationCompletion).toBeUndefined()
    expect(JSON.parse(result.data as string).serverSetupLocalTermination).toBeUndefined()
  })

  it('keeps a timed-out Sentry admission unresolved despite local close and a settled remote snapshot', async () => {
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-timeout', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFileWithError(Object.assign(new Error('timeout'), {killed: true, signal: 'SIGTERM'}))
    await waitForProbe()
    resolveExecFile(0, remoteOutput({run_id: 'exec-1', settled: true, active: false}))
    const result = await pending
    expect(result.serverSetupConfigurationCompletion).toBeUndefined()
    expect(JSON.parse(result.data as string).serverSetupLocalTermination).toEqual({executionId: 'exec-1', sshHostId: 'host-1', processClosed: true})
  })

  it('keeps an unreachable remote outcome unresolved even after local success', async () => {
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-2', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : installation'}]))
    await waitForProbe()
    resolveExecFile(4, '')
    const result = await pending
    expect(JSON.parse(result.data as string).sentry).toEqual({settled: false, stopState: 'unconfirmed'})
    expect(JSON.parse(result.data as string).serverSetupLocalTermination).toEqual({processClosed: true, executionId: 'exec-1', sshHostId: 'host-1'})
  })

  it.each(['stop', 'diagnose'])('preserves confirmed termination after standalone %s without allowing migration replay', async operation => {
    const pending = runServerSetup(makePayload({body: body(operation)}), {commandId: `sentry-${operation}`, client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : recovery'}]))
    await waitForProbe()
    resolveExecFile(0, remoteOutput({run_id: 'old-install', phase: 'installing', settled: false, active: false, stop_state: 'confirmed'}))
    const result = await pending
    expect(result.success).toBe(true)
    expect(JSON.parse(result.data as string).sentry).toMatchObject({settled: false, stopState: 'confirmed'})
  })

  it('does not trust an old stop marker when the installer is active again', async () => {
    const pending = runServerSetup(makePayload({body: body('diagnose')}), {commandId: 'sentry-active', client: makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(1, ansibleJsonOutput([{name: 'sentry : recovery', failed: true}]))
    await waitForProbe()
    resolveExecFile(0, remoteOutput({run_id: 'old-install', phase: 'installing', settled: false, active: true, stop_state: 'confirmed'}))
    const result = await pending
    expect(JSON.parse(result.data as string).sentry.stopState).not.toBe('confirmed')
  })

  it('polls an ECS stop request and confirms the remote installer stopped', async () => {
    const kill = jest.fn()
    mockExecFile.mockReturnValue(Object.assign(new EventEmitter(), {kill}))
    const client = makeClient()
    const control = jest.fn().mockResolvedValue({stopRequested: true})
    Object.assign(client, {getServerSetupControl: control})
    const pending = runServerSetup(makePayload({body: body()}), {
      commandId: 'sentry-ecs-cancel', agentId: 'ecs-agent', client,
    })
    await flushUntilExecFileCalled()
    for (let i = 0; i < 100 && !kill.mock.calls.length; i++) await Promise.resolve()
    expect(control).toHaveBeenCalledWith('sentry-ecs-cancel', 'ecs-agent')
    expect(kill).toHaveBeenCalledWith('SIGTERM')
    resolveExecFileWithError(Object.assign(new Error('cancelled'), {killed: true, signal: 'SIGTERM'}))
    await waitForProbe()
    expect(writtenFile('sentry-result.yml')).toContain('stop')
    resolveExecFile(0, remoteOutput({run_id: 'exec-1', phase: 'installing', settled: false, active: false, stop_state: 'confirmed'}))
    const result = await pending
    expect(JSON.parse(result.data as string).sentry).toMatchObject({stopState: 'confirmed', cancelled: true})
  })

  it('ignores a late stop lookup after Ansible finishes and leaves the remote probe running', async () => {
    const kill = jest.fn()
    mockExecFile.mockReturnValue(Object.assign(new EventEmitter(), {kill}))
    let reply!: (value: {stopRequested: boolean}) => void
    const client = makeClient()
    Object.assign(client, {getServerSetupControl: jest.fn().mockImplementation(() => new Promise(resolve => {reply = resolve}))})
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-late-stop', client})
    await flushUntilExecFileCalled()
    resolveExecFile(0, ansibleJsonOutput([{name: 'sentry : installation'}]))
    await waitForProbe()
    reply({stopRequested: true})
    for (let i = 0; i < 10; i++) await Promise.resolve()
    expect(kill).not.toHaveBeenCalled()
    resolveExecFile(0, remoteOutput({run_id: 'exec-1', phase: 'complete', settled: true, active: false}))
    expect((await pending).success).toBe(true)
  })

  it('retries failed stop lookups without overlapping requests and stops polling at completion', async () => {
    jest.useFakeTimers()
    try {
      const kill = jest.fn()
      mockExecFile.mockReturnValue(Object.assign(new EventEmitter(), {kill}))
      let reply!: (value: {stopRequested: boolean}) => void
      const control = jest.fn().mockRejectedValueOnce(new Error('temporary outage'))
        .mockImplementation(() => new Promise(resolve => {reply = resolve}))
      const client = makeClient()
      Object.assign(client, {getServerSetupControl: control})
      const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-retry-stop', client})
      await flushUntilExecFileCalled()
      await jest.advanceTimersByTimeAsync(5_000)
      expect(control).toHaveBeenCalledTimes(2)
      await jest.advanceTimersByTimeAsync(10_000)
      expect(control).toHaveBeenCalledTimes(2)
      reply({stopRequested: true})
      for (let i = 0; i < 20; i++) await Promise.resolve()
      expect(kill).toHaveBeenCalledTimes(1)
      resolveExecFileWithError(Object.assign(new Error('cancelled'), {killed: true}))
      await waitForProbe()
      await jest.advanceTimersByTimeAsync(10_000)
      expect(control).toHaveBeenCalledTimes(2)
      resolveExecFile(0, remoteOutput({run_id: 'exec-1', phase: 'installing', settled: false, active: false, stop_state: 'confirmed'}))
      await pending
    } finally {
      jest.useRealTimers()
    }
  })

  it('confirms remote cancellation without treating an interrupted migration as retryable', async () => {
    mockExecFile.mockReturnValue(Object.assign(new EventEmitter(), {kill: jest.fn()}))
    const pending = runServerSetup(makePayload({body: body()}), {commandId: 'sentry-cancel', client: makeClient()})
    await flushUntilExecFileCalled()
    expect(cancelProcess('sentry-cancel')).toBe(true)
    resolveExecFileWithError(Object.assign(new Error('cancelled'), {killed: true, signal: 'SIGTERM'}))
    await waitForProbe()
    expect(writtenFile('sentry-result.yml')).toContain('exec-1')
    resolveExecFile(0, remoteOutput({run_id: 'exec-1', phase: 'installing', settled: false, stop_state: 'confirmed'}))
    const result = await pending
    expect(result.success).toBe(false)
    expect(JSON.parse(result.data as string).sentry).toMatchObject({settled: false, stopState: 'confirmed', cancelled: true})
  })
})

// ---------------------------------------------------------------------------
// Windows (OpenSSH) support — admin-docs specifications/server-setup-windows-openssh.md §5
// ---------------------------------------------------------------------------

const WINDOWS_BODY = `
- name: Create work dir
  ansible.windows.win_file:
    path: 'C:\\temp\\work'
    state: directory
`

const WINDOWS_CREDENTIAL = {
  hostId: 'host-1',
  hostname: '203.0.113.20',
  port: 22,
  username: 'Administrator',
  authType: 'privateKey',
  privateKey: PRIVATE_KEY,
  os: 'windows' as const,
}

/** `ansible-galaxy collection list --format json` output with both pinned Windows collections. */
function galaxyListOutput(collections: Record<string, string> = { 'ansible.windows': '3.8.0', 'community.windows': '3.3.0' }): string {
  return JSON.stringify({
    '/usr/share/ansible/collections/ansible_collections': Object.fromEntries(
      Object.entries(collections).map(([name, version]) => [name, { version }]),
    ),
  })
}

async function flushUntilExecFileCalledTimes(n: number): Promise<void> {
  for (let i = 0; i < 200 && mockExecFile.mock.calls.length < n; i++) {
    await Promise.resolve()
  }
}

function windowsPayload(overrides: Partial<ServerSetupExecPayload> = {}): ServerSetupExecPayload {
  return makePayload({ body: WINDOWS_BODY, targetOs: 'windows', dispatchMode: 'resident_agent', ...overrides })
}

function windowsClient(credential: Record<string, unknown> = WINDOWS_CREDENTIAL, variables: ServerSetupVariablesResponse = NO_VARIABLES): ApiClient {
  return makeClient({
    getServerSetupSshCredential: jest.fn().mockResolvedValue(credential),
    getServerSetupVariables: jest.fn().mockResolvedValue(variables),
  })
}

/** Drives a Windows run: answers the collection check, then the playbook run. */
async function runWindows(
  payload: ServerSetupExecPayload = windowsPayload(),
  client: ApiClient = windowsClient(),
): Promise<Awaited<ReturnType<typeof runServerSetup>>> {
  const runPromise = runServerSetup(payload, { commandId: 'cmd-win', client })
  await flushUntilExecFileCalledTimes(1)
  resolveExecFile(0, galaxyListOutput())
  await flushUntilExecFileCalledTimes(2)
  resolveExecFile(0, ansibleJsonOutput([{ name: 'Create work dir', changed: true }]))
  return runPromise
}

describe('resolveTargetOs', () => {
  it('resolves an absent targetOs to linux (payloads from api builds that predate Windows support)', () => {
    expect(resolveTargetOs({})).toBe('linux')
    expect(resolveTargetOs(undefined)).toBe('linux')
    expect(resolveTargetOs(null)).toBe('linux')
  })

  it.each(['linux', 'windows'] as const)('accepts %s', (os) => {
    expect(resolveTargetOs({ targetOs: os as 'windows' })).toBe(os)
  })

  it.each(['Windows', 'macos', '', 1, null, {}])('rejects the unknown value %p', (value) => {
    expect(resolveTargetOs({ targetOs: value as unknown as 'windows' })).toBeNull()
  })
})

describe('runServerSetup - targetOs payload validation', () => {
  it('rejects an unknown targetOs before any credential fetch', async () => {
    const client = makeClient()
    const result = await runServerSetup(
      makePayload({ targetOs: 'macos' as unknown as 'windows' }),
      { commandId: 'cmd-1', client },
    )

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('targetOs')
      expect(result.error).toContain('"macos"')
    }
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it('validates a Windows payload with the Windows guard (a Linux role is rejected before any credential fetch)', async () => {
    const client = windowsClient()
    const result = await runServerSetup(windowsPayload({ body: DEFAULT_BODY }), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('server_setup_exec: recipe body rejected')
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
  })

  it('validates a Linux payload with the Linux guard (a Windows module is rejected)', async () => {
    const client = makeClient()
    const result = await runServerSetup(makePayload({ body: WINDOWS_BODY }), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('module not in allowlist')
    expect(client.getServerSetupSshCredential).not.toHaveBeenCalled()
  })

  it('passes the resolved targetOs to the execution-time guard re-validation', async () => {
    const guard = jest.requireActual('../../src/server-setup/ansible-task-guard') as typeof import('../../src/server-setup/ansible-task-guard')
    const spy = jest.spyOn(guard, 'validateAnsibleTasks')
    try {
      const result = await runWindows()
      expect(result.success).toBe(true)
      expect(spy).toHaveBeenCalledTimes(2)
      for (const call of spy.mock.calls) {
        expect(call[1]).toMatchObject({ targetOs: 'windows', mode: 'resident' })
      }
    } finally {
      spy.mockRestore()
    }
  })
})

describe('runServerSetup - credential OS check (TOCTOU)', () => {
  it.each([
    ['the payload is windows but the host is now linux (no os)', windowsPayload(), { ...WINDOWS_CREDENTIAL, os: undefined }, ["dispatched for target OS 'windows'", "configured as 'linux'"]],
    ['the payload is linux but the host is now windows', makePayload(), WINDOWS_CREDENTIAL, ["dispatched for target OS 'linux'", "configured as 'windows'"]],
  ])('fails when %s', async (_label, payload, credential, expected) => {
    const client = windowsClient(credential)
    const result = await runServerSetup(payload, { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      for (const text of expected) expect(result.error).toContain(text)
      expect(result.error).toContain('host-1')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
    expect(mockExecFile).not.toHaveBeenCalled()
  })

  it('rejects an unknown os value in the credential', async () => {
    const client = windowsClient({ ...WINDOWS_CREDENTIAL, os: 'macos' })
    const result = await runServerSetup(windowsPayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('"macos"')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it('rejects a Windows host using password authentication', async () => {
    const client = windowsClient({ ...WINDOWS_CREDENTIAL, authType: 'password', privateKey: 'pw' })
    const result = await runServerSetup(windowsPayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('public-key')
      expect(result.error).toContain('"password"')
      expect(result.error).not.toContain('pw"')
    }
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it.each([
    ['ssh', { connectionType: 'ssh' }],
    ['tailscale', { connectionType: 'tailscale', tailnetHostname: 'win.tailnet.ts.net' }],
    ['ssm', { connectionType: 'ssm' }],
    ['undefined-valued key', { connectionType: undefined }],
  ])('rejects a Windows credential that carries a connectionType key (%s)', async (_label, extra) => {
    const client = windowsClient({ ...WINDOWS_CREDENTIAL, ...extra })
    const result = await runServerSetup(windowsPayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('connectionType')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  it('accepts a Linux credential with an explicit os: linux', async () => {
    const client = makeClient({ getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, os: 'linux' }) })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    expect((await runPromise).success).toBe(true)
  })

  it('validateCredentialForTargetOs returns null for a matching Windows key credential', () => {
    expect(validateCredentialForTargetOs(WINDOWS_CREDENTIAL, 'windows')).toBeNull()
    expect(validateCredentialForTargetOs(CREDENTIAL, 'linux')).toBeNull()
  })
})

describe('runServerSetup - username validation (USERNAME_RE)', () => {
  it.each(['john.doe', 'svc_admin', 'Administrator', '_x', 'a-b.c'])('accepts %s', async (username) => {
    const client = makeClient({ getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, username }) })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    const result = await runPromise

    expect(result.success).toBe(true)
    const inventory = JSON.parse(writtenFile('inventory.yml') as string)
    expect(inventory.target.hosts[CREDENTIAL.hostname].ansible_user).toBe(username)
  })

  it.each(['-oProxyCommand=x', '-x', '.hidden', 'a b', 'DOMAIN\\user', 'user@corp.example'])('rejects %s', async (username) => {
    const client = makeClient({ getServerSetupSshCredential: jest.fn().mockResolvedValue({ ...CREDENTIAL, username }) })
    const result = await runServerSetup(makePayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('username')
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })
})

describe('Linux output is byte-identical to the pre-Windows implementation', () => {
  const fixture = (name: string): string =>
    actualFs.readFileSync(path.join(__dirname, 'fixtures', 'linux-play-baseline', name), 'utf8')

  it.each([
    ['plain.yml', [{ name: 'x', 'ansible.builtin.debug': { msg: 'hi' } }]],
    ['sentry-install.yml', [{ name: 'sentry : install', include_role: { name: 'sentry' } }]],
    ['sentry-recovery.yml', [{ name: 'sentry : verify', include_role: { name: 'sentry' }, vars: { sentry_operation: 'verify' } }]],
  ] as Array<[string, Record<string, unknown>[]]>)('generatePlaybook (%s) — default and explicit linux', (file, body) => {
    expect(generatePlaybook(body)).toBe(fixture(file))
    expect(generatePlaybook(body, 'linux')).toBe(fixture(file))
  })

  async function linuxInventory(credential: Record<string, unknown>): Promise<{ inventory: string; tmpDir: string }> {
    const client = makeClient({ getServerSetupSshCredential: jest.fn().mockResolvedValue(credential) })
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    expect((await runPromise).success).toBe(true)
    return { inventory: writtenFile('inventory.yml') as string, tmpDir: mockMkdtempSync.mock.results[0].value as string }
  }

  it('key credential inventory', async () => {
    const { inventory, tmpDir } = await linuxInventory(CREDENTIAL)
    expect(inventory).toBe(
      '{"target":{"hosts":{"203.0.113.10":{"ansible_host":"203.0.113.10","ansible_port":22,"ansible_user":"ubuntu",'
      + `"ansible_ssh_private_key_file":"${tmpDir}/id_rsa",`
      + `"ansible_ssh_common_args":"-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${KNOWN_HOSTS_PATH}"}}}}`,
    )
  })

  it('password credential inventory', async () => {
    const { inventory } = await linuxInventory({ ...CREDENTIAL, authType: 'password', privateKey: 'pw' })
    expect(inventory).toBe(
      '{"target":{"hosts":{"203.0.113.10":{"ansible_host":"203.0.113.10","ansible_port":22,"ansible_user":"ubuntu",'
      + '"ansible_ssh_pass":"pw",'
      + `"ansible_ssh_common_args":"-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${KNOWN_HOSTS_PATH}"}}}}`,
    )
  })

  it('tailscale credential inventory', async () => {
    const { inventory, tmpDir } = await linuxInventory({ ...CREDENTIAL, connectionType: 'tailscale', tailnetHostname: 'h.ts.net' })
    expect(inventory).toBe(
      '{"target":{"hosts":{"203.0.113.10":{"ansible_host":"h.ts.net","ansible_port":22,"ansible_user":"ubuntu",'
      + `"ansible_ssh_private_key_file":"${tmpDir}/id_rsa",`
      + `"ansible_ssh_common_args":"-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${KNOWN_HOSTS_PATH} -o ProxyCommand=\\"nc -X 5 -x 127.0.0.1:1055 %h %p\\""}}}}`,
    )
  })
})

describe('generatePlaybook - windows', () => {
  const body = [{ name: 'Create work dir', 'ansible.windows.win_file': { path: 'C:\\temp', state: 'directory' } }]

  function windowsPlay(tasks: Record<string, unknown>[] = body): { play: Record<string, unknown>; tasks: Record<string, unknown>[] } {
    const play = (load(generatePlaybook(tasks, 'windows')) as Array<Record<string, unknown>>)[0]
    return { play, tasks: play.tasks as Record<string, unknown>[] }
  }

  it('uses become:false at play level and keeps hosts/gather_facts fixed', () => {
    const { play } = windowsPlay()
    expect(play.hosts).toBe('all')
    expect(play.become).toBe(false)
    expect(play.gather_facts).toBe(false)
  })

  it('has no sudo probe/assert, no Ubuntu precheck, no Sentry preflight, no acl install', () => {
    const yaml = generatePlaybook(body, 'windows')
    expect(yaml).not.toContain('sudo')
    expect(yaml).not.toContain(SUDO_PROBE_REGISTER_VAR)
    expect(yaml).not.toContain('Ubuntu')
    expect(yaml).not.toContain('/usr/bin/python3')
    expect(yaml).not.toContain('Sentry')
    expect(yaml).not.toContain('ansible.builtin.apt')
    expect(yaml).not.toContain('acl')
    expect(yaml).not.toContain('ansible.builtin.command')
  })

  it('orders: fact gathering, OS precheck, win_whoami probe, elevation assert, then the body', () => {
    const { tasks } = windowsPlay()
    expect(tasks.map((t) => t.name)).toEqual([
      'precheck : Gather facts (no privilege escalation)',
      'precheck : Verify supported OS',
      'precheck : Inspect the connection user token',
      'precheck : Verify the connection user is an elevated administrator',
      'Create work dir',
    ])
    expect(tasks[0]['ansible.builtin.setup']).toEqual({})
    for (const t of tasks.slice(0, 4)) expect(t.tags).toBe('always')
  })

  it('checks the Windows family, the Server installation type and the 2019/2022/2025 build numbers (third field of ansible_distribution_version)', () => {
    const precheck = windowsPlay().tasks[1]
    expect(precheck['ansible.builtin.fail']).toBeDefined()
    const msg = String((precheck['ansible.builtin.fail'] as { msg: string }).msg)
    expect(msg).toContain('Windows Server 2019/2022/2025')
    // Build 17763 is shared with Windows 10 1809 (client), so the build number
    // alone would admit a client edition: the installation type must be
    // Server or Server Core.
    expect(msg).toContain('client editions are not supported')
    expect(msg).toContain('{{ ansible_os_installation_type | default(\'unknown\') }}')
    expect(String(precheck.when)).toContain("(ansible_os_installation_type | default('')) not in ['Server', 'Server Core']")
    expect(msg).toContain('installation type Server or Server Core')
    expect(precheck.when).toBe(
      "ansible_os_family != 'Windows' or "
      + "(ansible_os_installation_type | default('')) not in ['Server', 'Server Core'] or "
      + "((ansible_distribution_version | default('')).split('.') | length) < 3 or "
      + "(ansible_distribution_version | default('')).split('.')[2] not in ['17763', '20348', '26100']",
    )
  })

  it('asserts Administrators (S-1-5-32-544) is Enabled and the token is High Mandatory Level (S-1-16-12288)', () => {
    const { tasks } = windowsPlay()
    const probe = tasks[2]
    expect(probe['ansible.windows.win_whoami']).toEqual({})
    expect(probe.register).toBe(WIN_WHOAMI_REGISTER_VAR)
    expect(probe.changed_when).toBe(false)

    const assertTask = tasks[3]['ansible.builtin.assert'] as { that: string[]; fail_msg: string; quiet: boolean }
    expect(assertTask.that).toEqual([
      `${WIN_WHOAMI_REGISTER_VAR}.groups | selectattr('sid', 'equalto', 'S-1-5-32-544') | selectattr('attributes', 'contains', 'Enabled') | list | length > 0`,
      `${WIN_WHOAMI_REGISTER_VAR}.label.sid == 'S-1-16-12288'`,
    ])
    expect(assertTask.quiet).toBe(true)
    expect(assertTask.fail_msg).toContain('Administrators')
    expect(assertTask.fail_msg).toContain('administrators_authorized_keys')
  })

  it('omits the Sentry preflight even if a sentry role somehow reached the play', () => {
    const yaml = generatePlaybook([{ name: 'sentry : install', include_role: { name: 'sentry' } }], 'windows')
    expect(yaml).not.toContain('Verify Sentry host')
  })
})

describe('resolveAnsibleTimeoutMs', () => {
  const MIN = 60 * 1000
  it.each([
    ['no tasks', [], 30 * MIN],
    ['plain module tasks', [{ 'ansible.windows.win_file': { path: 'C:\\x' } }], 30 * MIN],
    ['an unrelated role', [{ include_role: { name: 'docker' } }], 30 * MIN],
    ['the sentry role', [{ include_role: { name: 'sentry' } }], 100 * MIN],
    ['a sentry install', [{ include_role: { name: 'sentry' }, vars: { sentry_operation: 'install' } }], 100 * MIN],
    ['a sentry diagnosis', [{ include_role: { name: 'sentry' }, vars: { sentry_operation: 'diagnose' } }], 100 * MIN],
    ['a sentry upgrade', [{ include_role: { name: 'sentry' }, vars: { sentry_operation: 'upgrade', sentry_target_version: '26.11.0' } }], 140 * MIN],
    ['a sentry restore', [{ include_role: { name: 'sentry' }, vars: { sentry_operation: 'restore', sentry_restore_backup: 'exec-1' } }], 140 * MIN],
    ['a rejected sentry upgrade (no target)', [{ include_role: { name: 'sentry' }, vars: { sentry_operation: 'upgrade' } }], 100 * MIN],
    ['the win_updates role (short form)', [{ include_role: { name: 'win_updates' } }], 100 * MIN],
    ['the win_updates role (FQCN include_role)', [{ 'ansible.builtin.include_role': { name: 'win_updates' } }], 100 * MIN],
    ['win_updates nested in a block', [{ block: [{ include_role: { name: 'win_updates' } }] }], 100 * MIN],
    ['a role merely named like win_updates_x', [{ include_role: { name: 'win_updates_x' } }], 30 * MIN],
  ] as Array<[string, Record<string, unknown>[], number]>)('%s', (_label, tasks, expected) => {
    expect(resolveAnsibleTimeoutMs(tasks)).toBe(expected)
  })
})

describe('runServerSetup - windows', () => {
  it('writes an inventory with ansible_connection: ssh and ansible_shell_type: powershell', async () => {
    const result = await runWindows()
    expect(result.success).toBe(true)
    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(writtenFile('inventory.yml')).toBe(
      '{"target":{"hosts":{"203.0.113.20":{"ansible_host":"203.0.113.20","ansible_port":22,"ansible_user":"Administrator",'
      + `"ansible_ssh_private_key_file":"${tmpDir}/id_rsa",`
      + `"ansible_ssh_common_args":"-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${KNOWN_HOSTS_PATH}",`
      + '"ansible_connection":"ssh","ansible_shell_type":"powershell"}}}}',
    )
  })

  it('generates the Windows play and runs it with the 30-minute cap', async () => {
    const result = await runWindows()
    expect(result.success).toBe(true)
    const play = (load(writtenFile('generated-playbook.yml') as string) as Array<Record<string, unknown>>)[0]
    expect(play.become).toBe(false)
    const [cmd, , options] = mockExecFile.mock.calls[1]
    expect(cmd).toBe('ansible-playbook')
    expect((options as { timeout: number }).timeout).toBe(30 * 60 * 1000)
  })

  it('checks the Windows collections with ansible-galaxy before running the playbook', async () => {
    await runWindows()
    const [cmd, args, options] = mockExecFile.mock.calls[0]
    expect(cmd).toBe('ansible-galaxy')
    expect(args).toEqual(['collection', 'list', '--format', 'json'])
    expect((options as { env: NodeJS.ProcessEnv }).env.ANSIBLE_CONFIG).toMatch(/ansible\.cfg$/)
  })

  it('does not run the collection check for Linux', async () => {
    const runPromise = runServerSetup(makePayload(), { commandId: 'cmd-1', client: makeClient() })
    await flushUntilExecFileCalled()
    resolveExecFile(0, defaultOutput())
    await runPromise
    expect(mockExecFile).toHaveBeenCalledTimes(1)
    expect(mockExecFile.mock.calls[0][0]).toBe('ansible-playbook')
  })

  it.each([
    ['ansible.windows missing', { 'community.windows': '3.3.0' }, 'ansible.windows'],
    ['community.windows missing', { 'ansible.windows': '3.8.0' }, 'community.windows'],
    ['nothing installed', {}, 'ansible.windows'],
  ])('fails with an actionable error when %s, without running ansible-playbook', async (_label, installed, missing) => {
    const runPromise = runServerSetup(windowsPayload(), { commandId: 'cmd-win', client: windowsClient() })
    await flushUntilExecFileCalledTimes(1)
    resolveExecFile(0, galaxyListOutput(installed))
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain(missing)
      expect(result.error).toContain('ansible-galaxy collection install')
      expect(result.error).toContain('ansible.windows:3.8.0')
      expect(result.error).toContain('community.windows:3.3.0')
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1)
    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(actualFs.existsSync(tmpDir)).toBe(false)
  })

  // The guard's per-module argument allowlists were surveyed against the pinned
  // versions, so a different installed version fails the run (with the
  // command that installs the pinned versions) instead of running a play the
  // allowlists were never checked against.
  it.each([
    ['ansible.windows newer', { 'ansible.windows': '3.9.0', 'community.windows': '3.3.0' }, ['ansible.windows 3.9.0']],
    ['community.windows older', { 'ansible.windows': '3.8.0', 'community.windows': '3.2.0' }, ['community.windows 3.2.0']],
    ['both differ', { 'ansible.windows': '2.5.0', 'community.windows': '4.0.0' }, ['ansible.windows 2.5.0', 'community.windows 4.0.0']],
  ])('fails without running ansible-playbook when the installed version differs from the pinned one (%s)', async (_label, installed, reported) => {
    const runPromise = runServerSetup(windowsPayload(), { commandId: 'cmd-win', client: windowsClient() })
    await flushUntilExecFileCalledTimes(1)
    resolveExecFile(0, galaxyListOutput(installed))
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) {
      for (const text of reported) expect(result.error).toContain(text)
      expect(result.error).toContain('ansible-galaxy collection install --force ansible.windows:3.8.0 community.windows:3.3.0')
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1)
    const tmpDir = mockMkdtempSync.mock.results[0].value as string
    expect(actualFs.existsSync(tmpDir)).toBe(false)
  })

  it('does not report a collection whose version matches the pin', async () => {
    const runPromise = runServerSetup(windowsPayload(), { commandId: 'cmd-win', client: windowsClient() })
    await flushUntilExecFileCalledTimes(1)
    resolveExecFile(0, galaxyListOutput({ 'ansible.windows': '3.9.0', 'community.windows': '3.3.0' }))
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).not.toContain('community.windows 3.3.0')
  })

  it.each([
    ['ansible-galaxy exits non-zero', 1, 'boom'],
    ['ansible-galaxy prints non-JSON', 0, 'not json'],
  ])('fails when %s', async (_label, code, stdout) => {
    const runPromise = runServerSetup(windowsPayload(), { commandId: 'cmd-win', client: windowsClient() })
    await flushUntilExecFileCalledTimes(1)
    resolveExecFile(code, stdout, 'galaxy stderr')
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('ansible-galaxy collection list')
    expect(mockExecFile).toHaveBeenCalledTimes(1)
  })

  it('rejects a project variable named like the win_whoami register target', async () => {
    const client = windowsClient(WINDOWS_CREDENTIAL, { variables: { [WIN_WHOAMI_REGISTER_VAR]: 'x' }, secretNames: [] })
    const result = await runServerSetup(windowsPayload(), { commandId: 'cmd-1', client })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain(WIN_WHOAMI_REGISTER_VAR)
    expect(mockMkdtempSync).not.toHaveBeenCalled()
  })

  // The guard already rejects shared_file and the Sentry roles for Windows
  // (ROLE_TARGET_OS = linux). These tests bypass the guard to prove the runner
  // never reaches the Linux-only shared-file staging or Sentry post-probe for
  // Windows on its own.
  describe('Linux-only stages are unreachable even if the guard let them through', () => {
    const guard = jest.requireActual('../../src/server-setup/ansible-task-guard') as typeof import('../../src/server-setup/ansible-task-guard')
    let spy: jest.SpyInstance

    function letThrough(tasks: Record<string, unknown>[]): void {
      spy = jest.spyOn(guard, 'validateAnsibleTasks').mockReturnValue({ ok: true, violations: [], normalizedTasks: tasks } as ReturnType<typeof guard.validateAnsibleTasks>)
    }
    afterEach(() => spy.mockRestore())

    it('does not stage shared files', async () => {
      letThrough([{ name: 'files', include_role: { name: 'shared_file' }, vars: { shared_file_src: 'a.txt' } }])
      const client = windowsClient()
      const listProjectFiles = jest.fn()
      ;(client as unknown as Record<string, unknown>).listProjectFiles = listProjectFiles
      const result = await runServerSetup(windowsPayload(), { commandId: 'cmd-1', client })

      expect(result.success).toBe(false)
      if (!result.success) expect(result.error).toContain('not supported on Windows')
      expect(listProjectFiles).not.toHaveBeenCalled()
      expect(mockExecFile).not.toHaveBeenCalled()
    })

    it('does not run the Sentry supervision (no stop polling, no post-probe, no sentry report)', async () => {
      letThrough([{ name: 'sentry : install', include_role: { name: 'sentry' } }])
      const result = await runServerSetup(windowsPayload(), { commandId: 'cmd-1', client: windowsClient() })

      expect(result.success).toBe(false)
      if (!result.success) expect(result.error).toContain('not supported on Windows')
      expect(mockExecFile).not.toHaveBeenCalled()
      expect(String(result.data ?? '')).not.toContain('sentry')
    })
  })
})

describe('runServerSetup - windows collection check (output shapes)', () => {
  async function runWithGalaxyStdout(stdout: string): Promise<Awaited<ReturnType<typeof runServerSetup>>> {
    const runPromise = runServerSetup(windowsPayload(), { commandId: 'cmd-win', client: windowsClient() })
    await flushUntilExecFileCalledTimes(1)
    resolveExecFile(0, stdout)
    await flushUntilExecFileCalledTimes(2)
    if (mockExecFile.mock.calls.length >= 2) resolveExecFile(0, ansibleJsonOutput([{ name: 'Create work dir' }]))
    return runPromise
  }

  // `ansible-galaxy collection list --format json` merges the search paths
  // through a Python set and sorts the result by path name (ansible-core
  // cli/galaxy.py), so the key order is NOT the order ansible-playbook loads
  // collections in. The check must therefore not depend on it: every copy of a
  // pinned collection, in any path, has to be the pinned version.
  const HOME_PATH = '/home/agent/.ansible/collections/ansible_collections'
  const SYSTEM_PATH = '/usr/share/ansible/collections/ansible_collections'

  it('passes when every copy in every path is the pinned version, skipping non-object entries', async () => {
    const result = await runWithGalaxyStdout(JSON.stringify({
      '/broken': null,
      '/list': ['x'],
      [HOME_PATH]: {
        'ansible.windows': { version: '3.8.0' },
        'community.windows': { version: '3.3.0' },
      },
      [SYSTEM_PATH]: {
        'ansible.windows': { version: '3.8.0' },
        'ansible.posix': { version: '1.0.0' },
      },
    }))

    expect(result.success).toBe(true)
    expect(mockExecFile).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['the pinned copy is listed first', [HOME_PATH, SYSTEM_PATH]],
    ['the pinned copy is listed last', [SYSTEM_PATH, HOME_PATH]],
  ])('fails when another path has a different version, whatever the listing order (%s)', async (_label, order) => {
    const byPath: Record<string, Record<string, { version: string }>> = {
      [HOME_PATH]: { 'ansible.windows': { version: '3.8.0' }, 'community.windows': { version: '3.3.0' } },
      [SYSTEM_PATH]: { 'ansible.windows': { version: '3.9.0' } },
    }
    const result = await runWithGalaxyStdout(JSON.stringify(Object.fromEntries(order.map((p) => [p, byPath[p]]))))

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain(`ansible.windows 3.9.0 at ${SYSTEM_PATH}/ansible/windows (requires 3.8.0)`)
      // The pinned copy is not reported.
      expect(result.error).not.toContain(`${HOME_PATH}/ansible/windows`)
      expect(result.error).not.toContain(`${HOME_PATH}/community/windows`)
      expect(result.error).toContain('Remove the copies that are not the pinned version')
      expect(result.error).toContain('ansible-galaxy collection install --force ansible.windows:3.8.0 community.windows:3.3.0')
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1)
  })

  it('lists every non-pinned copy across paths (different and unknown versions)', async () => {
    const result = await runWithGalaxyStdout(JSON.stringify({
      [HOME_PATH]: { 'ansible.windows': { version: '3.9.0' }, 'community.windows': { version: '3.3.0' } },
      [SYSTEM_PATH]: { 'ansible.windows': { version: '3.7.0' }, 'community.windows': {} },
    }))

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain(`ansible.windows 3.9.0 at ${HOME_PATH}/ansible/windows (requires 3.8.0)`)
      expect(result.error).toContain(`ansible.windows 3.7.0 at ${SYSTEM_PATH}/ansible/windows (requires 3.8.0)`)
      expect(result.error).toContain(`community.windows unknown at ${SYSTEM_PATH}/community/windows (requires 3.3.0)`)
      expect(result.error).not.toContain(`${HOME_PATH}/community/windows`)
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1)
  })

  it('fails when an installed collection reports no version (it cannot be matched against the pin)', async () => {
    const result = await runWithGalaxyStdout(JSON.stringify({
      '/p': { 'ansible.windows': {}, 'community.windows': null },
    }))

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error).toContain('ansible.windows unknown')
      expect(result.error).toContain('community.windows unknown')
      expect(result.error).toContain('ansible-galaxy collection install --force')
    }
    expect(mockExecFile).toHaveBeenCalledTimes(1)
  })

  it.each(['null', '[]'])('reports both collections missing when the output is %s', async (stdout) => {
    const result = await runWithGalaxyStdout(stdout)

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('ansible.windows, community.windows')
  })

  it('falls back to the spawn error message when ansible-galaxy writes nothing to stderr', async () => {
    const runPromise = runServerSetup(windowsPayload(), { commandId: 'cmd-win', client: windowsClient() })
    await flushUntilExecFileCalledTimes(1)
    resolveExecFileWithError(Object.assign(new Error('spawn ansible-galaxy ENOENT'), { code: 'ENOENT' }))
    const result = await runPromise

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toContain('spawn ansible-galaxy ENOENT')
  })

  describe('opt-in non-root execution', () => {
    const ORIGINAL_ENV = process.env
    beforeEach(() => {
      process.env = { ...ORIGINAL_ENV }
    })
    afterEach(() => {
      process.env = ORIGINAL_ENV
    })

    it('runs ansible-galaxy under the same uid/gid as ansible-playbook', async () => {
      process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_UID = '1500'
      process.env.AI_SUPPORT_AGENT_SERVER_SETUP_ANSIBLE_GID = '1600'
      await runWindows()

      const [, , galaxyOptions] = mockExecFile.mock.calls[0]
      expect(galaxyOptions).toMatchObject({ uid: 1500, gid: 1600 })
    })
  })
})

describe('resolveAnsibleTimeoutMs - malformed entries', () => {
  it('ignores non-task entries and role specs without a string name', () => {
    expect(resolveAnsibleTimeoutMs([null, 'x', ['y'], { include_role: null }, { include_role: { name: 1 } }])).toBe(30 * 60 * 1000)
  })
})


describe('dedicated Zabbix controller execution', () => {
  const profileEnv = 'AI_SUPPORT_AGENT_ZABBIX_CONTROLLER'
  afterEach(() => { delete process.env[profileEnv] })
  it('preflights and executes the same fixed controller without secret argv', async () => {
    process.env[profileEnv] = '2.20'
    const pending = executeServerSetupAnsible({
      executionId: 'zabbix-controller-test', body: '- ansible.builtin.include_role:\n    name: zabbix_agent',
      mode: 'resident', targetOs: 'linux', credential: CREDENTIAL, variables: {ZABBIX_PSK:'secret-key'},
      secretNames: ['ZABBIX_PSK'], tenantCode: 'acme', sshHostId:'host-1', client:makeClient(),
    })
    await flushUntilExecFileCalled()
    expect(mockExecFile.mock.calls[0][1]).toEqual(['--version'])
    resolveExecFile(0, 'ansible-playbook [core 2.20.11]')
    for (let i=0; i<100 && mockExecFile.mock.calls.length<2; i++) await Promise.resolve()
    expect(mockExecFile.mock.calls[1][0]).toEqual(mockExecFile.mock.calls[0][0])
    expect(mockExecFile.mock.calls[1][0]).toBe('/opt/ai-support-zabbix-ansible/bin/ansible-playbook')
    expect(JSON.stringify(mockExecFile.mock.calls[1][1])).not.toContain('secret-key')
    resolveExecFile(0, ansibleJsonOutput([{name:'zabbix_agent : configured'}]))
    expect((await pending).success).toBe(true)
  })
})


describe('approved Zabbix configuration termination proof', () => {
  const fixedVariables={ZABBIX_BINDING_ID:'b1',ZABBIX_SERVER_ACTIVE:'127.0.0.1:10051',ZABBIX_PSK_IDENTITY:'ais-b1',ZABBIX_PSK:'a'.repeat(64),ZABBIX_EXPECTED_MACHINE_ID:'a'.repeat(32)}
  it.each(['zabbix_agent_psk','zbx_agent_existing'])('refuses extra-vars override %s before spawning',async key=> {
    const fixture=load(actualFs.readFileSync(path.join(__dirname,'fixtures/zabbix-agent-recipe.yaml'),'utf8')) as {body:string}
    const pending=executeServerSetupAnsible({executionId:'exec1',body:dump(load(fixture.body)),mode:'resident',targetOs:'linux',credential:CREDENTIAL,variables:{...fixedVariables,[key]:'override'},secretNames:['ZABBIX_PSK'],tenantCode:'acme',sshHostId:'host-1',client:makeClient()})
    await flushUntilExecFileCalled()
    if(mockExecFile.mock.calls.length)resolveExecFile(0,ansibleJsonOutput([{name:'configured'}]))
    expect((await pending).success).toBe(false)
    expect(mockExecFile).not.toHaveBeenCalled()
  })
  // The previous revision (installed Agent 6.0 / 7.0 only) stays approved so a recipe stored
  // before the 8.0 update keeps certifying while CLI, API and stored recipe roll out separately.
  it.each(['zabbix-agent-recipe.yaml','zabbix-agent-recipe-agent7.yaml','zabbix-agent-recipe-agent8.yaml','zabbix-agent-recipe-rundeck-buffer.yaml'])('certifies the real reviewed combined recipe %s only after process closure', async file => {
    const fixture = load(actualFs.readFileSync(path.join(__dirname,'fixtures',file),'utf8')) as {body:string}
    const body = dump(load(fixture.body))
    const pending = executeServerSetupAnsible({executionId:'exec1',body,mode:'resident',targetOs:'linux',credential:CREDENTIAL,
      variables:fixedVariables,secretNames:['ZABBIX_PSK'],tenantCode:'acme',sshHostId:'host-1',client:makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0,ansibleJsonOutput([{name:'Agent configuration applied'}]))
    const result=await pending
    expect(result.success).toBe(true)
    expect((result.data as Record<string,unknown>).serverSetupLocalTermination).toMatchObject({processClosed:true,executionId:'exec1',sshHostId:'host-1'})
    // The approval is what unlocks completion evidence for this include_role recipe.
    expect(result.serverSetupConfigurationCompletion).toEqual({executionId:'exec1',
      evidence:{kind:'completed',sshHostId:'host-1',processClosed:true}})
  })
  // Without a configuration binding the API sends every ANSIBLE# variable of the project,
  // environment and host. Unrelated ones must not block the reviewed recipe, and must not
  // reach it either (extra-vars override any role value).
  it('passes only the five fixed variables and drops unrelated project variables', async () => {
    const fixture = load(actualFs.readFileSync(path.join(__dirname,'fixtures/zabbix-agent-recipe.yaml'),'utf8')) as {body:string}
    const pending = executeServerSetupAnsible({executionId:'exec1',body:dump(load(fixture.body)),mode:'resident',targetOs:'linux',credential:CREDENTIAL,
      variables:{...fixedVariables,OTHER_PROJECT_VAR:'x',db_password:'unrelated-secret-value'},secretNames:['ZABBIX_PSK','db_password'],
      tenantCode:'acme',sshHostId:'host-1',client:makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0,ansibleJsonOutput([{name:'Agent configuration applied'}]))
    const result = await pending
    expect(result.success).toBe(true)
    const extraVars = JSON.parse(writtenFile('extra-vars.json') as string) as Record<string,string>
    for (const name of Object.keys(fixedVariables)) expect(extraVars[name]).toBe(fixedVariables[name as keyof typeof fixedVariables])
    expect(extraVars).not.toHaveProperty('OTHER_PROJECT_VAR')
    expect(extraVars).not.toHaveProperty('db_password')
    expect(JSON.stringify(mockWriteFileSync.mock.calls)).not.toContain('unrelated-secret-value')
  })
  it.each(['ZABBIX_EXTRA','zabbix_agent_server_active','ZBX_X'])('still refuses a Zabbix-namespaced variable %s', async key => {
    const fixture = load(actualFs.readFileSync(path.join(__dirname,'fixtures/zabbix-agent-recipe.yaml'),'utf8')) as {body:string}
    const result = await executeServerSetupAnsible({executionId:'exec1',body:dump(load(fixture.body)),mode:'resident',targetOs:'linux',credential:CREDENTIAL,
      variables:{...fixedVariables,[key]:'override'},secretNames:['ZABBIX_PSK'],tenantCode:'acme',sshHostId:'host-1',client:makeClient()})
    expect(result.success).toBe(false)
    expect(mockExecFile).not.toHaveBeenCalled()
  })
  it.each(['ZABBIX_PSK','ZABBIX_BINDING_ID'])('refuses the approved recipe when fixed variable %s is missing', async key => {
    const fixture = load(actualFs.readFileSync(path.join(__dirname,'fixtures/zabbix-agent-recipe.yaml'),'utf8')) as {body:string}
    const variables: Record<string,string> = {...fixedVariables}
    delete variables[key]
    const result = await executeServerSetupAnsible({executionId:'exec1',body:dump(load(fixture.body)),mode:'resident',targetOs:'linux',credential:CREDENTIAL,
      variables,secretNames:['ZABBIX_PSK'],tenantCode:'acme',sshHostId:'host-1',client:makeClient()})
    expect(result.success).toBe(false)
    expect(mockExecFile).not.toHaveBeenCalled()
  })
  it('does not certify the same recipe when its body differs from the reviewed bytes', async () => {
    const fixture = load(actualFs.readFileSync(path.join(__dirname,'fixtures/zabbix-agent-recipe.yaml'),'utf8')) as {body:string}
    const body = `${dump(load(fixture.body))}# not the reviewed body\n`
    const pending = executeServerSetupAnsible({executionId:'exec1',body,mode:'resident',targetOs:'linux',credential:CREDENTIAL,
      variables:fixedVariables,secretNames:['ZABBIX_PSK'],tenantCode:'acme',sshHostId:'host-1',client:makeClient()})
    await flushUntilExecFileCalled()
    resolveExecFile(0,ansibleJsonOutput([{name:'Agent configuration applied'}]))
    const result=await pending
    expect(result.success).toBe(true)
    expect(result.serverSetupConfigurationCompletion).toBeUndefined()
  })
})
