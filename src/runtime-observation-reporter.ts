import { readRunningOs, type RunningOs } from "./cli/os-package-inventory";
import { open } from "node:fs/promises";

export interface RuntimeObservationReport {
  sequence: number;
  observedAtMs: number;
  bootGeneration: string;
  artifactDigest: string;
  sbomDigest?: string;
  runningOs?: RunningOs;
}

const MAX_REPORT_BYTES = 4096;

export async function readRuntimeObservation(
  path: string,
): Promise<RuntimeObservationReport> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES)
      throw new Error("Invalid observation file");
    const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > MAX_REPORT_BYTES)
      throw new Error("Observation file exceeds size limit");
    const value: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Invalid observation file");
    const {
      sequence,
      observedAtMs,
      bootGeneration,
      artifactDigest,
      sbomDigest,
      runningOs,
      ...other
    } = value as Record<string, unknown>;
    if (
      Object.keys(other).length ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      typeof observedAtMs !== "number" ||
      !Number.isSafeInteger(observedAtMs) ||
      observedAtMs < 0 ||
      typeof bootGeneration !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(bootGeneration) ||
      typeof artifactDigest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(artifactDigest) ||
      (sbomDigest !== undefined &&
        (typeof sbomDigest !== "string" ||
          !/^sha256:[a-f0-9]{64}$/.test(sbomDigest)))
    ) {
      throw new Error("Invalid runtime observation fields");
    }
    return {
      sequence,
      observedAtMs,
      bootGeneration,
      artifactDigest,
      ...(sbomDigest ? { sbomDigest } : {}),
      ...(runningOs === undefined
        ? {}
        : { runningOs: readRunningOs(runningOs) }),
    };
  } finally {
    await file.close();
  }
}

export class RuntimeObservationReporter {
  private lastReport?: string;

  constructor(
    private readonly read: () => Promise<RuntimeObservationReport>,
    private readonly send: (
      report: RuntimeObservationReport,
    ) => Promise<{ status: string }>,
  ) {}

  async tick() {
    const report = await this.read();
    const identity = JSON.stringify([
      report.sequence,
      report.observedAtMs,
      report.bootGeneration,
      report.artifactDigest,
      report.sbomDigest,
      report.runningOs,
    ]);
    if (identity === this.lastReport) return;
    const result = await this.send(report);
    if (
      result.status !== "accepted" &&
      result.status !== "duplicate" &&
      result.status !== "stale"
    ) {
      throw new Error("Runtime observation rejected");
    }
    this.lastReport = identity;
  }
}
