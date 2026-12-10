import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";

type Entry = {
  path: string;
  type: "directory" | "file" | "symlink";
  executeMode?: number;
  sha256?: string;
  link?: string;
};

function normalizedPath(input: string) {
  if (
    !input ||
    input.includes("\\") ||
    input.includes("\0") ||
    input.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error(
      "Manifest paths must be relative paths under the deployment root",
    );
  return input;
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

export async function collectRuntimeFileManifest(
  root: string,
  includes: string[],
  excludes: string[],
  options: { allowMissingPaths?: boolean } = {},
) {
  if (!includes.length) throw new Error("Specify at least one deployment path");
  const base = await realpath(root);
  const include = [...new Set(includes.map(normalizedPath))].sort();
  const exclude = [...new Set(excludes.map(normalizedPath))].sort();
  const entries = new Map<string, Entry>();
  const visited = new Map<string, BigIntStats>();

  function checked(before: BigIntStats, after: BigIntStats) {
    if (!unchanged(before, after))
      throw new Error("Deployment content changed during collection");
  }

  async function walk(path: string): Promise<void> {
    if (
      entries.has(path) ||
      exclude.some((prefix) => path === prefix || path.startsWith(prefix + "/"))
    )
      return;
    if (entries.size >= 50_000)
      throw new Error("Deployment file count exceeds the collection limit");
    const file = resolve(base, ...path.split("/"));
    const before = await lstat(file, { bigint: true });
    visited.set(file, before);
    if (before.isSymbolicLink()) {
      entries.set(path, { path, type: "symlink", link: await readlink(file) });
    } else if (before.isDirectory()) {
      if ((await realpath(file)) !== file)
        throw new Error("Deployment directory changed during collection");
      entries.set(path, { path, type: "directory" });
      for (const child of await readdir(file)) {
        await walk(path + "/" + normalizedPath(child));
      }
    } else if (before.isFile()) {
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        checked(before, await handle.stat({ bigint: true }));
        const hash = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false }))
          hash.update(chunk);
        checked(before, await handle.stat({ bigint: true }));
        entries.set(path, {
          path,
          type: "file",
          executeMode: Number(before.mode & 0o111n),
          sha256: hash.digest("hex"),
        });
      } finally {
        await handle.close();
      }
    } else {
      throw new Error("Unsupported deployment file type");
    }
    checked(before, await lstat(file, { bigint: true }));
  }

  const rootBefore = await lstat(base, { bigint: true });
  if (!rootBefore.isDirectory())
    throw new Error("Deployment root must be a directory");
  for (const path of include) {
    const file = resolve(base, ...path.split("/"));
    try {
      if (
        (await realpath(resolve(file, ".."))) !== resolve(file, "..") ||
        !file.startsWith(base.endsWith(sep) ? base : base + sep)
      )
        throw new Error("Deployment path has a symlink ancestor");
      if (options.allowMissingPaths) await lstat(file, { bigint: true });
    } catch (error) {
      if (
        options.allowMissingPaths &&
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        continue;
      throw error;
    }
    await walk(path);
  }
  if (!entries.size && !options.allowMissingPaths)
    throw new Error("No deployment files matched");
  // A file collected early must still match at the end of the collection.
  for (const [file, before] of visited)
    checked(before, await lstat(file, { bigint: true }));
  checked(rootBefore, await lstat(base, { bigint: true }));
  const manifest = {
    format: "deployment-files-v1",
    include,
    exclude,
    entries: [...entries.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    ),
  };
  const artifactDigest = digestManifest(manifest);
  return { artifactDigest, ...manifest };
}

function digestManifest(manifest: object) {
  return (
    "sha256:" +
    createHash("sha256").update(JSON.stringify(manifest)).digest("hex")
  );
}

export async function loadRuntimeFileManifest(
  path: string,
  expectedDigest?: string,
  options: { allowEmpty?: boolean } = {},
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!(await file.stat()).isFile())
      throw new Error("Manifest must be a regular file");
    const chunks: Buffer[] = [];
    for await (const chunk of file.createReadStream({
      autoClose: false,
      start: 0,
      end: 310_000,
    }))
      chunks.push(Buffer.from(chunk));
    const data = Buffer.concat(chunks);
    if (data.length > 310_000)
      throw new Error("Manifest exceeds the supported file size");
    const { artifactDigest, format, include, exclude, entries } = JSON.parse(
      data.toString("utf8"),
    );
    if (
      format !== "deployment-files-v1" ||
      !Array.isArray(include) ||
      !Array.isArray(exclude) ||
      !Array.isArray(entries) ||
      (!options.allowEmpty && !entries.length) ||
      !entries.every((entry) => entry && typeof entry.path === "string")
    )
      throw new Error("Invalid deployment file manifest");
    const body = { format, include, exclude, entries };
    if (
      digestManifest(body) !== artifactDigest ||
      (expectedDigest && expectedDigest !== artifactDigest)
    )
      throw new Error("Manifest digest differs from the expected artifact");
    return { artifactDigest, ...body } as Awaited<
      ReturnType<typeof collectRuntimeFileManifest>
    >;
  } finally {
    await file.close();
  }
}

export async function compareReconstructedFiles(
  root: string,
  baselinePath: string,
  expectedDigest: string,
) {
  const baseline = await loadRuntimeFileManifest(baselinePath, expectedDigest);
  const candidate = await collectRuntimeFileManifest(
    root,
    baseline.include,
    baseline.exclude,
    { allowMissingPaths: true },
  );
  const original = new Map(
    baseline.entries.map((entry) => [entry.path, entry]),
  );
  const reconstructed = new Map(
    candidate.entries.map((entry) => [entry.path, entry]),
  );
  const added = candidate.entries
    .filter(({ path }) => !original.has(path))
    .map(({ path }) => path);
  const missing = baseline.entries
    .filter(({ path }) => !reconstructed.has(path))
    .map(({ path }) => path);
  const changed = candidate.entries
    .filter(
      (entry) =>
        original.has(entry.path) &&
        JSON.stringify(original.get(entry.path)) !== JSON.stringify(entry),
    )
    .map(({ path }) => path);
  return {
    matches: baseline.artifactDigest === candidate.artifactDigest,
    baselineDigest: baseline.artifactDigest,
    reconstructedDigest: candidate.artifactDigest,
    added,
    missing,
    changed,
  };
}
