import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import { fetchWorklogIdentity } from '../../src/worklog/account'
import { listWorklogProjects, refreshWorklogProjects, runWorklogProjects } from '../../src/worklog/projects'
import { setSessionTarget } from '../../src/worklog/session-targets'
import { userConfigPath, worklogDir, writeWorklogJson } from '../../src/worklog/worklog-files'

const project = (code: string, tenantCode = 'example') => ({ tenantCode, tenantName: 'Example', projectCode: code, projectName: `Project ${code}` })
const now = Date.parse('2026-01-01T00:00:00.000Z')

describe('worklog projects', () => {
  let dir: string
  let fetchMock: jest.SpiedFunction<typeof fetch>
  const file = () => path.join(worklogDir(dir), 'projects.json')
  const refresh = (at = now) => refreshWorklogProjects(dir, 'https://api.example.test', 'token', at)
  const codes = (cwd = '/elsewhere') => listWorklogProjects(dir, cwd).projects.map(entry => entry.projectCode)

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worklog-projects-'))
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () => Response.json({ projects: [project('A'), project('B'), project('C')] }))
  })
  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('stores the projects and lists them without network access', async () => {
    expect(listWorklogProjects(dir, '/x')).toEqual({ available: false, projects: [] })
    await refresh()
    expect(fetchMock).toHaveBeenCalledWith('https://api.example.test/api/my/work-logs/projects', expect.objectContaining({ redirect: 'error' }))
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600)
    fetchMock.mockClear()
    expect(listWorklogProjects(dir, '/x')).toEqual({ available: true, updatedAt: '2026-01-01T00:00:00.000Z', projects: [project('A'), project('B'), project('C')] })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks the API at most once an hour', async () => {
    await refresh()
    await refresh(now + 59 * 60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await refresh(now + 60 * 60_000)
    await refresh(now - 1)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['404', async () => new Response('', { status: 404 })],
    ['429', async () => new Response('', { status: 429 })],
    ['a network failure', async () => { throw new Error('offline') }],
    ['an invalid body', async () => Response.json({ projects: 'x' })],
    ['a body that is not JSON', async () => new Response('<html>')],
  ])('keeps the stored list on %s', async (_label, respond) => {
    await refresh()
    fetchMock.mockImplementation(respond as typeof fetch)
    await expect(refresh(now + 2 * 60 * 60_000)).resolves.toBeUndefined()
    expect(codes()).toEqual(['A', 'B', 'C'])
  })

  it('keeps the stored list on 403 and shows the reason until a refresh succeeds', async () => {
    const error = jest.spyOn(process.stderr, 'write').mockReturnValue(true)
    const later = now + 2 * 60 * 60_000
    const show = (json: boolean) => {
      const lines: string[] = []
      runWorklogProjects({ json }, { configDir: dir, cwd: '/x', out: line => lines.push(line) })
      return lines.join('\n')
    }
    const refuse = (body: string) => fetchMock.mockImplementation(async () => new Response(body, { status: 403 }))
    refuse(JSON.stringify({ message: 'Not a member\u001b[31m of the tenant' }))
    await refresh()
    expect(show(false)).toBe('The server refused the project list (HTTP 403): Not a member[31m of the tenant')
    expect(JSON.parse(show(true))).toEqual({ available: false, projects: [], refreshError: { status: 403, message: 'Not a member[31m of the tenant' } })
    fetchMock.mockImplementation(async () => Response.json({ projects: [project('A')] }))
    await refresh()
    expect(JSON.parse(show(true))).not.toHaveProperty('refreshError')
    refuse('<html>')
    await expect(refresh(later)).resolves.toBeUndefined()
    expect(show(false)).toBe('The server refused the project list (HTTP 403). The list below may be out of date.\n1. example / A - Example / Project A')
    expect(error.mock.calls.map(([line]) => line)).toEqual([
      'The server refused the project list (HTTP 403): Not a member[31m of the tenant\n', 'The server refused the project list (HTTP 403)\n',
    ])
  })

  it('skips entries that cannot be a destination and cleans names', async () => {
    fetchMock.mockImplementation(async () => Response.json({ projects: [
      null, { ...project('A'), projectCode: 'bad code' }, { ...project('B'), projectName: 1 }, { ...project('C'), projectName: 'a\u001b[31m\u202eb'.padEnd(400, 'x') },
    ] }))
    await refresh()
    const [entry, ...rest] = listWorklogProjects(dir, '/x').projects
    expect(rest).toEqual([])
    expect(entry.projectName).toHaveLength(255)
    expect(entry.projectName.startsWith('a[31mb')).toBe(true)
  })

  it('treats a damaged file as missing', () => {
    writeWorklogJson(file(), { version: 1, updatedAt: 'x', projects: {} })
    expect(listWorklogProjects(dir, '/x').available).toBe(false)
  })

  it('puts projects near the working directory and recently used ones first', async () => {
    await refresh()
    const updated = new Date('2025-12-31T00:00:00.000Z')
    setSessionTarget('s', { visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'B' }, { configDir: dir, now: updated })
    setSessionTarget('n', { record: false }, { configDir: dir, now: updated })
    expect(codes()).toEqual(['B', 'A', 'C'])
    writeWorklogJson(userConfigPath(dir), { version: 1, rules: [
      { match: { path: '/work/private' }, record: false },
      { match: { path: '/work/team/app-c' }, visibility: 'internal', subjectTenantCode: 'example', subjectProjectCode: 'C' },
    ] })
    expect(codes('/work/team/app-new')).toEqual(['C', 'B', 'A'])
    expect(codes('/other')).toEqual(['B', 'A', 'C'])
  })

  it('prints JSON or a numbered list', async () => {
    const lines: string[] = []
    runWorklogProjects({ json: true }, { configDir: dir, cwd: '/x', out: line => lines.push(line) })
    expect(JSON.parse(lines[0])).toEqual({ available: false, projects: [] })
    runWorklogProjects({}, { configDir: dir, cwd: '/x', out: line => lines.push(line) })
    expect(lines[1]).toContain('worklog sync')
    await refresh()
    runWorklogProjects({}, { configDir: dir, cwd: '/x', out: line => lines.push(line) })
    expect(lines[2]).toBe('1. example / A - Example / Project A')
  })

  it.each([
    [{ webUrl: 'https://app.example.test', operatorTenantCode: 'operator' }, { webUrl: 'https://app.example.test', operatorTenantCode: 'operator' }],
    [{}, undefined],
    [{ webUrl: 'https://app.example.test' }, undefined],
    [{ webUrl: 'https://app.example.test/path', operatorTenantCode: 'operator' }, undefined],
    [{ webUrl: 'http://app.example.test', operatorTenantCode: 'operator' }, undefined],
    [{ webUrl: 'not a url', operatorTenantCode: 'operator' }, undefined],
    [{ webUrl: 'https://app.example.test', operatorTenantCode: '../x' }, undefined],
  ])('reads the link of the identity response %j', async (fields, link) => {
    fetchMock.mockResolvedValue(Response.json({ userId: 'user-a', tokenId: 't', serverTime: now, ...fields }))
    expect((await fetchWorklogIdentity('https://api.example.test', 'token')).link).toEqual(link)
  })

  it.each([
    [{}, undefined], [{ features: 'artifact-links' }, undefined], [{ features: ['artifact-links', 1] }, ['artifact-links']],
  ])('reads the features of the identity response %j', async (fields, features) => {
    fetchMock.mockResolvedValue(Response.json({ userId: 'user-a', tokenId: 't', serverTime: now, ...fields }))
    expect((await fetchWorklogIdentity('https://api.example.test', 'token')).features).toEqual(features)
  })
})
