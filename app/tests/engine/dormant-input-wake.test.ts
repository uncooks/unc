import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntitySchema } from "@/lib/task-state/entity";
import { parseUserSignalJson } from "../helpers/user-signals";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import type { WebSocket } from "ws";
import {
  ensureAgentRunningForPendingInput,
  wakeConversationalTaskInTransaction,
  wakeDormantTaskForForeignInput,
} from "@/server/engine/dormancy-wake";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeup-lease-lost-error";
/**
 * Eligible unclaimed pending input on a parked task wakes it, including rows
 * stored on a different task from the target agent's owner.
 */
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  documentBindings,
  pendingAgentInputs,
  runtimes,
  taskDormantEpisodeOwners,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { deliverOrQueueToAgent, ensurePendingInputsDrainable } from "@/server/engine/delivery";
import { mcpCreateDocument } from "@/server/engine/documents";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import { SYSTEM_INPUT_LOOP_THRESHOLD } from "@/server/engine/system-input-counter";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { seedSlackIntegration } from "../helpers/slack";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.restoreAllMocks();
});

/** Park `task` the way the dormancy sweep does, with a live coordinator to stop. */
async function park(db: TestDb, task: ScaffoldResult, runtimeId: string): Promise<void> {
  const anchor = new Date(Date.now() - 120_000);
  const spawnIncarnationId = crypto.randomUUID();
  await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, task.taskId));
  await db
    .update(agents)
    .set({ state: "idle", pid: 4242, runtimeId, turnIncarnationId: spawnIncarnationId })
    .where(eq(agents.id, task.coordinator.id));
  const state = await resolveTaskState(db, task.taskId);
  const [owner] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
  if (!state || !owner) throw new Error("task owner missing");
  await db.insert(taskEffects).values({
    id: ulid(),
    originKey: `test:running-incarnation:${task.taskId}`,
    taskId: task.taskId,
    effectKind: "runtime_spawn",
    target: String(task.coordinator.id),
    state: "succeeded",
    runtimeId,
    agentId: String(task.coordinator.id),
    executionGeneration: owner.executionGeneration,
    spawnIncarnationId,
    originCycle: state.cycle,
    payload: {},
  });
  const parked = await applyDormancyPark(db, {
    taskId: task.taskId,
    now: new Date(),
    anchor,
    agents: await db.select().from(agents).where(eq(agents.taskId, task.taskId)),
  });
  expect(parked.parked).toBe(true);
}

async function wakeOwners(db: TestDb, taskId: string) {
  return (
    await db
      .select({
        payload: taskEffects.payload,
        requiresPendingInput: taskEffects.conversationWakeRequiresPendingInput,
      })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "db_repair")))
  ).filter((effect) => JSON.stringify(effect.payload).includes("conversation_wake:"));
}

async function setup(db: TestDb, opts: { taskNumber: number; withWorker?: boolean }) {
  const task = await scaffoldTask(db, {
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "unknown",
    withWorker: opts.withWorker ?? false,
    taskNumber: opts.taskNumber,
    taskSlug: `dormant-input-${String(opts.taskNumber)}`,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: task.accountId,
  });
  return { task, runtimeId };
}

describe("dormant input wake", () => {
  it("publishes the dormancy phase to a warm client before stop settlement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 25 });
      const boundary = productionTaskEntityMutationBoundary(db);
      const before = await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, task.taskId)),
        task.taskId,
      );
      const entity = taskEntitySchema.parse(before?.entity);
      expect(entity.phase).toBe("execute");
      const cache = new TaskEntityCache();
      cache.hydrate("list", "list", { projectId: task.projectId }, [entity]);
      const sent: string[] = [];
      const socket = { readyState: 1, send: (text: string) => sent.push(text) };
      const unsubscribe = registerUiTaskSubscriber(
        task.taskId,
        socket as never as WebSocket,
        "verbose",
        {
          userId: task.userId,
          accountId: task.accountId,
          projectId: task.projectId,
          membershipId: task.membershipId,
        },
      );
      try {
        await park(db, task, runtimeId);
        const frames = sent
          .map(parseUserSignalJson)
          .filter((frame) => frame?.type === "TaskEntityChanged" && frame.taskId === task.taskId);
        expect(frames).toHaveLength(1);
        const [frame] = frames;
        if (frame?.type !== "TaskEntityChanged") throw new Error("Missing park entity frame");
        expect(cache.applyFrame(frame)).toBe("applied");
        expect(cache.get(task.taskId)).toMatchObject({ phase: "assess", assessMode: "dormant" });
      } finally {
        unsubscribe();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["pending", "foreign"] as const)(
    "dispatches a detached %s wake after its admitting scheduler pass ends",
    async (source) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { task, runtimeId } = await setup(db, { taskNumber: 23 });
        await park(db, task, runtimeId);
        const inputTask =
          source === "foreign"
            ? await scaffoldTask(db, {
                accountId: task.accountId,
                userId: task.userId,
                taskNumber: 24,
                taskSlug: "foreign-wake-input",
              })
            : task;
        const pendingId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: pendingId,
          taskId: inputTask.taskId,
          targetAgentId: task.coordinator.id,
          kind: "review_notice",
          payload: "owed wake after the pass",
        });
        let leaseHeld = true;
        const checkLease = vi.fn(() => {
          if (!leaseHeld) return Promise.reject(new WakeupLeaseLostError(runtimeId));
          // Only the wake admission belongs to this pass; detached repair runs later.
          leaseHeld = false;
          return Promise.resolve();
        });
        const admitted = withSchedulerAdmission(db, { beforeCommit: checkLease });
        const result =
          source === "pending"
            ? await ensureAgentRunningForPendingInput(admitted, pendingId, {
                dispatchInBackground: true,
              })
            : await wakeDormantTaskForForeignInput(admitted, task.taskId, {
                dispatchInBackground: true,
              });
        expect(result).toMatchObject({ verdict: "deferred", resumed: false });
        await flushBackgroundWork();
        const effects = await db
          .select({
            state: taskEffects.state,
            leaseToken: taskEffects.leaseToken,
            attempts: taskEffects.attempts,
          })
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "db_repair")));
        expect(effects).toHaveLength(1);
        expect(effects[0]).toMatchObject({ state: "pending", leaseToken: null, attempts: 1 });
        expect(checkLease).toHaveBeenCalledTimes(1);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("defers a paused dormant wake without consuming its input or episode", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 21 });
      await park(db, task, runtimeId);
      const [episode] = await db
        .select()
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, task.taskId));
      const pendingId = crypto.randomUUID();
      await db.insert(pendingAgentInputs).values({
        id: pendingId,
        taskId: task.taskId,
        targetAgentId: task.coordinator.id,
        kind: "review_notice",
        payload: "owed wake",
      });
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: task.userId })
        .where(eq(taskStates.taskId, task.taskId));
      const before = await db.select().from(taskEffects).where(eq(taskEffects.taskId, task.taskId));
      expect(
        await db.transaction((tx) =>
          wakeConversationalTaskInTransaction(tx, task.taskId, new Date(), {
            pendingInputId: pendingId,
          }),
        ),
      ).toMatchObject({ verdict: "deferred", resumed: false });
      expect(
        (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pendingId)))[0],
      ).toMatchObject({ payload: "owed wake", dispatchClaimedAt: null });
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, task.taskId)),
      ).toEqual([episode]);
      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, task.taskId)),
      ).toEqual(before);
      expect(await resolveTaskState(db, task.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("refuses final dormancy park after pause preserves the cycle anchor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 22 });
      const anchor = new Date();
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, task.taskId));
      await db
        .update(taskStates)
        .set({ pausedAt: new Date(), pausedBy: task.userId })
        .where(eq(taskStates.taskId, task.taskId));
      const members = await db.select().from(agents).where(eq(agents.taskId, task.taskId));
      expect(
        await applyDormancyPark(db, {
          taskId: task.taskId,
          now: new Date(),
          anchor,
          agents: members,
        }),
      ).toEqual({ parked: false, lifecycleEventId: null });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, task.taskId)))[0]?.dormancyStartedAt,
      ).toEqual(anchor);
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, task.taskId)),
      ).toEqual([]);
      expect(await wakeOwners(db, task.taskId)).toEqual([]);
      expect(runtimeId).toBeTruthy();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "keeps wake demand over 24h offline with prior failure=%s",
    async (priorFailure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { task, runtimeId } = await setup(db, { taskNumber: 1 });
        await park(db, task, runtimeId);
        await db
          .update(taskEffects)
          .set({ state: "succeeded" })
          .where(
            and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "runtime_stop")),
          );
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, task.coordinator.id));
        await deliverOrQueueToAgent(db, {
          taskId: task.taskId,
          targetAgentId: task.coordinator.id,
          payload: "wake after reconnect",
          interruptAfterInput: false,
          kind: "question_answered",
        });
        await flushBackgroundWork();
        const [repair] = (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "db_repair")),
            )
        ).filter((row) => JSON.stringify(row.payload).includes("conversation_wake:"));
        if (!repair) throw new Error("wake owner missing");
        const now = new Date();
        const failure = priorFailure ? new Date(now.getTime() - 48 * 60 * 60 * 1000) : null;
        await db
          .update(taskEffects)
          .set({
            availableAt: now,
            retryAttempts: priorFailure ? 3 : 0,
            retryFirstFailedAt: failure,
          })
          .where(eq(taskEffects.id, repair.id));
        for (const hours of [0, 25, 49]) {
          expect(
            await runEffectSweep(db, {
              effectIds: [repair.id],
              now: new Date(now.getTime() + hours * 60 * 60 * 1000),
            }),
          ).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
          const [waiting] = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, repair.id));
          expect(waiting).toMatchObject({
            state: "pending",
            retryAttempts: priorFailure ? 3 : 0,
            retryFirstFailedAt: failure,
            retryGaveUpAt: null,
          });
          expect(await resolveTaskState(db, task.taskId)).toMatchObject({
            phase: "assess",
            assessMode: "dormant",
          });
        }
        const reconnect = new Date(now.getTime() + 50 * 60 * 60 * 1000);
        await connectTestRuntime(db, runtimeId, { now: reconnect, localReady: false });
        await db
          .update(runtimes)
          .set({
            connectedAt: reconnect,
            availableAdapters: [
              { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
            ],
          })
          .where(eq(runtimes.id, runtimeId));
        expect(
          await runEffectSweep(db, { effectIds: [repair.id], now: reconnect, localSessions: [] }),
        ).toMatchObject({ claimed: 0 });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id)))[0],
        ).toMatchObject({ state: "pending" });
        expect(
          (await db.select().from(agents).where(eq(agents.id, task.coordinator.id)))[0],
        ).toMatchObject({ restartAttempts: 0 });
        await connectTestRuntime(db, runtimeId, { now: reconnect });
        expect(await runEffectSweep(db, { effectIds: [repair.id], now: reconnect })).toMatchObject({
          claimed: 1,
          completed: 1,
          failed: 0,
        });
        const wake = (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "runtime_wake")),
            )
        )[0];
        expect(wake).toMatchObject({
          state: "pending",
          runtimeId,
          autoStartChargedAt: null,
          payload: { restartBudget: "charge" },
        });
        expect(await resolveTaskState(db, task.taskId)).toMatchObject({ phase: "execute" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("a resumed dormant task arms pulls of its live Canvases", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 1 });
      const slack = await seedSlackIntegration(db, task);
      const document = await mcpCreateDocument(db, buildMcpSession(task, "coordinator"), {
        title: "Canvas",
        kind: "canvas",
        body: "Hello",
        rationale: "Canvas owned by the parked task.",
      });
      const { binding } = await seedProviderDocumentBinding(db, {
        integration: slack.integration,
        projectId: task.projectId,
        projectIntegrationId: slack.binding.id,
        documentId: document.id,
        externalId: "FDORMANTCANVAS",
        binding: { state: "live", nextPullAt: null },
      });
      const pullDue = async () =>
        (
          await db
            .select({ nextPullAt: documentBindings.nextPullAt })
            .from(documentBindings)
            .where(eq(documentBindings.id, binding.id))
        )[0]?.nextPullAt ?? null;
      await park(db, task, runtimeId);
      expect(await resolveTaskState(db, task.taskId)).toMatchObject({ assessMode: "dormant" });
      expect(await pullDue()).toBeNull();

      // The stop settled, so delivery resumes the task in its own transaction.
      await db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(
          and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        );
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, task.coordinator.id));
      await deliverOrQueueToAgent(db, {
        taskId: task.taskId,
        targetAgentId: task.coordinator.id,
        payload: "wake and read the Canvas",
        interruptAfterInput: false,
        kind: "question_answered",
      });
      await flushBackgroundWork();
      expect(await resolveTaskState(db, task.taskId)).toMatchObject({ phase: "execute" });
      expect(await pullDue()).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes a parked task from a row no producer admitted, through the ownerless sweep", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 1 });
      await park(db, task, runtimeId);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: task.taskId,
        targetAgentId: task.coordinator.id,
        payload: "answer queued while parked",
        kind: "question_answered",
      });

      await sweepOwnerlessPendingInputs(db);

      expect(await wakeOwners(db, task.taskId)).toEqual([
        expect.objectContaining({ requiresPendingInput: true }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes a parked task from a worker error notice delivered with no wake option", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 1 });
      await park(db, task, runtimeId);

      await expect(
        deliverOrQueueToAgent(db, {
          taskId: task.taskId,
          targetAgentId: task.coordinator.id,
          payload: "Worker dev errored; inspect its work.",
          interruptAfterInput: false,
          kind: "worker_errored",
        }),
      ).resolves.toEqual({ outcome: "queued" });
      await flushBackgroundWork();

      expect(await wakeOwners(db, task.taskId)).toEqual([
        expect.objectContaining({ requiresPendingInput: true }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an incomplete-todo reminder without waking the task or charging the counter", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task, runtimeId } = await setup(db, { taskNumber: 1 });
      await park(db, task, runtimeId);
      const count = SYSTEM_INPUT_LOOP_THRESHOLD - 1;
      await db
        .update(agents)
        .set({ systemInputCount: count })
        .where(eq(agents.id, task.coordinator.id));

      await expect(
        deliverOrQueueToAgent(db, {
          taskId: task.taskId,
          targetAgentId: task.coordinator.id,
          payload: "you have incomplete todos",
          interruptAfterInput: false,
          kind: "incomplete_todos_nudge",
        }),
      ).resolves.toEqual({ outcome: "dropped", cause: "refused" });
      await flushBackgroundWork();

      expect(await resolveTaskState(db, task.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      expect(await wakeOwners(db, task.taskId)).toEqual([]);
      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, task.coordinator.id)),
      ).toEqual([]);
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, task.coordinator.id));
      expect(coordinator).toMatchObject({ systemInputCount: count, errorType: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes the parked row task of an input whose target agent belongs to an awake task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task: reviewed, runtimeId } = await setup(db, { taskNumber: 1 });
      const validatorOwner = await scaffoldTask(db, {
        accountId: reviewed.accountId,
        userId: reviewed.userId,
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "unknown",
        taskNumber: 2,
        taskSlug: "validator-owner",
      });
      const validatorId = validatorOwner.worker?.id;
      if (validatorId === undefined) throw new Error("validator missing");
      await park(db, reviewed, runtimeId);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: reviewed.taskId,
        targetAgentId: validatorId,
        payload: "validate Result",
        kind: "assignment",
      });

      for (let tick = 0; tick < 2; tick += 1) {
        await expect(ensurePendingInputsDrainable(db, validatorId)).resolves.toBe("start");
        await flushBackgroundWork();
      }

      expect(await wakeOwners(db, reviewed.taskId)).toEqual([
        expect.objectContaining({ requiresPendingInput: true }),
      ]);
      expect(await wakeOwners(db, validatorOwner.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes the parked owner task of an agent whose only input is stored on another task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task: owner, runtimeId } = await setup(db, { taskNumber: 1, withWorker: true });
      const validatorId = owner.worker?.id;
      if (validatorId === undefined) throw new Error("validator missing");
      const reviewed = await scaffoldTask(db, {
        accountId: owner.accountId,
        userId: owner.userId,
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
        taskNumber: 2,
        taskSlug: "reviewed-child",
      });
      await park(db, owner, runtimeId);
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: reviewed.taskId,
        targetAgentId: validatorId,
        payload: "validate child Result",
        kind: "assignment",
      });

      await expect(ensurePendingInputsDrainable(db, validatorId)).resolves.toBe("start");
      await flushBackgroundWork();

      expect(await wakeOwners(db, owner.taskId)).toEqual([
        expect.objectContaining({ requiresPendingInput: false }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps sweeping other targets when one parked task has a corrupt episode owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { task: corrupt, runtimeId } = await setup(db, { taskNumber: 1 });
      const healthy = await scaffoldTask(db, {
        accountId: corrupt.accountId,
        userId: corrupt.userId,
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
        taskNumber: 2,
        taskSlug: "healthy",
      });
      await park(db, corrupt, runtimeId);
      await park(db, healthy, runtimeId);
      for (const task of [corrupt, healthy]) {
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: task.taskId,
          targetAgentId: task.coordinator.id,
          payload: "queued while parked",
          kind: "review_notice",
        });
      }
      await db
        .delete(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, corrupt.taskId));
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

      await sweepOwnerlessPendingInputs(db);

      const failure = logged.mock.calls.find(
        ([message]) =>
          typeof message === "string" &&
          message.includes(`agent ${String(corrupt.coordinator.id)}`),
      );
      expect(String(failure?.[1])).toMatch(/dormant episode/);
      expect(await wakeOwners(db, healthy.taskId)).toEqual([
        expect.objectContaining({ requiresPendingInput: true }),
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
