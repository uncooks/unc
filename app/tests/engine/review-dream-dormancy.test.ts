import { armDreamWakeInTransaction, recoverDreamWake } from "@/server/engine/dream-wake";
import { updateTaskPolicy } from "../helpers/fixtures";
import { runQuiescenceForTask } from "../helpers/quiescence-job";
import { getDb } from "@/server/db/client";
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  events,
  MEMORY_VISIBILITY_ALL,
  memories,
  memoryChangelog,
  memoryKinds,
  pendingAgentInputs,
  projects,
  resultAttempts,
  tasks,
  todos,
  runtimes,
  taskEffects,
  validations,
} from "@/server/db/schema";
import { handleTaskQuiescence } from "@/server/engine/review";
import { openSoloMemoryReverificationRound } from "@/server/engine/results/validation";
import { taskOwesDeferredResultRound } from "@/server/engine/results/deferred-round-state";
import {
  dispatchPendingInputsForAgent,
  claimPendingInputDispatchRow,
} from "@/server/engine/delivery";
import { initiateCoordinatorDreaming as reserveCoordinatorDream } from "@/server/engine/lifecycle";
import {
  initiateDormancyDream,
  runDormancySweepForTask as reserveDormancyDream,
} from "@/server/engine/dormancy";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { openRound, settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { completeValidationPass } from "@/server/engine/validation";
import {
  deferredPostCommitWork,
  deferredPublications,
  type DeferredPostCommitWork,
  type DeferredPublicationStore,
} from "@/server/task-state/effects/deferred-dispatch";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { createValidatorTopology, makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import * as taskEvents from "@/server/engine/events";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { authorityForRuntime } from "@/server/runtime/connection";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { dreamDormancyDeps, seedDreamReview as seedReview } from "../helpers/dream-review";
import {
  identifiedRuntimeSignal,
  TEST_SPAWN_INCARNATION_ID,
  testSignalContext,
} from "../helpers/runtime-signal";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";

vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    authorityForRuntime: vi.fn(actual.authorityForRuntime),
  };
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      (await import("../helpers/runtime-command-mocks")).acceptRuntimeCommand,
    ),
  };
});

async function seedDreamReview(
  db: Parameters<typeof seedReview>[0],
  options?: Parameters<typeof seedReview>[1],
) {
  const fixture = await seedReview(db, options);
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: new Date() })
    .where(eq(runtimes.id, fixture.runtimeId));
  return fixture;
}
async function initiateCoordinatorDreaming(...args: Parameters<typeof reserveCoordinatorDream>) {
  await reserveCoordinatorDream(...args);
  await dispatchPendingInputsForAgent(args[0], args[1].id, { permitSocketAuthorityFallback: true });
}
async function runDormancySweepForTask(...args: Parameters<typeof reserveDormancyDream>) {
  const outcome = await reserveDormancyDream(...args);
  if (outcome.phase === "dreamed") {
    for (const id of outcome.agentIds ?? [])
      await dispatchPendingInputsForAgent(args[0], id, { permitSocketAuthorityFallback: true });
  }
  return outcome;
}
beforeEach(() => {
  // Reset to the factory's accepting implementation; a test's rejected send must not leak.
  vi.mocked(sendRuntimeCommand).mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function agentState(
  fixture: Awaited<ReturnType<typeof seedDreamReview>>,
  state: "working" | "idle",
  startedDeliveryId?: string,
) {
  if (state === "working" && startedDeliveryId === undefined) {
    const [dream] = await getDb()
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id));
    startedDeliveryId = dream?.deliveryAttemptId ?? undefined;
  }
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentStateChanged",
      agentId: String(fixture.coordinator.id),
      state: { newState: state },
      ...(startedDeliveryId === undefined ? {} : { startedDeliveryId }),
    }),
    testSignalContext({ runtimeId: fixture.runtimeId, signalId: crypto.randomUUID() }),
  );
}

async function reviewInputs(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
) {
  const rows = await db.select().from(events).where(eq(events.taskId, taskId));
  return rows.filter(
    (row) => row.payload.type === "SystemInput" && row.payload.kind === "memory_review",
  );
}

function pendingMemoryReviews(
  db: Parameters<typeof reserveCoordinatorDream>[0],
  coordinatorId: number,
) {
  return db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, coordinatorId),
        eq(pendingAgentInputs.kind, "memory_review"),
      ),
    )
    .orderBy(pendingAgentInputs.id);
}

describe("regular review dream dormancy", () => {
  it("declines goalie dreams and retracts only undelivered reservations", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id)),
      ).toHaveLength(1);
      await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id)),
      ).toHaveLength(0);
      const [goalie] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(goalie?.dreamingRequestedAt).toBeNull();
      expect(goalie?.lastDreamCompletedAt).toBeNull();
      expect(
        await reserveDormancyDream(
          db,
          fixture.taskId,
          dreamDormancyDeps(() => new Date(Date.now() + 20 * 60 * 1000)),
        ),
      ).toMatchObject({ phase: "parked" });
      expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual([]);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retracts an undelivered goalie reservation at the delivery fence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await reserveCoordinatorDream(db, fixture.coordinator);
      await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
      await dispatchPendingInputsForAgent(db, fixture.coordinator.id, {
        permitSocketAuthorityFallback: true,
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id)),
      ).toHaveLength(0);
      const [goalie] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(goalie?.dreamingRequestedAt).toBeNull();
      expect(goalie?.lastDreamCompletedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["coordinator_review", "dormancy"] as const)(
    "settles an excluded goalie %s wake without a prompt",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
        const effectId = await armDreamWakeInTransaction(db, fixture.taskId, {
          agentId: fixture.coordinator.id,
          executionGeneration: fixture.coordinator.executionGeneration,
          witness: new Date().toISOString(),
          mode,
        });
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        if (!effect) throw new Error("missing dream wake");
        expect(await recoverDreamWake(db, effect)).toEqual({ outcome: "succeeded" });
        expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual([]);
        expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps ordinary child coordinator review dreams eligible", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      const goal = await scaffoldTask(db, {
        accountId: fixture.accountId,
        userId: fixture.userId,
        withWorker: false,
        taskNumber: 99,
        taskSlug: "dream-parent-goal",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: fixture.projectId });
      await updateTaskPolicy(db, fixture.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
      const [child] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(child?.dreamingRequestedAt).not.toBeNull();
      expect(child?.lastDreamCompletedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves a delivered goalie review to finish", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      const [before] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, fixture.coordinator.id));
      expect(before?.deliveryAttemptId).toBeTruthy();
      await updateTaskPolicy(db, fixture.taskId, { kind: "goal" });
      await reserveCoordinatorDream(db, fixture.coordinator);
      const [after] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, before?.id ?? ""));
      expect(after?.deliveryAttemptId).toBe(before?.deliveryAttemptId);
      const [goalie] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(goalie?.dreamingRequestedAt).not.toBeNull();
      expect(goalie?.lastDreamCompletedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("parks after a completed review and zero-finding notice turn without repeating memory review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      const inputs = await reviewInputs(db, fixture.taskId);
      expect(inputs).toHaveLength(1);
      const input = inputs[0];
      if (input?.payload.type !== "SystemInput") throw new Error("missing memory review input");
      const reviewPrompt = input.payload.text;
      await agentState(fixture, "working");
      await agentState(fixture, "idle");
      const [completed] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, fixture.coordinator.id));
      expect(completed?.lastDreamCompletedAt).toBeInstanceOf(Date);
      expect(completed?.dreamingRequestedAt).toBeNull();
      const topology = await createValidatorTopology(db, fixture, { count: 1, state: "unknown" });
      const validator = topology.validators[0];
      if (!validator) throw new Error("missing validator");
      const round = await openRound(db, {
        target: {
          kind: "result",
          taskId: fixture.taskId,
          resultId: fixture.resultId,
          attemptId: fixture.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: fixture.taskId },
        passes: [{ roleSlug: validator.roleName, assignment: "Review the Result." }],
      });
      const pass = round.validations[0];
      if (!pass) throw new Error("missing validation pass");
      await settleRoundIfTerminal(db, {
        validationId: pass.validationId,
        status: "completed",
        summary: "Validation complete. No findings.",
      });
      const notices = await db.select().from(events).where(eq(events.taskId, fixture.taskId));
      expect(
        notices.filter(
          (row) =>
            row.payload.type === "SystemInput" && row.payload.kind === "validation_settlement",
        ),
      ).toHaveLength(1);
      const [settlement] = await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`),
        );
      if (!settlement || !fixture.coordinator.turnIncarnationId)
        throw new Error("settlement claim fixture is incomplete");
      const deliveryAttemptId = crypto.randomUUID();
      await claimPendingInputDispatchRow(db, {
        id: settlement.id,
        deliveryAttemptId,
        executionGeneration: fixture.coordinator.executionGeneration,
        spawnIncarnationId: fixture.coordinator.turnIncarnationId,
      });
      await agentState(fixture, "working", deliveryAttemptId);
      await agentState(fixture, "idle");
      let now = new Date();
      await db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, fixture.taskId));
      const deps = dreamDormancyDeps(() => now);
      expect(await reserveDormancyDream(db, fixture.taskId, deps)).toMatchObject({
        reason: "ttl_not_elapsed",
      });
      expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual([]);
      now = new Date(now.getTime() + deps.ttlMs + 1);
      expect(await reserveDormancyDream(db, fixture.taskId, deps)).toMatchObject({
        phase: "parked",
      });
      await reserveDormancyDream(db, fixture.taskId, deps);
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual([]);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
      expect(await resolveTaskState(db, fixture.taskId)).toMatchObject({
        assessMode: "dormant",
        deliverableReviewOwner: { kind: "result_attempt", id: fixture.attemptId },
      });
      const [parked] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(parked?.turnIncarnationId).toBe(fixture.coordinator.turnIncarnationId);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) => command.type === "SendInput" && command.text === reviewPrompt,
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["review", "dormancy"] as const)(
    "reserves the %s prompt before transport and retains it on a rejected send",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        const deps = dreamDormancyDeps(() => new Date(Date.now() + 20 * 60 * 1000));
        if (path === "review") await reserveCoordinatorDream(db, fixture.coordinator);
        else await reserveDormancyDream(db, fixture.taskId, deps);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
        const [pending] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "memory_review"));
        expect(pending?.dispatchGuard?.kind).toBe("dream");
        vi.mocked(sendRuntimeCommand).mockRejectedValue(
          new CommandAckRejectedError("test", "rejected"),
        );
        await dispatchPendingInputsForAgent(db, fixture.coordinator.id, {
          permitSocketAuthorityFallback: true,
        });
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
        expect(
          (await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id)))[0]
            ?.dreamingRequestedAt,
        ).toBeInstanceOf(Date);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["review", "dormancy"] as const)(
    "rolls the %s marker back if the transcript insert fails",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        const original = taskEvents.insertTaskEventRow;
        const writer = vi.spyOn(taskEvents, "insertTaskEventRow").mockImplementation((...args) => {
          if (args[1].payload.type === "SystemInput" && args[1].payload.kind === "memory_review")
            return Promise.reject(new Error("SystemInput insert failed"));
          return original(...args);
        });
        const run = () =>
          path === "review"
            ? reserveCoordinatorDream(db, fixture.coordinator)
            : reserveDormancyDream(
                db,
                fixture.taskId,
                dreamDormancyDeps(() => new Date(Date.now() + 20 * 60 * 1000)),
              );
        await expect(run()).rejects.toThrow("SystemInput insert failed");
        writer.mockRestore();
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
        expect(
          (await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id)))[0]
            ?.dreamingRequestedAt,
        ).toBeNull();
        await run();
        expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("drops an unclaimed prompt in the dream timeout transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await reserveCoordinatorDream(db, fixture.coordinator);
      let now = new Date(Date.now() + 20 * 60 * 1000);
      const deps = dreamDormancyDeps(() => now);
      expect(await reserveDormancyDream(db, fixture.taskId, deps)).toMatchObject({
        phase: "parked",
      });
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.kind, "memory_review")),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      now = new Date(now.getTime() + 20 * 60 * 1000);
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { kind: "collab", rearmed: true },
    { kind: "regular", rearmed: false },
  ] as const)(
    "a consumed input after a dream re-arms a $kind coordinator: $rearmed",
    async ({ kind, rearmed }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await seedDreamReview(db);
        await updateTaskPolicy(db, fixture.taskId, { kind });
        const dreamedAt = new Date(Date.now() - 60_000);
        await db
          .update(agents)
          .set({ lastDreamCompletedAt: dreamedAt })
          .where(eq(agents.id, fixture.coordinator.id));
        const inputId = crypto.randomUUID();
        await db.insert(pendingAgentInputs).values({
          id: inputId,
          taskId: fixture.taskId,
          targetAgentId: fixture.coordinator.id,
          payload: "A follow-up after the dream",
          kind: "review_notice",
        });
        if (!fixture.coordinator.turnIncarnationId) throw new Error("missing incarnation");
        const deliveryAttemptId = crypto.randomUUID();
        await claimPendingInputDispatchRow(db, {
          id: inputId,
          deliveryAttemptId,
          executionGeneration: fixture.coordinator.executionGeneration,
          spawnIncarnationId: fixture.coordinator.turnIncarnationId,
        });
        await agentState(fixture, "working", deliveryAttemptId);
        const [after] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
        expect(after?.lastDreamCompletedAt).toEqual(rearmed ? null : dreamedAt);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("spends a delivered review timeout, then parks once settled without another prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await initiateCoordinatorDreaming(db, fixture.coordinator);
      const [input] = await reviewInputs(db, fixture.taskId);
      if (input?.payload.type !== "SystemInput") throw new Error("Missing delivered dream prompt");
      const reviewPrompt = input.payload.text;
      await agentState(fixture, "working");
      const now = new Date(Date.now() + 20 * 60 * 1000);
      const deps = dreamDormancyDeps(() => now);
      const existing = await pendingMemoryReviews(db, fixture.coordinator.id);
      expect(await reserveDormancyDream(db, fixture.taskId, deps)).toMatchObject({
        phase: "skipped",
        reason: "agent_busy",
      });
      expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual(existing);
      const [timedOut] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, fixture.coordinator.id));
      expect(timedOut).toMatchObject({ dreamingRequestedAt: null, lastDreamCompletedAt: now });
      await agentState(fixture, "idle");
      expect(await reserveDormancyDream(db, fixture.taskId, deps)).toMatchObject({
        phase: "parked",
      });
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual(existing);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(
            ([, command]) => command.type === "SendInput" && command.text === reviewPrompt,
          ),
      ).toHaveLength(1);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["collab", "provider"] as const)("dreams again in a new %s rest cycle", async (kind) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      if (kind === "collab") await updateTaskPolicy(db, fixture.taskId, { kind: "collab" });
      else {
        const integration = await seedSlackIntegration(db, fixture);
        await seedSlackTaskChannel(db, fixture, {
          channel: "C_DREAM",
          ts: "1",
          bindingId: integration.binding.id,
        });
        await updateTaskPolicy(db, fixture.taskId, {
          origin: "channel",
          integrationOriginChannelKey: `slack:${integration.integration.id}:C_DREAM:1`,
        });
      }
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, fixture.coordinator.id));
      const now = new Date(Date.now() + 20 * 60 * 1000);
      const deps = dreamDormancyDeps(() => now);
      expect(await runDormancySweepForTask(db, fixture.taskId, deps)).toMatchObject({
        phase: "dreamed",
      });
      expect(await runDormancySweepForTask(db, fixture.taskId, deps)).toMatchObject({
        reason: "dream_in_flight",
      });
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dreams again in a regular rest cycle when a worker changed memory after the review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db, { workerState: "unknown" });
      if (!fixture.worker) throw new Error("missing worker");
      const reviewedAt = new Date();
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: reviewedAt })
        .where(eq(agents.id, fixture.coordinator.id));
      await db.insert(memoryChangelog).values({
        id: crypto.randomUUID(),
        taskId: fixture.taskId,
        agentId: fixture.worker.id,
        action: "memory-updated",
        diff: null,
        rationale: "follow-up worker change",
        createdAt: new Date(reviewedAt.getTime() + 1_000),
      });
      const now = new Date(Date.now() + 20 * 60 * 1000);
      const deps = dreamDormancyDeps(() => now);
      expect(await runDormancySweepForTask(db, fixture.taskId, deps)).toMatchObject({
        phase: "dreamed",
      });
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["live idle coordinator", "pid-null errored teammate"] as const)(
    "refuses the rest cycle while a %s holds a retry marker, then dreams when it clears",
    async (owner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedDreamReview(db, { workerState: "errored" });
        if (!f.worker) throw new Error("missing teammate");
        const now = new Date(Date.now() + 20 * 60 * 1000);
        // An overdue marker still belongs to the retry owner.
        const markedId = owner === "live idle coordinator" ? f.coordinator.id : f.worker.id;
        await db
          .update(agents)
          .set({ retryNotBefore: new Date(now.getTime() - 1), retryReason: "quota_exceeded" })
          .where(eq(agents.id, markedId));
        const deps = dreamDormancyDeps(() => now);
        await expect(reserveDormancyDream(db, f.taskId, deps)).resolves.toMatchObject({
          phase: "aborted",
          reason: "retry_pending",
        });
        const rows = await db.select().from(agents).where(eq(agents.taskId, f.taskId));
        expect(rows.map((row) => row.dreamingRequestedAt)).toEqual([null, null]);
        expect(await pendingMemoryReviews(db, f.coordinator.id)).toEqual([]);
        expect(await reviewInputs(db, f.taskId)).toHaveLength(0);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskBecameDormant"))),
        ).toEqual([]);

        await db
          .update(agents)
          .set({ retryNotBefore: null, retryReason: null })
          .where(eq(agents.id, markedId));
        await expect(reserveDormancyDream(db, f.taskId, deps)).resolves.toMatchObject({
          phase: "dreamed",
          agentIds: [f.coordinator.id],
        });
        expect(await reviewInputs(db, f.taskId)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["park", "dream"] as const)(
    "rejects a direct %s from a snapshot taken before a teammate's retry marker",
    async (operation) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedDreamReview(db, { workerState: "errored" });
        if (!f.worker) throw new Error("missing teammate");
        const now = new Date(Date.now() + 20 * 60 * 1000);
        const [snapshot] = await db
          .update(tasks)
          .set({ dormancyStartedAt: now })
          .where(eq(tasks.id, f.taskId))
          .returning();
        if (!snapshot) throw new Error("missing task snapshot");
        await db
          .update(agents)
          .set({ retryNotBefore: now, retryReason: "quota_exceeded" })
          .where(eq(agents.id, f.worker.id));
        if (operation === "dream") {
          const deps = dreamDormancyDeps(() => now);
          await expect(initiateDormancyDream(db, f.coordinator, snapshot, now, deps)).resolves.toBe(
            false,
          );
          expect(await pendingMemoryReviews(db, f.coordinator.id)).toEqual([]);
          expect(await reviewInputs(db, f.taskId)).toHaveLength(0);
          return;
        }
        const eventsBeforePark = await db
          .select({ id: events.id })
          .from(events)
          .where(eq(events.taskId, f.taskId))
          .orderBy(events.id);
        await expect(
          applyDormancyPark(db, { taskId: f.taskId, now, anchor: now, agents: [f.coordinator] }),
        ).resolves.toEqual({ parked: false, lifecycleEventId: null });
        expect(
          await db
            .select({ id: events.id })
            .from(events)
            .where(eq(events.taskId, f.taskId))
            .orderBy(events.id),
        ).toEqual(eventsBeforePark);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([true, false])(
    "dream wake keeps the live reversible stop only when a retry wins the conversion race (marker=%s)",
    async (markRetry) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedDreamReview(db, { workerState: "errored" });
        const worker = f.worker;
        if (!worker) throw new Error("missing teammate");
        const anchor = new Date();
        await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, f.taskId));
        const [stopped] = await db
          .update(agents)
          .set({ intentionalStopAt: anchor, stopReason: "idle_ttl" })
          .where(eq(agents.id, f.coordinator.id))
          .returning();
        if (!stopped?.pid || !stopped.lastLifecycleEventId)
          throw new Error("missing reversible stop owner");
        const effectId = await armDreamWakeInTransaction(db, f.taskId, {
          agentId: stopped.id,
          executionGeneration: stopped.executionGeneration,
          witness: anchor.toISOString(),
          mode: "dormancy",
        });
        const [effect] = await claimEffects(db, { effectIds: [effectId], limit: 1 });
        if (!effect) throw new Error("missing leased dream wake");
        const beforeConversionTaskLock = vi.fn(async () => {
          if (!markRetry) return;
          await db.transaction(async (tx) => {
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, f.taskId))
              .for(TASK_ROW_LOCK);
            await tx
              .update(agents)
              .set({
                retryNotBefore: new Date(anchor.getTime() + 60_000),
                retryReason: "quota_exceeded",
              })
              .where(eq(agents.id, worker.id));
          });
        });

        await recoverDreamWake(db, effect, { testHooks: { beforeConversionTaskLock } });

        expect(beforeConversionTaskLock).toHaveBeenCalledOnce();
        const [owner] = await db.select().from(agents).where(eq(agents.id, stopped.id));
        const handoffs = await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, f.taskId), eq(events.eventType, "AgentLifecycleDisconnected")),
          );
        const childWakes = await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_wake")));
        if (markRetry) {
          expect(owner).toMatchObject({
            pid: stopped.pid,
            lastLifecycleEventId: stopped.lastLifecycleEventId,
            turnIncarnationId: stopped.turnIncarnationId,
          });
          expect(await pendingMemoryReviews(db, f.coordinator.id)).toEqual([]);
          expect(handoffs).toEqual([]);
          expect(childWakes).toEqual([]);
        } else {
          expect(owner?.pid).toBeNull();
          expect(owner?.lastLifecycleEventId).not.toBe(stopped.lastLifecycleEventId);
          expect(handoffs).toHaveLength(1);
          expect(childWakes).toHaveLength(1);
        }
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("parks without dreaming when project memory is disabled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await db
        .update(projects)
        .set({ memoryEnabled: false })
        .where(eq(projects.id, fixture.projectId));
      const outcome = await reserveDormancyDream(
        db,
        fixture.taskId,
        dreamDormancyDeps(() => new Date(Date.now() + 20 * 60 * 1000)),
      );
      expect(await pendingMemoryReviews(db, fixture.coordinator.id)).toEqual([]);
      expect(outcome).toMatchObject({ phase: "parked" });
      expect(await reviewInputs(db, fixture.taskId)).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function openSystemResultRound(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  fixture: Awaited<ReturnType<typeof seedDreamReview>>,
) {
  const topology = await createValidatorTopology(db, fixture, { count: 1, state: "unknown" });
  const validator = topology.validators[0];
  if (!validator) throw new Error("missing validator");
  const round = await openRound(db, {
    target: {
      kind: "result",
      taskId: fixture.taskId,
      resultId: fixture.resultId,
      attemptId: fixture.attemptId,
    },
    requester: { kind: "system", validatorOwnerTaskId: fixture.taskId },
    passes: [{ roleSlug: validator.roleName, assignment: "Review the Result." }],
  });
  const [pass] = await db
    .select()
    .from(validations)
    .where(eq(validations.id, round.validations[0]?.validationId ?? "missing"));
  if (!pass?.assignmentTodoId || !pass.validatorAgentId) throw new Error("missing pass");
  return { round, pass, validator };
}

async function consumeSettlementNotice(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  fixture: Awaited<ReturnType<typeof seedDreamReview>>,
  roundId: string,
) {
  const [settlement] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, `validation-round:${roundId}:settlement`));
  if (!settlement || !fixture.coordinator.turnIncarnationId)
    throw new Error("settlement notice missing");
  let deliveryAttemptId = settlement.deliveryAttemptId;
  if (deliveryAttemptId === null) {
    deliveryAttemptId = crypto.randomUUID();
    await claimPendingInputDispatchRow(db, {
      id: settlement.id,
      deliveryAttemptId,
      executionGeneration: fixture.coordinator.executionGeneration,
      spawnIncarnationId: fixture.coordinator.turnIncarnationId,
    });
  }
  await agentState(fixture, "working", deliveryAttemptId);
  await agentState(fixture, "idle");
}

/** A coordinator commit, so the review dream is owed. */
async function seedReviewedCommit(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  fixture: Awaited<ReturnType<typeof seedDreamReview>>,
) {
  await db.insert(artifacts).values({
    seq: 2,
    id: crypto.randomUUID(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "work",
    refData: { branch: fixture.coordinator.branchName, sha: "a".repeat(40), message: "work" },
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
  });
}

async function dreamStarts(db: AppDb | Tx, taskId: string) {
  const rows = await db.select().from(events).where(eq(events.taskId, taskId));
  return rows.filter((row) => row.payload.type === "AgentDreamingStarted");
}

describe("review dream and live Result rounds", () => {
  it("holds the dream while a Result round is live and dreams once the round settles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await seedReviewedCommit(db, fixture);
      const { round, pass } = await openSystemResultRound(db, fixture);

      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);
      const [held] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(held?.dreamingRequestedAt).toBeNull();

      await settleRoundIfTerminal(db, {
        validationId: pass.id,
        status: "completed",
        summary: "Validation complete. No findings.",
      });
      // The coordinator still owes the settlement notice a turn.
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);

      await consumeSettlementNotice(db, fixture, round.roundId);
      const [idle] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      if (!idle) throw new Error("missing coordinator");
      await reserveCoordinatorDream(db, idle);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits settlement quiescence demand with a fenced completion and waits for the notice turn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      await seedReviewedCommit(db, fixture);
      const { round, pass, validator } = await openSystemResultRound(db, fixture);
      // The MCP fence shape: the tool runs on a transaction handle, and
      // publications and post-commit work drain after the outer commit.
      const store: DeferredPostCommitWork[] = [];
      const publications: DeferredPublicationStore = { open: true, entries: [] };
      await deferredPublications.run(publications, () =>
        deferredPostCommitWork.run(store, () =>
          db.transaction(async (tx) => {
            // A fenced MCP tool receives the transaction as its handle.
            // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Drizzle transactions omit only the root handle marker
            const completed = await completeValidationPass(tx as unknown as AppDb, {
              validationId: pass.id,
              todoId: pass.assignmentTodoId ?? "missing",
              summary: "Validation complete. No findings.",
              senderAgentId: pass.validatorAgentId ?? 0,
              senderWire: validator.agent.wireName,
              commandId: "fenced-complete",
            });
            expect(completed.settled).toBe(true);
            expect(await dreamStarts(tx, fixture.taskId)).toHaveLength(0);
            const [task] = await tx.select().from(tasks).where(eq(tasks.id, fixture.taskId));
            expect(task?.quiescenceDueAt).toBeInstanceOf(Date);
          }),
        ),
      );
      publications.open = false;
      for (const publication of publications.entries) await publication.run(db);
      expect(await dreamStarts(db, fixture.taskId)).toHaveLength(0);

      for (const work of store) await work.run(db);
      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      // The job ran, but the settlement notice is still unsent.
      expect(await dreamStarts(db, fixture.taskId)).toHaveLength(0);
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.notificationId, `validation-round:${round.roundId}:settlement`),
              isNull(pendingAgentInputs.deliveryAttemptId),
            ),
          ),
      ).toHaveLength(1);

      await consumeSettlementNotice(db, fixture, round.roundId);
      const [idle] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      if (!idle) throw new Error("missing coordinator");
      await reserveCoordinatorDream(db, idle);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts the child dream after a goalie-requested round settles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDreamReview(db);
      const goal = await scaffoldTask(db, {
        accountId: fixture.accountId,
        userId: fixture.userId,
        withWorker: false,
        taskNumber: 9,
        taskSlug: "goal",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: fixture.projectId });
      goal.projectId = fixture.projectId;
      await updateTaskPolicy(db, fixture.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
      await seedReviewedCommit(db, fixture);
      const topology = await createValidatorTopology(db, goal, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("missing validator");
      const round = await openRound(db, {
        target: {
          kind: "result",
          taskId: fixture.taskId,
          resultId: fixture.resultId,
          attemptId: fixture.attemptId,
        },
        requester: {
          kind: "goalie",
          validatorOwnerTaskId: goal.taskId,
          requestedByAgentId: goal.coordinator.id,
          requesterTaskId: goal.taskId,
        },
        passes: [{ roleSlug: validator.roleName, assignment: "Trace the child flow." }],
      });
      await reserveCoordinatorDream(db, fixture.coordinator);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);

      const [pass] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, round.validations[0]?.validationId ?? "missing"));
      if (!pass?.assignmentTodoId || !pass.validatorAgentId) throw new Error("missing pass");
      await completeValidationPass(db, {
        validationId: pass.id,
        todoId: pass.assignmentTodoId,
        summary: "Goalie pass settled",
        senderAgentId: pass.validatorAgentId,
        senderWire: validator.agent.wireName,
        commandId: "goalie-pass-complete",
      });
      // The goalie gets the notice; the child coordinator's durable job starts
      // its dream without requiring an input turn on the child.
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(0);
      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("AgentExited quiescence demand", () => {
  async function seedExitingWorker(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const fixture = await seedDreamReview(db, { workerState: "working" });
    if (!fixture.worker) throw new Error("missing worker");
    await db
      .update(agents)
      .set({
        runtimeId: fixture.runtimeId,
        pid: 4401,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      })
      .where(eq(agents.id, fixture.worker.id));
    await seedAgentLifecycleProjection(db, fixture.worker.id);
    await seedReviewedCommit(db, fixture);
    return { ...fixture, worker: fixture.worker };
  }

  function workerExit(workerId: number, exitReason: "stopped" | "error") {
    return identifiedRuntimeSignal({
      type: "AgentExited",
      agentId: String(workerId),
      spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      exitCode: exitReason === "error" ? 1 : 0,
      signal: null,
      exitReason,
    });
  }

  async function quiescenceDueAt(db: AppDb, taskId: string) {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    return task?.quiescenceDueAt ?? null;
  }

  async function exitRepairs(db: AppDb, taskId: string) {
    return (await db.select().from(taskEffects).where(eq(taskEffects.taskId, taskId))).filter(
      (effect) =>
        effect.effectKind === "db_repair" &&
        typeof effect.payload === "object" &&
        effect.payload !== null &&
        "repairKey" in effect.payload &&
        String(effect.payload.repairKey).startsWith("runtime_agent_exit:"),
    );
  }

  it("arms quiescence with the exit receipt, rolls it back with the receipt, and dreams only from the job", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedExitingWorker(db);
      const signal = workerExit(fixture.worker.id, "stopped");
      const ctx = testSignalContext({
        runtimeId: fixture.runtimeId,
        signalId: crypto.randomUUID(),
      });
      // A deferred trigger fails the receipt's commit only after the exit
      // transaction has written quiescence demand: the arm ran inside the
      // receipt transaction, and its write rolls back with the exit.
      await pglite.exec(`
        CREATE FUNCTION fail_exit_quiescence_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'simulated exit receipt commit crash after quiescence arm';
        END
        $$;
        CREATE CONSTRAINT TRIGGER fail_exit_quiescence_commit
        AFTER UPDATE OF quiescence_due_at ON tasks
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.quiescence_due_at IS NOT NULL)
        EXECUTE FUNCTION fail_exit_quiescence_commit();
      `);
      // The message proves the receipt transaction itself reached the arm; the
      // exit projection and repair below prove nothing of it committed.
      await expect(handleRuntimeSignal(signal, ctx)).rejects.toThrow(
        /simulated exit receipt commit crash after quiescence arm/,
      );
      expect(await quiescenceDueAt(db, fixture.taskId)).toBeNull();
      expect(await exitRepairs(db, fixture.taskId)).toHaveLength(0);
      const [stillWorking] = await db.select().from(agents).where(eq(agents.id, fixture.worker.id));
      expect(stillWorking?.state).toBe("working");

      await pglite.exec(`
        DROP TRIGGER fail_exit_quiescence_commit ON tasks;
        DROP FUNCTION fail_exit_quiescence_commit();
      `);
      await handleRuntimeSignal(signal, ctx);
      expect(await quiescenceDueAt(db, fixture.taskId)).toBeInstanceOf(Date);
      const [exitRepair] = await exitRepairs(db, fixture.taskId);
      expect(exitRepair).toMatchObject({ state: "pending" });
      expect(await dreamStarts(db, fixture.taskId)).toHaveLength(0);

      // The exit follow-up re-arms demand instead of preparing the dream inline.
      await runEffectSweep(db, { effectIds: [exitRepair?.id ?? "missing-exit-repair"] });
      const [settled] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, exitRepair?.id ?? "missing-exit-repair"));
      expect(settled?.state).toBe("succeeded");
      expect(await dreamStarts(db, fixture.taskId)).toHaveLength(0);
      expect(await quiescenceDueAt(db, fixture.taskId)).toBeInstanceOf(Date);

      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(await dreamStarts(db, fixture.taskId)).toHaveLength(1);
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms quiescence from the exit follow-up after the receipt's job already completed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedExitingWorker(db);
      const ctx = testSignalContext({
        runtimeId: fixture.runtimeId,
        signalId: crypto.randomUUID(),
      });
      // The crash notice to the coordinator needs the runtime's session authority.
      vi.mocked(authorityForRuntime).mockReturnValue(ctx.sessionAuthority);
      await handleRuntimeSignal(workerExit(fixture.worker.id, "error"), ctx);
      const [exitRepair] = await exitRepairs(db, fixture.taskId);
      expect(exitRepair).toMatchObject({ state: "pending" });
      expect(await quiescenceDueAt(db, fixture.taskId)).toBeInstanceOf(Date);

      // The scheduler wins the race: the receipt's demand completes first.
      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(await quiescenceDueAt(db, fixture.taskId)).toBeNull();

      await runEffectSweep(db, { effectIds: [exitRepair?.id ?? "missing-exit-repair"] });
      const [settled] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, exitRepair?.id ?? "missing-exit-repair"));
      expect(settled?.state).toBe("succeeded");
      expect(await quiescenceDueAt(db, fixture.taskId)).toBeInstanceOf(Date);
      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
    } finally {
      vi.mocked(authorityForRuntime).mockReset();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("deferred solo Result round", () => {
  /** A solo, memory-enabled attempt admitted with its round deferred until the review dream. */
  async function seedDeferredAttempt(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const fixture = await seedDreamReview(db);
    await seedReviewedCommit(db, fixture);
    // Solo: the workflow's only non-coordinator role validates.
    await makeWorkerValidator(db, fixture.workerRoleId);
    await createValidatorTopology(db, fixture, { count: 1, state: "unknown" });
    await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, fixture.taskId));
    await db
      .update(resultAttempts)
      .set({ validationRequired: true })
      .where(eq(resultAttempts.id, fixture.attemptId));
    return fixture;
  }

  async function resultPasses(db: AppDb, attemptId: string) {
    return db.select().from(validations).where(eq(validations.attemptId, attemptId));
  }

  async function seedCoordinatorMemory(
    db: AppDb,
    fixture: Awaited<ReturnType<typeof seedDreamReview>>,
    description: string,
  ) {
    const kindId = crypto.randomUUID();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: fixture.projectId, name: "note", description: "Notes" });
    const memoryId = crypto.randomUUID();
    await db.insert(memories).values({
      id: memoryId,
      projectId: fixture.projectId,
      seq: 1,
      kindId,
      description,
      content: "body",
      visibility: MEMORY_VISIBILITY_ALL,
    });
    await db.insert(memoryChangelog).values({
      id: crypto.randomUUID(),
      projectId: fixture.projectId,
      seq: 1,
      taskId: fixture.taskId,
      agentId: fixture.coordinator.id,
      action: "memory-created",
      status: "applied",
      memoryId,
      diff: {
        type: "memory",
        description: { old: null, new: description },
        content: { old: null, new: "body" },
      },
      rationale: "review dream",
    });
  }

  it("runs the review dream first, then opens the round listing the dream's edits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeferredAttempt(db);
      await handleTaskQuiescence(db, fixture.taskId, { propagateErrors: true });
      await dispatchPendingInputsForAgent(db, fixture.coordinator.id, {
        permitSocketAuthorityFallback: true,
      });
      expect(await reviewInputs(db, fixture.taskId)).toHaveLength(1);
      expect(await resultPasses(db, fixture.attemptId)).toHaveLength(0);

      await agentState(fixture, "working");
      await seedCoordinatorMemory(db, fixture, "Dream-curated fact");
      await agentState(fixture, "idle");
      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        failed: 0,
      });
      const passes = await resultPasses(db, fixture.attemptId);
      expect(passes).toMatchObject([{ status: "running", purpose: "fresh" }]);
      const [todo] = await db
        .select({ content: todos.content })
        .from(todos)
        .where(eq(todos.id, passes[0]?.assignmentTodoId ?? "missing"));
      expect(todo?.content).toContain("created: Dream-curated fact");

      // The dream's edit is in this round: nothing is left to re-verify after it.
      expect(
        await openSoloMemoryReverificationRound(db, {
          taskId: fixture.taskId,
          attemptId: fixture.attemptId,
        }),
      ).toBe(false);
      expect(await taskOwesDeferredResultRound(db, fixture.taskId)).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("opens the round once the dormancy timeout spends a pre-round dream", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeferredAttempt(db);
      await handleTaskQuiescence(db, fixture.taskId, { propagateErrors: true });
      await dispatchPendingInputsForAgent(db, fixture.coordinator.id, {
        permitSocketAuthorityFallback: true,
      });
      await agentState(fixture, "working");
      await runQuiescenceForTask(db, { taskId: fixture.taskId });
      const [drained] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
      expect(drained?.quiescenceDueAt).toBeNull();

      const now = new Date(Date.now() + 20 * 60 * 1000);
      const deps = dreamDormancyDeps(() => now);
      await runDormancySweepForTask(db, fixture.taskId, deps);
      const [spent] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
      expect(spent).toMatchObject({ dreamingRequestedAt: null, lastDreamCompletedAt: now });
      const [armed] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
      expect(armed?.quiescenceDueAt).toBeInstanceOf(Date);

      expect(await runQuiescenceForTask(db, { taskId: fixture.taskId })).toMatchObject({
        claimed: 1,
        failed: 0,
      });
      expect(await resultPasses(db, fixture.attemptId)).toMatchObject([{ status: "running" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not park while the attempt owes its round", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedDeferredAttempt(db);
      await db
        .update(agents)
        .set({ lastDreamCompletedAt: new Date() })
        .where(eq(agents.id, fixture.coordinator.id));
      const now = new Date(Date.now() + 20 * 60 * 1000);
      const deps = dreamDormancyDeps(() => now);
      expect(await runDormancySweepForTask(db, fixture.taskId, deps)).toMatchObject({
        phase: "aborted",
        reason: "validation_round_owed",
      });

      await handleTaskQuiescence(db, fixture.taskId, { propagateErrors: true });
      expect(await resultPasses(db, fixture.attemptId)).toMatchObject([{ status: "running" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
