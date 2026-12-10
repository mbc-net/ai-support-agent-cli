import { Command } from "commander";

import { registerRemediationCiCommand } from "../../src/cli/remediation-ci-command";

const mockClient = {
  checkRemediationDeployment: jest.fn(),
  listRemediationCiOperations: jest.fn(),
  startRemediationCiOperation: jest.fn(),
  completeRemediationCiOperation: jest.fn(),
};

jest.mock("../../src/api-client", () => ({
  ApiClient: jest.fn(() => mockClient),
}));
jest.mock("../../src/config-manager", () => ({
  loadConfig: () => ({}),
  getProjectList: () => [
    { projectCode: "project", apiUrl: "http://localhost", token: "fixture" },
  ],
}));
jest.mock("../../src/cli/ecs-publish-command", () => ({
  resolveTargetProject: (projects: unknown[]) => projects[0],
}));

const id = "a".repeat(64);
const artifact = "sha256:" + "b".repeat(64);
const sbom = "sha256:" + "c".repeat(64);

async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerRemediationCiCommand(program);
  await program.parseAsync(["remediation-ci", ...args], { from: "user" });
}

let previousExitCode: typeof process.exitCode;
beforeEach(() => {
  previousExitCode = process.exitCode;
  process.exitCode = 0;
  jest.clearAllMocks();
  jest.spyOn(process.stdout, "write").mockReturnValue(true);
  jest.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(() => {
  process.exitCode = previousExitCode;
  jest.restoreAllMocks();
});

it("lists assigned operations using the service cursor", async () => {
  const cursor = "0".repeat(16) + "#" + id;
  mockClient.listRemediationCiOperations.mockResolvedValue({
    operations: [{ operationId: id }],
  });
  await run("list", "--after", cursor);
  expect(mockClient.listRemediationCiOperations).toHaveBeenCalledWith(
    "project",
    cursor,
  );
  expect(process.stdout.write).toHaveBeenCalledWith(
    JSON.stringify({ operations: [{ operationId: id }] }) + "\n",
  );
});

it("exits unsuccessfully when a retried claim never granted a new start", async () => {
  mockClient.startRemediationCiOperation.mockResolvedValue({
    operationId: id,
    started: false,
    status: "started",
  });
  await run(
    "start",
    "--operation-id",
    id,
    "--run-id",
    "pipeline-12",
    "--job-definition-digest",
    id,
    "--artifact-digest",
    artifact,
    "--sbom-digest",
    sbom,
  );
  expect(mockClient.startRemediationCiOperation).toHaveBeenCalledWith(
    "project",
    id,
    {
      runId: "pipeline-12",
      jobDefinitionDigest: id,
      artifactDigest: artifact,
      sbomDigest: sbom,
    },
  );
  expect(process.exitCode).toBe(1);
});

it("reports a settled result without constructing deployment commands", async () => {
  mockClient.completeRemediationCiOperation.mockResolvedValue({
    operationId: id,
    recorded: true,
  });
  await run(
    "complete",
    "--operation-id",
    id,
    "--run-id",
    "pipeline-12",
    "--result",
    "failed",
  );
  expect(mockClient.completeRemediationCiOperation).toHaveBeenCalledWith(
    "project",
    id,
    {
      runId: "pipeline-12",
      result: "failed",
    },
  );
  expect(process.exitCode).toBe(0);
});

it("checks the queued recovery input and exits unsuccessfully on hold", async () => {
  mockClient.checkRemediationDeployment.mockResolvedValue({
    decision: "hold",
    reason: "policy-changed",
  });
  await run(
    "check",
    "--operation",
    "restore",
    "--operation-id",
    id,
    "--incident-id",
    "incident-123",
    "--run-id",
    "pipeline-12",
    "--artifact-digest",
    artifact,
    "--sbom-digest",
    sbom,
  );
  expect(mockClient.checkRemediationDeployment).toHaveBeenCalledWith(
    "project",
    {
      operation: "restore",
      operationId: id,
      incidentId: "incident-123",
      runId: "pipeline-12",
      artifactDigest: artifact,
      sbomDigest: sbom,
    },
  );
  expect(process.exitCode).toBe(1);
});
