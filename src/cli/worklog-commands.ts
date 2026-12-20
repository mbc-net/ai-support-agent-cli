import { Command } from 'commander'

import { runWorklogHook } from '../worklog/hook-command'
import { runWorklogInstall, runWorklogLogin, runWorklogStatus } from '../worklog/setup-command'
import { runWorklogSync } from '../worklog/sync-command'
import { runWorklogTarget, type WorklogTargetOptions } from '../worklog/target-command'

async function readHookPayload(): Promise<unknown> {
  let input = ''
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk
    if (input.length > 2 * 1024 * 1024) return undefined
  }
  return JSON.parse(input) as unknown
}

function reportFailure(action: () => Promise<void> | void): () => Promise<void> {
  return async () => {
    try {
      await action()
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : 'Worklog operation failed'}\n`)
      process.exitCode = 1
    }
  }
}

export function registerWorklogCommands(program: Command): void {
  const worklog = program.command('worklog').description('Record and sync AI work history')
  worklog.command('hook').requiredOption('--source <name>').action(async ({ source }: { source: string }) => {
    try {
      await runWorklogHook(source, await readHookPayload())
    } catch {
      // Malformed input must never emit output or interrupt the calling AI tool.
    }
  })
  worklog.command('login').requiredOption('--api-url <url>').option('--device-label <label>')
    .action((options: { apiUrl: string; deviceLabel?: string }) => reportFailure(
      () => runWorklogLogin(options.apiUrl, options.deviceLabel),
    )())
  worklog.command('install').option('--no-plugin').requiredOption('--source <name>')
    .action((options: { plugin: boolean; source: string }) => reportFailure(() => {
      if (options.plugin) throw new Error('Use --no-plugin with an installed worklog hook')
      runWorklogInstall(options.source)
    })())
  worklog.command('status').action(reportFailure(runWorklogStatus))
  worklog.command('sync').action(reportFailure(runWorklogSync))
  worklog.command('target').requiredOption('--session <id>').option('--clear').option('--visibility <visibility>')
    .action((options: WorklogTargetOptions) => reportFailure(async () => {
      process.exitCode = await runWorklogTarget(options, {
        cwd: process.cwd(),
        out: line => process.stdout.write(`${line}\n`),
        confirm: async () => false,
      })
    })())
}
