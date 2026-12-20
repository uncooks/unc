import { attachFixtureRepository } from "../helpers/fixtures";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { makeGate } from "../helpers/db-gate";
import { flushBackgroundWork } from "@/server/engine/background";
import { RUNTIME_PROTOCOL_VERSION, serializeControlPlaneMessage } from "@/server/runtime/protocol";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { eq, sql } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createTestRuntime,
  seedWorkflowWithTwoAgents,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import { testSignalContext } from "../helpers/runtime-signal";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { usageProbeCommandId } from "@/server/runtime/derived-command-id";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy-registry";
import { sessionAuthority, type SessionAuthority } from "@/server/runtime/session-authority";
import { markReconciledRuntimeReady } from "@/server/runtime/signals/handshake";
import { ulid } from "ulid";
import {
  accounts,
  agents,
  projects,
  roles,
  runtimes,
  schedulerWakeups,
  tasks,
  users,
  workflows,
} from "@/server/db/schema";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import type { RuntimeSignal } from "@/server/runtime/protocol";

// Mock the runtime command dispatch
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof sendRuntimeCommand>) => {
        serializeControlPlaneMessage({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command",
          commandId: args[4] ?? ulid(),
          command: args[1],
        });
        const ack = await acceptRuntimeCommand(...args);
        return args[1].type === "ListWorktrees"
          ? { ...ack, result: { entries: [], unparsed: [], nextCursor: null } }
          : ack;
      },
    ),
    stopAgentCommand: vi.fn(),
    sendInputCommand: vi.fn(),
    interruptAgentCommand: vi.fn(),
    queryClaudeUsageCommand: vi.fn((cwd: string) => ({ type: "QueryClaudeUsage", cwd })),
  };
});

// Mock the connection check to always return true
vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual("@/server/runtime/connection");
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
  };
});

// Helper to setup manager worktree resolution
async function setupManagerWorktree(
  db: TestDb,
  taskId: string,
  coordinatorAgentId: number,
): Promise<void> {
  // Get projectId from task
  const taskRow = (
    await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId)).limit(1)
  )[0];
  if (!taskRow) throw new Error("task not found");
  const projectId = taskRow.projectId;

  // Get coordinatorRoleId from agent
  const coordAgentRow = (
    await db
      .select({ roleId: agents.roleId })
      .from(agents)
      .where(eq(agents.id, coordinatorAgentId))
      .limit(1)
  )[0];
  if (!coordAgentRow) throw new Error("coordinator agent not found");

  // Set project.managerRoleId to the coordinator's role
  await db
    .update(projects)
    .set({ managerRoleId: coordAgentRow.roleId })
    .where(eq(projects.id, projectId));

  // Verify it was set
  const verifyRow = (
    await db
      .select({ managerRoleId: projects.managerRoleId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
  )[0];
  if (!verifyRow?.managerRoleId || verifyRow.managerRoleId !== coordAgentRow.roleId) {
    throw new Error(
      `Failed to set managerRoleId: expected ${coordAgentRow.roleId}, got ${verifyRow?.managerRoleId ?? "undefined"}`,
    );
  }
}

describe("maybeProbeClaudeUsage scheduler", () => {
  beforeEach(() => {
    resetRuntimeConnectionsForTests();
    vi.clearAllMocks();
  });

  it("retries a failed joined probe read without losing the batch baseline", async () => {
    const { db, pglite } = await createTestDatabase();
    const gate = makeGate();
    const failure = new Error("probe-state statement timeout");
    const query = pglite.query.bind(pglite);
    let restoreQuery: (() => void) | undefined;
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await setupManagerWorktree(db, taskId, coordinatorAgentId);
      await flushBackgroundWork();
      const lastProbeAt = new Date(Date.now() - 16 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: lastProbeAt, eventsSinceLastUsageProbe: 48 })
        .where(eq(runtimes.id, runtimeId));
      let reads = 0;
      const spy = vi.spyOn(pglite, "query").mockImplementation((...args) => {
        if (
          args[0].includes('left join "runtimes"') &&
          args[0].startsWith('select "agents"."agent_config"')
        ) {
          reads++;
          if (reads === 1) {
            gate.arrive();
            return gate.released.then(() => {
              throw failure;
            });
          }
        }
        return query(...args);
      });
      restoreQuery = () => {
        spy.mockRestore();
      };
      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentMessage",
        agentId: String(workerAgentId),
        responseId: 1,
        text: "volume",
      };
      const probe = () => maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      // An independent successful read initializes the volume while the first fails.
      const first = Promise.allSettled([probe(), probe()]);
      await gate.reached;
      // Drain the independent read before releasing the failed call.
      await db.select({ id: agents.id }).from(agents).where(eq(agents.id, workerAgentId));
      gate.release();
      expect(await first).toMatchObject([
        { status: "rejected", reason: { cause: failure } },
        { status: "fulfilled" },
      ]);
      expect(reads).toBe(2);

      await probe();
      expect(reads).toBe(3);
      let [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      // 48 durable events plus exactly two successful calls reach the threshold.
      expect(row?.usageProbeSeq).toBe(1);
      expect(row?.eventsSinceLastUsageProbe).toBe(48);
      for (let index = 0; index < 8; index++) await probe();
      [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(row?.eventsSinceLastUsageProbe).toBe(58);
      expect(row?.usageProbeSeq).toBe(1);
      expect(row?.lastUsageProbeAt).toEqual(lastProbeAt);
      expect(reads).toBe(11);
      restoreQuery();
      restoreQuery = undefined;
      await driveUsageProbe(db, runtimeId);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    } finally {
      gate.release();
      restoreQuery?.();
      await destroyTestDatabase(pglite);
    }
  });

  it("first-ever-probe: fires on AgentStateChanged→working with null lastUsageProbeAt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree so triggerClaudeUsageProbe can resolve the cwd
      await setupManagerWorktree(db, taskId, coordinatorAgentId);
      // Join registered follow-up work before the probe.
      await flushBackgroundWork();

      // Verify lastUsageProbeAt is null initially
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      let runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.lastUsageProbeAt).toBeNull();

      // Import and call maybeProbeClaudeUsage
      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "working" },
      };

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // Wait for the fire-and-forget IIFE in triggerClaudeUsageProbe to dispatch
      const sendMock = vi.mocked(sendRuntimeCommand);
      await vi.waitFor(
        () => {
          expect(sendMock).toHaveBeenCalled();
        },
        { timeout: 2000, interval: 25 },
      );

      // Verify the dispatch call
      const call = sendMock.mock.calls[0];
      expect(call).toBeDefined();
      if (!call) throw new Error("mock call missing");
      const [calledRuntimeId, calledBody] = call;
      expect(calledRuntimeId).toBe(runtimeId);
      expect(calledBody).toMatchObject({ type: "QueryClaudeUsage" });

      // Verify lastUsageProbeAt is now set and counter is reset
      const rows2 = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows2[0]).toBeDefined();
      runtimeRow = rows2[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.lastUsageProbeAt).not.toBeNull();
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resumed-activity-fires: fires when cooldown elapsed on working transition", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree so triggerClaudeUsageProbe can resolve the cwd
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Set lastUsageProbeAt to 16 minutes ago
      const pastTime = new Date(Date.now() - 16 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 10 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "working" },
      };

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // Wait for dispatch
      const sendMock = vi.mocked(sendRuntimeCommand);
      await vi.waitFor(
        () => {
          expect(sendMock).toHaveBeenCalled();
        },
        { timeout: 2000, interval: 25 },
      );

      // Verify the dispatch call
      const call = sendMock.mock.calls[0];
      expect(call).toBeDefined();
      if (!call) throw new Error("mock call missing");
      const [calledRuntimeId, calledBody] = call;
      expect(calledRuntimeId).toBe(runtimeId);
      expect(calledBody).toMatchObject({ type: "QueryClaudeUsage" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resumed-activity-skips-in-cooldown: ignores working transition within cooldown window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree for consistency (harmless for skipping tests)
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Set lastUsageProbeAt to 5 minutes ago (within cooldown)
      const pastTime = new Date(Date.now() - 5 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 25 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "working" },
      };

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // The probe stage and its registered follow-up work have completed.
      const sendMock = vi.mocked(sendRuntimeCommand);
      await flushBackgroundWork();

      // Should NOT have been called
      expect(sendMock).not.toHaveBeenCalled();

      // Counter should not be bumped (cooldown bails before bumping)
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(25);
      if (!runtimeRow.lastUsageProbeAt) throw new Error("lastUsageProbeAt missing");
      expect(runtimeRow.lastUsageProbeAt.getTime()).toBe(pastTime.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("volume-fires-at-50: fires when counter reaches 50 on AgentMessage", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree so triggerClaudeUsageProbe can resolve the cwd
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Set lastUsageProbeAt to 16 minutes ago to clear cooldown
      const pastTime = new Date(Date.now() - 16 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 49 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentMessage",
        agentId: String(workerAgentId),
        responseId: 1,
        text: "test",
      };

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // Wait for dispatch
      const sendMock = vi.mocked(sendRuntimeCommand);
      await vi.waitFor(
        () => {
          expect(sendMock).toHaveBeenCalled();
        },
        { timeout: 2000, interval: 25 },
      );

      // Verify dispatch call
      const call = sendMock.mock.calls[0];
      expect(call).toBeDefined();
      if (!call) throw new Error("mock call missing");
      const [calledRuntimeId, calledBody] = call;
      expect(calledRuntimeId).toBe(runtimeId);
      expect(calledBody).toMatchObject({ type: "QueryClaudeUsage" });

      // Counter should be reset to 0 (fired at 50)
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(0);
      if (!runtimeRow.lastUsageProbeAt) throw new Error("lastUsageProbeAt missing");
      expect(runtimeRow.lastUsageProbeAt.getTime()).toBeGreaterThan(pastTime.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("volume-skips-at-49: batches ten pending events and fires only at threshold", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree for consistency (harmless for skipping tests)
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Set lastUsageProbeAt to 16 minutes ago to clear cooldown
      const pastTime = new Date(Date.now() - 16 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 48 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentMessage",
        agentId: String(workerAgentId),
        responseId: 1,
        text: "test",
      };

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // The probe stage and its registered follow-up work have completed.
      const sendMock = vi.mocked(sendRuntimeCommand);
      await flushBackgroundWork();

      // Should NOT have been called
      expect(sendMock).not.toHaveBeenCalled();

      // Counter should be incremented, lastUsageProbeAt unchanged
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      // One event remains in memory until the ten-event flush.
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(48);
      for (let index = 0; index < 9; index += 1) {
        await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      }
      const [flushed] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(flushed?.eventsSinceLastUsageProbe).toBe(58);
      expect(flushed?.usageProbeSeq).toBe(1);
      if (!runtimeRow.lastUsageProbeAt) throw new Error("lastUsageProbeAt missing");
      expect(runtimeRow.lastUsageProbeAt.getTime()).toBe(pastTime.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cooldown-blocks-everything: ignores all probe actions within cooldown, counter unchanged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree for consistency (harmless for skipping tests)
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Set lastUsageProbeAt to 1 minute ago (within cooldown)
      const pastTime = new Date(Date.now() - 1 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 49 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");

      // Dispatch multiple events of various types
      const signals: RuntimeSignal[] = [
        { type: "AgentMessage", agentId: String(workerAgentId), responseId: 1, text: "msg" },
        {
          type: "SubagentMessage",
          agentId: String(workerAgentId),
          subagentId: "sub1",
          agentType: "claude",
          description: "desc",
        },
        {
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "working" },
        },
      ];

      for (const signal of signals) {
        await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
        await driveUsageProbe(db, runtimeId);
      }

      // The probe stage and its registered follow-up work have completed.
      const sendMock = vi.mocked(sendRuntimeCommand);
      await flushBackgroundWork();

      // Should NOT have been called
      expect(sendMock).not.toHaveBeenCalled();

      // Counter should be unchanged (cooldown bails before bumping)
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(49);
      if (!runtimeRow.lastUsageProbeAt) throw new Error("lastUsageProbeAt missing");
      expect(runtimeRow.lastUsageProbeAt.getTime()).toBe(pastTime.getTime());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("non-claude-adapter: never fires probe for non-claude agents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree (won't fire anyway, but good for consistency)
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Change agent config to non-claude type BEFORE any probe attempts
      await db
        .update(agents)
        .set({ agentConfig: { type: "codex", model: "default" } })
        .where(eq(agents.id, workerAgentId));

      // Verify initial state - non-claude agents should not trigger any DB changes
      const initialRows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(initialRows[0]).toBeDefined();
      const initialRow = initialRows[0];
      if (!initialRow) throw new Error("initial row missing");
      expect(initialRow.lastUsageProbeAt).toBeNull();
      expect(initialRow.eventsSinceLastUsageProbe).toBe(0);

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");

      // Try various signals
      const signals: RuntimeSignal[] = [
        {
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "working" },
        },
        { type: "AgentMessage", agentId: String(workerAgentId), responseId: 1, text: "msg" },
        {
          type: "SubagentMessage",
          agentId: String(workerAgentId),
          subagentId: "sub1",
          agentType: "claude",
          description: "desc",
        },
      ];

      for (const signal of signals) {
        await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
        await driveUsageProbe(db, runtimeId);
      }

      // The probe stage and its registered follow-up work have completed.
      const sendMock = vi.mocked(sendRuntimeCommand);
      await flushBackgroundWork();

      // Should NOT have been called (non-claude agent)
      expect(sendMock).not.toHaveBeenCalled();

      // Verify DB state did not change for non-claude agent
      const finalRows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(finalRows[0]).toBeDefined();
      const finalRow = finalRows[0];
      if (!finalRow) throw new Error("final row missing");
      expect(finalRow.eventsSinceLastUsageProbe).toBe(0);
      expect(finalRow.lastUsageProbeAt).toBeNull(); // Should stay null for non-claude
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignored-signals-dont-bump: non-hooked signal types don't increment counter", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree for consistency (harmless for skipping tests)
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Clear cooldown and set counter to 48 (so adding 1 more doesn't reach threshold of 50)
      const pastTime = new Date(Date.now() - 16 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 48 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");

      // Test with "idle" transition (not a "working" transition that fires)
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "idle" },
      };

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // The probe stage and its registered follow-up work have completed.
      const sendMock = vi.mocked(sendRuntimeCommand);
      await flushBackgroundWork();

      // Should NOT have been called (idle transition doesn't match fire conditions)
      expect(sendMock).not.toHaveBeenCalled();

      // Counter should be incremented to 49 (non-working transitions increment but don't fire)
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(48);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("atomic-update race protection: concurrent calls only fire once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });

      // Setup manager worktree so triggerClaudeUsageProbe can resolve the cwd
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Clear cooldown and set counter to 49
      const pastTime = new Date(Date.now() - 16 * 60 * 1000);
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: pastTime, eventsSinceLastUsageProbe: 49 })
        .where(eq(runtimes.id, runtimeId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentMessage",
        agentId: String(workerAgentId),
        responseId: 1,
        text: "msg",
      };

      // Call maybeProbeClaudeUsage twice concurrently
      // The atomic conditional UPDATE should ensure only one succeeds
      await Promise.all([
        maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal),
        maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal),
      ]);

      await driveUsageProbe(db, runtimeId);

      // Wait for dispatch - should happen exactly once
      const sendMock = vi.mocked(sendRuntimeCommand);
      await vi.waitFor(
        () => {
          expect(sendMock).toHaveBeenCalledTimes(1);
        },
        { timeout: 2000, interval: 25 },
      );

      // Verify the single dispatch call
      const call = sendMock.mock.calls[0];
      expect(call).toBeDefined();
      if (!call) throw new Error("mock call missing");
      const [calledRuntimeId, calledBody] = call;
      expect(calledRuntimeId).toBe(runtimeId);
      expect(calledBody).toMatchObject({ type: "QueryClaudeUsage" });

      // Counter should be reset to 0 (only one succeeded the atomic update)
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(rows[0]).toBeDefined();
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prefers live worktrees, manager role within a tier, and newest agent id for ties", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await setupManagerWorktree(db, taskId, coordinatorAgentId);
      await db
        .update(agents)
        .set({ state: "unknown", worktreePath: "/stale-manager" })
        .where(eq(agents.id, coordinatorAgentId));
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      if (!worker) throw new Error("Worker missing");
      const [newest] = await db
        .insert(agents)
        .values({
          taskId,
          roleId: worker.roleId,
          runtimeId,
          state: "dreaming",
          agentConfig: worker.agentConfig,
          worktreePath: "/newest-worker",
          branchName: "new",
          wireName: "newest-worker",
          instanceIndex: 2,
        })
        .returning({ id: agents.id });
      if (!newest) throw new Error("Newest worker missing");

      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      let missingPaths: string[] = [];
      let checkSupported = false;
      const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
      const send = vi.mocked(sendRuntimeCommand);
      const originalSend = send.getMockImplementation();
      send.mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "ListWorktrees") {
          return {
            ...ack,
            result: {
              entries: [],
              unparsed: [],
              nextCursor: null,
              ...(checkSupported
                ? {
                    missingPaths:
                      args[1].checkPaths?.filter((path) => missingPaths.includes(path)) ?? [],
                    artifactFreePaths: [],
                  }
                : {}),
            },
          };
        }
        return ack;
      });
      const probe = async (cwd: string | null, checks: number) => {
        send.mockClear();
        await db.update(runtimes).set({ lastUsageProbeAt: null }).where(eq(runtimes.id, runtimeId));
        await triggerClaudeUsageProbe(db, worker, taskId);
        await driveUsageProbe(db, runtimeId);
        const commands = send.mock.calls.map(([, c]) => c);
        expect(commands.filter((c) => c.type === "ListWorktrees")).toHaveLength(checks);
        expect(commands.filter((c) => c.type === "QueryClaudeUsage")).toEqual(
          cwd === null ? [] : [{ type: "QueryClaudeUsage", cwd }],
        );
      };

      try {
        // Two live workers outrank the unknown manager; the newest id wins.
        await probe("/newest-worker", 0);
        await db
          .update(agents)
          .set({ state: "idle", worktreePath: "/live-manager" })
          .where(eq(agents.id, coordinatorAgentId));
        await probe("/live-manager", 0);
        // A legacy runtime retains the deterministic nonlive fallback.
        await db.update(agents).set({ state: "unknown" }).where(eq(agents.taskId, taskId));
        await probe("/live-manager", 1);
        checkSupported = true;
        missingPaths = ["/live-manager"];
        // Keep the missing manager path for cleanup, but never probe in it.
        await probe("/newest-worker", 1);
        const [retained] = await db
          .select({ path: agents.worktreePath })
          .from(agents)
          .where(eq(agents.id, coordinatorAgentId));
        expect(retained?.path).toBe("/live-manager");
        const [manager] = await db
          .select({ roleId: agents.roleId })
          .from(agents)
          .where(eq(agents.id, coordinatorAgentId));
        if (!manager) throw new Error("Manager missing");
        const extraPaths = Array.from(
          { length: 128 },
          (_, index) => `/missing-manager-${String(index)}`,
        );
        await db.insert(agents).values(
          extraPaths.map((path, index) => ({
            taskId,
            roleId: manager.roleId,
            runtimeId,
            state: "unknown" as const,
            agentConfig: worker.agentConfig,
            worktreePath: path,
            branchName: "old",
            wireName: `missing-manager-${String(index)}`,
            instanceIndex: index + 2,
          })),
        );
        missingPaths = ["/live-manager", ...extraPaths];
        // Missing manager refs occupy the entire first page; continuation
        // reaches the live-priority fallback tier instead of starving it.
        await probe("/newest-worker", 2);
        missingPaths = [...missingPaths, "/newest-worker", worker.worktreePath];
        await probe(null, 2);
        const [pending] = await db
          .select({ due: runtimes.usageProbeDueAt })
          .from(runtimes)
          .where(eq(runtimes.id, runtimeId));
        expect(pending?.due).not.toBeNull();
      } finally {
        if (originalSend) send.mockImplementation(originalSend);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("multi-runtime scoping: never dispatches a manager worktree path from a different runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId: runtimeA } = await createTestRuntime(db, {
        accountId: accountId,
        name: "rt-A",
      });
      const { runtimeId: runtimeB } = await createTestRuntime(db, {
        accountId: accountId,
        name: "rt-B",
      });
      // Probe target lives on runtime B (worker); manager-role coordinator lives on runtime A.
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeB,
        coordinatorRuntimeId: runtimeA,
      });
      // Mark the coordinator's role as the project's managerRole so the preferred
      // query has something to match — but only on runtime A.
      await setupManagerWorktree(db, taskId, coordinatorAgentId);
      // Distinguish worktree paths so the assertion is unambiguous.
      await db
        .update(agents)
        .set({ worktreePath: "/runtime-A-manager" })
        .where(eq(agents.id, coordinatorAgentId));
      await db
        .update(agents)
        .set({ worktreePath: "/runtime-B-worker" })
        .where(eq(agents.id, workerAgentId));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "working" },
      };

      // First-ever probe path on runtime B — must NOT pick the manager path from A.
      await maybeProbeClaudeUsage(db, runtimeB, workerAgentId, signal);
      await driveUsageProbe(db, runtimeB);
      const sendMock = vi.mocked(sendRuntimeCommand);
      await vi.waitFor(
        () => {
          expect(sendMock).toHaveBeenCalled();
        },
        { timeout: 2000, interval: 25 },
      );

      const call = sendMock.mock.calls[0];
      if (!call) throw new Error("mock call missing");
      const [calledRuntimeId, calledBody] = call;
      expect(calledRuntimeId).toBe(runtimeB);
      // Fallback for the same project on runtime B picks the worker worktree —
      // never the runtime-A manager path.
      expect(calledBody).toMatchObject({ type: "QueryClaudeUsage", cwd: "/runtime-B-worker" });
      expect(calledBody).not.toMatchObject({ cwd: "/runtime-A-manager" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("multi-project scoping: fallback never returns a worktree from a different project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });

      // Project A: probe target. No manager role configured; clear all
      // worktrees so the scoped + fallback queries both come up empty for A.
      const projectA = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await db
        .update(agents)
        .set({ worktreePath: "" })
        .where(eq(agents.id, projectA.coordinatorAgentId));
      await db
        .update(agents)
        .set({ worktreePath: "" })
        .where(eq(agents.id, projectA.workerAgentId));

      // Project B: a separate tenant on the same runtime, with a manager
      // worktree present. Built inline (not via the seed helper) so the
      // distinct project + slug are deterministic.
      const accountB = ulid();
      await db
        .insert(accounts)
        .values({ id: accountB, slug: `acct-B-${accountB}`, createdAt: new Date() });
      const userB = ulid();
      await db.insert(users).values({ id: userB, name: "uB", email: `uB-${userB}@t.local` });
      const projectBid = ulid();
      await db.insert(projects).values({
        id: projectBid,
        slug: `proj-B-${projectBid}`,
        accountId: accountB,
      });
      await attachFixtureRepository(
        db,
        { accountId: accountB, projectId: projectBid },
        { repoUrl: "https://github.com/o/r-b", defaultBranch: "main", forgeRepoId: "123" },
      );
      const roleBid = ulid();
      await db.insert(roles).values({
        id: roleBid,
        projectId: projectBid,
        name: "ManagerB",
        description: "m",
        systemPrompt: "m",
        agent: { type: "claude", model: "sonnet" },
      });
      const workflowBid = ulid();
      await db.insert(workflows).values({
        id: workflowBid,
        projectId: projectBid,
        name: "DefaultB",
        coordinatorRoleId: roleBid,
      });
      await db.update(projects).set({ managerRoleId: roleBid }).where(eq(projects.id, projectBid));
      const taskBid = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: taskBid,
          projectId: projectBid,
          number: 1,
          workflowId: workflowBid,
          slug: "task-b",
          title: "Task B",
          content: "Task B",
          createdBy: userB,
        }),
      );
      await seedTaskOwners(db);
      await db.insert(agents).values({
        taskId: taskBid,
        runtimeId,
        roleId: roleBid,
        state: "idle",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "/project-B-manager",
        branchName: "main",
        wireName: "managerB",
        instanceIndex: 1,
      });

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(projectA.workerAgentId),
        state: { newState: "working" },
      };

      await maybeProbeClaudeUsage(db, runtimeId, projectA.workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // Join the failed worktree resolution before asserting rollback.
      await flushBackgroundWork();
      const sendMock = vi.mocked(sendRuntimeCommand);
      // Project B's "/project-B-manager" must NOT leak across the tenant boundary.
      expect(sendMock).not.toHaveBeenCalled();
      // Confirm rollback landed: timer + counter back to pre-call values.
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      const runtimeRow = rows[0];
      if (!runtimeRow) throw new Error("runtime row missing");
      expect(runtimeRow.lastUsageProbeAt).toBeNull();
      expect(runtimeRow.eventsSinceLastUsageProbe).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("failed probe preserves newer intent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Start from a known prior state so we can spot a buggy unconditional
      // rollback (which would restore to this priorTime).
      const priorTime = new Date(Date.now() - 16 * 60 * 1000);
      const priorCounter = 7;
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: priorTime, eventsSinceLastUsageProbe: priorCounter })
        .where(eq(runtimes.id, runtimeId));

      // Caller A: simulate a send that hangs long enough for caller B to
      // claim + complete, then throws. This forces A into the rollback path
      // AFTER B has already replaced A's claim timestamp.
      const sendMock = vi.mocked(sendRuntimeCommand);
      let aSendResolved!: () => void;
      const aSendGate = new Promise<void>((resolve) => {
        aSendResolved = resolve;
      });
      sendMock.mockImplementationOnce(async () => {
        await aSendGate;
        throw new CommandNotDispatchedError("ws closed");
      });
      // Caller B: succeeds immediately. Pass a minimal valid CommandAckMessage.
      sendMock.mockResolvedValueOnce({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test-ack",
        accepted: true,
      });

      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      const agentRow = (
        await db.select().from(agents).where(eq(agents.id, workerAgentId)).limit(1)
      )[0];
      if (!agentRow) throw new Error("agent row missing");

      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const running = driveUsageProbe(db, agentRow.runtimeId);
      try {
        await vi.waitFor(() => {
          expect(sendMock).toHaveBeenCalledTimes(1);
        });
        await triggerClaudeUsageProbe(db, agentRow, taskId);
        const [newer] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        if (!newer) throw new Error("runtime row missing");
        expect(newer.usageProbeDueAt).not.toBeNull();
        aSendResolved();
        await running;
        const [failed] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        expect(failed?.lastUsageProbeAt?.getTime()).toBe(priorTime.getTime());
        expect(failed?.usageProbeSeq).toBe(newer.usageProbeSeq);
        expect(failed?.usageProbeDueAt).not.toBeNull();
        await driveUsageProbe(db, runtimeId, await usageProbeRetryClock(db, runtimeId));
        const [completed] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        expect(completed?.lastUsageProbeAt?.getTime()).toBeGreaterThan(priorTime.getTime());
        expect(completed?.eventsSinceLastUsageProbe).toBe(0);
        expect(completed?.usageProbeDueAt).toBeNull();
      } finally {
        aSendResolved();
        await running;
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("send-failure rollback: restores lastUsageProbeAt + counter when sendRuntimeCommand throws", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
        workerRuntimeId: runtimeId,
        coordinatorRuntimeId: runtimeId,
      });
      await setupManagerWorktree(db, taskId, coordinatorAgentId);

      // Pre-existing probe state — confirm rollback restores these exact values.
      const priorTime = new Date(Date.now() - 16 * 60 * 1000);
      const priorCounter = 37;
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: priorTime, eventsSinceLastUsageProbe: priorCounter })
        .where(eq(runtimes.id, runtimeId));

      // Simulate WS dropped between claim and send.
      const sendMock = vi.mocked(sendRuntimeCommand);
      sendMock.mockRejectedValueOnce(new CommandNotDispatchedError("ws closed"));

      const { maybeProbeClaudeUsage } = await import("@/server/runtime/signals");
      const signal: RuntimeSignal = {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "working" },
      };
      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, signal);
      await driveUsageProbe(db, runtimeId);

      // Wait for the fire-and-forget IIFE to attempt the send and rollback.
      await vi.waitFor(
        () => {
          expect(sendMock).toHaveBeenCalled();
        },
        { timeout: 2000, interval: 25 },
      );
      // Give rollback a tick to land.
      await vi.waitFor(
        async () => {
          const rows = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          const r = rows[0];
          if (!r) throw new Error("runtime row missing");
          expect(r.lastUsageProbeAt?.getTime()).toBe(priorTime.getTime());
          expect(r.eventsSinceLastUsageProbe).toBe(priorCounter);
        },
        { timeout: 2000, interval: 25 },
      );
      const failedCommandId = sendMock.mock.calls[0]?.[4];
      expect(failedCommandId).toEqual(expect.any(String));
      await driveUsageProbe(db, runtimeId, await usageProbeRetryClock(db, runtimeId));
      expect(sendMock).toHaveBeenCalledTimes(2);
      expect(sendMock.mock.calls[1]?.[4]).toBe(failedCommandId);
      const [retried] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(retried?.lastUsageProbeAt).not.toBeNull();
      expect(retried?.usageProbeDueAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("usage probe block on access_missing", () => {
  const spanExporter = new InMemorySpanExporter();
  beforeAll(() => {
    trace.setGlobalTracerProvider(
      new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }),
    );
  });
  beforeEach(() => {
    spanExporter.reset();
    resetRuntimeConnectionsForTests();
    vi.clearAllMocks();
  });

  async function blockFixture() {
    const { db, pglite } = await createTestDatabase();
    const { runtimeId } = await createTestRuntime(db, { accountId: crypto.randomUUID() });
    const { workerAgentId, coordinatorAgentId, taskId } = await seedWorkflowWithTwoAgents(db, {
      workerRuntimeId: runtimeId,
      coordinatorRuntimeId: runtimeId,
    });
    await setupManagerWorktree(db, taskId, coordinatorAgentId);
    await flushBackgroundWork();
    const [agentRow] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
    if (!agentRow) throw new Error("agent row missing");
    return { db, pglite, runtimeId, workerAgentId, taskId, agentRow };
  }

  const readRuntime = async (db: TestDb, runtimeId: string) => {
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    if (!row) throw new Error("runtime row missing");
    return row;
  };

  const probeFailure = (commandId: string, cause: "access_missing" | "timeout") =>
    ({
      type: "RuntimeOperationFailed",
      failureId: crypto.randomUUID(),
      operation: "usage_probe",
      scope: { kind: "command", commandId },
      cause,
      error: "Claude usage probe returned no parseable windows (SignedOut, 3600ms)",
    }) as const satisfies RuntimeSignal;

  async function deliver(signal: RuntimeSignal, runtimeId: string, authority?: SessionAuthority) {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    spanExporter.reset();
    await handleRuntimeSignal(
      signal,
      testSignalContext({
        runtimeId,
        signalId: crypto.randomUUID(),
        ...(authority ? { connectionId: authority.connectionId, sessionAuthority: authority } : {}),
      }),
    );
    const span = spanExporter
      .getFinishedSpans()
      .find((finished) => finished.name === "ws.runtime.signal.handle");
    if (!span) throw new Error("signal span missing");
    return span;
  }

  /** The error `sendRuntimeCommand` raises once the frame left without an admissible ACK. */
  const ackLost = (args: Parameters<typeof sendRuntimeCommand>) =>
    new CommandAckLostError({
      runtimeId: args[0],
      commandId: String(args[4]),
      commandType: args[1].type,
      dispatchedAt: new Date(),
      message: "Runtime command sent before its dispatch transaction failed",
    });

  const sentCommandIds = () =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter((call) => call[1].type === "QueryClaudeUsage")
      .map((call) => call[4]);

  it("blocks on the sent probe's access_missing as a rejection, cancelling an intent queued meanwhile", async () => {
    const { db, pglite, runtimeId, taskId, agentRow } = await blockFixture();
    try {
      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const sent = (await readRuntime(db, runtimeId)).usageProbeSeq;
      await driveUsageProbe(db, runtimeId);
      expect(sentCommandIds()).toEqual([usageProbeCommandId(runtimeId, sent)]);
      expect((await readRuntime(db, runtimeId)).usageProbeSentSeq).toBe(sent);

      // A Claude finishing a dream queues the next intent while the probe runs.
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const queued = await readRuntime(db, runtimeId);
      expect(queued.usageProbeSeq).toBe(sent + 1);
      expect(queued.usageProbeDueAt).not.toBeNull();

      const timedOut = await deliver(
        probeFailure(usageProbeCommandId(runtimeId, sent), "timeout"),
        runtimeId,
      );
      expect(timedOut.status.code).toBe(SpanStatusCode.ERROR);
      expect((await readRuntime(db, runtimeId)).usageProbeBlockedAt).toBeNull();

      const unsent = await deliver(
        probeFailure(usageProbeCommandId(runtimeId, sent + 1), "access_missing"),
        runtimeId,
      );
      expect(unsent.status.code).toBe(SpanStatusCode.UNSET);
      expect(unsent.events.map((event) => event.name)).toContain("rejection");
      expect((await readRuntime(db, runtimeId)).usageProbeBlockedAt).toBeNull();

      const rejected = await deliver(
        probeFailure(usageProbeCommandId(runtimeId, sent), "access_missing"),
        runtimeId,
      );
      expect(rejected.status.code).toBe(SpanStatusCode.UNSET);
      expect(rejected.attributes["rejection.reason"]).toBe("usage_probe_access_missing");
      const blocked = await readRuntime(db, runtimeId);
      expect(blocked.usageProbeBlockedAt).toBeInstanceOf(Date);
      expect(blocked.usageProbeDueAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a follow-up queued during the send behind the cooldown so the sent probe stays witnessed", async () => {
    const { db, pglite, runtimeId, taskId, agentRow } = await blockFixture();
    try {
      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const sent = (await readRuntime(db, runtimeId)).usageProbeSeq;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, () => undefined);
        // A dream completion queues the next probe before the ACK is handled.
        await triggerClaudeUsageProbe(db, agentRow, taskId);
        return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "x", accepted: true };
      });
      const now = new Date();
      await driveUsageProbe(db, runtimeId, now);
      const acked = await readRuntime(db, runtimeId);
      expect(acked.lastUsageProbeAt).toEqual(now);
      expect(acked.usageProbeSeq).toBe(sent + 1);
      expect(acked.usageProbeDueAt).not.toBeNull();
      expect(acked.usageProbeSentSeq).toBe(sent);

      await driveUsageProbe(db, runtimeId, new Date(now.getTime() + 60_000));
      expect(sentCommandIds()).toEqual([usageProbeCommandId(runtimeId, sent)]);
      expect((await readRuntime(db, runtimeId)).usageProbeSentSeq).toBe(sent);

      await deliver(
        probeFailure(usageProbeCommandId(runtimeId, sent), "access_missing"),
        runtimeId,
      );
      const blocked = await readRuntime(db, runtimeId);
      expect(blocked.usageProbeBlockedAt).toBeInstanceOf(Date);
      expect(blocked.usageProbeDueAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns the cooldown of a probe known not to have left under the admission clock", async () => {
    const { db, pglite, runtimeId, taskId, agentRow } = await blockFixture();
    try {
      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const dbNow = async () => {
        const [row] = await db
          .select({ now: sql`now()`.mapWith(runtimes.connectedAt) })
          .from(runtimes)
          .limit(1);
        if (!(row?.now instanceof Date)) throw new Error("database clock missing");
        return row.now;
      };
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async () => {
        const witnessedAt = (await readRuntime(db, runtimeId)).lastUsageProbeAt;
        if (!witnessedAt) throw new Error("witness cooldown missing");
        // The refund transaction's admission clock reads past the witness.
        await vi.waitFor(async () => {
          expect((await dbNow()).getTime()).toBeGreaterThan(witnessedAt.getTime());
        });
        throw new CommandNotDispatchedError("socket closed before the send");
      });
      await driveUsageProbe(db, runtimeId, new Date(), undefined, "admission");
      expect(sentCommandIds()).toHaveLength(1);
      const refunded = await readRuntime(db, runtimeId);
      expect(refunded.lastUsageProbeAt).toBeNull();
      expect(refunded.usageProbeDueAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates no intent, wakeup or dispatch while blocked", async () => {
    const { db, pglite, runtimeId, workerAgentId, taskId, agentRow } = await blockFixture();
    try {
      const { maybeProbeClaudeUsage, triggerClaudeUsageProbe } =
        await import("@/server/runtime/signals");
      await db
        .update(runtimes)
        .set({
          usageProbeBlockedAt: new Date(),
          usageProbeDueAt: null,
          lastUsageProbeAt: null,
          eventsSinceLastUsageProbe: 49,
        })
        .where(eq(runtimes.id, runtimeId));
      await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId));

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, {
        type: "AgentStateChanged",
        agentId: String(workerAgentId),
        state: { newState: "working" },
      });
      for (let i = 0; i < 10; i++)
        await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, {
          type: "AgentStateChanged",
          agentId: String(workerAgentId),
          state: { newState: "idle" },
        });
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const blocked = await readRuntime(db, runtimeId);
      expect(blocked.usageProbeDueAt).toBeNull();
      expect(blocked.eventsSinceLastUsageProbe).toBe(49);
      expect(
        await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId)),
      ).toEqual([]);

      // An intent written before the block landed is never dispatched.
      await db
        .update(runtimes)
        .set({ usageProbeDueAt: new Date(Date.now() - 1000) })
        .where(eq(runtimes.id, runtimeId));
      await driveUsageProbe(db, runtimeId);
      expect(sentCommandIds()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the send at the fence and the relay policy once blocked", async () => {
    const { db, pglite, runtimeId, taskId, agentRow } = await blockFixture();
    try {
      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const frames: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        // The block lands between the stage's read and the socket send.
        await db
          .update(runtimes)
          .set({ usageProbeBlockedAt: new Date() })
          .where(eq(runtimes.id, runtimeId));
        await runSendBoundary(args, () => {
          frames.push("local");
        });
        const fence = args[6];
        if (!fence?.policy || !args[3]) throw new Error("usage probe fence policy missing");
        await executeDispatchPolicy({ db, authority: args[3] }, fence.policy, () => {
          frames.push("relay");
        });
        throw new Error("not dispatched");
      });
      await driveUsageProbe(db, runtimeId);
      expect(sentCommandIds()).toHaveLength(1);
      expect(frames).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lifts the block only for a reply from the current Claude incarnation", async () => {
    const { db, pglite, runtimeId, workerAgentId, taskId, agentRow } = await blockFixture();
    try {
      const { maybeProbeClaudeUsage, triggerClaudeUsageProbe } =
        await import("@/server/runtime/signals");
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ executionGeneration: 3, turnIncarnationId: incarnation })
        .where(eq(agents.id, workerAgentId));
      await db
        .update(runtimes)
        .set({ usageProbeBlockedAt: new Date(), lastUsageProbeAt: new Date() })
        .where(eq(runtimes.id, runtimeId));
      const reply = (executionGeneration: number, spawnIncarnationId: string) =>
        ({
          type: "AgentMessage",
          agentId: String(workerAgentId),
          executionGeneration,
          spawnIncarnationId,
          responseId: 1,
          text: "done",
        }) as const satisfies RuntimeSignal;

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, reply(2, incarnation));
      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, reply(3, crypto.randomUUID()));
      expect((await readRuntime(db, runtimeId)).usageProbeBlockedAt).toBeInstanceOf(Date);

      await maybeProbeClaudeUsage(db, runtimeId, workerAgentId, reply(3, incarnation));
      expect((await readRuntime(db, runtimeId)).usageProbeBlockedAt).toBeNull();

      await db.update(runtimes).set({ lastUsageProbeAt: null }).where(eq(runtimes.id, runtimeId));
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      await driveUsageProbe(db, runtimeId);
      expect(sentCommandIds()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a follow-up behind the cooldown when the frame left and the fence transaction rolled back", async () => {
    const { db, pglite, runtimeId, taskId, agentRow } = await blockFixture();
    try {
      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const sent = (await readRuntime(db, runtimeId)).usageProbeSeq;
      const frames: (string | undefined)[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        try {
          await runSendBoundary(args, () => {
            frames.push(args[4]);
            throw new Error("fence commit failed after the frame was written");
          });
        } catch {
          throw ackLost(args);
        }
        return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "x", accepted: true };
      });
      const now = new Date();
      await driveUsageProbe(db, runtimeId, now);
      expect(frames).toEqual([usageProbeCommandId(runtimeId, sent)]);
      const afterRollback = await readRuntime(db, runtimeId);
      expect(afterRollback.usageProbeSentSeq).toBe(sent);
      expect(afterRollback.usageProbeDueAt).not.toBeNull();
      expect(afterRollback.lastUsageProbeAt).toEqual(now);

      // A dream completion queues the next probe; its retry pass sends nothing.
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      await driveUsageProbe(db, runtimeId, await usageProbeRetryClock(db, runtimeId));
      expect(sentCommandIds()).toEqual([usageProbeCommandId(runtimeId, sent)]);
      expect((await readRuntime(db, runtimeId)).usageProbeSentSeq).toBe(sent);

      await deliver(
        probeFailure(usageProbeCommandId(runtimeId, sent), "access_missing"),
        runtimeId,
      );
      const blocked = await readRuntime(db, runtimeId);
      expect(blocked.usageProbeBlockedAt).toBeInstanceOf(Date);
      expect(blocked.usageProbeDueAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-keys an ACK-lost probe on reconnect so its late result cannot block", async () => {
    const { db, pglite, runtimeId, taskId, agentRow } = await blockFixture();
    try {
      const { triggerClaudeUsageProbe } = await import("@/server/runtime/signals");
      await triggerClaudeUsageProbe(db, agentRow, taskId);
      const sent = (await readRuntime(db, runtimeId)).usageProbeSeq;
      const frames: (string | undefined)[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, () => {
          frames.push(args[4]);
        });
        throw ackLost(args);
      });
      await driveUsageProbe(db, runtimeId);
      expect(frames).toEqual([usageProbeCommandId(runtimeId, sent)]);
      const lost = await readRuntime(db, runtimeId);
      expect(lost.usageProbeDueAt).not.toBeNull();
      expect(lost.usageProbeSentSeq).toBe(sent);

      const replacement = { connectionId: "replacement", activeConnectionSeq: 1 };
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: replacement.connectionId,
          activeConnectionSeq: replacement.activeConnectionSeq,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      const authority = sessionAuthority(
        runtimeId,
        replacement.connectionId,
        replacement.activeConnectionSeq,
      );
      await setRuntimeStateStream(db, runtimeId, { epoch: "epoch", sequence: 3 });
      await markReconciledRuntimeReady(
        db,
        authority,
        { connectionId: replacement.connectionId, streamEpoch: "epoch", stateSequenceHighWater: 3 },
        testSignalContext({ isSocketValid: () => true }),
      );
      const ready = await readRuntime(db, runtimeId);
      expect(ready.usageProbeSentSeq).toBeNull();
      expect(ready.usageProbeSeq).toBe(sent + 1);

      await deliver(
        probeFailure(usageProbeCommandId(runtimeId, sent), "access_missing"),
        runtimeId,
        authority,
      );
      expect((await readRuntime(db, runtimeId)).usageProbeBlockedAt).toBeNull();

      // The lost send's cooldown has run out.
      await db
        .update(runtimes)
        .set({ lastUsageProbeAt: new Date(Date.now() - 16 * 60_000) })
        .where(eq(runtimes.id, runtimeId));
      const [wakeup] = await db
        .select()
        .from(schedulerWakeups)
        .where(eq(schedulerWakeups.runtimeId, runtimeId));
      const retryAt = new Date(Math.max(Date.now(), wakeup?.retryNotBefore?.getTime() ?? 0));
      await driveUsageProbe(db, runtimeId, retryAt, replacement);
      const fresh = usageProbeCommandId(runtimeId, sent + 1);
      expect(fresh).not.toBe(usageProbeCommandId(runtimeId, sent));
      expect(sentCommandIds()).toEqual([usageProbeCommandId(runtimeId, sent), fresh]);
      expect((await readRuntime(db, runtimeId)).usageProbeSentSeq).toBe(sent + 1);

      await deliver(probeFailure(fresh, "access_missing"), runtimeId, authority);
      expect((await readRuntime(db, runtimeId)).usageProbeBlockedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function usageProbeRetryClock(db: TestDb, runtimeId: string): Promise<Date> {
  const [wakeup] = await db
    .select()
    .from(schedulerWakeups)
    .where(eq(schedulerWakeups.runtimeId, runtimeId));
  if (!wakeup?.retryNotBefore) throw new Error("probe retry gate missing");
  expect(wakeup.attempts).toBe(1);
  return new Date(Math.max(Date.now(), wakeup.retryNotBefore.getTime()));
}

/**
 * Run one usage-probe stage pass. Without `session` it installs a seq-0
 * session for the runtime; with one it runs as that already-current session.
 */
async function driveUsageProbe(
  db: TestDb,
  runtimeId: string | null,
  now = new Date(),
  session?: { connectionId: string; activeConnectionSeq: number },
  clock: "pinned" | "admission" = "pinned",
): Promise<void> {
  if (!runtimeId) return;
  const connectionId = session?.connectionId ?? "probe-" + runtimeId;
  const activeConnectionSeq = session?.activeConnectionSeq ?? 0;
  if (!session)
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq,
        connectionLeaseAt: now,
      })
      .where(eq(runtimes.id, runtimeId));
  const { requestDispatch, claimDueWakeups, completeWakeup } =
    await import("@/server/scheduler/wakeups");
  const { runUsageProbeStage } = await import("@/server/scheduler/usage-probe");
  await db.transaction((tx) => requestDispatch(tx, runtimeId, { now }));
  const [wakeup] = await claimDueWakeups(db, {
    now,
    limit: 1,
    localSessions: [{ runtimeId, connectionId, activeConnectionSeq }],
  });
  if (!wakeup) throw new Error("probe wakeup missing");
  try {
    const result = await runUsageProbeStage({
      db,
      runtimeId,
      now,
      ...(clock === "pinned" ? { leaseNow: () => now } : {}),
      leaseToken: wakeup.leaseToken,
      passStartedAt: wakeup.claimedAt,
      authority: sessionAuthority(runtimeId, connectionId, activeConnectionSeq),
    });
    await completeWakeup(db, runtimeId, wakeup.leaseToken, {
      now,
      nextDueAt: result.nextDueAt,
      failed: false,
    });
  } catch {
    await completeWakeup(db, runtimeId, wakeup.leaseToken, { now, nextDueAt: null, failed: true });
  }
}
