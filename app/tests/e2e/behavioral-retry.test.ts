/* oxlint-disable -- narrow tRPC fixture models only the retry harness calls */
import { afterEach, describe, expect, it, vi } from "vitest";
import { advanceAgentRetry } from "../../e2e/helpers/behavioral-retry";
import { readAgentAudit, readAgentPrompts } from "../../e2e/helpers/agent-script";

vi.mock("../../e2e/helpers/agent-script", () => ({
  readAgentAudit: vi.fn(),
  readAgentPrompts: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

function setup() {
  const marker = new Date("2030-01-01T00:02:00Z");
  let agent = {
    id: 7,
    wireName: "coordinator",
    executionGeneration: 5,
    pid: 101,
    retryNotBefore: marker,
  };
  const fence = { runtimeId: "runtime", requestId: "requested-pass" };
  const audit: any[] = [{ sequence: 1, pid: 101, path: "/process/start" }];
  vi.mocked(readAgentAudit).mockImplementation(() => Promise.resolve(structuredClone(audit)));
  vi.mocked(readAgentPrompts).mockResolvedValue([]);
  const client = {
    e2e: {
      agentRows: { query: vi.fn(() => Promise.resolve({ agents: [agent], pendingInputs: [] })) },
      advanceAgentRetry: { mutate: vi.fn(() => Promise.resolve({ passFence: fence })) },
      requestAgentRetryPass: { mutate: vi.fn(() => Promise.resolve(fence)) },
      agentRetryPassReceipt: { query: vi.fn(() => Promise.resolve({ completedAt: new Date() })) },
    },
  };
  const fixture = {
    seeded: { client, projectId: "project" },
    task: { id: "task" },
    fakeAgentDir: "fake",
    branch: () => "coordinator",
  } as any;
  return {
    fixture,
    client,
    marker,
    audit,
    replace: () => {
      agent = { ...agent, executionGeneration: 6, pid: 202 };
    },
  };
}

describe("behavioral retry helper", () => {
  it("settles a pass, CAS-ages the observed marker and requests another after stop and exit", async () => {
    const { fixture, client, marker, audit, replace } = setup();
    client.e2e.advanceAgentRetry.mutate.mockImplementation(() => {
      audit.push(
        { sequence: 2, pid: 101, path: "/instance/dispose" },
        { sequence: 3, pid: 101, path: "/process/exit" },
      );
      return Promise.resolve({ passFence: { runtimeId: "runtime", requestId: "requested-pass" } });
    });
    client.e2e.requestAgentRetryPass.mutate.mockImplementationOnce(() => {
      expect(client.e2e.advanceAgentRetry.mutate).not.toHaveBeenCalled();
      return Promise.resolve({ runtimeId: "runtime", requestId: "settle-pass" });
    });
    client.e2e.requestAgentRetryPass.mutate.mockImplementationOnce(() => {
      expect(audit.at(-1).path).toBe("/process/exit");
      audit.push({ sequence: 4, pid: 202, path: "/process/start" });
      replace();
      return Promise.resolve({ runtimeId: "runtime", requestId: "requested-pass" });
    });
    const after = await advanceAgentRetry(fixture, "coordinator", {
      seconds: 121,
      timeoutMs: 2000,
    });
    expect(client.e2e.advanceAgentRetry.mutate).toHaveBeenCalledWith({
      projectId: "project",
      taskId: "task",
      agentId: 7,
      seconds: 121,
      expectedExecutionGeneration: 5,
      expectedRetryNotBefore: marker,
    });
    expect(client.e2e.requestAgentRetryPass.mutate).toHaveBeenCalledTimes(2);
    expect(client.e2e.agentRetryPassReceipt.query).toHaveBeenCalledWith(
      expect.objectContaining({ passFence: { runtimeId: "runtime", requestId: "settle-pass" } }),
    );
    expect(after?.pid).toBe(202);
  });

  it("waits for a completed pass before asserting no stop, spawn or prompt", async () => {
    const { fixture, client } = setup();
    client.e2e.agentRetryPassReceipt.query
      .mockResolvedValueOnce({ completedAt: new Date() })
      .mockResolvedValueOnce(null as any);
    const after = await advanceAgentRetry(fixture, "coordinator", {
      seconds: 121,
      expectReplacement: false,
      timeoutMs: 2000,
    });
    // The settle pass's receipt, then the aged pass's two polls.
    expect(client.e2e.agentRetryPassReceipt.query).toHaveBeenCalledTimes(3);
    expect(client.e2e.requestAgentRetryPass.mutate).toHaveBeenCalledTimes(1);
    expect(client.e2e.requestAgentRetryPass.mutate.mock.invocationCallOrder[0]).toBeLessThan(
      client.e2e.advanceAgentRetry.mutate.mock.invocationCallOrder[0] ?? 0,
    );
    expect(after?.pid).toBe(101);
  });

  it("requests a pass without aging when the retry ladder is exhausted", async () => {
    const { fixture, client } = setup();
    await advanceAgentRetry(fixture, "coordinator", { expectReplacement: false, timeoutMs: 2000 });
    expect(client.e2e.advanceAgentRetry.mutate).not.toHaveBeenCalled();
    expect(client.e2e.requestAgentRetryPass.mutate).toHaveBeenCalledTimes(1);
  });

  it("fails the negative assertion when a completed pass replaced the process", async () => {
    const { fixture, client, replace } = setup();
    client.e2e.agentRetryPassReceipt.query.mockImplementation(() => {
      replace();
      return Promise.resolve({ completedAt: new Date() });
    });
    await expect(
      advanceAgentRetry(fixture, "coordinator", { expectReplacement: false, timeoutMs: 2000 }),
    ).rejects.toThrow();
  });
});
