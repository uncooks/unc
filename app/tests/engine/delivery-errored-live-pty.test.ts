import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { agents, pendingAgentInputs, runtimes } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { sessionAuthority } from "@/server/runtime/session-authority";

// ——— Mocks ———

vi.mock("@/server/runtime/connection", async (orig) => ({
  ...(await orig<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/runtime/commands", async (orig) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await orig<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (_runtimeId, _command, _timeoutMs, _authority, commandId, beforeDispatch) => {
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? "test",
          accepted: true,
        };
      },
    ),
    sendInputCommand: vi.fn<typeof actual.sendInputCommand>(actual.sendInputCommand),
  };
});

vi.mock("@/server/engine/lifecycle", () => ({
  tryAutoRespawn: vi.fn(() => Promise.resolve()),
}));

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand, sendInputCommand } from "@/server/runtime/commands";
import { tryAutoRespawn } from "@/server/engine/lifecycle";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";

const LIVE_PTY_INCARNATION_ID = "00000000-0000-4000-8000-000000000141";

beforeAll(() => {
  process.env.VITEST = "true";
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
});

describe("deliverOrQueueToAgent — errored but live PTY", () => {
  it("errored + live pid + connected runtime → delivers to PTY, no queue, no respawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-1",
      });
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        coordinatorState: "errored",
      });
      const authority = sessionAuthority(runtimeId, "errored-live-connection", 1);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: authority.connectionId,
          activeConnectionSeq: authority.activeConnectionSeq,
        })
        .where(eq(runtimes.id, runtimeId));
      // Live process: errored row still holds a pid (the quota-block case).
      await db
        .update(agents)
        .set({
          pid: 4242,
          executionGeneration: 0,
          turnIncarnationId: LIVE_PTY_INCARNATION_ID,
        })
        .where(eq(agents.id, s.coordinator.id));

      const result = await deliverOrQueueToAgent(
        db,
        {
          kind: "review_notice",
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "please continue",
          interruptAfterInput: false,
        },
        authority,
      );

      expect(result).toEqual({ outcome: "sent" });
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(sendInputCommand).toHaveBeenCalledWith(
        String(s.coordinator.id),
        "please continue",
        null,
        {
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: LIVE_PTY_INCARNATION_ID,
        },
        expect.any(String),
        undefined,
      );
      expect(tryAutoRespawn).not.toHaveBeenCalled();
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.payload).toBe("please continue");
      expect(pending[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
      expect(typeof pending[0]?.deliveryAttemptId).toBe("string");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("errored + live pid but counted kind (worker_errored) → drops without queuing or sending", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-4",
      });
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: true,
        coordinatorState: "errored",
      });
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, s.coordinator.id));

      const result = await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "worker errored",
        interruptAfterInput: false,
        kind: "worker_errored",
      });

      // Counted notifications cannot revive a target held by the loop breaker.
      expect(result).toEqual({ outcome: "dropped", cause: "loop_breaker" });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(tryAutoRespawn).not.toHaveBeenCalled();
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("errored + null pid → falls through to queue + a durable spawn claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-2",
      });
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        coordinatorState: "errored",
      });
      await db.update(agents).set({ pid: null }).where(eq(agents.id, s.coordinator.id));

      const result = await deliverOrQueueToAgent(db, {
        kind: "review_notice",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "please continue",
        interruptAfterInput: false,
      });

      expect(result).toEqual({ outcome: "queued" });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(1);
      // The queued row's owner is the durable claim committed beside it, not a
      // fire-and-forget respawn whose failure nothing would have recorded.
      const { taskEffects } = await import("@/server/db/schema");
      const armed = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(armed.filter((row) => row.effectKind === "agent_spawn_request")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("errored + live pid but runtime disconnected → queues without respawning the live process", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-3",
      });
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        coordinatorState: "errored",
      });
      await db.update(agents).set({ pid: 4242 }).where(eq(agents.id, s.coordinator.id));
      vi.mocked(isRuntimeConnected).mockReturnValue(false);

      const result = await deliverOrQueueToAgent(db, {
        kind: "review_notice",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "please continue",
        interruptAfterInput: false,
      });

      expect(result).toEqual({ outcome: "queued" });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(tryAutoRespawn).not.toHaveBeenCalled();
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
