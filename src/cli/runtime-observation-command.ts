import { readReconstructionRecipe } from "./runtime-reconstruction-recipe";
import { verifySystemdRuntime } from "./systemd-runtime-preflight";
import { readFile } from "node:fs/promises";
import { assembleReconstructedImage, removeReconstructedImage, verifyReconstructedImage } from "./runtime-reconstruction-runner";
import {
  collectRuntimeFileManifest,
  compareReconstructedFiles,
  loadRuntimeFileManifest,
} from "./runtime-file-manifest";
import { collectInstalledOsPackages, collectRunningOs } from "./os-package-inventory";
import { setTimeout as delay } from "node:timers/promises";
import {
  readRuntimeObservation,
  RuntimeObservationReporter,
  type RuntimeObservationReport,
} from "../runtime-observation-reporter";
import { Command } from "commander";

import { ApiClient } from "../api-client";
import { getProjectList, loadConfig } from "../config-manager";
import { resolveTargetProject } from "./ecs-publish-command";

function parseInteger(value: string, name: string): number {
  const number = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Error(name + " must be a non-negative safe integer");
  }
  return number;
}

export function reconstructionEvidencePassed(
  result: Awaited<ReturnType<ApiClient["reportRuntimeReconstruction"]>>,
): boolean {
  const checks = result.operation?.checks;
  return (
    result.matches &&
    result.verificationStatus === "reported" &&
    checks?.startup === "passed" &&
    checks.workers === "passed" &&
    checks.business === "passed"
  );
}

export function parseRuntimeObservation(options: {
  sequence: string;
  observedAtMs: string;
  bootGeneration: string;
  artifactDigest: string;
  sbomDigest?: string;
}): RuntimeObservationReport {
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(options.bootGeneration)) {
    throw new Error("Invalid runtime boot generation");
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(options.artifactDigest)) {
    throw new Error("The observed artifact digest must be a SHA-256 digest");
  }
  if (
    options.sbomDigest !== undefined &&
    !/^sha256:[a-f0-9]{64}$/.test(options.sbomDigest)
  ) {
    throw new Error("The observed SBOM digest must be a SHA-256 digest");
  }
  return {
    sequence: parseInteger(options.sequence, "Sequence"),
    observedAtMs: parseInteger(options.observedAtMs, "Observation time"),
    bootGeneration: options.bootGeneration,
    artifactDigest: options.artifactDigest,
    ...(options.sbomDigest ? { sbomDigest: options.sbomDigest } : {}),
  };
}

export function registerRuntimeObservationCommand(program: Command) {
  program.command("verify-systemd-runtime")
    .description("Verify the live executable or deployment files of an approved systemd invocation")
    .requiredOption("--proof <base64url>", "Server-issued preflight inputs")
    .action(async ({proof}) => {
      try {
        if (typeof proof !== "string" || proof.length > 65_536 || !/^[a-zA-Z0-9_-]+$/.test(proof))
          throw new Error("Invalid preflight proof");
        await verifySystemdRuntime(JSON.parse(Buffer.from(proof, "base64url").toString("utf8")));
      } catch {
        process.stderr.write("Live systemd runtime preflight failed\n");
        process.exitCode = 1;
      }
    });
  program
    .command("collect-runtime-file-manifest")
    .description(
      "Identify a deployment by the files in explicitly selected paths",
    )
    .requiredOption("--root <directory>", "Deployment root directory")
    .requiredOption(
      "--include <path...>",
      "Relative deployment paths to include",
    )
    .option(
      "--exclude <path...>",
      "Relative paths for secrets, uploads, caches and logs",
      [],
    )
    .action(async (options) => {
      try {
        const manifest = await collectRuntimeFileManifest(
          options.root,
          options.include,
          options.exclude,
        );
        process.stdout.write(JSON.stringify(manifest) + "\n");
      } catch (error) {
        process.stderr.write(
          (error instanceof Error
            ? error.message
            : "Unable to collect deployment files") + "\n",
        );
        process.exitCode = 1;
      }
    });

  program
    .command("compare-reconstructed-runtime-files")
    .description(
      "Compare a reconstructed deployment with the exact baseline file manifest",
    )
    .requiredOption(
      "--root <directory>",
      "Root of the reconstructed deployment",
    )
    .requiredOption("--baseline <file>", "Saved baseline file manifest")
    .requiredOption(
      "--expected-digest <digest>",
      "Artifact digest from the baseline observation",
    )
    .action(async (options) => {
      try {
        if (!/^sha256:[a-f0-9]{64}$/.test(options.expectedDigest))
          throw new Error("Invalid baseline digest");
        const comparison = await compareReconstructedFiles(
          options.root,
          options.baseline,
          options.expectedDigest,
        );
        process.stdout.write(JSON.stringify(comparison) + "\n");
        if (!comparison.matches) process.exitCode = 1;
      } catch (error) {
        process.stderr.write(
          (error instanceof Error
            ? error.message
            : "Unable to compare reconstructed files") + "\n",
        );
        process.exitCode = 1;
      }
    });
  program
    .command("assemble-reconstructed-image")
    .description("Assemble a local verification image from a recorded deployment bundle")
    .requiredOption("--base-image-id <digest>", "Local immutable runtime image ID")
    .requiredOption("--bundle <path>", "Directory containing only the recorded deployment files")
    .requiredOption("--baseline <path>", "Saved baseline file manifest")
    .requiredOption("--baseline-digest <digest>", "Digest of the baseline file manifest")
    .requiredOption("--entrypoint <path>", "Recorded executable relative to the bundle")
    .action(async (options) => {
      try {
        const result = await assembleReconstructedImage(options);
        process.stdout.write(JSON.stringify(result) + "\n");
      } catch (error) {
        process.stderr.write((error instanceof Error ? error.message : "Image assembly failed") + "\n");
        process.exitCode = 1;
      }
    });
  program
    .command("verify-reconstructed-image")
    .description("Run startup, worker and business checks in an isolated local container")
    .requiredOption("--image-id <digest>", "Local immutable Docker image ID")
    .requiredOption("--environment <id>", "Case environment ID")
    .requiredOption("--baseline-observation <id>", "Baseline observation ID")
    .requiredOption("--deployment-root <path>", "Dedicated deployment bundle directory in the image")
    .requiredOption("--baseline <path>", "Saved baseline file manifest")
    .requiredOption("--baseline-digest <digest>", "Digest of the baseline file manifest")
    .requiredOption("--manifest-output <path>", "New file for the manifest from this container")
    .requiredOption("--startup <path>", "Startup or readiness check executable")
    .requiredOption("--workers <path>", "Worker coverage check executable")
    .requiredOption("--business <path>", "Business check executable using test data")
    .action(async (options) => {
      try {
        const result = await verifyReconstructedImage({ ...options, environmentId: options.environment, baselineObservationId: options.baselineObservation });
        process.stdout.write(JSON.stringify(result) + "\n");
        if (!result.passed) process.exitCode = 1;
      } catch {
        process.stderr.write("Unable to verify the reconstructed image\n");
        process.exitCode = 1;
      }
    });
  program
    .command("reconstruct-runtime")
    .description("Assemble and check the reconstruction recipe for one environment")
    .requiredOption("--recipe <path>", "JSON recipe for the selected environment")
    .requiredOption("--environment <id>", "Environment ID")
    .requiredOption("--baseline-observation <id>", "Expected baseline observation ID")
    .requiredOption("--baseline <path>", "Saved baseline file manifest")
    .requiredOption("--bundle <path>", "Recorded deployment bundle")
    .requiredOption("--manifest-output <path>", "New file for the reconstructed manifest")
    .action(async (options) => {
      try {
        const recipe = await readReconstructionRecipe(
          options.recipe,
          options.environment,
          options.baselineObservation,
        );
        const assembled = await assembleReconstructedImage({
          ...recipe,
          baseline: options.baseline,
          bundle: options.bundle,
        });
        const result = await verifyReconstructedImage({
          ...recipe,
          ...assembled,
          baseline: options.baseline,
          manifestOutput: options.manifestOutput,
        }).finally(() => removeReconstructedImage(assembled.imageId));
        process.stdout.write(JSON.stringify({
          ...result,
        }) + "\n");
        if (!result.passed)
          process.exitCode = 1;
      } catch (error) {
        process.stderr.write((error instanceof Error ? error.message : "Reconstruction failed") + "\n");
        process.exitCode = 1;
      }
    });
  program
    .command("report-runtime-reconstruction")
    .description("Record a reconstructed file manifest against a case baseline")
    .option("--project <code>", "Configured project code")
    .requiredOption("--case <id>", "Remediation case ID")
    .requiredOption("--environment <id>", "Case environment ID")
    .requiredOption("--run <id>", "Unique reconstruction run ID")
    .requiredOption("--baseline-observation <id>", "Baseline observation ID")
    .requiredOption("--manifest <path>", "Reconstructed deployment file manifest")
    .requiredOption("--digest <digest>", "Reconstructed deployment digest")
    .option("--operation-report <path>", "JSON output from verify-reconstructed-image")
    .action(async (options) => {
      try {
        if (
          !/^[a-f0-9]{64}$/.test(options.case) ||
          !/^[a-f0-9]{64}$/.test(options.baselineObservation) ||
          !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(options.run)
        ) {
          throw new Error("Invalid case, baseline observation or run ID");
        }
        const manifest = await loadRuntimeFileManifest(
          options.manifest,
          options.digest,
          { allowEmpty: true },
        );
        const config = loadConfig();
        if (!config)
          throw new Error(
            'No agent configuration found. Run "ai-support-agent login" first.',
          );
        const project = resolveTargetProject(
          getProjectList(config),
          options.project,
        );
        const client = new ApiClient(project.apiUrl, project.token, {
          withoutReplicaIdentity: true,
        });
        const operation = options.operationReport
          ? JSON.parse(await readFile(options.operationReport, "utf8"))
          : undefined;
        if (
          options.operationReport &&
          (operation?.environmentId !== options.environment ||
            operation?.baselineObservationId !== options.baselineObservation)
        )
          throw new Error("Operation report belongs to another environment or baseline observation");
        const result = await client
          .reportRuntimeReconstruction(
            project.projectCode,
            options.case,
            options.environment,
            options.run,
            options.baselineObservation,
            manifest,
            operation,
          )
          .catch(() => {
            throw new Error("Unable to record reconstruction evidence");
          });
        process.stdout.write(JSON.stringify(result) + "\n");
        if (!reconstructionEvidencePassed(result)) process.exitCode = 1;
      } catch (error) {
        process.stderr.write(
          (error instanceof Error ? error.message : "Unable to report reconstruction") +
            "\n",
        );
        process.exitCode = 1;
      }
    });
  program
    .command("report-runtime-observation")
    .description(
      "Report evidence of the artifact currently running on this collector",
    )
    .option("--project <code>", "Configured project code")
    .requiredOption("--sequence <number>", "Monotonic source sequence")
    .requiredOption(
      "--observed-at-ms <ms>",
      "Unix time in milliseconds when evidence was observed",
    )
    .requiredOption(
      "--boot-generation <id>",
      "Observed process or runtime generation",
    )
    .requiredOption(
      "--artifact-digest <digest>",
      "Observed SHA-256 artifact digest",
    )
    .option(
      "--sbom-digest <digest>",
      "SHA-256 digest of the observed artifact SBOM",
    )
    .option(
      "--advisories <ids>",
      "Comma-separated vulnerability IDs reported by a scanner for this observation",
    )
    .option(
      "--os-packages <manager>",
      "Collect installed OS packages and the running Linux kernel and distribution",
    )
    .option(
      "--file-manifest <path>",
      "Manifest produced by collect-runtime-file-manifest",
    )
    .action(async (options) => {
      try {
        const advisoryIds = options.advisories
          ?.split(",")
          .map((id: string) => id.trim()) as string[] | undefined;
        if (
          advisoryIds &&
          (advisoryIds.length > 25 ||
            !advisoryIds.every((id) =>
              /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(id),
            ))
        ) {
          throw new Error("Specify up to 25 valid scanner advisory IDs");
        }
        const evidence = parseRuntimeObservation(options);
        const manifest = options.fileManifest
          ? await loadRuntimeFileManifest(
              options.fileManifest,
              evidence.artifactDigest,
            )
          : undefined;
        const config = loadConfig();
        if (!config)
          throw new Error(
            'No agent configuration found. Run "ai-support-agent login" first.',
          );
        const project = resolveTargetProject(
          getProjectList(config),
          options.project,
        );
        const client = new ApiClient(project.apiUrl, project.token, {
          withoutReplicaIdentity: true,
        });
        const manager = options.osPackages;
        if (manager !== undefined && manager !== "dpkg" && manager !== "rpm")
          throw new Error("OS package collection requires rpm or dpkg");
        const runningOs =
          manager === undefined ? undefined : await collectRunningOs();
        const packages =
          manager === undefined
            ? undefined
            : await collectInstalledOsPackages(manager).catch(() => {
                throw new Error(
                  "Unable to collect installed OS package versions",
                );
              });
        const result = await client
          .reportRuntimeObservation(project.projectCode, {
            ...evidence,
            ...(runningOs ? { runningOs } : {}),
          })
          .catch(() => {
            throw new Error("Unable to submit runtime observation");
          });
        if (result.status !== "accepted" && result.status !== "duplicate") {
          throw new Error("Observation rejected: " + result.status);
        }
        if (manifest) {
          if (!result.observationId)
            throw new Error("Observation ID was not returned");
          const resultManifest = await client
            .reportRuntimeFileManifest(
              project.projectCode,
              result.observationId,
              manifest,
            )
            .catch(() => {
              throw new Error("Unable to submit the deployment file manifest");
            });
          if (!resultManifest.accepted)
            throw new Error("Deployment file manifest was rejected");
        }
        if (packages) {
          if (!result.observationId)
            throw new Error("Observation ID was not returned");
          const inventory = await client
            .reportOsPackageInventory(
              project.projectCode,
              result.observationId,
              packages,
            )
            .catch(() => {
              throw new Error("Unable to submit installed OS package versions");
            });
          if (!inventory.accepted)
            throw new Error("Package inventory was rejected");
        }
        if (advisoryIds) {
          if (!result.observationId)
            throw new Error("Observation ID was not returned");
          const findings = await client
            .reportRuntimeFindings(
              project.projectCode,
              result.observationId,
              advisoryIds,
            )
            .catch(() => {
              throw new Error(
                "Unable to submit scanner findings for the observation",
              );
            });
          process.stdout.write(
            JSON.stringify({ ...result, ...findings }) + "\n",
          );
        } else {
          process.stdout.write(JSON.stringify(result) + "\n");
        }
      } catch (error) {
        process.stderr.write(
          (error instanceof Error
            ? error.message
            : "Runtime observation failed") + "\n",
        );
        process.exitCode = 1;
      }
    });
  program
    .command("watch-runtime-observations")
    .description(
      "Send runtime evidence from an atomically updated local JSON file",
    )
    .option("--project <code>", "Configured project code")
    .requiredOption("--evidence-file <path>", "Local runtime evidence file")
    .option("--interval-seconds <seconds>", "Report polling interval", "60")
    .action(async (options) => {
      const abort = new AbortController();
      const stop = () => abort.abort();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        const seconds = parseInteger(
          options.intervalSeconds,
          "Polling interval",
        );
        if (seconds < 5 || seconds > 3600)
          throw new Error(
            "Polling interval must be between 5 and 3600 seconds",
          );
        const config = loadConfig();
        if (!config)
          throw new Error(
            'No agent configuration found. Run "ai-support-agent login" first.',
          );
        const project = resolveTargetProject(
          getProjectList(config),
          options.project,
        );
        const client = new ApiClient(project.apiUrl, project.token, {
          withoutReplicaIdentity: true,
        });
        const reporter = new RuntimeObservationReporter(
          () => readRuntimeObservation(options.evidenceFile),
          (report) =>
            client.reportRuntimeObservation(project.projectCode, report),
        );
        while (!abort.signal.aborted) {
          try {
            await reporter.tick();
          } catch {
            process.stderr.write(
              "Unable to read or submit runtime observation; will retry.\n",
            );
          }
          if (!abort.signal.aborted) {
            await delay(seconds * 1000, undefined, { signal: abort.signal });
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          process.stderr.write(
            (error instanceof Error
              ? error.message
              : "Runtime observation failed") + "\n",
          );
          process.exitCode = 1;
        }
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
    });
}
