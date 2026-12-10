import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectRuntimeFileManifest,
  loadRuntimeFileManifest,
} from "./runtime-file-manifest";
import { promisify } from "node:util";

const docker = promisify(execFile);

const execute = (args: string[]) =>
  docker("docker", args, { timeout: 60_000, maxBuffer: 128 * 1024 });

async function removeContainer(name: string) {
  await execute(["rm", "--force", "--volumes", name]).catch((error) => {
    if (
      typeof error.stderr !== "string" ||
      !error.stderr.trim().endsWith("No such container: " + name)
    ) {
      throw new Error("Unable to remove reconstruction container " + name);
    }
  });
}

export async function assembleReconstructedImage(options: {
  baseImageId: string;
  bundle: string;
  baseline: string;
  baselineDigest: string;
  entrypoint: string;
}) {
  if (!/^sha256:[a-f0-9]{64}$/.test(options.baseImageId))
    throw new Error("Specify the immutable ID of a local base image");
  const baseline = await loadRuntimeFileManifest(
    options.baseline,
    options.baselineDigest,
  );
  const startup = baseline.entries.find(
    ({ path }) => path === options.entrypoint,
  );
  if (startup?.type !== "file" || !startup.executeMode)
    throw new Error(
      "The entrypoint must be a recorded executable in the bundle",
    );
  const identifier = randomUUID();
  const name = "reconstruction-build-" + identifier;
  const deploymentRoot = "/reconstructed-deployment-" + identifier;
  const workspace = await mkdtemp(join(tmpdir(), "reconstruction-build-"));
  const bundle = join(workspace, "bundle");

  try {
    await cp(options.bundle, bundle, {
      recursive: true,
      verbatimSymlinks: true,
    });
    const manifest = await collectRuntimeFileManifest(
      bundle,
      baseline.include,
      baseline.exclude,
    );
    if (manifest.artifactDigest !== baseline.artifactDigest)
      throw new Error("Deployment bundle differs from the recorded baseline");
    const complete = await collectRuntimeFileManifest(
      bundle,
      await readdir(bundle),
      [],
    );
    const allowed = new Set(manifest.entries.map(({ path }) => path));
    for (const entry of manifest.entries) {
      const parents = entry.path.split("/");
      while (parents.length > 1) {
        parents.pop();
        allowed.add(parents.join("/"));
      }
    }
    if (complete.entries.some(({ path }) => !allowed.has(path)))
      throw new Error(
        "Deployment bundle contains files outside the recorded scope",
      );

    await execute([
      "create",
      "--pull=never",
      "--name",
      name,
      "--network=none",
      "--workdir",
      deploymentRoot,
      "--entrypoint",
      deploymentRoot + "/" + options.entrypoint,
      options.baseImageId,
    ]);
    await execute(["cp", bundle + "/.", name + ":" + deploymentRoot]);
    const { stdout } = await execute(["commit", name]);
    const imageId = stdout.trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId))
      throw new Error("Docker did not return the reconstructed image ID");
    return { imageId, deploymentRoot, artifactDigest: manifest.artifactDigest };
  } finally {
    try {
      await removeContainer(name);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}

export async function removeReconstructedImage(imageId: string) {
  await execute(["image", "rm", imageId]);
}

interface ReconstructionChecks {
  imageId: string;
  environmentId: string;
  baselineObservationId: string;
  deploymentRoot: string;
  baseline: string;
  baselineDigest: string;
  manifestOutput: string;
  startup: string;
  workers: string;
  business: string;
}

export async function verifyReconstructedImage(checks: ReconstructionChecks) {
  if (!/^sha256:[a-f0-9]{64}$/.test(checks.imageId)) {
    throw new Error("Specify the immutable ID of a locally built Docker image");
  }
  if (
    !checks.environmentId ||
    !/^[a-f0-9]{64}$/.test(checks.baselineObservationId)
  )
    throw new Error(
      "Specify the selected environment and baseline observation",
    );
  for (const check of [checks.startup, checks.workers, checks.business]) {
    if (
      !/^\/?(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(
        check,
      )
    ) {
      throw new Error(
        "Specify each check as an executable path in the image or deployment bundle",
      );
    }
  }
  if (
    !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(
      checks.deploymentRoot,
    )
  ) {
    throw new Error(
      "Specify an absolute path to the isolated deployment bundle in the image",
    );
  }
  const baseline = await loadRuntimeFileManifest(
    checks.baseline,
    checks.baselineDigest,
  );
  const workspace = await mkdtemp(join(tmpdir(), "reconstruction-manifest-"));
  const name = "reconstruction-" + randomUUID();

  try {
    await execute([
      "run",
      "--detach",
      "--pull=never",
      "--name",
      name,
      "--network=none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs=/tmp:rw,nosuid,nodev,size=64m",
      "--pids-limit=128",
      "--memory=512m",
      "--cpus=1",
      checks.imageId,
    ]);
    await execute(["cp", name + ":" + checks.deploymentRoot + "/.", workspace]);
    const manifest = await collectRuntimeFileManifest(
      workspace,
      baseline.include,
      baseline.exclude,
      { allowMissingPaths: true },
    );
    await writeFile(checks.manifestOutput, JSON.stringify(manifest) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    let operationPassed = true;
    const results: Record<"startup" | "workers" | "business", string> = {
      startup: "not-run",
      workers: "not-run",
      business: "not-run",
    };
    for (const check of ["startup", "workers", "business"] as const) {
      if (!operationPassed) break;
      try {
        const executable = checks[check];
        await execute([
          "exec",
          name,
          executable.startsWith("/")
            ? executable
            : checks.deploymentRoot + "/" + executable,
        ]);
        results[check] = "passed";
      } catch {
        results[check] = "failed";
        operationPassed = false;
      }
    }
    return {
      imageId: checks.imageId,
      environmentId: checks.environmentId,
      baselineObservationId: checks.baselineObservationId,
      artifactDigest: manifest.artifactDigest,
      passed:
        operationPassed && manifest.artifactDigest === baseline.artifactDigest,
      checks: results,
    };
  } finally {
    try {
      await removeContainer(name);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
}
