import { readFile } from "node:fs/promises";
import { machine, platform, release, version } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface OsPackageVersion {
  name: string;
  arch: string;
  epoch: number;
  version: string;
  release: string;
}

type PackageManager = "dpkg" | "rpm";

export function parseInstalledOsPackages(
  output: string,
  manager: PackageManager,
): OsPackageVersion[] {
  const packages: OsPackageVersion[] = [];
  for (const line of output.split("\n")) {
    if (!line) continue;
    const fields = line.split("\t");
    if (fields.length !== (manager === "rpm" ? 5 : 4))
      throw new Error("Unexpected OS package inventory output");

    if (manager === "rpm") {
      const [name, epoch, version, release, arch] = fields;
      if (
        !/^\d+$/.test(epoch) ||
        !Number.isSafeInteger(Number(epoch)) ||
        !name ||
        !version ||
        !arch
      )
        throw new Error("Invalid RPM package version");
      packages.push({ name, epoch: Number(epoch), version, release, arch });
      continue;
    }
    const [status, name, versionWithEpoch, arch] = fields;
    if (status[1] !== "i" || status[2] !== " ") continue;
    const version = /^(?:(\d+):)?([^:]+)$/.exec(versionWithEpoch);
    const epoch = Number(version?.[1] ?? 0);
    if (!version || !Number.isSafeInteger(epoch) || !name || !arch)
      throw new Error("Invalid Debian package version");
    const upstream = version[2];
    const separator = upstream.lastIndexOf("-");
    packages.push({
      name,
      epoch,
      arch,
      version: separator === -1 ? upstream : upstream.slice(0, separator),
      release: separator === -1 ? "" : upstream.slice(separator + 1),
    });
  }
  if (!packages.length || packages.length > 5000)
    throw new Error(
      "OS package inventory is empty or exceeds the supported size",
    );
  return packages;
}

export async function collectInstalledOsPackages(manager: PackageManager) {
  const command = manager === "rpm" ? "rpm" : "dpkg-query";
  const args =
    manager === "rpm"
      ? [
          "-qa",
          "--qf",
          "%{NAME}\t%{EPOCHNUM}\t%{VERSION}\t%{RELEASE}\t%{ARCH}\n",
        ]
      : [
          "-W",
          "-f=${db:Status-Abbrev}\t${Package}\t${Version}\t${Architecture}\n",
        ];
  const { stdout } = await run(command, args, {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" },
    timeout: 30_000,
    maxBuffer: 512 * 1024,
  });
  return parseInstalledOsPackages(stdout, manager);
}

export interface RunningOs {
  distributionId: string;
  distributionVersion: string;
  architecture: string;
  kernelRelease: string;
  kernelVersion: string;
}

export function readRunningOs(value: unknown): RunningOs {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid running OS observation");
  const {
    distributionId,
    distributionVersion,
    architecture,
    kernelRelease,
    kernelVersion,
    ...other
  } = value as Record<string, unknown>;
  const valid = (v: unknown): v is string =>
    typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._+~-]{0,127}$/.test(v);
  if (
    Object.keys(other).length ||
    !valid(distributionId) ||
    !valid(distributionVersion) ||
    !valid(architecture) ||
    !valid(kernelRelease) ||
    typeof kernelVersion !== "string" ||
    !/^[\x20-\x7e]{1,256}$/.test(kernelVersion) ||
    !kernelVersion.trim()
  )
    throw new Error(
      "Cannot identify the running Linux kernel and distribution",
    );
  return {
    distributionId,
    distributionVersion,
    architecture,
    kernelRelease,
    kernelVersion,
  };
}

export function parseRunningOs(
  text: string,
  architecture: string,
  kernelRelease: string,
  kernelVersion: string,
): RunningOs {
  const fields = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^(ID|VERSION_ID)=(?:"([^"]*)"|'([^']*)'|([^"']*))$/.exec(
      line.trim(),
    );
    if (match) fields.set(match[1], match[2] ?? match[3] ?? match[4]);
  }
  const distributionId = fields.get("ID");
  const distributionVersion = fields.get("VERSION_ID");
  return readRunningOs({
    distributionId,
    distributionVersion,
    architecture,
    kernelRelease,
    kernelVersion,
  });
}

export async function collectRunningOs(): Promise<RunningOs> {
  if (platform() !== "linux")
    throw new Error("OS inventory requires a Linux host");
  const text = await readFile("/etc/os-release", "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return readFile("/usr/lib/os-release", "utf8");
    },
  );
  return parseRunningOs(text, machine(), release(), version());
}
