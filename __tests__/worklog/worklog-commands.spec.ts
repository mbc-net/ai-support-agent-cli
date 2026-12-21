import { Command } from 'commander'
import { Readable } from 'node:stream'

import { registerWorklogCommands } from '../../src/cli/worklog-commands'
import * as hook from '../../src/worklog/hook-command'
import * as notice from '../../src/worklog/hook-notice'
import * as projects from '../../src/worklog/projects'
import * as target from '../../src/worklog/target-command'

describe('worklog commands', () => {
  let write: jest.SpiedFunction<typeof process.stdout.write>
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!
  const run = async (args: string[], input = '{}') => {
    Object.defineProperty(process, 'stdin', { configurable: true, value: Readable.from([input]) })
    const program = new Command()
    registerWorklogCommands(program)
    await program.parseAsync(['node', 'cli', 'worklog', ...args])
  }

  beforeEach(() => { write = jest.spyOn(process.stdout, 'write').mockReturnValue(true) })
  afterEach(() => {
    Object.defineProperty(process, 'stdin', stdin)
    jest.restoreAllMocks()
    process.exitCode = undefined
  })

  it('writes the notice as one line that has only systemMessage', async () => {
    jest.spyOn(hook, 'runWorklogHook').mockResolvedValue({ event: 'Stop', tool: 'codex', sessionId: 's', decision: { status: 'skipped', source: 'user' } })
    jest.spyOn(notice, 'worklogHookNotice').mockReturnValue('one\ntwo')
    await run(['hook', '--source', 'x'])
    expect(write.mock.calls).toEqual([['{"systemMessage":"one\\ntwo"}\n']])
  })

  it('writes nothing without an outcome or a notice, on malformed input and when the notice fails', async () => {
    const outcome = jest.spyOn(hook, 'runWorklogHook').mockResolvedValue(undefined)
    await run(['hook', '--source', 'x'])
    outcome.mockResolvedValue({ event: 'Stop', sessionId: 's', decision: { status: 'skipped', source: 'user' } })
    const message = jest.spyOn(notice, 'worklogHookNotice').mockReturnValue(undefined)
    await run(['hook', '--source', 'x'])
    message.mockImplementation(() => { throw new Error('boom') })
    await run(['hook', '--source', 'x'])
    await run(['hook', '--source', 'x'], '{')
    expect(write).not.toHaveBeenCalled()
    expect(process.exitCode).toBeUndefined()
  })

  it('passes the target and projects options on', async () => {
    const runTarget = jest.spyOn(target, 'runWorklogTarget').mockResolvedValue(0)
    await run(['target', '--folder', '/work', '--session', 's', '--no-record', '--discard-unsent'])
    expect(runTarget.mock.calls[0][0]).toMatchObject({ folder: '/work', session: 's', record: false, discardUnsent: true })
    await run(['target', '--current-folder', '--no-record'])
    expect(runTarget.mock.calls[1]).toMatchObject([{ currentFolder: true, record: false }, { cwd: process.cwd() }])
    const runProjects = jest.spyOn(projects, 'runWorklogProjects').mockReturnValue(undefined)
    await run(['projects', '--json'])
    expect(runProjects.mock.calls[0][0]).toEqual({ json: true })
  })
})
