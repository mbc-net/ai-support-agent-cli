import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectRuntimeFileManifest,
  compareReconstructedFiles,
} from "../../src/cli/runtime-file-manifest";

it("hashes content and execute bits, records link text, and skips excluded paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "deployment-evidence-"));
  try {
    await mkdir(join(root, "app"));
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside", "content"), "outside");
    await writeFile(join(root, "app", "run"), "release A");
    await writeFile(join(root, "app", "secret"), "configuration secret");
    await symlink("../outside", join(root, "app", "external"));
    const collect = () =>
      collectRuntimeFileManifest(root, ["app"], ["app/secret"]);
    const before = await collect();
    expect(before.entries).toMatchObject([
      { path: "app", type: "directory" },
      { path: "app/external", type: "symlink", link: "../outside" },
      {
        path: "app/run",
        type: "file",
        executeMode: 0,
        sha256: expect.any(String),
      },
    ]);
    await writeFile(join(root, "app", "secret"), "changed secret");
    await writeFile(join(root, "outside", "content"), "changed outside");
    expect(await collect()).toEqual(before);
    await chmod(join(root, "app", "run"), 0o700);
    const executable = await collect();
    expect(executable.artifactDigest).not.toBe(before.artifactDigest);
    await writeFile(join(root, "app", "run"), "release B");
    expect((await collect()).artifactDigest).not.toBe(
      executable.artifactDigest,
    );
    await expect(
      collectRuntimeFileManifest(root, ["app/external/content"], []),
    ).rejects.toThrow("symlink ancestor");
    await expect(
      collectRuntimeFileManifest(root, ["../outside"], []),
    ).rejects.toThrow("relative paths");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("compares candidate files to the recorded digest and reports actual differences", async () => {
  const work = await mkdtemp(join(tmpdir(), "reconstructed-evidence-"));
  try {
    const original = join(work, "original");
    const candidate = join(work, "candidate");
    for (const root of [original, candidate]) {
      await mkdir(join(root, "app"), { recursive: true });
      await writeFile(join(root, "app", "main"), "baseline");
      await writeFile(join(root, "app", "remove"), "baseline");
    }
    const baseline = await collectRuntimeFileManifest(
      original,
      ["app"],
      ["app/tmp"],
    );
    const file = join(work, "baseline.json");
    await writeFile(file, JSON.stringify(baseline));
    const compare = () =>
      compareReconstructedFiles(candidate, file, baseline.artifactDigest);
    await expect(compare()).resolves.toMatchObject({
      matches: true,
      added: [],
      missing: [],
      changed: [],
    });
    await writeFile(join(candidate, "app", "main"), "changed");
    await writeFile(join(candidate, "app", "new"), "added");
    await rm(join(candidate, "app", "remove"));
    await expect(compare()).resolves.toMatchObject({
      matches: false,
      added: ["app/new"],
      missing: ["app/remove"],
      changed: ["app/main"],
    });
    await writeFile(
      file,
      JSON.stringify({ ...baseline, entries: baseline.entries.slice(1) }),
    );
    await expect(compare()).rejects.toThrow("Manifest digest differs");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
