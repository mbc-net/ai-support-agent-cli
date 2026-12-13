import { Command } from "commander";
import { registerRemediationEvaluationCommand } from "../../src/cli/remediation-evaluation-command";

const mockClient = {
  listRemediationEvaluations: jest.fn(),
  readRemediationEvaluation: jest.fn(),
  submitRemediationEvaluation: jest.fn(),
  claimRemediationEvaluation: jest.fn(),
};
jest.mock("../../src/api-client", () => ({
  ApiClient: jest.fn(() => mockClient),
}));
jest.mock("../../src/config-manager", () => ({
  loadConfig: () => ({}),
  getProjectList: () => [{ projectCode: "project" }],
}));
jest.mock("../../src/cli/ecs-publish-command", () => ({
  resolveTargetProject: (projects: unknown[]) => projects[0],
}));

it("passes the issued revision and reports an obsolete result as unsuccessful", async () => {
  const previous = process.exitCode;
  const out = jest.spyOn(process.stdout, "write").mockReturnValue(true);
  const run = (...args: string[]) => {
    const program = new Command().exitOverride();
    registerRemediationEvaluationCommand(program);
    return program.parseAsync(["remediation-evaluation", ...args], {
      from: "user",
    });
  };
  const id = "a".repeat(64);
  const claimId = "e".repeat(36);
  try {
    process.exitCode = 0;
    mockClient.listRemediationEvaluations.mockResolvedValue({
      evaluations: [{ caseId: id, revision: 7 }],
    });
    mockClient.readRemediationEvaluation.mockResolvedValue({ revision: 7 });
    mockClient.submitRemediationEvaluation.mockResolvedValue({
      status: "history-only",
    });
    await run("list", "--after", id);
    await run("input", "--case-id", id);
    mockClient.claimRemediationEvaluation.mockResolvedValue({ claimId });
    await run("claim", "--case-id", id, "--revision", "7");
    await run(
      "submit",
      "--case-id",
      id,
      "--revision",
      "7",
      "--claim-id",
      claimId,
      "--decision",
      "needs-investigation",
    );
    expect(mockClient.listRemediationEvaluations).toHaveBeenCalledWith(
      "project",
      id,
    );
    expect(mockClient.readRemediationEvaluation).toHaveBeenCalledWith(
      "project",
      id,
    );
    expect(mockClient.submitRemediationEvaluation).toHaveBeenCalledWith(
      "project",
      id,
      {
        revision: 7,
        decision: "needs-investigation",
        executionId: id + ":" + claimId,
        claimId,
      },
    );
    expect(out).toHaveBeenLastCalledWith('{"status":"history-only"}\n');
    expect(process.exitCode).toBe(1);
  } finally {
    out.mockRestore();
    process.exitCode = previous;
  }
});
