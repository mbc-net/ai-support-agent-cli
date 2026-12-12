import { Command } from "commander";

import { ApiClient } from "../api-client";
import { getProjectList, loadConfig } from "../config-manager";
import { resolveTargetProject } from "./ecs-publish-command";

const casePattern = /^[a-f0-9]{64}$/;

function action<T extends { project?: string }>(
  run: (client: ApiClient, project: string, options: T) => Promise<unknown>,
) {
  return async (options: T) => {
    try {
      const config = loadConfig();
      if (!config) throw new Error("No agent configuration");
      const project = resolveTargetProject(
        getProjectList(config),
        options.project,
      );
      const client = new ApiClient(project.apiUrl, project.token, {
        withoutReplicaIdentity: true,
      });
      process.stdout.write(
        JSON.stringify(await run(client, project.projectCode, options)) + "\n",
      );
    } catch {
      process.stderr.write(
        "Unable to complete the remediation evaluation request. Check the configured evaluator and input.\n",
      );
      process.exitCode = 1;
    }
  };
}

export function registerRemediationEvaluationCommand(program: Command) {
  const command = program
    .command("remediation-evaluation")
    .description(
      "Read and submit environment-scoped vulnerability evaluations",
    );

  command
    .command("list")
    .description("List cases waiting for evaluation")
    .option("--project <code>", "Configured project code")
    .option("--after <cursor>", "Cursor from the previous response")
    .action(
      action(
        async (
          client,
          project,
          options: { project?: string; after?: string },
        ) => {
          if (options.after && !casePattern.test(options.after))
            throw new Error("Invalid cursor");
          return client.listRemediationEvaluations(project, options.after);
        },
      ),
    );

  command
    .command("input")
    .description("Read the current evaluation input and revision for a case")
    .option("--project <code>", "Configured project code")
    .requiredOption("--case-id <id>", "Case ID")
    .action(
      action(
        async (
          client,
          project,
          options: { project?: string; caseId: string },
        ) => {
          if (!casePattern.test(options.caseId))
            throw new Error("Invalid case ID");
          return client.readRemediationEvaluation(project, options.caseId);
        },
      ),
    );

  command
    .command("claim")
    .description("Reserve the exact input revision before starting evaluation")
    .option("--project <code>", "Configured project code")
    .requiredOption("--case-id <id>", "Case ID")
    .requiredOption("--revision <number>", "Input revision to claim")
    .action(
      action(
        async (
          client,
          project,
          options: { project?: string; caseId: string; revision: string },
        ) => {
          const revision = Number(options.revision);
          if (
            !casePattern.test(options.caseId) ||
            !/^[1-9][0-9]*$/.test(options.revision) ||
            !Number.isSafeInteger(revision)
          )
            throw new Error("Invalid evaluation claim");
          return client.claimRemediationEvaluation(
            project,
            options.caseId,
            revision,
          );
        },
      ),
    );

  command
    .command("submit")
    .description("Submit the result for the exact input revision evaluated")
    .option("--project <code>", "Configured project code")
    .requiredOption("--case-id <id>", "Case ID")
    .requiredOption("--revision <number>", "The revision returned by input")
    .requiredOption(
      "--decision <decision>",
      "affected, unaffected, or needs-investigation",
    )
    .requiredOption("--claim-id <id>", "Claim returned before evaluation started")
    .option("--rationale <text>", "Evidence summary, required for unaffected")
    .action(
      action(
        async (
          client,
          project,
          options: {
            project?: string;
            caseId: string;
            revision: string;
            decision: string;
            claimId: string;
            rationale?: string;
          },
        ) => {
          const { caseId, decision, claimId } = options;
          const revision = Number(options.revision);
          if (
            !casePattern.test(caseId) ||
            !/^[a-f0-9-]{36}$/.test(claimId) ||
            !/^[1-9][0-9]*$/.test(options.revision) ||
            !Number.isSafeInteger(revision) ||
            (decision !== "affected" &&
              decision !== "unaffected" &&
              decision !== "needs-investigation")
          )
            throw new Error("Invalid evaluation result");
          if (decision === "unaffected" && !options.rationale?.trim())
            throw new Error("Unaffected decisions require a rationale");
          const result = await client.submitRemediationEvaluation(
            project,
            caseId,
            {
              revision,
              executionId: caseId + ":" + claimId,
              claimId,
              decision,
              rationale: options.rationale,
            },
          );
          if (result.status !== "adopted") process.exitCode = 1;
          return result;
        },
      ),
    );
}
