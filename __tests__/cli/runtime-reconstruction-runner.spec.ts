import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectRuntimeFileManifest } from "../../src/cli/runtime-file-manifest";
import {
  assembleReconstructedImage,
  removeReconstructedImage,
  verifyReconstructedImage,
} from "../../src/cli/runtime-reconstruction-runner";

const baseImageId = process.env.RECONSTRUCTION_TEST_BASE_IMAGE_ID;
const dockerTest = baseImageId ? it : it.skip;

dockerTest(
  "independently reconstructs two unversioned environments and refuses incomplete or crossed files",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "reconstruction-acceptance-"));
    const environments = [
      { id: "production", marker: "orders-a", observationId: "a".repeat(64) },
      { id: "test", marker: "orders-b", observationId: "b".repeat(64) },
    ];
    try {
      const baselines = [];
      for (const environment of environments) {
        const bundle = join(work, environment.id);
        await mkdir(bundle);
        const files = {
          marker: environment.marker,
          start: "#!/bin/sh\nexec sleep 120\n",
          startup: "#!/bin/sh\ntest -r marker\n",
          workers: "#!/bin/sh\nkill -0 1\n",
          business: `#!/bin/sh\ntest "$(cat marker)" = ${environment.marker}\n`,
        };
        for (const [name, contents] of Object.entries(files)) {
          await writeFile(join(bundle, name), contents, {
            mode: name === "marker" ? 0o644 : 0o755,
          });
        }
        const manifest = await collectRuntimeFileManifest(
          bundle,
          Object.keys(files),
          [],
        );
        const baseline = join(work, environment.id + ".json");
        await writeFile(baseline, JSON.stringify(manifest));
        baselines.push({
          environment,
          bundle,
          baseline,
          baselineDigest: manifest.artifactDigest,
          baseImageId: baseImageId!,
          entrypoint: "start",
        });
      }

      const [production, test] = baselines;
      expect(production.baselineDigest).not.toBe(test.baselineDigest);
      await expect(
        assembleReconstructedImage({ ...production, bundle: test.bundle }),
      ).rejects.toThrow("differs from the recorded baseline");

      for (const baseline of baselines) {
        const image = await assembleReconstructedImage(baseline);
        try {
          await expect(
            verifyReconstructedImage({
              ...baseline,
              ...image,
              environmentId: baseline.environment.id,
              baselineObservationId: baseline.environment.observationId,
              manifestOutput: join(
                work,
                baseline.environment.id + "-result.json",
              ),
              startup: "startup",
              workers: "workers",
              business: "business",
            }),
          ).resolves.toMatchObject({
            environmentId: baseline.environment.id,
            baselineObservationId: baseline.environment.observationId,
            artifactDigest: baseline.baselineDigest,
            passed: true,
            checks: {
              startup: "passed",
              workers: "passed",
              business: "passed",
            },
          });
        } finally {
          await removeReconstructedImage(image.imageId);
        }
      }

      await rm(join(test.bundle, "business"));
      await expect(assembleReconstructedImage(test)).rejects.toMatchObject({
        code: "ENOENT",
        path: expect.stringMatching(/[/]business$/),
      });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  },
  90_000,
);
