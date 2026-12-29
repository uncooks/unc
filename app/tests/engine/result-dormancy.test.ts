import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { seedTaskOwners } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  updateTaskPolicy,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  resultAttempts,
  taskResults,
  roles,
  runtimes,
  taskDormantEpisodeOwners,
  taskEffects,
  taskStates,
  tasks,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  deliverOrQueueToAgent,
  dispatchPendingInputsForAgent,
  ensurePendingInputsDrainable,
} from "@/server/engine/delivery";
import { appendTaskEvent } from "@/server/engine/events";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import { verifyTaskLifecycleProjection } from "../helpers/lifecycle-projection";
import {
  findDormancyCandidates,
  findRuntimeDormancyCandidates,
  fireNudgesBeforeRest,
  runDormancySweepForTask,
  type DormancySweepDeps,
} from "@/server/engine/dormancy";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import {
  dispatchDormantWakeRepair,
  ensureAgentRunningForPendingInput,
  recoverDormantConversationWake,
  wakeConversationalTaskInTransaction,
} from "@/server/engine/dormancy-wake";
import { acceptResultAttempt, requestResultChangesAs } from "@/server/engine/results/review";
import { requestUserValidation } from "@/server/engine/task-colleagues";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

import { createTestRuntime } from "../helpers/runtime-fixtures";
import { markRuntimeReady, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { armAgentSpawnRepairInTransaction, recoverAgentSpawn } from "@/server/engine/spawn-repair";

import { seedValidationRound } from "../helpers/validation-v2-schema";
import { sweepObsoleteValidationRounds } from "@/server/engine/validation-cancellation-repair";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

const NOW = new Date("2026-08-30T12:00:00Z");
const LONG_AGO = new Date(NOW.getTime() - 60 * 60 * 1000);
const INCARNATION = "00000000-0000-4000-8000-000000000044";

function repairKeyForEpisode(
  agentId: number,
  executionGeneration: number,
  dormantEventId: string,
): string {
  const episodeHash = createHash("sha256").update(dormantEventId).digest("hex");
  return `conversation_wake:${String(agentId)}:${String(executionGeneration)}:${episodeHash}`;
}

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual);
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (_runtimeId, _command, _timeout, _authority, _commandId, beforeDispatch) => {
        await beforeDispatch?.();
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "result-dormancy",
          accepted: true,
        };
      },
    ),
  };
});

async function memberWakeAction(db: TestDb, scaffold: ScaffoldResult, text = "review result") {
  const event = await appendTaskEvent(db, {
    taskId: scaffold.taskId,
    agentId: scaffold.coordinator.id,
    eventType: "UserChat",
    source: "user",
    payload: { type: "UserChat", userId: scaffold.userId, text },
  });
  if (event === undefined) throw new Error("member wake action was not persisted");
  return event.id;
}

function memberContext(db: TestDb, scaffold: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "sess-dormancy",
        userId: scaffold.userId,
        expiresAt: new Date(NOW.getTime() + 86_400_000),
        token: "test",
        createdAt: NOW,
        updatedAt: NOW,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "member",
        email: "member@test.local",
        emailVerified: true,
        image: null,
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
  };
}

/** The park's stop lost its acknowledgement, then the runtime reported the exit. */
async function confirmParkStopExited(db: TestDb, scaffold: ScaffoldResult) {
  const [ambiguousStop] = await db
    .update(taskEffects)
    .set({
      state: "ambiguous",
      attemptState: "dispatched",
      dispatchedAt: NOW,
      ambiguousAt: NOW,
      ambiguityDetail: {
        kind: "stop_dispatch_outcome_unresolved",
        summary: "StopAgent acknowledgement was lost after dispatch",
      },
    })
    .where(and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_stop")))
    .returning();
  if (!ambiguousStop) throw new Error("park stop effect missing");
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, scaffold.coordinator.id))
    .limit(1);
  if (!agent?.runtimeId || !agent.turnIncarnationId || !agent.lastLifecycleEventId) {
    throw new Error("parked agent lifecycle owner missing");
  }
  const runtimeId = agent.runtimeId;
  const incarnationId = agent.turnIncarnationId;
  const lifecycleEventId = agent.lastLifecycleEventId;
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: scaffold.taskId,
      agentId: agent.id,
      dedupeKey: `test:park-stop-exited:${scaffold.taskId}`,
      previousLifecycleEventId: lifecycleEventId,
      source: "runtime",
      payload: {
        type: "AgentLifecycleExited",
        agentId: agent.id,
        runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: incarnationId,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      },
    }),
  );
  return ambiguousStop;
}

async function confirmParkStopAndRecover(db: TestDb, scaffold: ScaffoldResult) {
  const ambiguousStop = await confirmParkStopExited(db, scaffold);
  const [repair] = await db
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")));
  const repairKey =
    typeof repair?.payload === "object" &&
    repair.payload !== null &&
    "repairKey" in repair.payload &&
    typeof repair.payload.repairKey === "string"
      ? repair.payload.repairKey
      : null;
  if (repairKey === null) throw new Error("wake repair was not armed");
  expect(
    await recoverDormantConversationWake(db, {
      taskId: scaffold.taskId,
      targetAgentId: scaffold.coordinator.id,
      repairKey,
    }),
  ).toBe("recovered");
  expect(
    await db.select().from(taskEffects).where(eq(taskEffects.id, ambiguousStop.id)),
  ).toMatchObject([{ state: "succeeded", attemptState: "acked" }]);
  expect(
    await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_wake")),
      ),
  ).toHaveLength(1);
}

async function expectWokeThroughParkStop(db: TestDb, scaffold: ScaffoldResult) {
  await flushBackgroundWork();
  expect(
    await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_wake")),
      ),
  ).toHaveLength(1);
  const [coordinator] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, scaffold.coordinator.id))
    .limit(1);
  expect(coordinator).toMatchObject({ stopReason: null, intentionalStopAt: null });
}

function dormancyDeps(): DormancySweepDeps {
  return {
    now: () => NOW,
    ttlMs: 10 * 60 * 1000,
    dreamTimeoutMs: 5 * 60 * 1000,
    maxDreamsPerPass: 1,
    isRuntimeConnected: () => true,
    sendDreamPrompt: () => Promise.resolve(),
    hasOpenExternalQuestion: () => Promise.resolve(false),
    nudgeBeforeRest: fireNudgesBeforeRest,
    drain: () => Promise.resolve(false),
  };
}

async function seedResultReview(
  db: TestDb,
  scaffold: ScaffoldResult,
  suffix: string,
): Promise<{ resultId: string; attemptId: string }> {
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  await updateTaskPolicy(db, scaffold.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "required",
    runtimeId: runtime.runtimeId,
    updatedAt: LONG_AGO,
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: `test:${runtime.runtimeId}`,
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  markRuntimeReady(runtime.runtimeId, `test:${runtime.runtimeId}`, 1);
  const attempt = await commitResultSubmission(db, {
    taskId: scaffold.taskId,
    projectId: scaffold.projectId,
    coordinatorAgentId: scaffold.coordinator.id,
    executionGeneration: 0,
    expectedCycle: 1,
    request: {
      commandId: `submit-${suffix}`,
      summary: `Result ${suffix}`,
      include: [],
    },
    repository: null,
  });
  await db
    .update(agents)
    .set({
      state: "idle",
      pid: 4400,
      runtimeId: runtime.runtimeId,
      turnIncarnationId: INCARNATION,
      lastDreamCompletedAt: NOW,
    })
    .where(eq(agents.id, scaffold.coordinator.id));
  await db
    .update(taskStates)
    .set({
      phase: "assess",
      assessMode: "deliverable",
    })
    .where(eq(taskStates.taskId, scaffold.taskId));
  await db.update(tasks).set({ updatedAt: LONG_AGO }).where(eq(tasks.id, scaffold.taskId));
  return { resultId: attempt.resultId, attemptId: attempt.attemptId };
}

async function expectCurrentResultAttempt(
  db: TestDb,
  taskId: string,
  attemptId: string,
): Promise<void> {
  const [result] = await db
    .select({ currentAttemptId: taskResults.currentAttemptId })
    .from(taskResults)
    .where(eq(taskResults.taskId, taskId));
  expect(result?.currentAttemptId).toBe(attemptId);
}

describe("Result review dormancy", () => {
  async function startPreview(db: TestDb, scaffold: ScaffoldResult): Promise<string> {
    await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, scaffold.taskId));
    const [coordinator] = await db
      .update(agents)
      .set({ devServerUrl: "https://preview.example" })
      .where(eq(agents.id, scaffold.coordinator.id))
      .returning({ runtimeId: agents.runtimeId });
    if (!coordinator?.runtimeId) throw new Error("review coordinator runtime missing");
    await db.update(tasks).set({ updatedAt: LONG_AGO }).where(eq(tasks.id, scaffold.taskId));
    return coordinator.runtimeId;
  }

  it("holds a review whose coordinator runs its preview, and parks once the preview stops", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2527,
        taskSlug: "preview-hold",
      });
      await seedResultReview(db, scaffold, "preview-hold");
      const runtimeId = await startPreview(db, scaffold);
      const candidates = async () => ({
        global: await findDormancyCandidates(db, dormancyDeps()),
        runtime: (
          await findRuntimeDormancyCandidates(db, dormancyDeps(), {
            runtimeId,
            connectedRuntimeIds: [runtimeId],
          })
        ).map((candidate) => candidate.taskId),
      });

      expect(await candidates()).toEqual({ global: [], runtime: [] });
      expect(await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps())).toMatchObject({
        phase: "skipped",
        reason: "dev_server_running",
      });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });

      await db
        .update(agents)
        .set({ devServerUrl: null })
        .where(eq(agents.id, scaffold.coordinator.id));
      expect(await candidates()).toEqual({
        global: [scaffold.taskId],
        runtime: [scaffold.taskId],
      });
      expect(await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps())).toMatchObject({
        phase: "parked",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses the park for a snapshot taken before the coordinator started its preview", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2528,
        taskSlug: "preview-park-race",
      });
      await seedResultReview(db, scaffold, "preview-race");
      const anchor = new Date(NOW.getTime() - 60_000);
      await db
        .update(tasks)
        .set({ runDevServer: true, dormancyStartedAt: anchor })
        .where(eq(tasks.id, scaffold.taskId));
      const snapshot = await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId));
      await db
        .update(agents)
        .set({ devServerUrl: "https://preview.example" })
        .where(eq(agents.id, scaffold.coordinator.id));

      expect(
        await applyDormancyPark(db, {
          taskId: scaffold.taskId,
          now: NOW,
          anchor,
          agents: snapshot,
        }),
      ).toMatchObject({ parked: false });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("times out a stale dream on a held review before the preview holds rest", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2529,
        taskSlug: "preview-stale-dream",
      });
      await seedResultReview(db, scaffold, "preview-dream");
      const runtimeId = await startPreview(db, scaffold);
      const staleSince = new Date(NOW.getTime() - 10 * 60 * 1000);
      await db
        .update(agents)
        .set({ dreamingRequestedAt: staleSince })
        .where(eq(agents.id, scaffold.coordinator.id));
      await db.update(tasks).set({ quiescenceDueAt: null }).where(eq(tasks.id, scaffold.taskId));
      // A dream in flight lifts the SQL hold so the sweep reaches its timeout.
      expect(await findDormancyCandidates(db, dormancyDeps())).toEqual([scaffold.taskId]);
      expect(
        (
          await findRuntimeDormancyCandidates(db, dormancyDeps(), {
            runtimeId,
            connectedRuntimeIds: [runtimeId],
          })
        ).map((candidate) => candidate.taskId),
      ).toEqual([scaffold.taskId]);

      expect(await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps())).toMatchObject({
        phase: "skipped",
        reason: "dev_server_running",
      });
      const [coordinator] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      expect(coordinator).toMatchObject({ dreamingRequestedAt: null, lastDreamCompletedAt: NOW });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
      expect(task?.quiescenceDueAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a dormant conversation wake waits for the agent retry marker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await seedResultReview(db, s, "retry-marker");
      await runDormancySweepForTask(db, s.taskId, dormancyDeps());
      await db.transaction((tx) => wakeConversationalTaskInTransaction(tx, s.taskId, NOW));
      await confirmParkStopExited(db, s);
      const retryNotBefore = new Date(Date.now() + 60_000);
      await db
        .update(agents)
        .set({ state: "errored", retryReason: "network", retryNotBefore })
        .where(eq(agents.id, s.coordinator.id));
      const [repair] = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "db_repair")));
      const repairKey =
        typeof repair?.payload === "object" &&
        repair.payload !== null &&
        "repairKey" in repair.payload &&
        typeof repair.payload.repairKey === "string"
          ? repair.payload.repairKey
          : null;
      if (!repairKey) throw new Error("missing dormant conversation wake");
      const input = { taskId: s.taskId, targetAgentId: s.coordinator.id, repairKey };
      expect(await recoverDormantConversationWake(db, input)).toEqual({
        waitForRetryAt: retryNotBefore,
      });
      if (!repair) throw new Error("missing wake repair effect");
      const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
      await runEffectSweep(db, {
        effectIds: [repair.id],
        now: new Date(
          Math.max(Date.now(), repair.availableAt.getTime(), repair.retryNotBefore?.getTime() ?? 0),
        ),
      });
      const [waiting] = await db.select().from(taskEffects).where(eq(taskEffects.id, repair.id));
      expect(waiting).toMatchObject({ state: "pending", availableAt: retryNotBefore });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
      ).toEqual([]);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() - 1) })
        .where(eq(agents.id, s.coordinator.id));
      expect(await recoverDormantConversationWake(db, input)).toBe("recovered");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake"))),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["worker_errored", "worker_exited", "review_notice", "memory_review"] as const)(
    "%s preserves a submitted Result and its running round",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const attempt = await seedResultReview(db, scaffold, kind);
        const topology = await createValidatorTopology(db, scaffold, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        const round = await seedValidationRound(db, scaffold, {
          target: { targetKind: "result", ...attempt },
          passes: [
            {
              kind: "result",
              status: "running",
              requestedRoleId: validator.roleId,
              requestedRoleSlug: validator.roleName,
              validatorAgentId: validator.agent.id,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "system",
            },
          ],
        });
        await deliverOrQueueToAgent(db, {
          taskId: scaffold.taskId,
          targetAgentId: scaffold.coordinator.id,
          kind,
          payload: "background activity",
          interruptAfterInput: false,
          forceQueue: true,
        });
        expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({ phase: "assess" });
        expect(await sweepObsoleteValidationRounds(db)).toEqual({ repairedRoundIds: [] });
        expect(
          (
            await db.select().from(validationRounds).where(eq(validationRounds.id, round.roundId))
          )[0],
        ).toMatchObject({ status: "running" });
        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId))
          )[0],
        ).toMatchObject({ state: "submitted" });
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, scaffold.coordinator.id)),
        ).toEqual(
          expect.arrayContaining([expect.objectContaining({ payload: "background activity" })]),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "restores submitted Result assessment from an execute episode, deferred=%s",
    async (deferred) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { withWorker: false });
        const attempt = await seedResultReview(db, scaffold, `execute-${String(deferred)}`);
        await db.transaction(async (tx) =>
          appendAndProjectTaskLifecycle(tx, {
            previousLifecycleEventId:
              (await tx.select().from(taskStates).where(eq(taskStates.taskId, scaffold.taskId)))[0]
                ?.lastLifecycleEventId ?? null,
            taskId: scaffold.taskId,
            source: "system",
            dedupeKey: "incident-resume",
            payload: { type: "TaskResumed", cycle: 1, dormantEventId: null, phase: "execute" },
          }),
        );
        if (deferred) {
          await db.update(tasks).set({ updatedAt: LONG_AGO }).where(eq(tasks.id, scaffold.taskId));
          await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
        } else {
          await db.transaction(async (tx) =>
            appendAndProjectTaskLifecycle(tx, {
              previousLifecycleEventId:
                (
                  await tx.select().from(taskStates).where(eq(taskStates.taskId, scaffold.taskId))
                )[0]?.lastLifecycleEventId ?? null,
              taskId: scaffold.taskId,
              source: "system",
              dedupeKey: "incident-park",
              payload: { type: "TaskBecameDormant", cycle: 1, phase: "execute" },
            }),
          );
          await db
            .update(tasks)
            .set({ dormantReleasedAt: NOW })
            .where(eq(tasks.id, scaffold.taskId));
        }
        expect(
          (
            await db
              .select()
              .from(taskDormantEpisodeOwners)
              .where(eq(taskDormantEpisodeOwners.taskId, scaffold.taskId))
          )[0],
        ).toMatchObject({ returnPhase: "execute" });
        await db.transaction((tx) => wakeConversationalTaskInTransaction(tx, scaffold.taskId, NOW));
        if (deferred) await confirmParkStopAndRecover(db, scaffold);
        expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "deliverable",
        });
        await expectCurrentResultAttempt(db, scaffold.taskId, attempt.attemptId);
        await db.transaction((tx) => verifyTaskLifecycleProjection(tx, scaffold.taskId));
        const topology = await createValidatorTopology(db, scaffold, { count: 1 });
        const validator = topology.validators[0];
        if (!validator) throw new Error("validator missing");
        await seedValidationRound(db, scaffold, {
          target: { targetKind: "result", ...attempt },
          passes: [
            {
              kind: "result",
              status: "running",
              requestedRoleId: validator.roleId,
              requestedRoleSlug: validator.roleName,
              validatorAgentId: validator.agent.id,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "goalie",
              requestedByAgentId: scaffold.coordinator.id,
            },
          ],
        });
        expect(await sweepObsoleteValidationRounds(db)).toEqual({ repairedRoundIds: [] });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["regular", "goal"] as const)(
    "parks a settled validator in a %s task without spending a rest cycle dreaming it",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: true,
          coordinatorState: "idle",
          workerState: "idle",
          taskNumber: 2211,
          taskSlug: "result-review-validator-park",
        });
        const validatorId = scaffold.worker?.id;
        if (validatorId === undefined) throw new Error("expected a worker agent to make validator");
        await db
          .update(roles)
          .set({ isValidator: true })
          .where(eq(roles.id, scaffold.workerRoleId));
        const attempt = await seedResultReview(db, scaffold, "validator");
        await updateTaskPolicy(db, scaffold.taskId, { kind });
        if (kind === "goal")
          await db
            .update(agents)
            .set({ lastDreamCompletedAt: null })
            .where(eq(agents.id, scaffold.coordinator.id));
        const [task] = await db
          .select({ runtimeId: tasks.runtimeId })
          .from(tasks)
          .where(eq(tasks.id, scaffold.taskId));
        // No `lastDreamCompletedAt`: a validator never stamps one, so the rest
        // cycle has to know from the role that it is owed nothing.
        await db
          .update(agents)
          .set({
            state: "idle",
            pid: 4401,
            runtimeId: task?.runtimeId ?? null,
            turnIncarnationId: INCARNATION,
            lastDreamCompletedAt: null,
          })
          .where(eq(agents.id, validatorId));
        await db.update(tasks).set({ updatedAt: LONG_AGO }).where(eq(tasks.id, scaffold.taskId));

        expect(await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps())).toMatchObject({
          phase: "parked",
        });
        const [validator] = await db.select().from(agents).where(eq(agents.id, validatorId));
        expect(validator?.dreamingRequestedAt).toBeNull();
        expect(validator?.lastDreamCompletedAt).toBeNull();
        expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
          assessMode: "dormant",
          deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
        });
        await expectCurrentResultAttempt(db, scaffold.taskId, attempt.attemptId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retains the exact Result owner when an exact exit resolves a lost stop acknowledgement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2210,
        taskSlug: "result-review-dormancy-wake",
      });
      const attempt = await seedResultReview(db, scaffold, "wake");

      expect(await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps())).toMatchObject({
        phase: "parked",
      });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      await expectCurrentResultAttempt(db, scaffold.taskId, attempt.attemptId);

      expect(
        await db.transaction((tx) => wakeConversationalTaskInTransaction(tx, scaffold.taskId, NOW)),
      ).toMatchObject({ resumed: false });
      const actionId = await memberWakeAction(db, scaffold);
      expect(
        await deliverOrQueueToAgent(db, {
          kind: "user_chat",
          taskId: scaffold.taskId,
          targetAgentId: scaffold.coordinator.id,
          payload: "review result",
          interruptAfterInput: false,
          notificationId: "result-review-member-wake",
          triggeringEventId: actionId,
          recordSystemInput: false,
          forceQueue: true,
        }),
      ).toEqual({ outcome: "queued" });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      await confirmParkStopAndRecover(db, scaffold);
      const woken = await resolveTaskState(db, scaffold.taskId);
      expect(woken).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        attention: ["deliverable_review"],
        mode: [],
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      if (!woken) throw new Error("task state missing after wake");

      await acceptResultAttempt(db, {
        taskId: scaffold.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        decision: "accept",
        commandId: "accept-after-result-review-wake",
        expectedRevision: woken.revision,
        expectedCycle: woken.cycle,
      });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes a parked review whose stop died with its runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2224,
        taskSlug: "result-dormancy-dead-stop",
      });
      await seedResultReview(db, scaffold, "dead-stop");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      // The lost-runtime sweep killed the park stop and the process is gone;
      // no exit was ever recorded for it.
      const [stop] = await db
        .update(taskEffects)
        .set({
          state: "dead",
          attemptState: "dispatched",
          dispatchedAt: NOW,
          lastError: "runtime lost the target process",
        })
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        )
        .returning();
      if (!stop) throw new Error("park stop effect missing");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, scaffold.coordinator.id));

      const actionId = await memberWakeAction(db, scaffold, "wake after a dead stop");
      await deliverOrQueueToAgent(db, {
        kind: "user_chat",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "wake after a dead stop",
        interruptAfterInput: false,
        notificationId: "dead-stop-result-wake",
        triggeringEventId: actionId,
        recordSystemInput: false,
        forceQueue: true,
      });
      await expectWokeThroughParkStop(db, scaffold);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
      expect(await db.select().from(taskEffects).where(eq(taskEffects.id, stop.id))).toMatchObject([
        { state: "dead" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("wakes once through an unconfirmed park stop whatever exits another identity reports", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2215,
        taskSlug: "result-dormancy-stale-exits",
      });
      await seedResultReview(db, scaffold, "stale-exits");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      const [stop] = await db
        .update(taskEffects)
        .set({
          state: "ambiguous",
          attemptState: "dispatched",
          dispatchedAt: NOW,
          ambiguousAt: NOW,
        })
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_stop")),
        )
        .returning();
      if (!stop) throw new Error("park stop effect missing");

      const actionId = await memberWakeAction(db, scaffold, "input wakes past stale exits");
      await deliverOrQueueToAgent(db, {
        kind: "user_chat",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "input wakes past stale exits",
        interruptAfterInput: false,
        notificationId: "stale-exit-result-wake",
        triggeringEventId: actionId,
        recordSystemInput: false,
        forceQueue: true,
      });
      const [repair] = await db
        .select({ payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
        );
      const repairKey =
        repair?.payload &&
        typeof repair.payload === "object" &&
        "repairKey" in repair.payload &&
        typeof repair.payload.repairKey === "string"
          ? repair.payload.repairKey
          : null;
      if (!repairKey) throw new Error("wake repair missing");
      const owner = (
        await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id)).limit(1)
      )[0];
      if (!owner?.runtimeId || !owner.turnIncarnationId || !owner.lastLifecycleEventId) {
        throw new Error("parked coordinator identity missing");
      }

      let lifecycleHead = owner.lastLifecycleEventId;
      const staleIdentities = [
        {
          label: "runtime",
          runtimeId: `${owner.runtimeId}-stale`,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: owner.turnIncarnationId,
        },
        {
          label: "generation",
          runtimeId: owner.runtimeId,
          executionGeneration: owner.executionGeneration + 1,
          spawnIncarnationId: owner.turnIncarnationId,
        },
        {
          label: "incarnation",
          runtimeId: owner.runtimeId,
          executionGeneration: owner.executionGeneration,
          spawnIncarnationId: "00000000-0000-4000-8000-000000000099",
        },
      ];
      for (const stale of staleIdentities) {
        const appended = await db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: scaffold.taskId,
            agentId: owner.id,
            dedupeKey: `test:stale-result-exit:${stale.label}:${scaffold.taskId}`,
            previousLifecycleEventId: lifecycleHead,
            source: "runtime",
            payload: {
              type: "AgentLifecycleExited",
              agentId: owner.id,
              runtimeId: stale.runtimeId,
              executionGeneration: stale.executionGeneration,
              spawnIncarnationId: stale.spawnIncarnationId,
              exitCode: 0,
              signal: null,
              reason: "stopped",
            },
          }),
        );
        expect(appended.applied).toBe(false);
        lifecycleHead = appended.event.id;
      }
      // Input hands the in-flight park stop off: the wake starts without exit
      // evidence, and the unconfirmed stop stays unsettled bookkeeping.
      for (const outcome of ["recovered", "already_converged"])
        expect(
          await recoverDormantConversationWake(db, {
            taskId: scaffold.taskId,
            targetAgentId: scaffold.coordinator.id,
            repairKey,
          }),
        ).toBe(outcome);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
      expect(await db.select().from(taskEffects).where(eq(taskEffects.id, stop.id))).toMatchObject([
        { state: "ambiguous" },
      ]);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, scaffold.taskId),
              eq(taskEffects.effectKind, "runtime_wake"),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps input queued through a dormant review stop and drains after the assess wake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2214,
        taskSlug: "result-review-dormancy-delivery",
      });
      const attempt = await seedResultReview(db, scaffold, "delivery");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());

      const actionId = await memberWakeAction(db, scaffold, "member review input");
      await deliverOrQueueToAgent(db, {
        kind: "review_notice",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "ambient CI status",
        interruptAfterInput: false,
        notificationId: "ambient-result-review-delivery",
        forceQueue: true,
      });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
        attention: ["deliverable_review"],
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      await expectCurrentResultAttempt(db, scaffold.taskId, attempt.attemptId);

      await deliverOrQueueToAgent(db, {
        kind: "user_chat",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "member review input",
        interruptAfterInput: false,
        notificationId: "authorized-result-review-delivery",
        triggeringEventId: actionId,
        recordSystemInput: false,
        forceQueue: true,
      });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      await confirmParkStopAndRecover(db, scaffold);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        attention: ["deliverable_review"],
        mode: [],
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      const queued = await db
        .select({ notificationId: pendingAgentInputs.notificationId })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(queued.map((row) => row.notificationId).sort()).toEqual([
        "ambient-result-review-delivery",
        "authorized-result-review-delivery",
      ]);

      await db
        .update(agents)
        .set({
          state: "idle",
          pid: 4402,
          intentionalStopAt: null,
          stopReason: null,
          turnIncarnationId: "00000000-0000-4000-8000-000000000114",
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      await expect(dispatchPendingInputsForAgent(db, scaffold.coordinator.id)).resolves.toBe(
        "sent",
      );
      const drained = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(drained).toHaveLength(2);
      expect(drained.every((row) => row.dispatchClaimedAt instanceof Date)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("runs the conversation wake repair and dispatches its runtime wake without a scheduler pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2219,
        taskSlug: "result-review-eager-wake",
      });
      await seedResultReview(db, scaffold, "eager-wake");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      await confirmParkStopExited(db, scaffold);
      const actionId = await memberWakeAction(db, scaffold, "reject notice");
      await deliverOrQueueToAgent(db, {
        kind: "user_chat",
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "reject notice",
        interruptAfterInput: false,
        notificationId: "eager-wake-delivery",
        triggeringEventId: actionId,
        recordSystemInput: false,
        forceQueue: true,
      });
      await ensurePendingInputsDrainable(db, scaffold.coordinator.id);
      // The committed revive owner dispatches outside the requesting drain.
      await flushBackgroundWork();

      const effects = await db
        .select({
          kind: taskEffects.effectKind,
          state: taskEffects.state,
          attempts: taskEffects.attempts,
        })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, scaffold.taskId),
            inArray(taskEffects.effectKind, ["db_repair", "runtime_wake"]),
          ),
        );
      expect(effects.find((effect) => effect.kind === "db_repair")?.state).toBe("succeeded");
      const wake = effects.find((effect) => effect.kind === "runtime_wake");
      expect(wake?.attempts).toBeGreaterThan(0);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["message", "manual Start"] as const)(
    "reuses a repair that settled without waking when %s arrives",
    async (trigger) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
        await seedResultReview(db, s, "wake-after-retirement");
        await runDormancySweepForTask(db, s.taskId, dormancyDeps());
        await confirmParkStopExited(db, s);

        const rowId = ulid();
        await db.insert(pendingAgentInputs).values({
          id: rowId,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          kind: "user_chat",
          payload: "Input-backed wake fixture",
        });
        const armed = await db.transaction((tx) =>
          wakeConversationalTaskInTransaction(tx, s.taskId, new Date(), { pendingInputId: rowId }),
        );
        if (!armed.attemptId) throw new Error("missing wake repair");

        // A persisted input-backed repair whose only remaining demand is a
        // synthetic reminder exercises the dispatcher, not a direct repair call.
        await db
          .update(pendingAgentInputs)
          .set({
            kind: "incomplete_todos_nudge",
            payload: "You have an incomplete todo.",
            dispatchGuard: { kind: "nudge", nudgeKind: "incomplete_todos_nudge" },
          })
          .where(eq(pendingAgentInputs.id, rowId));
        const repair = {
          taskId: s.taskId,
          agentId: s.coordinator.id,
          repairEffectId: armed.attemptId,
        };
        const readEffects = () =>
          db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, s.taskId),
                inArray(taskEffects.effectKind, ["db_repair", "runtime_wake"]),
              ),
            );
        await dispatchDormantWakeRepair(db, repair);
        expect(await readEffects()).toMatchObject([
          {
            id: repair.repairEffectId,
            state: "succeeded",
            result: null,
          },
        ]);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId)),
        ).toHaveLength(0);
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ assessMode: "dormant" });

        const text = "Please continue the review.";
        if (trigger === "message") {
          const eventId = await memberWakeAction(db, s, text);
          await deliverOrQueueToAgent(db, {
            kind: "user_chat",
            taskId: s.taskId,
            targetAgentId: s.coordinator.id,
            payload: text,
            interruptAfterInput: false,
            notificationId: "wake-after-retirement",
            triggeringEventId: eventId,
            recordSystemInput: false,
            forceQueue: true,
          });
          await ensurePendingInputsDrainable(db, s.coordinator.id);
        } else {
          await requestBrowserAgentRespawn(db, {
            projectId: s.projectId,
            taskId: s.taskId,
            agentId: s.coordinator.id,
            userId: s.userId,
            commandId: ulid(),
          });
        }
        await flushBackgroundWork();
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "assess",
          assessMode: "deliverable",
        });
        const effects = await readEffects();
        const wakes = effects.filter((effect) => effect.effectKind === "runtime_wake");
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.attempts).toBeGreaterThan(0);
        expect(effects.filter((effect) => effect.effectKind === "db_repair")).toMatchObject([
          {
            id: repair.repairEffectId,
            state: "succeeded",
            result: { childEffectId: wakes[0]?.id },
          },
        ]);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskResumed"))),
        ).toHaveLength(1);
        if (trigger === "message") {
          // Runtime wake creation and the first live Idle are separate facts.
          await db
            .update(agents)
            .set({
              state: "idle",
              pid: 4403,
              intentionalStopAt: null,
              stopReason: null,
            })
            .where(eq(agents.id, s.coordinator.id));
          const sent = () =>
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(
                ([, command]) => command.type === "SendInput" && command.text === text,
              );
          await expect(dispatchPendingInputsForAgent(db, s.coordinator.id)).resolves.toBe("sent");
          await dispatchPendingInputsForAgent(db, s.coordinator.id);
          expect(sent()).toHaveLength(1);
        }
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("resumes exact Result work when changes are requested while parked", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2211,
        taskSlug: "result-review-dormancy-changes",
      });
      const attempt = await seedResultReview(db, scaffold, "changes");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      const parked = await resolveTaskState(db, scaffold.taskId);
      if (!parked) throw new Error("task state missing after park");

      expect(parked.availableActions.map((action) => action.kind)).toEqual(
        expect.arrayContaining(["accept_deliverable", "reject_deliverable"]),
      );
      // The park stopped the coordinator and the runtime confirmed the exit,
      // so the feedback has to bring the coordinator back.
      await confirmParkStopExited(db, scaffold);

      await requestResultChangesAs(db, {
        taskId: scaffold.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        feedback: "Please revise the durable answer",
        commandId: "changes-while-result-review-parked",
        expectedRevision: parked.revision,
        expectedCycle: parked.cycle,
      });
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "execute",
        assessMode: "none",
        deliverableReviewOwner: null,
      });
      const [row] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attempt.attemptId));
      expect(row?.state).toBe("changes_requested");
      expect(
        await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, scaffold.taskId)),
      ).toHaveLength(0);
      expect((await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId)))[0]).toMatchObject(
        { dormantReleasedAt: null, dormancyStartedAt: null, dormancyBlockedReason: null },
      );
      const feedback = await db
        .select({
          notificationId: pendingAgentInputs.notificationId,
          targetAgentId: pendingAgentInputs.targetAgentId,
          payload: pendingAgentInputs.payload,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId));
      expect(feedback).toHaveLength(1);
      expect(feedback[0]).toMatchObject({
        targetAgentId: scaffold.coordinator.id,
        payload: "Please revise the durable answer",
      });
      expect(feedback[0]?.notificationId).toMatch(/^browser-result-feedback:/);
      const [coordinatorRow] = await db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      expect(
        await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, scaffold.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
              eq(
                taskEffects.target,
                `${String(scaffold.coordinator.id)}:${String(coordinatorRow?.executionGeneration ?? 0)}`,
              ),
            ),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a legacy wake after another path resumes the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2221,
        taskSlug: "legacy-wake-converged",
      });
      const attempt = await seedResultReview(db, scaffold, "legacy-wake-converged");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      const parked = await resolveTaskState(db, scaffold.taskId);
      if (!parked) throw new Error("task state missing after park");

      await expect(
        db.transaction((tx) => wakeConversationalTaskInTransaction(tx, scaffold.taskId, NOW)),
      ).resolves.toMatchObject({ resumed: false });
      const [repair] = await db
        .update(taskEffects)
        .set({ conversationWakeRequiresPendingInput: null })
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
        )
        .returning({ payload: taskEffects.payload });
      const repairKey =
        typeof repair?.payload === "object" &&
        repair.payload !== null &&
        "repairKey" in repair.payload &&
        typeof repair.payload.repairKey === "string"
          ? repair.payload.repairKey
          : null;
      if (repairKey === null) throw new Error("conversation wake repair missing");

      await requestResultChangesAs(db, {
        taskId: scaffold.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "user", id: scaffold.userId },
        feedback: "Resume through the review decision",
        commandId: "changes-converge-legacy-wake",
        expectedRevision: parked.revision,
        expectedCycle: parked.cycle,
      });
      await expect(
        recoverDormantConversationWake(db, {
          taskId: scaffold.taskId,
          targetAgentId: scaffold.coordinator.id,
          repairKey,
        }),
      ).resolves.toBe("already_converged");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { label: "rowless", requiresPendingInput: false },
    { label: "input-backed", requiresPendingInput: true },
  ])(
    "settles a stale-episode $label wake without resuming or spawning",
    async ({ requiresPendingInput }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          coordinatorState: "idle",
          taskNumber: requiresPendingInput ? 2223 : 2222,
          taskSlug: requiresPendingInput ? "stale-input-conversation-wake" : "stale-rowless-wake",
        });
        await seedResultReview(
          db,
          scaffold,
          requiresPendingInput ? "stale-input-backed" : "stale-rowless",
        );
        await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
        const [episode] = await db
          .select()
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, scaffold.taskId));
        if (episode === undefined) throw new Error("dormant episode missing");

        if (requiresPendingInput) {
          const pendingInputId = ulid();
          await db.insert(pendingAgentInputs).values({
            id: pendingInputId,
            taskId: scaffold.taskId,
            targetAgentId: scaffold.coordinator.id,
            payload: "input admitted for the current episode",
            kind: "review_notice",
          });
          await expect(
            ensureAgentRunningForPendingInput(db, pendingInputId),
          ).resolves.toMatchObject({ verdict: "deferred" });
        } else {
          await expect(
            db.transaction((tx) => wakeConversationalTaskInTransaction(tx, scaffold.taskId, NOW)),
          ).resolves.toMatchObject({ resumed: false });
        }

        const [repair] = await db
          .select({
            id: taskEffects.id,
            requiresPendingInput: taskEffects.conversationWakeRequiresPendingInput,
          })
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
          );
        if (repair === undefined) throw new Error("conversation wake repair missing");
        expect(repair.requiresPendingInput).toBe(requiresPendingInput);
        const [coordinator] = await db
          .select({ executionGeneration: agents.executionGeneration })
          .from(agents)
          .where(eq(agents.id, scaffold.coordinator.id));
        if (coordinator === undefined) throw new Error("coordinator missing");
        const staleRepairKey = repairKeyForEpisode(
          scaffold.coordinator.id,
          coordinator.executionGeneration,
          "ended-dormant-episode",
        );
        await db
          .update(taskEffects)
          .set({ payload: { repairKey: staleRepairKey } })
          .where(eq(taskEffects.id, repair.id));
        await confirmParkStopExited(db, scaffold);

        const resumedBefore = await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "TaskResumed")));
        const spawnedBefore = await db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, scaffold.taskId),
              eq(events.eventType, "AgentLifecycleSpawnRequested"),
            ),
          );

        await expect(
          recoverDormantConversationWake(db, {
            taskId: scaffold.taskId,
            targetAgentId: scaffold.coordinator.id,
            repairKey: staleRepairKey,
          }),
        ).resolves.toBe("already_converged");
        // Input hands the park stop off, so the input-backed wake already ran
        // for the current episode; the stale replay adds nothing to it.
        await expect(resolveTaskState(db, scaffold.taskId)).resolves.toMatchObject({
          phase: "assess",
          assessMode: requiresPendingInput ? "deliverable" : "dormant",
        });
        await expect(
          db
            .select({ id: events.id })
            .from(events)
            .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "TaskResumed"))),
        ).resolves.toHaveLength(resumedBefore.length);
        await expect(
          db
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.taskId, scaffold.taskId),
                eq(events.eventType, "AgentLifecycleSpawnRequested"),
              ),
            ),
        ).resolves.toHaveLength(spawnedBefore.length);
        await expect(
          db
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, scaffold.taskId),
                eq(taskEffects.effectKind, "runtime_wake"),
              ),
            ),
        ).resolves.toHaveLength(requiresPendingInput ? 1 : 0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "accepts a parked deliverable review without waking the coordinator (optional conversation=%s)",
    async (checkpoint) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          coordinatorState: "idle",
          taskNumber: 2215,
          taskSlug: "result-review-dormancy-accept",
        });
        const attempt = await seedResultReview(db, scaffold, "accept");
        if (checkpoint) {
          const [task] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
          if (!task) throw new Error("Task policy missing");
          await updateTaskPolicy(db, scaffold.taskId, {
            executionPolicy: {
              ...task.executionPolicy,
              retention: "conversation",
              resultRequirement: "optional",
            },
          });
        }
        await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
        const parked = await resolveTaskState(db, scaffold.taskId);
        if (!parked) throw new Error("task state missing after park");
        expect(parked).toMatchObject({
          phase: "assess",
          assessMode: "dormant",
          attention: ["deliverable_review"],
          deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
        });
        expect(parked.availableActions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "accept_deliverable",
              ownerKind: "result",
              ownerId: attempt.attemptId,
            }),
            expect.objectContaining({
              kind: "reject_deliverable",
              ownerKind: "result",
              ownerId: attempt.attemptId,
            }),
          ]),
        );

        const input = {
          taskId: scaffold.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actor: { kind: "user" as const, id: scaffold.userId },
          decision: "accept" as const,
          commandId: "accept-while-result-review-parked",
          expectedRevision: parked.revision,
          expectedCycle: parked.cycle,
        };
        await acceptResultAttempt(db, input);
        expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
          phase: checkpoint ? "execute" : "closed",
          outcome: checkpoint ? null : "success",
          deliverableReviewOwner: null,
        });
        const settled = {
          events: await db.select().from(events).where(eq(events.taskId, scaffold.taskId)),
          effects: await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, scaffold.taskId)),
        };
        await acceptResultAttempt(db, input);
        expect({
          events: await db.select().from(events).where(eq(events.taskId, scaffold.taskId)),
          effects: await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.taskId, scaffold.taskId)),
        }).toEqual(settled);
        if (checkpoint) {
          expect(settled.events.some((event) => event.eventType === "TaskCompleted")).toBe(false);
          expect(
            settled.effects.some(
              (effect) =>
                effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake",
            ),
          ).toBe(false);
        }
        const [row] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, attempt.attemptId));
        expect(row?.state).toBe("accepted");
        expect(
          await db
            .select()
            .from(taskDormantEpisodeOwners)
            .where(eq(taskDormantEpisodeOwners.taskId, scaffold.taskId)),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("admits a browser validation on a parked review and its assignment wakes the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2216,
        taskSlug: "result-review-dormancy-wake",
      });
      const attempt = await seedResultReview(db, scaffold, "member-wake");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      const parked = await resolveTaskState(db, scaffold.taskId);
      expect(parked).toMatchObject({ phase: "assess", assessMode: "dormant" });
      await createValidatorTopology(db, scaffold, { count: 1 });
      expect(parked?.availableActions.map((action) => action.kind)).not.toContain("wake_dormant");
      const caller = taskOrchestrationRouter.createCaller(memberContext(db, scaffold));

      const request = {
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "retry-validation-while-parked",
      };
      const admitted = await caller.retryResultValidation(request);
      expect(admitted).toMatchObject({ ok: true, status: "started" });
      const validationId = admitted.validationId;
      if (validationId === null) throw new Error("validation was not admitted");
      expect(await caller.retryResultValidation(request)).toEqual(admitted);

      const [pass] = await db
        .select({ status: validations.status, validatorAgentId: validations.validatorAgentId })
        .from(validations)
        .where(eq(validations.id, validationId));
      expect(pass?.status).toBe("running");
      if (pass?.validatorAgentId == null) throw new Error("validator agent missing");
      expect(
        await db.select({ id: agents.id }).from(agents).where(eq(agents.id, pass.validatorAgentId)),
      ).toHaveLength(1);

      // The admission's input hands the in-flight park stop off and wakes the
      // coordinator without waiting for the stopped process to exit.
      await expectWokeThroughParkStop(db, scaffold);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      await expectCurrentResultAttempt(db, scaffold.taskId, attempt.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a validation whose validator the park stopped and arms the conversation wake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2218,
        taskSlug: "result-review-stopped-validator",
      });
      const attempt = await seedResultReview(db, scaffold, "stopped-validator");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      const topology = await createValidatorTopology(db, scaffold, { count: 1 });
      const validatorId = topology.validators[0]?.agent.id;
      if (validatorId === undefined) throw new Error("validator fixture missing");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, validatorId));
      const caller = taskOrchestrationRouter.createCaller(memberContext(db, scaffold));

      const admitted = await caller.retryResultValidation({
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        commandId: "retry-validation-stopped-validator",
      });
      expect(admitted).toMatchObject({ ok: true, status: "started" });
      if (admitted.validationId === null) throw new Error("validation was not admitted");
      const [pass] = await db
        .select({ status: validations.status, validatorAgentId: validations.validatorAgentId })
        .from(validations)
        .where(eq(validations.id, admitted.validationId));
      expect(pass).toEqual({ status: "running", validatorAgentId: validatorId });
      const [assignment] = await db
        .select({ targetAgentId: pendingAgentInputs.targetAgentId })
        .from(pendingAgentInputs)
        .where(
          eq(pendingAgentInputs.notificationId, `validation:${admitted.validationId}:assignment`),
        );
      expect(assignment?.targetAgentId).toBe(validatorId);
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
          ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a validator mention on a parked review and its assignment wakes the coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2217,
        taskSlug: "result-review-dormancy-mention",
      });
      const attempt = await seedResultReview(db, scaffold, "mention-wake");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      const topology = await createValidatorTopology(db, scaffold, { count: 1 });
      const member = topology.validators[0];
      if (!member) throw new Error("validator missing");
      const [validator] = await db.select().from(agents).where(eq(agents.id, member.agent.id));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
      if (!validator || !task) throw new Error("fixture rows missing");

      expect(
        await requestUserValidation(db, {
          task,
          validator,
          text: "check the parked Result",
          commandId: "mention-while-parked",
          eventId: "ev-mention-while-parked",
          userId: scaffold.userId,
        }),
      ).toMatchObject({ kind: "started", validation: "result" });
      const passes = await db
        .select({ status: validations.status, validatorAgentId: validations.validatorAgentId })
        .from(validations)
        .where(eq(validations.taskId, scaffold.taskId));
      expect(passes).toEqual([{ status: "running", validatorAgentId: validator.id }]);
      // The assignment's background wake hands the in-flight park stop off.
      await expectWokeThroughParkStop(db, scaffold);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      await expectCurrentResultAttempt(db, scaffold.taskId, attempt.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("routes a worker-addressed dormant row to the conversation wake owner and leaves it on its worker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2217,
        taskSlug: "result-review-stamped-wake",
      });
      const attempt = await seedResultReview(db, scaffold, "stamped-wake");
      await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
      const [episode] = await db
        .select()
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, scaffold.taskId));
      if (episode === undefined) throw new Error("dormant episode missing");
      const [worker] = await db
        .insert(agents)
        .values({
          taskId: scaffold.taskId,
          roleId: scaffold.workerRoleId,
          state: "unknown",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "/worktrees/deferred-wake-worker",
          branchName: "deferred-wake-worker",
          wireName: "worker_1",
          instanceIndex: 2,
        })
        .returning();
      if (worker === undefined) throw new Error("worker missing");
      const pendingInputId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: pendingInputId,
        taskId: scaffold.taskId,
        targetAgentId: worker.id,
        payload: "wake the parked review",
        kind: "review_notice",
      });
      const nestedNoticeId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: nestedNoticeId,
        taskId: scaffold.taskId,
        targetAgentId: worker.id,
        payload: "nested descendant progress",
        kind: "review_notice",
      });
      await confirmParkStopExited(db, scaffold);
      await expect(ensureAgentRunningForPendingInput(db, pendingInputId)).resolves.toMatchObject({
        verdict: "deferred",
        wakeOwnerAgentId: scaffold.coordinator.id,
      });
      // The root handle runs the coordinator's conversation wake repair before
      // returning. The worker gets no spawn owner of its own until that wake.
      const repairs = await db
        .select({ state: taskEffects.state, payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
        );
      expect(repairs).toMatchObject([
        {
          state: "succeeded",
          payload: { repairKey: expect.stringMatching(/^conversation_wake:/) as string },
        },
      ]);
      expect(
        (
          await db
            .select({ target: taskEffects.target })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, scaffold.taskId),
                eq(taskEffects.effectKind, "agent_spawn_request"),
              ),
            )
        ).map((effect) => effect.target),
      ).not.toContain(`${String(scaffold.coordinator.id)}:0`);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      const [recovered] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      if (recovered === undefined) throw new Error("recovered coordinator missing");
      const [wake] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "runtime_wake")),
        );
      expect(wake).toMatchObject({
        target: String(recovered.id),
        runtimeId: recovered.runtimeId,
        agentId: String(recovered.id),
        executionGeneration: recovered.executionGeneration,
        spawnIncarnationId: recovered.turnIncarnationId,
      });
      await expect(
        db
          .select({ id: pendingAgentInputs.id, targetAgentId: pendingAgentInputs.targetAgentId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, pendingInputId)),
      ).resolves.toEqual([{ id: pendingInputId, targetAgentId: worker.id }]);
      await expect(
        db
          .select({ id: pendingAgentInputs.id, targetAgentId: pendingAgentInputs.targetAgentId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, nestedNoticeId)),
      ).resolves.toEqual([{ id: nestedNoticeId, targetAgentId: worker.id }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["open", "dormant", "deferred"] as const)(
    "suppresses an emitted reparented-child notice during %s wake cleanup",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          coordinatorState: "idle",
          taskNumber: 2219,
          taskSlug: "reparented-goal-child-wake",
        });
        await seedResultReview(db, scaffold, "reparented-goal-child");
        await updateTaskPolicy(db, scaffold.taskId, { kind: "goal" });
        const childTaskId = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id: childTaskId,
            projectId: scaffold.projectId,
            number: 2220,
            kind: "regular",
            workflowId: scaffold.workflowId,
            slug: "reparented-goal-child",
            title: "Child",
            content: "Child work",
            createdBy: scaffold.userId,
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:goal-child:${childTaskId}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: scaffold.projectId },
        });
        await installLegacyTaskStatusPreset(db, childTaskId, "running");
        await seedTaskOwners(db);
        if (mode !== "open") await runDormancySweepForTask(db, scaffold.taskId, dormancyDeps());
        // Linked after creation and parking: creating a goal child reopens the
        // parent's review, and a live goal child keeps the parent from parking.
        await updateTaskPolicy(db, childTaskId, {
          goalTaskId: scaffold.taskId,
          relatedTaskId: scaffold.taskId,
        });
        const pendingInputId = ulid();
        const inserted = await db.transaction((tx) =>
          insertPendingAgentInput(
            tx,
            {
              id: pendingInputId,
              taskId: scaffold.taskId,
              targetAgentId: scaffold.coordinator.id,
              payload: "child result is ready",
              kind: "goal_child_notice",
              sourceChildTaskId: childTaskId,
            },
            { emit: { kind: "review_notice" } },
          ),
        );
        expect(inserted.event?.eventType).toBe("SystemInput");
        if (mode === "deferred")
          await expect(
            ensureAgentRunningForPendingInput(db, pendingInputId),
          ).resolves.toMatchObject({
            verdict: "deferred",
          });
        await updateTaskPolicy(db, childTaskId, { goalTaskId: null, relatedTaskId: null });
        if (mode !== "deferred") {
          await expect(
            ensureAgentRunningForPendingInput(db, pendingInputId),
          ).resolves.toMatchObject({ verdict: "refused" });
        } else {
          await confirmParkStopExited(db, scaffold);

          const [repair] = await db
            .select({ payload: taskEffects.payload })
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
            );
          const repairKey =
            typeof repair?.payload === "object" &&
            repair.payload !== null &&
            "repairKey" in repair.payload &&
            typeof repair.payload.repairKey === "string"
              ? repair.payload.repairKey
              : null;
          if (repairKey === null) throw new Error("conversation wake repair missing");
          await expect(
            recoverDormantConversationWake(db, {
              taskId: scaffold.taskId,
              targetAgentId: scaffold.coordinator.id,
              repairKey,
            }),
          ).resolves.toBe("already_converged");
          // The woken process's committed spawn drains the queue, which drops the stale notice.
          await db
            .update(agents)
            .set({ state: "idle", pid: 4403 })
            .where(eq(agents.id, scaffold.coordinator.id));
          await dispatchPendingInputsForAgent(db, scaffold.coordinator.id);
        }
        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, pendingInputId)),
        ).toEqual([]);
        await expect(resolveTaskState(db, scaffold.taskId)).resolves.toMatchObject({
          phase: "assess",
          assessMode: mode === "dormant" ? "dormant" : "deliverable",
        });
        await ensureAgentRunningForPendingInput(db, pendingInputId);
        const suppressed = await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SystemInputSuppressed")),
          );
        expect(suppressed).toHaveLength(1);
        expect(suppressed[0]?.payload).toMatchObject({
          type: "SystemInputSuppressed",
          pendingInputId,
          systemInputEventIds: [inserted.event?.id],
          status: "not_delivered",
          reason: "dropped",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("converts a spawn request without changing its deliverable review", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
        taskNumber: 2218,
        taskSlug: "result-review-spawn-conversion",
      });
      const attempt = await seedResultReview(db, scaffold, "spawn-conversion");
      await db
        .update(agents)
        .set({ state: "unknown", pid: null, runtimeId: null, turnIncarnationId: null })
        .where(eq(agents.id, scaffold.coordinator.id));
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: scaffold.taskId,
        targetAgentId: scaffold.coordinator.id,
        payload: "review remains active",
        kind: "review_notice",
      });
      const armed = await armAgentSpawnRepairInTransaction(db, {
        taskId: scaffold.taskId,
        agentId: scaffold.coordinator.id,
        executionGeneration: 0,
      });
      if (armed === null) throw new Error("spawn request missing");
      const leaseToken = ulid();
      const [leased] = await db
        .update(taskEffects)
        .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
        .where(eq(taskEffects.id, armed.effectId))
        .returning();
      if (leased === undefined) throw new Error("leased request missing");

      const converted = await recoverAgentSpawn(db, {
        taskId: scaffold.taskId,
        identity: { agentId: scaffold.coordinator.id, executionGeneration: 0 },
        effect: leased,
      });
      expect(converted).toMatchObject({ outcome: "already_settled" });
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, scaffold.taskId),
              eq(taskEffects.effectKind, "runtime_spawn"),
            ),
          ),
      ).toHaveLength(1);
      expect(await resolveTaskState(db, scaffold.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
        deliverableReviewOwner: { kind: "result_attempt", id: attempt.attemptId },
      });
      expect(
        await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, attempt.attemptId)),
      ).toEqual([{ state: "submitted" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
