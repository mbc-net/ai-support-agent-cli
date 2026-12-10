import {
  parseRuntimeObservation,
  reconstructionEvidencePassed,
} from "../src/cli/runtime-observation-command";

const evidence = {
  sequence: "0",
  observedAtMs: "1800000000000",
  bootGeneration: "boot-123",
  artifactDigest: "sha256:" + "a".repeat(64),
};

it("retains the observation identity so retries can resend the same report", () => {
  expect(parseRuntimeObservation(evidence)).toEqual({
    ...evidence,
    sequence: 0,
    observedAtMs: 1800000000000,
  });
});

it.each([
  { sequence: "-1" },
  { sequence: "9007199254740992" },
  { observedAtMs: "1e12" },
  { bootGeneration: "../untrusted" },
  { artifactDigest: "latest" },
])("rejects invalid evidence %o", (change) => {
  expect(() => parseRuntimeObservation({ ...evidence, ...change })).toThrow();
});

it("accepts reconstruction evidence only when the files and all execution checks passed", () => {
  type Response = Parameters<typeof reconstructionEvidencePassed>[0];
  const result: Response = {
    status: "recorded",
    matches: true,
    runId: "run-1",
    verificationStatus: "reported",
    operation: {
      checks: { startup: "passed", workers: "passed", business: "passed" },
    },
  };

  expect(reconstructionEvidencePassed(result)).toBe(true);
  expect(reconstructionEvidencePassed({ ...result, matches: false })).toBe(
    false,
  );
  expect(
    reconstructionEvidencePassed({
      ...result,
      verificationStatus: "unverified",
      operation: undefined,
    }),
  ).toBe(false);
  for (const check of ["startup", "workers", "business"] as const) {
    expect(
      reconstructionEvidencePassed({
        ...result,
        operation: {
          checks: { ...result.operation!.checks, [check]: "failed" },
        },
      }),
    ).toBe(false);
  }
});
