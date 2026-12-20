import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/**
 * The work-log helpers default to the CLI config directory
 * (AI_SUPPORT_AGENT_CONFIG_DIR). It is read when the constants module loads,
 * so the modules are loaded in isolation with the variable pointing at a
 * temporary directory.
 */
describe('work-log helpers without an explicit config directory', () => {
  let configDir: string
  const saved = process.env.AI_SUPPORT_AGENT_CONFIG_DIR

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-defaults-'))
    process.env.AI_SUPPORT_AGENT_CONFIG_DIR = configDir
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.AI_SUPPORT_AGENT_CONFIG_DIR
    else process.env.AI_SUPPORT_AGENT_CONFIG_DIR = saved
    fs.rmSync(configDir, { recursive: true, force: true })
  })

  it('reads and writes under AI_SUPPORT_AGENT_CONFIG_DIR', () => {
    jest.isolateModules(() => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      const targets = require('../../src/worklog/session-targets') as typeof import('../../src/worklog/session-targets')
      const trust = require('../../src/worklog/trust') as typeof import('../../src/worklog/trust')
      const destination = require('../../src/worklog/destination') as typeof import('../../src/worklog/destination')
      /* eslint-enable @typescript-eslint/no-require-imports */

      expect(targets.setSessionTarget('s1', { visibility: 'internal' }).updatedAt).toEqual(expect.any(String))
      expect(fs.existsSync(path.join(configDir, 'worklog', 'session-targets.json'))).toBe(true)
      expect(targets.lookupSessionTarget(targets.readSessionTargets(), 's1').status).toBe('ok')
      expect(targets.pruneSessionTargets({ lastEventAt: () => undefined })).toEqual([])
      expect(targets.removeSessionTarget('s1')).toBe(true)

      const hash = trust.sha256Hex('x')
      expect(trust.recordTrust('/repo/x', hash).trustedAt).toEqual(expect.any(String))
      expect(trust.isTrusted(trust.readTrust(), '/repo/x', hash)).toBe(true)

      expect(destination.loadUserConfig()).toEqual({ status: 'missing' })
    })
  })
})
