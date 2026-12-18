import { ENV_VARS } from '../../src/constants'
import { markWorklogDisabled, WORKLOG_DISABLED_VALUE } from '../../src/worklog/agent-run-marker'

describe('agent-run-marker', () => {
  it('uses a name outside AI_SUPPORT_AGENT_* (stripped by vault run) but inside AI_SUPPORT_* (rejected from Web settings)', () => {
    expect(ENV_VARS.WORKLOG_DISABLED).toBe('AI_SUPPORT_WORKLOG_DISABLED')
    expect(ENV_VARS.WORKLOG_DISABLED.startsWith('AI_SUPPORT_AGENT_')).toBe(false)
    expect(ENV_VARS.WORKLOG_DISABLED.startsWith('AI_SUPPORT_')).toBe(true)
  })

  it('sets the marker on the given environment', () => {
    const env: Record<string, string | undefined> = { PATH: '/usr/bin' }
    markWorklogDisabled(env)
    expect(env).toEqual({ PATH: '/usr/bin', AI_SUPPORT_WORKLOG_DISABLED: WORKLOG_DISABLED_VALUE })
    expect(WORKLOG_DISABLED_VALUE).toBe('1')
  })

  it('overwrites a different value', () => {
    const env: Record<string, string | undefined> = { AI_SUPPORT_WORKLOG_DISABLED: '0' }
    markWorklogDisabled(env)
    expect(env.AI_SUPPORT_WORKLOG_DISABLED).toBe('1')
  })
})
