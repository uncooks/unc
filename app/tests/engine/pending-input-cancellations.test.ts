import { updateTaskPolicy } from "../helpers/fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  pendingInputCancellations,
  runtimes,
  roles,
  taskEffects,
  taskStates,
} from "@/server/db/schema";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import {
  sweepPendingInputCancellations,
  claimPendingInputCancellations,
  settlePendingInputCancellation,
  PENDING_INPUT_CANCELLATION_LEASE_MS,
} from "@/server/engine/pending-input-cancellations";
import { deleteLockedRuntimes, lockRuntimeDeletion } from "@/server/runtime/delete-runtimes";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandNotDispatchedError } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { wireCommandIdSchema } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedIdleDreamTask, dreamAgent } from "../helpers/idle-dream-wake";
import { testSignalContext, testSignalId } from "../helpers/runtime-signal";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { scaffoldTask } from "../helpers/fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
  );
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

beforeEach(() => {
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

async function cancellationFixture(db: TestDb) {
  const s = await seedIdleDreamTask(db);
  const agent = await dreamAgent(db, s.coordinator.id);
  if (!agent.turnIncarnationId) throw new Error("missing incarnation");
  const deliveryAttemptId = crypto.randomUUID();
  const inputId = ulid();
  await db.insert(pendingAgentInputs).values({
    id: inputId,
    taskId: s.taskId,
    targetAgentId: agent.id,
    kind: "question_answered",
    payload: "private answer text",
    dispatchClaimedAt: new Date(),
    deliveryAttemptId,
    sentSpawnIncarnationId: agent.turnIncarnationId,
  });
  await terminallyRemovePendingInput(db, {
    identity: { id: inputId, deliveryAttemptId, sentSpawnIncarnationId: agent.turnIncarnationId },
    reason: "consumed",
  });
  const [row] = await db.select().from(pendingInputCancellations);
  if (!row) throw new Error("missing cancellation receipt");
  return { ...s, agent, row, deliveryAttemptId, incarnation: agent.turnIncarnationId };
}

async function repair(db: TestDb, runtimeId: string, now = new Date()) {
  return sweepPendingInputCancellations(db, {
    runtimeId,
    now,
    authority: sessionAuthority(runtimeId, `test:${runtimeId}`, 1),
  });
}

function cancelCommands() {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter((call) => call[1].type === "CancelQueuedInput");
}

describe("durable held-input cancellations", () => {
  it("an InputDeliveryDropped runtime receipt clears the claim without cancelling it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedIdleDreamTask(db);
      const agent = await dreamAgent(db, s.coordinator.id);
      if (!agent.turnIncarnationId) throw new Error("missing incarnation");
      const deliveryAttemptId = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: agent.id,
        kind: "question_answered",
        payload: "dropped by runtime",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: agent.turnIncarnationId,
      });
      await handleRuntimeSignal(
        {
          type: "InputDeliveryDropped",
          agentId: String(agent.id),
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          deliveryAttemptIds: [deliveryAttemptId],
        },
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: `test:${s.runtimeId}`,
          sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
          signalId: testSignalId(201),
        }),
      );
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["task_closed", "execution_invalidated", "agent_deleted"] as const)(
    "sends the original cancel when %s",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await cancellationFixture(db);
        if (state === "task_closed") {
          await db
            .update(taskStates)
            .set({
              phase: "closed",
              outcome: "abandoned",
              closureCause: "user",
              finishedAt: new Date(),
            })
            .where(eq(taskStates.taskId, s.taskId));
        } else if (state === "execution_invalidated") {
          await db
            .update(agents)
            .set({
              executionGeneration: s.agent.executionGeneration + 1,
              state: "unknown",
              pid: null,
              stopReason: "execution_repo_invalidated",
            })
            .where(eq(agents.id, s.agent.id));
          await db.insert(taskEffects).values({
            id: ulid(),
            taskId: s.taskId,
            effectKind: "runtime_stop",
            target: String(s.agent.id),
            originCycle: 0,
            runtimeId: s.runtimeId,
            agentId: String(s.agent.id),
            executionGeneration: s.agent.executionGeneration + 1,
            spawnIncarnationId: s.incarnation,
          });
        } else {
          await db
            .update(agents)
            .set({ lastLifecycleEventId: null })
            .where(eq(agents.id, s.agent.id));
          await db.delete(events).where(eq(events.agentId, s.agent.id));
          await db.delete(agents).where(eq(agents.id, s.agent.id));
        }
        await repair(db, s.runtimeId);
        expect(cancelCommands()).toHaveLength(1);
        expect(cancelCommands()[0]?.[0]).toBe(s.runtimeId);
        expect(cancelCommands()[0]?.[1]).toEqual({
          type: "CancelQueuedInput",
          agentId: String(s.agent.id),
          deliveryAttemptId: s.deliveryAttemptId,
          spawnIncarnationId: s.incarnation,
        });
        expect(await db.select().from(pendingInputCancellations)).toEqual([]);
        if (state === "execution_invalidated")
          expect(await db.select().from(taskEffects)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["rejected", "disconnect"] as const)(
    "backs off after %s and retries only when due",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await cancellationFixture(db);
        const now = new Date();
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
          failure === "rejected"
            ? new CommandAckRejectedError("cancel", "runtime temporarily busy")
            : new CommandNotDispatchedError("runtime disconnected"),
        );
        const result = await repair(db, s.runtimeId, now);
        const [retry] = await db.select().from(pendingInputCancellations);
        expect(retry?.attemptCount).toBe(1);
        expect(retry?.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime());
        expect(result.nextDueAt).toEqual(retry?.nextAttemptAt);
        expect(retry?.lastError).not.toContain("private answer text");
        if (!retry) throw new Error("retry row missing");
        await repair(db, s.runtimeId, now);
        expect(cancelCommands()).toHaveLength(1);
        await repair(db, s.runtimeId, retry.nextAttemptAt);
        expect(cancelCommands()).toHaveLength(2);
        expect(await db.select().from(pendingInputCancellations)).toEqual([]);
        // Both attempts carry one valid wire id, so the runtime's
        // completed-command cache sees a retry of the same command.
        const [first, second] = cancelCommands().map((call) => call[4]);
        expect(wireCommandIdSchema.safeParse(first).success).toBe(true);
        expect(first).toBe(derivedWireCommandId(`input-cancel:${s.deliveryAttemptId}`));
        expect(second).toBe(first);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("sends a disconnected runtime cancellation on reconnect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await cancellationFixture(db);
      const old = new Date(Date.now() - 72 * 60 * 60_000);
      await db
        .update(pendingInputCancellations)
        .set({ createdAt: old, nextAttemptAt: old })
        .where(eq(pendingInputCancellations.id, s.row.id));
      await db
        .update(runtimes)
        .set({ status: "disconnected", activeConnectionId: null, connectionLeaseAt: null })
        .where(eq(runtimes.id, s.runtimeId));
      expect(await db.select().from(pendingInputCancellations)).toHaveLength(1);
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: `test:${s.runtimeId}`,
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, s.runtimeId));
      await repair(db, s.runtimeId);
      expect(cancelCommands()).toHaveLength(1);
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drains a production-shaped backlog of failed receipts over consecutive sweeps", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await cancellationFixture(db);
      // 95 receipts on one runtime, each overdue, with a high attempt count
      // and the wire-id ZodError as last_error.
      const failed = {
        attemptCount: 1571,
        nextAttemptAt: new Date(Date.now() - 60_000),
        lastError: "expected a ULID, optionally followed by `:`-delimited qualifiers",
      };
      await db
        .update(pendingInputCancellations)
        .set(failed)
        .where(eq(pendingInputCancellations.id, s.row.id));
      await db.insert(pendingInputCancellations).values(
        Array.from({ length: 94 }, (_, i) => ({
          id: ulid(),
          agentId: 100_000 + i,
          runtimeId: s.runtimeId,
          spawnIncarnationId: crypto.randomUUID(),
          deliveryAttemptId: crypto.randomUUID(),
          ...failed,
        })),
      );
      const remaining = async () => (await db.select().from(pendingInputCancellations)).length;
      expect(await remaining()).toBe(95);

      const now = new Date();
      expect((await repair(db, s.runtimeId, now)).more).toBe(true);
      expect(await remaining()).toBe(63);
      expect((await repair(db, s.runtimeId, now)).more).toBe(true);
      expect(await remaining()).toBe(31);
      expect(await repair(db, s.runtimeId, now)).toEqual({ more: false, nextDueAt: null });
      expect(await remaining()).toBe(0);

      expect(cancelCommands()).toHaveLength(95);
      for (const call of cancelCommands()) {
        expect(wireCommandIdSchema.safeParse(call[4]).success).toBe(true);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("runtime deletion removes only cancellations for that runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await cancellationFixture(db);
      const otherId = ulid();
      await db.insert(pendingInputCancellations).values({
        id: otherId,
        agentId: s.agent.id,
        runtimeId: ulid(),
        spawnIncarnationId: s.incarnation,
        deliveryAttemptId: crypto.randomUUID(),
      });
      const publication = captureValidationEntityPublication(db);
      await db.transaction(async (tx) => {
        const locked = await lockRuntimeDeletion(tx, [s.runtimeId]);
        await deleteLockedRuntimes(tx, locked, publication);
      });
      expect(
        await db.select({ id: pendingInputCancellations.id }).from(pendingInputCancellations),
      ).toEqual([{ id: otherId }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reclaims an expired reservation and fences both stale success and stale failure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await cancellationFixture(db);
      const now = new Date();
      const [first] = await claimPendingInputCancellations(db, { runtimeId: s.runtimeId, now });
      if (!first?.claimToken) throw new Error("missing first claim");
      expect(await claimPendingInputCancellations(db, { runtimeId: s.runtimeId, now })).toEqual([]);
      const expired = new Date(now.getTime() + PENDING_INPUT_CANCELLATION_LEASE_MS + 1);
      const [second] = await claimPendingInputCancellations(db, {
        runtimeId: s.runtimeId,
        now: expired,
      });
      if (!second?.claimToken) throw new Error("expired claim was not reclaimed");
      expect(second.claimToken).not.toBe(first.claimToken);
      const snapshot = await db.select().from(pendingInputCancellations);
      expect(
        await settlePendingInputCancellation(db, {
          id: first.id,
          claimToken: first.claimToken,
          now: expired,
        }),
      ).toBe(false);
      expect(
        await settlePendingInputCancellation(db, {
          id: first.id,
          claimToken: first.claimToken,
          now: expired,
          error: "old failure",
        }),
      ).toBe(false);
      expect(await db.select().from(pendingInputCancellations)).toEqual(snapshot);
      expect(
        await settlePendingInputCancellation(db, {
          id: second.id,
          claimToken: second.claimToken,
          now: expired,
        }),
      ).toBe(true);
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "a superseded claim cannot settle a newer owner, rejected=%s",
    async (rejected) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await cancellationFixture(db);
        const newerToken = crypto.randomUUID();
        vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          await db
            .update(pendingInputCancellations)
            .set({
              claimToken: newerToken,
              claimUntil: new Date(Date.now() + 60_000),
              lastError: "new owner",
            })
            .where(eq(pendingInputCancellations.id, s.row.id));
          if (rejected) throw new CommandAckRejectedError("cancel", "late rejection");
          return ack;
        });
        await repair(db, s.runtimeId);
        const [after] = await db.select().from(pendingInputCancellations);
        expect(after).toMatchObject({ claimToken: newerToken, lastError: "new owner" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("routes a removed child assignment to the goal-owned validator's runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const goal = await seedIdleDreamTask(db);
      if (!goal.worker) throw new Error("missing goal validator");
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, goal.workerRoleId));
      const validator = await dreamAgent(db, goal.worker.id);
      if (!validator.turnIncarnationId) throw new Error("missing validator incarnation");
      const child = await scaffoldTask(db, {
        accountId: goal.accountId,
        userId: goal.userId,
        taskNumber: 2,
      });
      await updateTaskPolicy(db, child.taskId, { goalTaskId: goal.taskId });
      const id = ulid();
      const deliveryAttemptId = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id,
        taskId: child.taskId,
        targetAgentId: validator.id,
        kind: "assignment",
        payload: "review child task",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: validator.turnIncarnationId,
      });
      await terminallyRemovePendingInput(db, {
        identity: { id, deliveryAttemptId, sentSpawnIncarnationId: validator.turnIncarnationId },
        reason: "task_terminal",
      });
      await repair(db, goal.runtimeId);
      expect(cancelCommands()).toHaveLength(1);
      expect(cancelCommands()[0]?.[0]).toBe(goal.runtimeId);
      expect(cancelCommands()[0]?.[1]).toMatchObject({
        agentId: String(validator.id),
        deliveryAttemptId,
        spawnIncarnationId: validator.turnIncarnationId,
      });
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
