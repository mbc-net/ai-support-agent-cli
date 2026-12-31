import { validateAnsibleTasks } from '../../src/server-setup/ansible-task-guard'

/**
 * How the guard reads a recipe body: the YAML features a recipe may use and
 * the result the agent relies on. These pin the behavior of the YAML loader
 * itself, so a new `js-yaml` version is checked against what the agent does
 * with a recipe before any module rule applies.
 */
describe('validateAnsibleTasks reads the recipe body as YAML', () => {
  const resident = { mode: 'resident' as const, targetOs: 'linux' as const }

  it('resolves an anchor and its alias to the same arguments', () => {
    const body = `
- name: first
  ansible.builtin.apt: &packages
    name: [curl, jq]
    state: present
- name: second
  ansible.builtin.apt: *packages
`
    const result = validateAnsibleTasks(body, resident)
    expect(result.ok).toBe(true)
    expect(result.normalizedTasks).toEqual([
      { name: 'first', 'ansible.builtin.apt': { name: ['curl', 'jq'], state: 'present' } },
      { name: 'second', 'ansible.builtin.apt': { name: ['curl', 'jq'], state: 'present' } },
    ])
  })

  it('applies a merge key to the arguments', () => {
    const body = `
- name: copy
  ansible.builtin.copy:
    <<: &defaults
      owner: root
      mode: "0644"
    dest: /etc/motd
    content: hello
`
    const result = validateAnsibleTasks(body, resident)
    expect(result.ok).toBe(true)
    expect(result.normalizedTasks?.[0]?.['ansible.builtin.copy']).toEqual({
      owner: 'root', mode: '0644', dest: '/etc/motd', content: 'hello',
    })
  })

  // A sequence used as a mapping key becomes the joined text of its items. The
  // guard then sees that text as the fact name and rejects it.
  it('turns a sequence used as a mapping key into its joined text', () => {
    const body = `
- name: facts
  ansible.builtin.set_fact:
    ? [web, db]
    : both
`
    expect(validateAnsibleTasks(body, resident)).toEqual({
      ok: false,
      violations: [{ taskIndex: 0, key: 'web,db', reason: 'set_fact variable name must be a static identifier' }],
    })
  })

  it('expands aliases inside a sequence key of ordinary size', () => {
    const body = `
- name: facts
  ansible.builtin.set_fact:
    base: &name web
    ? [*name, *name, db]
    : three
`
    expect(validateAnsibleTasks(body, resident)).toEqual({
      ok: false,
      violations: [{ taskIndex: 0, key: 'web,web,db', reason: 'set_fact variable name must be a static identifier' }],
    })
  })

  it('reports a body that is not valid YAML as a violation, not an exception', () => {
    const body = `
- name: broken
  ansible.builtin.debug:
    msg: "unterminated
`
    const result = validateAnsibleTasks(body, resident)
    expect(result.ok).toBe(false)
    expect(result.violations).toEqual([
      expect.objectContaining({ taskIndex: -1, key: 'root', reason: expect.stringContaining('YAML parse failed') }),
    ])
  })

  it('reports a duplicated key as a violation', () => {
    const body = `
- name: twice
  name: again
  ansible.builtin.debug:
    msg: x
`
    const result = validateAnsibleTasks(body, resident)
    expect(result.ok).toBe(false)
    expect(result.violations[0]?.reason).toContain('YAML parse failed')
  })
})
