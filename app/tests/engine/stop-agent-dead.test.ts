import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * `stop_agent` against a worker that can never come back (`mcpStopAgent`).
 *
 * The dream-then-exit path cannot serve a dead row at all: it throws outright
 * when the runtime is disconnected, and otherwise only queues a dream that
 * `dispatchNextWorkerDream` skips for `errored`/`unknown` agents — leaving the
 * worker errored forever, holding an assignment todo nobody can complete. These
 * tests pin the retire branch and the untouched live path.
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, todos, runtimes, pendingAgentInputs } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession, createValidatorTopology } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedIdleDreamTask, dreamAgent } from "../helpers/idle-dream-wake";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...(await import("../helpers/runtime-connection-mocks")).currentRuntimeConnectionMock(actual),
    runtimeHasCapability: vi.fn(() => true),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { mcpStopAgent } from "@/server/engine/plan";

const connectedMock = vi.mocked(isRuntimeConnected);

beforeEach(() => {
  process.env.VITEST = "true";
  connectedMock.mockReturnValue(true);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

describe("stop_agent on a dead worker", () => {
  it("retires an errored worker and voids its assignment (runtime connected)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "errored" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "do the thing",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: s.coordinator.id,
      });

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);
      expect(res).toEqual({ ok: true, retired: true });

      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.state).toBe("unknown");
      expect(after?.stopReason).toBe("retired");
      // Not parked in the dream queue — a dead agent can never be promoted out of it.
      expect(after?.dreamingQueuedAt).toBeNull();

      const [t] = await db.select().from(todos).where(eq(todos.taskId, s.taskId));
      expect(t?.completed).toBe(true);
      expect(t?.resolution).toContain("cancelled:");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retires a never-launched worker whose runtime is gone instead of throwing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // `working` per the DB but no pid — a spawn that never produced a process,
      // on a runtime we cannot reach. `initiateAgentShutdown` used to throw
      // "target runtime not connected" here and leave the row wedged.
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      connectedMock.mockReturnValue(false);

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);
      expect(res).toEqual({ ok: true, retired: true });

      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.state).toBe("unknown");
      expect(after?.intentionalStopAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * `stop_agent` on a repository-invalidated worker: the row's generation was
   * bumped past the surviving process's, so the fenced StopAgent is rejected
   * and nothing is torn down. The retire is still correct and its todos are
   * still released — but the tool must say the stop did not happen, or the
   * coordinator reads a leaked process as a clean shutdown.
   */
  it("does not report an unqualified success when a fenced retire could not stop the process", async () => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "errored" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: null,
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
          intentionalStopAt: new Date("2026-08-01T00:00:00Z"),
          executionGeneration: 6,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        })
        .where(eq(agents.id, worker.id));
      // The runtime's answer to a stop fenced at a generation it has replaced.
      vi.mocked(sendRuntimeCommand).mockRejectedValue(
        new CommandAckRejectedError("cmd", "execution generation mismatch"),
      );

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);

      expect(res.retired).toBe(true);
      expect(res.stopped).toBe(false);
      expect(res.warning).toContain("may still be running");
      expect(
        error.mock.calls
          .flat()
          .map((a) => String(a))
          .join(" "),
      ).toContain("LIVE PROCESS RESIDUE");
    } finally {
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test",
        accepted: true,
      });
      warn.mockRestore();
      error.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The false-alarm guard for the case above. An UNFENCED row's generation IS
   * the live incarnation's, so a rejected stop means the runtime has no such
   * agent: nothing survived, nothing leaked. The tool must answer the plain
   * pre-existing shape — no `stopped`, no `warning`, no residue log — because a
   * warning that fires on every routine retire is one nobody reads when a real
   * process is left running.
   */
  it("answers the plain shape when an unfenced retire's stop is rejected", async () => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "errored" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: null,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
        })
        .where(eq(agents.id, worker.id));
      vi.mocked(sendRuntimeCommand).mockRejectedValue(
        new CommandAckRejectedError("cmd", "agent not found"),
      );

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);

      expect(res).toEqual({ ok: true, retired: true });
      // Not merely undefined — the keys must not be there at all, or a consumer
      // that enumerates the response sees a stop report on the common path.
      expect(Object.hasOwn(res, "stopped")).toBe(false);
      expect(Object.hasOwn(res, "warning")).toBe(false);
      expect(
        error.mock.calls
          .flat()
          .map((a) => String(a))
          .join(" "),
      ).not.toContain("LIVE PROCESS RESIDUE");

      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.state).toBe("unknown");
    } finally {
      vi.mocked(sendRuntimeCommand).mockResolvedValue({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test",
        accepted: true,
      });
      warn.mockRestore();
      error.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The third fenced outcome, and the reason the other two must not be one
   * flag: the runtime is simply DOWN, so no StopAgent was ever sent. Nothing
   * was refused, nothing is known to have leaked, and the reconnect teardown
   * retry is still ahead of it. The tool answers the plain pre-existing shape —
   * retire genuinely did what it claims — and the residue alarm stays silent,
   * or it fires on every fenced retire taken while a runtime is dormant, which
   * is the commonest fenced path there is. What we DO keep is a quieter
   * `console.warn` naming the mechanism, so a runtime that never reconnects
   * still leaves a trace.
   */
  it("answers the plain shape and warns pending cleanup when a fenced retire finds no runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "errored" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: null,
          errorType: "execution_repo_invalidated",
          stopReason: "execution_repo_invalidated",
          intentionalStopAt: new Date("2026-08-01T00:00:00Z"),
          executionGeneration: 6,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          worktreePath: "/dormant-runtime-worktree",
        })
        .where(eq(agents.id, worker.id));
      connectedMock.mockReturnValue(false);
      // The command mock is module-level and accumulates across tests.
      vi.mocked(sendRuntimeCommand).mockClear();

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);

      expect(res).toEqual({ ok: true, retired: true });
      // The contract was narrowed for exactly this case: no teardown was
      // attempted, so there is no teardown outcome to report.
      expect(Object.hasOwn(res, "stopped")).toBe(false);
      expect(Object.hasOwn(res, "warning")).toBe(false);
      // No stop went out at all — the residue alarm would be describing a
      // refusal that never happened.
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        error.mock.calls
          .flat()
          .map((a) => String(a))
          .join(" "),
      ).not.toContain("LIVE PROCESS RESIDUE");

      const warned = warn.mock.calls
        .flat()
        .map((a) => String(a))
        .join(" ");
      expect(warned).toContain("pending cleanup on reconnect");
      expect(warned).toContain(worker.wireName);
      expect(warned).toContain(runtimeId);
      expect(warned).toContain("/dormant-runtime-worktree");
      // States the mechanism, promises nothing.
      expect(warned).toContain("not guaranteed");
      expect(warned).not.toContain("will be cleaned up");

      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.state).toBe("errored");
      expect(after?.errorType).toBe("execution_repo_invalidated");
    } finally {
      warn.mockRestore();
      error.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT bury a live worker behind a transient runtime disconnect", async () => {
    // A working worker WITH a pid is mid-turn; the socket flap is ours, not its.
    // Burying it would cancel in-flight work and skip its memory review, so the
    // old error stands and the coordinator can retry.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "working" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, worker.id));
      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: s.taskId,
        seq: 1,
        content: "Continue assigned work",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: s.coordinator.id,
      });
      connectedMock.mockReturnValue(false);

      await expect(
        mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName),
      ).rejects.toThrow(/runtime not connected/);

      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.state).toBe("working");
      expect(after?.intentionalStopAt).toBeNull();
      expect(after?.shutdownRequestedAt).toBeNull();
      const [work] = await db.select().from(todos).where(eq(todos.id, todoId));
      expect(work?.completed).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still routes a live idle worker through the dream shutdown", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "idle" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold: expected worker");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: `test:${runtimeId}`,
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      await db
        .update(agents)
        .set({
          runtimeId,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
        })
        .where(eq(agents.id, worker.id));

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);
      expect(res).toEqual({ ok: true, retired: false });

      const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(after?.state).not.toBe("unknown");
      // Promoted straight to dreaming (nothing else was dreaming on the task).
      expect(after?.dreamingRequestedAt).not.toBeNull();
      expect(after?.shutdownRequestedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "preserves the shutdown dream through todo release and repeated stop, dormancy=%s",
    async (dormancy) => {
      // The graceful branch strands the same wedge the retire branch does: the
      // assignment can only be completed by the agent now exiting, and quiescence
      // withholds running→review while an open todo targets a live row.
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "working", workerState: "idle" });
        const worker = s.worker;
        if (!worker) throw new Error("scaffold: expected worker");
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: `test:${runtimeId}`,
            activeConnectionSeq: 1,
            connectionLeaseAt: new Date(),
          })
          .where(eq(runtimes.id, runtimeId));
        await db
          .update(agents)
          .set({
            runtimeId,
            pid: 42,
            executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
            turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
            turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
          })
          .where(eq(agents.id, worker.id));
        const todoId = ulid();
        await db.insert(todos).values({
          id: todoId,
          taskId: s.taskId,
          seq: 1,
          content: "do the thing",
          kind: "assignment",
          targetType: "agent",
          targetAgentId: worker.id,
          createdByAgentId: s.coordinator.id,
        });

        const unrelatedId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: unrelatedId,
          taskId: s.taskId,
          targetAgentId: worker.id,
          payload: "obsolete input",
          kind: "review_notice",
        });
        const dormantDreamId = ulid();
        const dormancyRequestedAt = new Date();
        if (dormancy) {
          await db
            .update(agents)
            .set({ dreamingRequestedAt: dormancyRequestedAt })
            .where(eq(agents.id, worker.id));
          await db.insert(pendingAgentInputs).values({
            id: dormantDreamId,
            taskId: s.taskId,
            targetAgentId: worker.id,
            payload: "existing dormancy dream",
            kind: "memory_review",
            dispatchGuard: {
              kind: "dream",
              executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
              spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
              dreamingRequestedAt: dormancyRequestedAt.toISOString(),
            },
          });
        }
        vi.mocked(sendRuntimeCommand).mockClear();
        const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);
        expect(res).toEqual({ ok: true, retired: false });

        const [t] = await db.select().from(todos).where(eq(todos.id, todoId));
        expect(t?.completed).toBe(true);
        expect(t?.resolution).toBe("cancelled: stop_agent from coordinator");
        const [dream] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, worker.id));
        expect(dream?.kind).toBe("memory_review");
        expect(dream?.id).not.toBe(unrelatedId);
        if (!dream) throw new Error("shutdown dream must survive stop_agent");
        if (dormancy) expect(dream.id).toBe(dormantDreamId);
        const [after] = await db.select().from(agents).where(eq(agents.id, worker.id));
        expect(after?.dreamingRequestedAt).not.toBeNull();
        expect(after?.shutdownRequestedAt).not.toBeNull();

        await mcpStopAgent(db, buildMcpSession(s, "coordinator"), worker.wireName);
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, worker.id)),
        ).toEqual([dream]);
        const [repeated] = await db.select().from(agents).where(eq(agents.id, worker.id));
        expect(repeated?.dreamingRequestedAt).toEqual(after?.dreamingRequestedAt);
        expect(repeated?.shutdownRequestedAt).toEqual(after?.shutdownRequestedAt);

        await dispatchPendingInputsForAgent(db, worker.id);
        const [claimed] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, dream.id));
        expect(claimed?.deliveryAttemptId).toEqual(expect.any(String));
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.some(
              (call) =>
                call[1].type === "SendInput" &&
                call[1].deliveryAttemptId === claimed?.deliveryAttemptId,
            ),
        ).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("repeated stop leaves a queued shutdown owner and its subsequent input unchanged", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedIdleDreamTask(db);
      if (!s.worker) throw new Error("missing worker");
      await db
        .update(agents)
        .set({ dreamingRequestedAt: new Date() })
        .where(eq(agents.id, s.coordinator.id));
      await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName);
      const queued = await dreamAgent(db, s.worker.id);
      expect(queued.dreamingQueuedAt).not.toBeNull();
      expect(queued.dreamingRequestedAt).toBeNull();
      const id = ulid();
      await db.insert(pendingAgentInputs).values({
        id,
        taskId: s.taskId,
        targetAgentId: s.worker.id,
        kind: "review_notice",
        payload: "notice arriving after admission",
      });
      await mcpStopAgent(db, buildMcpSession(s, "coordinator"), s.worker.wireName);
      expect((await dreamAgent(db, s.worker.id)).dreamingQueuedAt).toEqual(queued.dreamingQueuedAt);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("stop_agent on a validator", () => {
  it("leaves a parked validator untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working" });
      const { validators } = await createValidatorTopology(db, s, { count: 1, state: "unknown" });
      const validator = validators[0]?.agent;
      if (!validator) throw new Error("expected validator");

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), validator.wireName);
      expect(res).toEqual({ ok: true });

      const [after] = await db.select().from(agents).where(eq(agents.id, validator.id));
      expect(after?.state).toBe("unknown");
      expect(after?.stopReason).toBeNull();
      expect(after?.intentionalStopAt).toBeNull();
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ type: "StopAgent", agentId: String(validator.id) }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still retires an errored validator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "working" });
      const { validators } = await createValidatorTopology(db, s, { count: 1, state: "errored" });
      const validator = validators[0]?.agent;
      if (!validator) throw new Error("expected validator");

      const res = await mcpStopAgent(db, buildMcpSession(s, "coordinator"), validator.wireName);
      expect(res).toEqual({ ok: true, retired: true });

      const [after] = await db.select().from(agents).where(eq(agents.id, validator.id));
      expect(after?.stopReason).toBe("retired");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
