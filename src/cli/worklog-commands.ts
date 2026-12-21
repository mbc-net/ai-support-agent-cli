import { Command } from 'commander'
import { createInterface } from 'node:readline/promises'

import { readWorklogGit, runWorklogHook } from '../worklog/hook-command'
import { runWorklogInstall, runWorklogLogin, runWorklogStatus, runWorklogUninstall } from '../worklog/setup-command'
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

async function confirmRepository(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await prompt.question(`${question} [y/N] `)
    return /^(y|yes)$/i.test(answer.trim())
  } finally {
    prompt.close()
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
    .option('--claim-legacy-queue', 'Confirm that the existing local logs belong to this account')
    .option('--legacy-owner <user-id>', 'Independently confirmed owner of the legacy queue when the old token is rejected')
    .action((options: { apiUrl: string; deviceLabel?: string; claimLegacyQueue?: boolean; legacyOwner?: string }) => reportFailure(
      () => runWorklogLogin(options.apiUrl, options.deviceLabel, options.claimLegacyQueue, options.legacyOwner),
    )())
  worklog.command('install').option('--no-plugin').requiredOption('--source <name>')
    .action((options: { plugin: boolean; source: string }) => reportFailure(() => {
      if (options.plugin) throw new Error('Use --no-plugin with an installed worklog hook')
      runWorklogInstall(options.source)
    })())
  worklog.command('uninstall').description('Stop automatic worklog capture and sync').action(reportFailure(runWorklogUninstall))
  worklog.command('status').action(reportFailure(runWorklogStatus))
  worklog.command('sync').option('--retry-failed', 'Retry failed transcript uploads')
    .action((options: { retryFailed?: boolean }) => reportFailure(() => runWorklogSync(options))())
  worklog.command('target').option('--session <id>').option('--clear').option('--visibility <visibility>')
    .option('--tenant <code>').option('--project <code>').option('--yes')
    .action((options: WorklogTargetOptions) => reportFailure(async () => {
      const cwd = process.cwd()
      const [repoRoot, gitRemote] = options.session === undefined ? await Promise.all([
        readWorklogGit(cwd, 'rev-parse', '--show-toplevel'),
        readWorklogGit(cwd, 'config', '--get', 'remote.origin.url'),
      ]) : []
      process.exitCode = await runWorklogTarget(options, {
        cwd, repoRoot, gitRemote,
        out: line => process.stdout.write(`${line}\n`),
        confirm: confirmRepository,
      })
    })())
}
