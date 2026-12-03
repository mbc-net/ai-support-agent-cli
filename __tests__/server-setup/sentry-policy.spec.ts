import { readFileSync } from 'fs'
import * as path from 'path'

import { load } from 'js-yaml'

import {
  inspectSentryTasks,
  isSentryLongOperation,
  requiresSentryUpgradeCapability,
  SENTRY_CAPABILITY,
  SENTRY_LONG_OPERATION_TIMEOUT_MS,
  SENTRY_MUTATING_OPERATIONS,
  SENTRY_RECOVERY_OPERATIONS,
  SENTRY_UPGRADE_CAPABILITY,
  SENTRY_VERSION_CATALOG,
} from '../../src/server-setup/sentry-policy'

const parse = (body: string) => load(body) as Record<string, unknown>[]
const sentry = (vars: string) => parse(`- include_role: {name: sentry}\n  vars: ${vars}`)
const ROLE = path.join(__dirname, '../../ansible/roles/sentry')

describe('Sentry execution policy', () => {
  it('does not mistake comments or task names for a Sentry role', () => {
    expect(inspectSentryTasks(parse('- name: sentry\n  debug: {msg: sentry}'))).toBeNull()
  })
  it('identifies the literal role and defaults to install', () => {
    expect(inspectSentryTasks(parse('- include_role: {name: sentry}'))).toEqual({operation: 'install'})
    expect(SENTRY_CAPABILITY).toBe('server_setup_sentry_v1')
    expect(SENTRY_UPGRADE_CAPABILITY).toBe('server_setup_sentry_upgrade_v1')
  })
  it('requires recovery to run alone before other host mutations', () => {
    expect(() => inspectSentryTasks(parse('- include_role: {name: docker}\n- include_role: {name: sentry}\n  vars: {sentry_operation: diagnose}'))).toThrow(/alone/)
  })
  it('rejects templated operations and duplicate installs', () => {
    expect(() => inspectSentryTasks(parse('- include_role: {name: sentry}\n  vars: {sentry_operation: "{{ OP }}"}'))).toThrow(/literal/)
    expect(() => inspectSentryTasks(parse('- include_role: {name: sentry}\n- include_role: {name: sentry}'))).toThrow(/once/)
  })

  describe('upgrade', () => {
    it('accepts a literal catalog version, including the current one for a rebuild', () => {
      expect(inspectSentryTasks(sentry('{sentry_operation: upgrade, sentry_target_version: "26.11.0"}')))
        .toEqual({operation: 'upgrade', targetVersion: '26.11.0'})
      expect(inspectSentryTasks(sentry('{sentry_operation: upgrade, sentry_target_version: "26.9.0"}')))
        .toEqual({operation: 'upgrade', targetVersion: '26.9.0'})
    })
    it.each([
      ['missing', '{sentry_operation: upgrade}'],
      ['templated', '{sentry_operation: upgrade, sentry_target_version: "{{ V }}"}'],
      ['outside the catalog', '{sentry_operation: upgrade, sentry_target_version: "26.12.0"}'],
      ['not a string', '{sentry_operation: upgrade, sentry_target_version: 26.11}'],
    ])('rejects a %s target', (_label, vars) => {
      expect(() => inspectSentryTasks(sentry(vars))).toThrow(/sentry_target_version/)
    })
    it('must run alone, like recovery', () => {
      expect(() => inspectSentryTasks(parse(
        '- include_role: {name: docker}\n- include_role: {name: sentry}\n  vars: {sentry_operation: upgrade, sentry_target_version: "26.11.0"}',
      ))).toThrow(/alone/)
    })
    it('lets install pin a catalog version but no other operation take one', () => {
      expect(inspectSentryTasks(sentry('{sentry_target_version: "26.9.0"}')))
        .toEqual({operation: 'install', targetVersion: '26.9.0'})
      expect(inspectSentryTasks(sentry('{sentry_target_version: ""}'))).toEqual({operation: 'install'})
      expect(() => inspectSentryTasks(sentry('{sentry_target_version: "{{ V }}"}'))).toThrow(/catalog/)
      expect(() => inspectSentryTasks(sentry('{sentry_operation: verify, sentry_target_version: "26.11.0"}')))
        .toThrow(/only by install and upgrade/)
    })
  })

  describe('restore', () => {
    it('requires a literal backup id and runs alone', () => {
      expect(inspectSentryTasks(sentry('{sentry_operation: restore, sentry_restore_backup: exec-123}')))
        .toEqual({operation: 'restore', restoreBackup: 'exec-123'})
      for (const vars of ['{sentry_operation: restore}', '{sentry_operation: restore, sentry_restore_backup: "../x"}',
        '{sentry_operation: restore, sentry_restore_backup: "{{ B }}"}', '{sentry_restore_backup: exec-1}']) {
        expect(() => inspectSentryTasks(sentry(vars))).toThrow(/sentry_restore_backup/)
      }
      expect(() => inspectSentryTasks(parse(
        '- include_role: {name: docker}\n- include_role: {name: sentry}\n  vars: {sentry_operation: restore, sentry_restore_backup: b}',
      ))).toThrow(/alone/)
    })
  })

  it('requires the upgrade-capable agent for any use of the new role features', () => {
    const needs = (vars: string) => requiresSentryUpgradeCapability(inspectSentryTasks(sentry(vars)))
    expect(needs('{sentry_operation: install}')).toBe(false)
    expect(needs('{sentry_operation: diagnose}')).toBe(false)
    expect(needs('{sentry_operation: install, sentry_target_version: "26.9.0"}')).toBe(true)
    expect(needs('{sentry_operation: install, sentry_oidc_enabled: true}')).toBe(true)
    expect(needs('{sentry_operation: upgrade, sentry_target_version: "26.11.0"}')).toBe(true)
    expect(needs('{sentry_operation: restore, sentry_restore_backup: b}')).toBe(true)
    expect(requiresSentryUpgradeCapability(null)).toBe(false)
    expect(inspectSentryTasks(sentry('{sentry_oidc_enabled: false}'))).toEqual({operation: 'install', oidc: true})
  })

  it('classifies operations for settlement and time limits', () => {
    expect(SENTRY_MUTATING_OPERATIONS).toEqual(['install', 'upgrade', 'restore'])
    expect(SENTRY_RECOVERY_OPERATIONS).toEqual(['diagnose', 'stop', 'restore'])
    expect(['upgrade', 'restore'].map(isSentryLongOperation)).toEqual([true, true])
    expect(['install', 'verify', null, undefined].map(isSentryLongOperation)).toEqual([false, false, false, false])
  })

  it('keeps the catalog identical to the role supervisor', () => {
    const script = readFileSync(path.join(ROLE, 'files/sentry_setup.py'), 'utf8')
    const block = script.slice(script.indexOf('CATALOG = ('), script.indexOf('\n)\n', script.indexOf('CATALOG = (')))
    const entries = [...block.matchAll(/'version': '([^']+)', 'commit': '([a-f0-9]{40})',\s*'hard_stop': (True|False)/g)]
      .map(([, version, commit, hardStop]) => ({version, commit, hardStop: hardStop === 'True'}))
    expect(entries).toEqual(SENTRY_VERSION_CATALOG)
  })

  it('keeps the agent cap above the supervised unit and the role polling window', () => {
    const script = readFileSync(path.join(ROLE, 'files/sentry_setup.py'), 'utf8')
    const unitSeconds = Number(/'upgrade': (\d+), 'restore': (\d+)\}/.exec(script.slice(script.indexOf('RUNTIME_MAX')))?.[1])
    expect(unitSeconds).toBe(7200)
    const tasks = load(readFileSync(path.join(ROLE, 'tasks/main.yml'), 'utf8')) as Record<string, unknown>[]
    const wait = tasks.find((task) => task.name === 'sentry : Wait for supervised operation completion')!
    expect(wait.retries).toContain('1560')
    const pollSeconds = 1560 * (wait.delay as number)
    expect(pollSeconds).toBeGreaterThan(unitSeconds)
    expect(SENTRY_LONG_OPERATION_TIMEOUT_MS).toBeGreaterThan(pollSeconds * 1000)
  })
})
