import { Command } from 'commander'
import { createInterface } from 'node:readline/promises'

import { getConfigDir } from '../config-manager'
import { runWorklogArtifactAttach, runWorklogArtifactAdd, runWorklogArtifactStatus, type WorklogArtifactAddOptions } from '../worklog/artifact-add-command'
import { readWorklogRepository } from '../worklog/git-repository'
import { runWorklogHook } from '../worklog/hook-command'
import { worklogHookNotice } from '../worklog/hook-notice'
import { runWorklogProjects } from '../worklog/projects'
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
      const outcome = await runWorklogHook(source, await readHookPayload())
      // The record is already written. Only a message for the user may follow: standard output of a
      // hook can reach the AI's context, and other keys could change what the AI tool does.
      const systemMessage = outcome && worklogHookNotice(outcome, getConfigDir())
      if (systemMessage === undefined) return
      process.stdout.on('error', () => {})
      process.stdout.write(`${JSON.stringify({ systemMessage })}\n`)
    } catch {
      // Malformed input or a failed message must never emit output or interrupt the calling AI tool.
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
  worklog.command('projects').description('List the stored projects that can be chosen as a destination').option('--json', 'Print JSON')
    .action((options: { json?: boolean }) => reportFailure(() => runWorklogProjects(options, {
      configDir: getConfigDir(), cwd: process.cwd(), out: line => process.stdout.write(`${line}\n`),
    }))())
  const artifact = worklog.command('artifact').description('Submit a selected file for work log confirmation')
  artifact.command('add')
    .requiredOption('--file <path>', 'Select a file in the current workspace')
    .requiredOption('--event-id <id>', 'Attach to this existing work log event')
    .requiredOption('--tenant <code>', 'Select the destination tenant')
    .requiredOption('--project <code>', 'Select the destination project')
    .option('--visibility <visibility>', 'Match the existing event visibility (internal or tenant)')
    .option('--unchecked', 'Acknowledge that the PDF contents are unchecked')
    .option('--yes', 'Confirm the selected file and destination')
    .action((options: WorklogArtifactAddOptions) => reportFailure(() => runWorklogArtifactAdd(options, {
      configDir: getConfigDir(), cwd: process.cwd(), confirm: confirmRepository,
      out: line => process.stdout.write(`${line}\n`),
    }))())
  artifact.command('attach <candidate-id>')
    .description('Review and submit a PDF suggested by a Codex work log')
    .action((id: string) => reportFailure(() => runWorklogArtifactAttach(id, {
      configDir: getConfigDir(), cwd: process.cwd(), confirm: confirmRepository,
      out: line => process.stdout.write(`${line}\n`),
    }))())
  artifact.command('status')
    .requiredOption('--version-id <id>', 'Look up this artifact version')
    .requiredOption('--tenant <code>', 'Select the original destination tenant')
    .requiredOption('--project <code>', 'Select the original destination project')
    .option('--visibility <visibility>', 'Match the existing event visibility (internal or tenant)')
    .action((options: Parameters<typeof runWorklogArtifactStatus>[0]) => reportFailure(
      () => runWorklogArtifactStatus(options, {
        configDir: getConfigDir(), out: line => process.stdout.write(`${line}\n`),
      }),
    )())
  worklog.command('target').option('--session <id>').option('--folder <path>', 'Set the rule of a folder (absolute path or ~/...)')
    .option('--current-folder', 'Set the rule of the working directory')
    .option('--clear').option('--visibility <visibility>')
    .option('--tenant <code>').option('--project <code>').option('--yes')
    .option('--no-record', 'Do not record the session or folder')
    .option('--discard-unsent', 'With --session and --no-record: delete the records that are not sent yet')
    .action((options: WorklogTargetOptions) => reportFailure(async () => {
      const cwd = process.cwd()
      const needsRepository = options.session === undefined && options.folder === undefined && !options.currentFolder
      const repository = needsRepository ? await readWorklogRepository(cwd) : {}
      process.exitCode = await runWorklogTarget(options, {
        cwd, ...repository,
        out: line => process.stdout.write(`${line}\n`),
        confirm: confirmRepository,
      })
    })())
}
