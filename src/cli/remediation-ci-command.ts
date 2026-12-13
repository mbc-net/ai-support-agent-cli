import { Command } from "commander";

import { ApiClient } from "../api-client";
import { getProjectList, loadConfig } from "../config-manager";
import { resolveTargetProject } from "./ecs-publish-command";

const sha256 = /^sha256:[a-f0-9]{64}$/;
const operationId = /^[a-f0-9]{64}$/;
const runId = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

function connection(projectCode?: string) {
  const config = loadConfig();
  if (!config)
    throw new Error(
      'No agent configuration found. Run "ai-support-agent login" first.',
    );
  const project = resolveTargetProject(getProjectList(config), projectCode);
  return {
    projectCode: project.projectCode,
    client: new ApiClient(project.apiUrl, project.token, {
      withoutReplicaIdentity: true,
    }),
  };
}

function action<T extends { project?: string }>(
  execute: (client: ApiClient, project: string, options: T) => Promise<unknown>,
) {
  return async (options: T) => {
    try {
      const { client, projectCode } = connection(options.project);
      const result = await execute(client, projectCode, options);
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch {
      process.stderr.write(
        "Unable to complete the CI operation request. Check the configured project, runner assignment and supplied evidence.\n",
      );
      process.exitCode = 1;
    }
  };
}

export function registerRemediationCiCommand(program: Command) {
  const ci = program
    .command("remediation-ci")
    .description(
      "Manage approved vulnerability remediation operations from a registered CI runner",
    );

  ci.command("list")
    .description("List waiting operations assigned to this runner")
    .option("--project <code>", "Configured project code")
    .option("--after <cursor>", "Cursor from the previous response")
    .action(
      action(
        async (
          client,
          project,
          options: { project?: string; after?: string },
        ) => {
          if (options.after && !/^\d{16}#[a-f0-9]{64}$/.test(options.after))
            throw new Error("Invalid cursor");
          return client.listRemediationCiOperations(project, options.after);
        },
      ),
    );

  ci.command("start")
    .description(
      "Request permission immediately before making the deployment change",
    )
    .option("--project <code>", "Configured project code")
    .requiredOption("--operation-id <id>", "Approved operation ID")
    .requiredOption("--run-id <id>", "Unique CI pipeline or job run identifier")
    .requiredOption(
      "--job-definition-digest <digest>",
      "SHA-256 digest of the running job definition, without a prefix",
    )
    .requiredOption(
      "--artifact-digest <digest>",
      "SHA-256 digest of the candidate artifact",
    )
    .requiredOption(
      "--sbom-digest <digest>",
      "SHA-256 digest of the candidate SBOM",
    )
    .action(
      action(
        async (
          client,
          project,
          options: {
            project?: string;
            operationId: string;
            runId: string;
            jobDefinitionDigest: string;
            artifactDigest: string;
            sbomDigest: string;
          },
        ) => {
          const {
            operationId: id,
            runId: run,
            jobDefinitionDigest,
            artifactDigest,
            sbomDigest,
          } = options;
          if (
            !operationId.test(id) ||
            !runId.test(run) ||
            !operationId.test(jobDefinitionDigest) ||
            !sha256.test(artifactDigest) ||
            !sha256.test(sbomDigest)
          )
            throw new Error("Invalid start evidence");
          const result = await client.startRemediationCiOperation(project, id, {
            runId: run,
            jobDefinitionDigest,
            artifactDigest,
            sbomDigest,
          });
          if (!result.started) process.exitCode = 1;
          return result;
        },
      ),
    );

  ci.command("check")
    .description(
      "Check candidate deployment using a registered checker credential",
    )
    .option("--project <code>", "Configured project code")
    .requiredOption(
      "--operation <operation>",
      "deploy, promote, redeploy, or restore",
    )
    .requiredOption(
      "--artifact-digest <digest>",
      "SHA-256 digest of the candidate artifact",
    )
    .requiredOption(
      "--sbom-digest <digest>",
      "SHA-256 digest of the candidate SBOM",
    )
    .option("--operation-id <id>", "Started recovery operation ID")
    .option("--incident-id <id>", "Approved recovery incident ID")
    .option("--run-id <id>", "The same CI run identifier used at start")
    .action(
      action(
        async (
          client,
          project,
          options: {
            project?: string;
            operation: string;
            artifactDigest: string;
            sbomDigest: string;
            operationId?: string;
            incidentId?: string;
            runId?: string;
          },
        ) => {
          const {
            operation,
            artifactDigest,
            sbomDigest,
            operationId: id,
            incidentId,
            runId: run,
          } = options;
          if (!sha256.test(artifactDigest) || !sha256.test(sbomDigest))
            throw new Error("Invalid candidate evidence");
          const evidence = { artifactDigest, sbomDigest };
          let result;
          if (
            operation === "restore" &&
            id &&
            operationId.test(id) &&
            incidentId &&
            runId.test(incidentId) &&
            run &&
            runId.test(run)
          ) {
            result = await client.checkRemediationDeployment(project, {
              ...evidence,
              operation,
              operationId: id,
              incidentId,
              runId: run,
            });
          } else if (
            operation === "deploy" ||
            operation === "promote" ||
            operation === "redeploy"
          ) {
            result = await client.checkRemediationDeployment(project, {
              ...evidence,
              operation,
            });
          } else {
            throw new Error("Invalid deployment operation");
          }
          if (result.decision !== "allow") process.exitCode = 1;
          return result;
        },
      ),
    );

  ci.command("complete")
    .description("Record the result after the deployment worker has stopped")
    .option("--project <code>", "Configured project code")
    .requiredOption("--operation-id <id>", "Approved operation ID")
    .requiredOption("--run-id <id>", "The same CI run identifier used at start")
    .requiredOption("--result <status>", "succeeded, failed, or cancelled")
    .action(
      action(
        async (
          client,
          project,
          options: {
            project?: string;
            operationId: string;
            runId: string;
            result: string;
          },
        ) => {
          const { operationId: id, runId: run, result } = options;
          if (
            !operationId.test(id) ||
            !runId.test(run) ||
            (result !== "succeeded" &&
              result !== "failed" &&
              result !== "cancelled")
          )
            throw new Error("Invalid completion evidence");
          return client.completeRemediationCiOperation(project, id, {
            runId: run,
            result,
          });
        },
      ),
    );
}
