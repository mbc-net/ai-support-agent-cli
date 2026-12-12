import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  readRuntimeObservation,
  RuntimeObservationReporter,
} from "../src/runtime-observation-reporter";

const report = {
  sequence: 7,
  observedAtMs: 12345,
  bootGeneration: "boot-1",
  artifactDigest: "sha256:" + "a".repeat(64),
};

it("reads evidence without replacing its original timestamp", async () => {
  const directory = await mkdtemp(join(tmpdir(), "runtime-observation-"));
  try {
    const file = join(directory, "runtime.json");
    await writeFile(file, JSON.stringify(report));
    await expect(readRuntimeObservation(file)).resolves.toEqual(report);
    await writeFile(file, JSON.stringify({ ...report, environmentId: "prod" }));
    await expect(readRuntimeObservation(file)).rejects.toThrow(
      "Invalid runtime observation fields",
    );
    await writeFile(file, "x".repeat(5000));
    await expect(readRuntimeObservation(file)).rejects.toThrow(
      "Invalid observation file",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("retries unchanged evidence after failure and sends the next observation once", async () => {
  const read = jest.fn().mockResolvedValue(report);
  const send = jest
    .fn()
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValue({ status: "accepted" });
  const reporter = new RuntimeObservationReporter(read, send);
  await expect(reporter.tick()).rejects.toThrow("network");
  await reporter.tick();
  await reporter.tick();
  const next = { ...report, sequence: 8, observedAtMs: 12500 };
  read.mockResolvedValue(next);
  await reporter.tick();
  expect(send.mock.calls).toEqual([[report], [report], [next]]);
});
