import { updateTaskPolicy } from "../helpers/fixtures";
import { readRuntimeRetryPolicy } from "@/server/task-state/effects/runtime-retry";
import { resolveTaskRuntimeCandidates } from "@/server/engine/runtime-pinning";
import { effectRoutingSql } from "@/server/task-state/effects/lanes";
/**
 * A conversation cannot take the finite spawn-repair path, and its synchronous
 * revival can fail. The revive repair is the durable owner of a queued input
 * whose conversational target died mid-execute.
 */
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { dbNowMinus } from "@/server/db/sql-clock";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { ulid } from "ulid";

const reviewMocks = vi.hoisted(
  () =>
    ({}) as {
      reopenConversationalTaskForAgent: MockInstance<
        typeof import("@/server/engine/review").reopenConversationalTaskForAgent
      >;
    },
);

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => false),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/engine/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/review")>();
  // `dormancy-wake` can evaluate inside this factory's graph and bind the actual
  // export; spying on it gives that binding and the public module one seam.
  reviewMocks.reopenConversationalTaskForAgent = vi.spyOn(
    actual,
    "reopenConversationalTaskForAgent",
  );
  return {
    ...actual,
    reopenConversationalTaskForAgent: reviewMocks.reopenConversationalTaskForAgent,
  };
});

vi.mock("@/server/logging/otel-errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/logging/otel-errors")>();
  return { ...actual, writeStdout: vi.fn() };
});

vi.mock("@/server/logging/state-decisions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/logging/state-decisions")>();
  return { ...actual, logStateDecision: vi.fn(actual.logStateDecision) };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { logStateDecision } from "@/server/logging/state-decisions";
import { writeStdout } from "@/server/logging/otel-errors";
import { EFFECT_WAITING_LOG_INTERVAL_MS } from "@/server/logging/effect-waiting";
import { flushBackgroundWork } from "@/server/engine/background";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import {
  armConversationReviveRepair,
  isConversationReviveRepairKey,
  recoverConversationRevive,
} from "@/server/engine/dormancy-wake";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(isRuntimeConnected).mockReturnValue(false);
  reviewMocks.reopenConversationalTaskForAgent.mockReset();
  reviewMocks.reopenConversationalTaskForAgent.mockResolvedValue({
    reopened: false,
    respawned: false,
    spawnFailed: true,
  });
});

/** A collab conversation in execute whose coordinator died. */
async function scaffoldDeadConversation(db: AppDb): Promise<ScaffoldResult> {
  const { runtimeId } = await createTestRuntime(db, { accountId: "acct" });
  const s = await scaffoldTask(db, {
    withRuntime: { coordinatorRuntimeId: runtimeId },
    withWorker: false,
    taskStatus: "running",
    coordinatorState: "errored",
  });
  await updateTaskPolicy(db, s.taskId, { kind: "collab" });
  await db.update(agents).set({ pid: null }).where(eq(agents.id, s.coordinator.id));
  return s;
}

/** The unclaimed input a revive repair exists to deliver. */
async function queueOwedInput(db: AppDb, s: ScaffoldResult): Promise<void> {
  await db.insert(pendingAgentInputs).values({
    id: ulid(),
    taskId: s.taskId,
    targetAgentId: s.coordinator.id,
    payload: "are you still there?",
    kind: "review_notice",
  });
}

async function reviveRepairs(db: AppDb, taskId: string) {
  const rows = await db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "db_repair")));
  return rows.filter((row) => row.originKey.startsWith("conversation_revive:"));
}

describe("conversational revive repair", () => {
  it("owns a queued input when the background revival cannot spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldDeadConversation(db);

      const result = await deliverOrQueueToAgent(db, {
        kind: "review_notice",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "are you still there?",
        interruptAfterInput: false,
      });
      await flushBackgroundWork();

      expect(result).toEqual({ outcome: "queued" });
      expect(reviewMocks.reopenConversationalTaskForAgent).toHaveBeenCalledTimes(1);
      const [queued] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(queued?.dispatchClaimedAt).toBeNull();
      const repairs = await reviveRepairs(db, s.taskId);
      expect(repairs).toHaveLength(1);
      expect(repairs[0]).toMatchObject({ state: "pending", target: String(s.coordinator.id) });
      expect(
        isConversationReviveRepairKey(`conversation_revive:${String(s.coordinator.id)}:0`),
      ).toBe(true);
      // No finite spawn request beside it: a conversation has no branch to cut.
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("arms nothing when the background revival spawned the agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldDeadConversation(db);
      reviewMocks.reopenConversationalTaskForAgent.mockResolvedValue({
        reopened: true,
        respawned: true,
      });

      await deliverOrQueueToAgent(db, {
        kind: "review_notice",
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "are you still there?",
        interruptAfterInput: false,
      });
      await flushBackgroundWork();

      expect(await reviveRepairs(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("revives through the conversational reopen and retries until a runtime can take it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldDeadConversation(db);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing");
      await queueOwedInput(db, s);
      await armConversationReviveRepair(db, { taskId: s.taskId, agent: coordinator });
      const repairKey = `conversation_revive:${String(coordinator.id)}:${String(coordinator.executionGeneration)}`;

      await expect(
        recoverConversationRevive(db, {
          taskId: s.taskId,
          targetAgentId: coordinator.id,
          repairKey,
        }),
      ).resolves.toBe("retryable_not_started");

      reviewMocks.reopenConversationalTaskForAgent.mockResolvedValue({
        reopened: true,
        respawned: true,
      });
      await expect(
        recoverConversationRevive(db, {
          taskId: s.taskId,
          targetAgentId: coordinator.id,
          repairKey,
        }),
      ).resolves.toBe("revived");
      expect(reviewMocks.reopenConversationalTaskForAgent).toHaveBeenLastCalledWith(
        db,
        s.taskId,
        expect.objectContaining({ id: coordinator.id }),
        { userId: "", source: "system" },
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records the waiting reason with the revive target, once per unchanged wait interval", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldDeadConversation(db);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator?.runtimeId) throw new Error("coordinator runtime missing");
      await queueOwedInput(db, s);
      const effectId = await armConversationReviveRepair(db, {
        taskId: s.taskId,
        agent: coordinator,
      });
      if (!effectId) throw new Error("revive owner missing");
      await db
        .update(runtimes)
        .set({ accountId: s.accountId })
        .where(eq(runtimes.id, coordinator.runtimeId));
      await connectTestRuntime(db, coordinator.runtimeId);
      const waitingDecisions = () =>
        vi
          .mocked(logStateDecision)
          .mock.calls.map(([input]) => input)
          .filter((input) => input.reason === "effect_waiting" && input.taskId === s.taskId);
      const sweepAt = async (at: Date) => {
        expect(await runEffectSweep(db, { effectIds: [effectId], now: at })).toMatchObject({
          claimed: 1,
          completed: 0,
          failed: 0,
        });
        const [repair] = await reviveRepairs(db, s.taskId);
        expect(repair).toMatchObject({ id: effectId, state: "pending" });
        return repair?.attempts ?? 0;
      };
      const start = new Date();

      const firstAttempts = await sweepAt(start);
      const [first] = waitingDecisions();
      expect(waitingDecisions()).toHaveLength(1);
      expect(first).toMatchObject({
        decision: "observed",
        site: "effects.waiting",
        agentId: coordinator.id,
        runtimeId: coordinator.runtimeId,
      });
      expect(first?.detail).toMatchObject({
        "effect.id": effectId,
        "effect.kind": "db_repair",
        outcome: "waiting",
        wait_reason: "conversation revive could not start the agent yet",
      });
      expect(vi.mocked(writeStdout)).toHaveBeenCalledWith(
        "info",
        `[state] effects.waiting observed:effect_waiting agent=${String(coordinator.id)} task=${s.taskId} runtime=${coordinator.runtimeId} effect=${effectId} kind=db_repair wait="conversation revive could not start the agent yet"`,
      );

      const suppressedAttempts = await sweepAt(new Date(start.getTime() + 2 * 60_000));
      expect(suppressedAttempts).toBeGreaterThan(firstAttempts);
      expect(waitingDecisions()).toHaveLength(1);

      await sweepAt(new Date(start.getTime() + EFFECT_WAITING_LOG_INTERVAL_MS + 60_000));
      const repeated = waitingDecisions();
      expect(repeated).toHaveLength(2);
      expect(repeated[1]).toMatchObject({ agentId: coordinator.id });
      expect(repeated[1]?.detail).toMatchObject({
        "effect.id": effectId,
        wait_reason: "conversation revive could not start the agent yet",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains an exhausted revive owner when another delivery targets the same generation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldDeadConversation(db);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      if (!coordinator) throw new Error("coordinator missing");
      await queueOwedInput(db, s);
      const effectId = await armConversationReviveRepair(db, {
        taskId: s.taskId,
        agent: coordinator,
      });
      if (!effectId) throw new Error("revive owner missing");
      if (!coordinator.runtimeId) throw new Error("runtime missing");
      await db
        .update(runtimes)
        .set({ accountId: s.accountId, connectedAt: dbNowMinus(sql`interval '25 hours'`) })
        .where(eq(runtimes.id, coordinator.runtimeId));
      await connectTestRuntime(db, coordinator.runtimeId);
      reviewMocks.reopenConversationalTaskForAgent.mockRejectedValue(
        new Error("online preparation failed"),
      );
      expect(await runEffectSweep(db, { effectIds: [effectId] })).toMatchObject({
        claimed: 1,
        failed: 1,
      });
      expect((await reviveRepairs(db, s.taskId))[0]).toMatchObject({
        state: "pending",
        retryAttempts: 1,
        retryLastError: "Internal server error",
      });
      await db
        .update(taskEffects)
        .set({
          retryAttempts: 10,
          retryFirstFailedAt: dbNowMinus(sql`interval '24 hours'`),
          retryNotBefore: null,
          availableAt: new Date(),
        })
        .where(eq(taskEffects.id, effectId));
      await runEffectSweep(db, { effectIds: [effectId] });
      const [exhausted] = await reviveRepairs(db, s.taskId);
      expect(exhausted).toMatchObject({ id: effectId, state: "dead" });
      await expect(
        armConversationReviveRepair(db, { taskId: s.taskId, agent: coordinator }),
      ).resolves.toBe(effectId);
      expect((await reviveRepairs(db, s.taskId))[0]).toEqual(exhausted);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "keeps revive demand over 24h offline with prior failure=%s",
    async (priorFailure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldDeadConversation(db);
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        if (!coordinator?.runtimeId) throw new Error("coordinator runtime missing");
        await db
          .update(runtimes)
          .set({ accountId: s.accountId })
          .where(eq(runtimes.id, coordinator.runtimeId));
        await queueOwedInput(db, s);
        const id = await armConversationReviveRepair(db, { taskId: s.taskId, agent: coordinator });
        if (!id) throw new Error("revive owner missing");
        const now = new Date();
        const failure = priorFailure ? new Date(now.getTime() - 48 * 60 * 60 * 1000) : null;
        await db
          .update(taskEffects)
          .set({
            retryAttempts: priorFailure ? 3 : 0,
            retryFirstFailedAt: failure,
            availableAt: now,
          })
          .where(eq(taskEffects.id, id));
        for (const hours of [0, 25, 49]) {
          expect(
            await runEffectSweep(db, {
              effectIds: [id],
              now: new Date(now.getTime() + hours * 60 * 60 * 1000),
            }),
          ).toMatchObject({ claimed: 1, completed: 0, failed: 0 });
          expect((await reviveRepairs(db, s.taskId))[0]).toMatchObject({
            state: "pending",
            retryAttempts: priorFailure ? 3 : 0,
            retryFirstFailedAt: failure,
            retryGaveUpAt: null,
          });
        }
        expect(
          (await db.select().from(agents).where(eq(agents.id, coordinator.id)))[0],
        ).toMatchObject({ state: "errored", restartAttempts: 0 });
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, coordinator.id)),
        ).toHaveLength(1);
        const reconnect = new Date(now.getTime() + 50 * 60 * 60 * 1000);
        await connectTestRuntime(db, coordinator.runtimeId, { now: reconnect });
        await db
          .update(runtimes)
          .set({ connectedAt: reconnect })
          .where(eq(runtimes.id, coordinator.runtimeId));
        reviewMocks.reopenConversationalTaskForAgent.mockResolvedValue({
          reopened: true,
          respawned: true,
        });
        expect(await runEffectSweep(db, { effectIds: [id], now: reconnect })).toMatchObject({
          completed: 1,
          failed: 0,
        });
        expect((await reviveRepairs(db, s.taskId))[0]).toMatchObject({ state: "succeeded" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["model unavailable", "runtime capacity exhausted"])(
    "counts %s on a live fallback after the affinity host disconnects",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "errored",
        });
        await updateTaskPolicy(db, s.taskId, { kind: "collab" });
        const affinity = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        const fallback = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await db
          .update(agents)
          .set({ runtimeId: affinity.runtimeId, pid: null })
          .where(eq(agents.id, s.coordinator.id));
        const now = new Date();
        await connectTestRuntime(db, fallback.runtimeId, { now });
        const connectedAt = new Date(now.getTime() - 48 * 60 * 60 * 1000);
        await db.update(runtimes).set({ connectedAt }).where(eq(runtimes.id, fallback.runtimeId));
        await queueOwedInput(db, s);
        const id = await armConversationReviveRepair(db, {
          taskId: s.taskId,
          agent: { id: s.coordinator.id, executionGeneration: 0 },
        });
        if (!id) throw new Error("revive owner missing");
        await db.update(taskEffects).set({ availableAt: now }).where(eq(taskEffects.id, id));
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        if (!task) throw new Error("task missing");
        expect(
          (await resolveTaskRuntimeCandidates(db, task, { agentId: s.coordinator.id, now })).map(
            (runtime) => runtime.id,
          ),
        ).toEqual([fallback.runtimeId]);
        const [route] = await db
          .select({ runtimeId: effectRoutingSql("db_repair", { now }) })
          .from(taskEffects)
          .where(eq(taskEffects.id, id));
        expect(route?.runtimeId).toBe(fallback.runtimeId);
        expect(await readRuntimeRetryPolicy(db, id, now)).toEqual({
          waiting: false,
          firstFailedAt: null,
        });
        reviewMocks.reopenConversationalTaskForAgent.mockRejectedValue(new Error(failure));
        expect(await runEffectSweep(db, { effectIds: [id], now })).toMatchObject({
          claimed: 1,
          failed: 1,
        });
        const failed = (await reviveRepairs(db, s.taskId))[0];
        expect(failed).toMatchObject({ state: "pending", retryAttempts: 1, retryGaveUpAt: null });
        const firstFailedAt = failed?.retryFirstFailedAt;
        if (!firstFailedAt) throw new Error("failure episode missing");
        expect(firstFailedAt.getTime()).toBeGreaterThanOrEqual(now.getTime());
        expect(reviewMocks.reopenConversationalTaskForAgent).toHaveBeenCalledWith(
          db,
          s.taskId,
          expect.objectContaining({ id: s.coordinator.id }),
          expect.objectContaining({ routingRuntimeId: fallback.runtimeId }),
        );
        const later = new Date(firstFailedAt.getTime() + 23 * 60 * 60 * 1000);
        await connectTestRuntime(db, fallback.runtimeId, { now: later });
        expect(await readRuntimeRetryPolicy(db, id, later)).toEqual({
          waiting: false,
          firstFailedAt,
        });
        expect(await runEffectSweep(db, { effectIds: [id], now: later })).toMatchObject({
          claimed: 1,
          failed: 1,
        });
        expect((await reviveRepairs(db, s.taskId))[0]).toMatchObject({
          state: "pending",
          retryAttempts: 2,
        });
        const exhaustedAt = new Date(firstFailedAt.getTime() + 24 * 60 * 60 * 1000);
        await connectTestRuntime(db, fallback.runtimeId, { now: exhaustedAt });
        expect(await runEffectSweep(db, { effectIds: [id], now: exhaustedAt })).toMatchObject({
          claimed: 0,
        });
        expect((await reviveRepairs(db, s.taskId))[0]).toMatchObject({
          state: "dead",
          retryGaveUpAt: exhaustedAt,
        });
        expect(reviewMocks.reopenConversationalTaskForAgent).toHaveBeenCalledTimes(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    {
      label: "the task parked dormant",
      arrange: async (db: AppDb, s: ScaffoldResult) => {
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "dormant" })
          .where(eq(taskStates.taskId, s.taskId));
      },
    },
    {
      label: "the agent was retired",
      arrange: async (db: AppDb, s: ScaffoldResult) => {
        await db
          .update(agents)
          .set({ stopReason: "retired", intentionalStopAt: new Date() })
          .where(eq(agents.id, s.coordinator.id));
      },
    },
    {
      label: "the generation moved on",
      arrange: async (db: AppDb, s: ScaffoldResult) => {
        await db
          .update(agents)
          .set({ executionGeneration: 5 })
          .where(eq(agents.id, s.coordinator.id));
      },
    },
    {
      label: "no input is owed",
      queue: false,
      arrange: () => Promise.resolve(),
    },
  ])("converges without spawning when $label", async ({ arrange, queue }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldDeadConversation(db);
      const repairKey = `conversation_revive:${String(s.coordinator.id)}:0`;
      if (queue !== false) await queueOwedInput(db, s);
      await arrange(db, s);

      await expect(
        recoverConversationRevive(db, {
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          repairKey,
        }),
      ).resolves.toBe("already_converged");
      expect(reviewMocks.reopenConversationalTaskForAgent).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
