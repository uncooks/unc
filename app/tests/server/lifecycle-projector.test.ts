import { must } from "../helpers/assert";
import { armLifecycleEffectSets, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import {
  agentExecutionPausedSql,
  readTaskExecutionPaused,
  readTaskPauseApplicabilityTaskIds,
  assertTaskExecutionUnpaused,
} from "@/server/task-state/pause-policy";
import {
  runtimeCommittedAgentIdsSql,
  runtimeCommittedAgentSql,
} from "@/server/task-state/runtime-occupancy-sql";
import {
  admitRuntimeLiveTransitions,
  lockRuntimeCapacity,
  reserveRuntimeSlotsAllOrNothing,
} from "@/server/task-state/runtime-capacity";
import { activeAgentsUnconfirmedProcessOwnersQuery } from "@/server/task-state/seams/runtime-reconciliation";
import * as slotWake from "@/server/task-state/runtime-slot-wake";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import {
  OwnerContext,
  lockAgentOwnersBatch,
  lockTaskOwnersBatch,
  lockTaskOwnerRow,
  lockTaskAppendOwner,
  readTaskAppendPreparation,
} from "@/server/task-state/owner-context";
import {
  lifecycleTaskPrefixFromLockedRows,
  lockLifecycleTaskPrefix,
  withAgentLifecycleOwner,
  type LockedLifecycleTaskPrefix,
} from "@/server/lifecycle/owner-locks";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agentLifecycleEventPayloadSchema,
  type TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import {
  agents,
  events,
  plans,
  projectSerials,
  taskPlanCycleClaims,
  taskDormantEpisodeOwners,
  taskStates,
  runtimes,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
} from "@/server/db/schema";
import { LifecycleCorruptionError } from "@/server/lifecycle/reducer";
import {
  appendAndProjectAgentLifecycle,
  isObservationOnlyAgentReduction,
  appendAndProjectTaskLifecycle,
  LifecycleDedupeConflictError,
  LifecycleDuplicateError,
  LifecyclePredecessorConflictError,
  LifecycleProjectionMismatchError,
  loadAgentLifecycleDedupeWinner,
  loadTaskLifecycleDedupeWinner,
  rebuildAgentLifecycleProjection,
  rebuildTaskLifecycleProjection,
  verifyAgentLifecycleProjection,
  verifyTaskLifecycleProjection,
  type TaskLifecycleOwnerSnapshot,
  appendAndProjectAgentStopBatch,
  type AgentStopBatchInput,
} from "@/server/lifecycle/projector";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

const taskOwners = (overrides: Partial<TaskLifecycleOwnerSnapshot> = {}) => ({
  currentPlanId: null,
  activePlanValidationRoundId: null,
  currentResultId: null,
  currentResultAttemptId: null,
  activeResultValidationRoundId: null,
  currentRepositoryHead: null,
  ...overrides,
});

function noTaskOwners() {
  return Promise.resolve(taskOwners());
}

async function taskLifecycleHead(db: TestDb, taskId: string): Promise<string> {
  const [state] = await db
    .select({ head: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId));
  if (!state?.head) throw new Error("task lifecycle baseline missing");
  return state.head;
}

describe("transaction-only lifecycle append and projection", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let fixture: ScaffoldResult;
  let runtimeId: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    ({ runtimeId } = await createTestRuntime(db, {
      accountId: crypto.randomUUID(),
    }));
    fixture = await scaffoldTask(db, {
      taskNumber: 6451,
      taskSlug: "lifecycle-projector",
      taskStatus: "created",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withoutLifecycle: true,
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("classifies reconciled observations by their actual projection delta", async () => {
    const f = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "unknown" });
    const row = must(
      (await db.select().from(agents).where(eq(agents.id, f.coordinator.id)))[0],
      "agent",
    );
    const spawnIncarnationId = crypto.randomUUID();
    const now = new Date();
    const subject = {
      ...row,
      runtimeId,
      turnIncarnationId: spawnIncarnationId,
      turnEpoch: 0,
      state: "idle" as const,
      pid: 42,
      runtimeIdleSince: now,
      stoppedAt: null,
    };
    const payload = {
      type: "AgentLifecycleReconciled" as const,
      agentId: subject.id,
      runtimeId,
      executionGeneration: subject.executionGeneration,
      spawnIncarnationId,
      state: "idle" as const,
      pid: 42,
      turnEpoch: 0,
      runtimeObservedState: "idle" as const,
      runtimeObservedAt: now.toISOString(),
      runtimeObservedTurnEpoch: 0,
    };
    expect(isObservationOnlyAgentReduction(subject, payload)).toBe(true);
    expect(isObservationOnlyAgentReduction(subject, { ...payload, pid: 43 })).toBe(false);
    expect(isObservationOnlyAgentReduction(subject, { ...payload, turnEpoch: 1 })).toBe(false);
    expect(
      isObservationOnlyAgentReduction(
        { ...subject, state: "unknown", pid: null, stoppedAt: new Date(now.getTime() - 1000) },
        {
          ...payload,
          state: "unknown",
          pid: null,
          turnEpoch: null,
          runtimeObservedState: "unknown",
          runtimeObservedTurnEpoch: null,
          processAbsent: true,
        },
      ),
    ).toBe(false);
  });

  it("batches canonical stops/effects and rolls back missing predecessors, duplicate members and stale authority", async () => {
    const subject = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: true,
      withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
      coordinatorState: "unknown",
      workerState: "unknown",
    });
    if (!subject.worker) throw new Error("missing worker");
    const agentIds = [subject.coordinator.id, subject.worker.id];
    for (const agentId of agentIds) {
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          previousLifecycleEventId: must(agent, "agent").lastLifecycleEventId,
          dedupeKey: `batch-request:${agentId}`,
          source: "user",
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId,
            runtimeId,
            executionGeneration: 1,
            spawnIncarnationId: crypto.randomUUID(),
          },
        }),
      );
    }
    for (const agentId of agentIds) {
      const agent = must(
        (await db.select().from(agents).where(eq(agents.id, agentId)))[0],
        "agent",
      );
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: `batch-spawned:${agentId}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId,
            runtimeId,
            executionGeneration: 1,
            spawnIncarnationId: agent.turnIncarnationId,
            pid: 100 + agentId,
            turnEpoch: 0,
          },
        }),
      );
    }
    const { db: observed, queries } = observeTestDatabase(pglite);
    const prepare = async (tx: Parameters<Parameters<TestDb["transaction"]>[0]>[0]) => {
      await lockLifecycleTaskPrefix(tx, subject.taskId);
      const owners = OwnerContext.open(tx);
      await lockTaskOwnersBatch(tx, owners, [subject.taskId]);
      const rows = await lockAgentOwnersBatch(tx, owners, agentIds, [subject.taskId]);
      const prefix = lifecycleTaskPrefixFromLockedRows(
        tx,
        { id: subject.taskId },
        { taskId: subject.taskId },
      );
      const inputs: AgentStopBatchInput[] = rows.map((agent, index) => ({
        taskId: subject.taskId,
        agentId: agent.id,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: `batch-stop:${agent.id}`,
        lockedTaskPrefix: prefix,
        stopReason: "task_paused",
        payload: {
          type: "AgentLifecycleStopRequested",
          agentId: agent.id,
          runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          reason: "task paused by user",
          ...(index ? { state: "unknown" as const } : {}),
        },
      }));
      return { owners, inputs };
    };
    await expect(
      observed.transaction(async (tx) => {
        const { owners, inputs } = await prepare(tx);
        must(inputs[1], "stop input").previousLifecycleEventId = ulid();
        await appendAndProjectAgentStopBatch(tx, owners, inputs);
      }),
    ).rejects.toBeInstanceOf(LifecyclePredecessorConflictError);
    await expect(
      observed.transaction(async (tx) => {
        const { owners, inputs } = await prepare(tx);
        const second = must(inputs[1], "stop input");
        const prior = await appendAndProjectAgentLifecycle(tx, {
          ...second,
          source: "user",
          subjectAlreadyLocked: true,
        });
        second.previousLifecycleEventId = prior.event.id;
        await appendAndProjectAgentStopBatch(tx, owners, inputs);
      }),
    ).rejects.toBeInstanceOf(LifecycleDuplicateError);
    expect(
      await db
        .select()
        .from(events)
        .where(
          inArray(
            events.dedupeKey,
            agentIds.map((id) => `batch-stop:${id}`),
          ),
        ),
    ).toHaveLength(0);
    await observed.transaction(async (tx) => {
      let { owners, inputs } = await prepare(tx);
      await tx.transaction(() => Promise.resolve());
      await expect(appendAndProjectAgentStopBatch(tx, owners, inputs)).rejects.toThrow(
        "acquired exact owners",
      );
      ({ owners, inputs } = await prepare(tx));
      const expected: { applied: boolean; projectionChanged: boolean }[] = [];
      const rollback = new Error("preview rollback");
      await expect(
        tx.transaction(async (child) => {
          for (const input of inputs) {
            const fact = await appendAndProjectAgentLifecycle(child, {
              ...input,
              source: "user",
              lockedTaskPrefix: lifecycleTaskPrefixFromLockedRows(
                child,
                { id: subject.taskId },
                { taskId: subject.taskId },
              ),
              subjectAlreadyLocked: true,
            });
            expected.push({ applied: fact.applied, projectionChanged: fact.projectionChanged });
          }
          throw rollback;
        }),
      ).rejects.toThrow(rollback);
      ({ owners, inputs } = await prepare(tx));
      queries.length = 0;
      const facts = await appendAndProjectAgentStopBatch(tx, owners, inputs);
      expect(
        facts.map((f) => ({ applied: f.applied, projectionChanged: f.projectionChanged })),
      ).toEqual(expected);
      expect(facts.every((f) => f.publicationIntent?.taskViewsChanged)).toBe(true);
      expect(queries.filter((q) => /insert into "events"/i.test(q.sql)).length).toBe(1);
      expect(queries.filter((q) => q.sql.startsWith('update "agents"')).length).toBe(1);
      const sets = await armLifecycleEffectSets(
        tx,
        facts.map((fact, index) => ({
          origin: { taskId: subject.taskId, lifecycleEventId: fact.event.id, originCycle: 0 },
          intents: preallocateEffectIntents([
            {
              kind: "runtime_stop",
              target: String(agentIds[index]),
              payload: { reason: "test" },
              runtimeOwner: {
                runtimeId,
                agentId: String(agentIds[index]),
                executionGeneration: 1,
                spawnIncarnationId:
                  must(inputs[index], "stop input").payload.spawnIncarnationId ?? undefined,
              },
            },
          ]),
        })),
      );
      expect(sets).toHaveLength(2);
      expect(sets.map((set) => must(set[0], "effect").originKey)).toEqual(
        facts.map((f) => `lifecycle:${f.event.id}`),
      );
    });
    const beforeFailure = await db.select().from(agents).where(inArray(agents.id, agentIds));
    await expect(
      observed.transaction(async (tx) => {
        const { owners, inputs } = await prepare(tx);
        for (const input of inputs) input.dedupeKey += ":effect-failure";
        const facts = await appendAndProjectAgentStopBatch(tx, owners, inputs);
        await armLifecycleEffectSets(
          tx,
          facts.map((fact, index) => ({
            origin: {
              taskId: subject.taskId,
              lifecycleEventId:
                index === 0
                  ? fact.event.id
                  : (must(beforeFailure[index], "agent").lastLifecycleEventId ?? fact.event.id),
              originCycle: 0,
            },
            intents: preallocateEffectIntents([
              {
                kind: "runtime_stop",
                target: String(agentIds[index]),
                payload: { reason: "changed semantic payload" },
                runtimeOwner: {
                  runtimeId,
                  agentId: String(agentIds[index]),
                  executionGeneration: 1,
                  spawnIncarnationId:
                    must(inputs[index], "stop").payload.spawnIncarnationId ?? undefined,
                },
              },
            ]),
          })),
        );
      }),
    ).rejects.toThrow("Effect origin semantic conflict");
    expect(
      (await db.select().from(agents).where(inArray(agents.id, agentIds))).map(
        (a) => a.lastLifecycleEventId,
      ),
    ).toEqual(beforeFailure.map((a) => a.lastLifecycleEventId));
    expect(
      await db
        .select()
        .from(events)
        .where(
          inArray(
            events.dedupeKey,
            agentIds.map((id) => `batch-stop:${id}:effect-failure`),
          ),
        ),
    ).toHaveLength(0);
    const final = await db.select().from(agents).where(inArray(agents.id, agentIds));
    expect(final.every((a) => a.stopReason === "task_paused")).toBe(true);
    await expect(
      observed.transaction(async (tx) => {
        const { owners, inputs } = await prepare(tx);
        await appendAndProjectAgentStopBatch(tx, owners, inputs);
      }),
    ).rejects.toBeInstanceOf(LifecycleDuplicateError);
    await db.transaction(async (tx) => {
      for (const agentId of agentIds)
        await verifyAgentLifecycleProjection(tx, subject.taskId, agentId);
    });
  });

  it("counts durable admitted resume holds once and binds their exact successor", async () => {
    const { runtimeId } = await createTestRuntime(db, {
      accountId: crypto.randomUUID(),
    });
    await db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, runtimeId));
    const contender = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "unknown",
      taskStatus: "running",
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const subject = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "unknown",
      taskStatus: "running",
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const [agent] = await db.select().from(agents).where(eq(agents.id, subject.coordinator.id));
    if (!agent) throw new Error("missing fixture agent");
    const ownerId = ulid();
    await db.insert(taskAgentResumeOwners).values({
      id: ownerId,
      agentId: agent.id,
      taskId: subject.taskId,
      runtimeId,
      mode: "continue",
      state: "remembered",
      predecessorExecutionGeneration: agent.executionGeneration,
      predecessorSpawnIncarnationId: agent.turnIncarnationId,
      demandOrderId: ownerId,
      continueNotificationId: `pause-continue:${ownerId}`,
    });
    const occupancy = async () =>
      (await db.execute<{ id: number }>(runtimeCommittedAgentIdsSql({ runtimeId }))).rows.filter(
        (row) => row.id === agent.id,
      );
    expect(await occupancy()).toHaveLength(0);
    await db
      .update(taskAgentResumeOwners)
      .set({ state: "admitted", admittedAt: new Date(), admittedCommandId: "resume-1" })
      .where(eq(taskAgentResumeOwners.id, ownerId));
    expect(await occupancy()).toHaveLength(1);
    const [scalar] = (
      await db.execute<{ occupied: boolean }>(
        sql`SELECT ${runtimeCommittedAgentSql(sql`a`, new Date())} AS occupied FROM agents a WHERE a.id=${agent.id}`,
      )
    ).rows;
    expect(scalar?.occupied).toBe(true);
    await db.update(agents).set({ pid: 123 }).where(eq(agents.id, agent.id));
    expect(await occupancy()).toHaveLength(1);
    await db.update(agents).set({ pid: null }).where(eq(agents.id, agent.id));
    expect(await occupancy()).toHaveLength(1);
    const successor = crypto.randomUUID();
    await db.update(agents).set({ turnIncarnationId: successor }).where(eq(agents.id, agent.id));
    await db
      .update(taskAgentResumeOwners)
      .set({
        state: "launching",
        stopProvenAt: new Date(),
        stopProofId: "exit-proof",
        successorExecutionGeneration: agent.executionGeneration,
        successorSpawnIncarnationId: successor,
        launchEffectId: "launch-1",
      })
      .where(eq(taskAgentResumeOwners.id, ownerId));
    await db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, runtimeId);
      if (!runtime) throw new Error("missing runtime");
      const candidate = {
        agentId: agent.id,
        taskId: subject.taskId,
        runtimeId,
        nextRuntimeId: runtimeId,
        executionGeneration: agent.executionGeneration,
        wireName: agent.wireName,
        state: "unknown" as const,
        nextState: "working" as const,
      };
      await expect(
        admitRuntimeLiveTransitions(tx, {
          runtime,
          candidates: [candidate],
          capacity: { kind: "unreserved" },
        }),
      ).rejects.toThrow("task resume");
      await admitRuntimeLiveTransitions(tx, {
        runtime,
        candidates: [candidate],
        capacity: {
          kind: "task_resume_reservation",
          resumeOwnerId: ownerId,
          launchEffectId: "launch-1",
        },
      });
      expect(
        await reserveRuntimeSlotsAllOrNothing(tx, [{ runtimeId, agentIds: [agent.id] }]),
      ).toEqual({ ok: true });
      expect(
        await reserveRuntimeSlotsAllOrNothing(tx, [
          { runtimeId, agentIds: [contender.coordinator.id] },
        ]),
      ).toEqual({
        ok: false,
        runtimeId,
        reason: "insufficient_slots",
        free: 0,
        requested: 1,
      });
      await tx.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, runtimeId));
      expect(
        await reserveRuntimeSlotsAllOrNothing(tx, [
          { runtimeId, agentIds: [contender.coordinator.id] },
        ]),
      ).toEqual({ ok: true });
    });
    await db.delete(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, ownerId));
  });

  it("publishes replay-derived pause state and cross-task validator scope applicability", async () => {
    const subject = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    const target = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    const targetHead = await taskLifecycleHead(db, target.taskId);
    await db.transaction(async (tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: target.taskId,
        dedupeKey: "pause:target",
        previousLifecycleEventId: targetHead,
        source: "user",
        lockOwners: noTaskOwners,
        payload: { type: "TaskExecutionPaused", cycle: 1, userId: target.userId },
      }),
    );
    const [paused] = await db.select().from(taskStates).where(eq(taskStates.taskId, target.taskId));
    if (!paused) throw new Error("pause state missing");
    const ownerId = ulid();
    await db.insert(taskAgentResumeOwners).values({
      id: ownerId,
      agentId: subject.coordinator.id,
      taskId: subject.taskId,
      runtimeId,
      state: "remembered",
      mode: "continue",
      predecessorExecutionGeneration: 0,
      demandOrderId: ownerId,
      continueNotificationId: ownerId,
    });
    await db.insert(taskAgentPauseScopes).values({
      taskId: target.taskId,
      pauseEventId: paused.lastLifecycleEventId,
      resumeOwnerId: ownerId,
    });
    expect(
      await readTaskExecutionPaused(db, {
        taskId: subject.taskId,
        agentId: subject.coordinator.id,
      }),
    ).toBe(true);
    expect(
      await readTaskPauseApplicabilityTaskIds(db, {
        taskId: subject.taskId,
        agentId: subject.coordinator.id,
      }),
    ).toEqual([subject.taskId, target.taskId].sort());
    const [row] = (
      await db.execute<{ paused: boolean }>(
        sql`SELECT ${agentExecutionPausedSql(sql`${subject.coordinator.id}`)} AS paused`,
      )
    ).rows;
    expect(row?.paused).toBe(true);
    expect(() => {
      assertTaskExecutionUnpaused([{ pausedAt: paused.pausedAt }]);
    }).toThrow("Task paused by user.");
    await db.transaction((tx) => verifyTaskLifecycleProjection(tx, target.taskId));
    await db.delete(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, ownerId));
  });

  it("wakes runtime slots only on process-release proof, never disconnect or state alone", async () => {
    const subject = await scaffoldTask(db, {
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withoutLifecycle: true,
    });
    const agentId = subject.coordinator.id;
    const incarnation = crypto.randomUUID();
    const identity = {
      agentId,
      runtimeId,
      executionGeneration: 1,
      spawnIncarnationId: incarnation,
    };
    let head: string | null = null;
    const append = async (payload: AgentLifecycleEventPayload) => {
      const result = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          dedupeKey: crypto.randomUUID(),
          previousLifecycleEventId: head,
          source: "runtime",
          payload,
        }),
      );
      head = result.event.id;
      return result;
    };
    const wake = vi.spyOn(slotWake, "requestRuntimeSlotWake");
    try {
      await append({ type: "AgentLifecycleCreated", agentId, executionGeneration: 0 });
      await append({ type: "AgentLifecycleSpawnRequested", ...identity });
      await append({ type: "AgentLifecycleSpawned", ...identity, pid: 42, turnEpoch: 0 });
      await append({
        type: "AgentLifecycleStateChanged",
        ...identity,
        turnEpoch: 0,
        state: "errored",
        stateSource: "control_plane",
      });
      expect(wake).not.toHaveBeenCalled();
      await append({ type: "AgentLifecycleDisconnected", ...identity });
      expect(wake).not.toHaveBeenCalled();
      const [disconnected] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(disconnected?.processUnconfirmedIncarnationId).toBe(incarnation);
      expect(disconnected?.processUnconfirmedAt).toBeInstanceOf(Date);
      await append({
        type: "AgentLifecycleReconciled",
        ...identity,
        state: "unknown",
        pid: null,
        turnEpoch: null,
        runtimeObservedState: "unknown",
        runtimeObservedTurnEpoch: null,
        runtimeObservedAt: new Date().toISOString(),
      });
      expect(wake).not.toHaveBeenCalled();
      await append({
        type: "AgentLifecycleExited",
        ...identity,
        exitCode: 0,
        signal: null,
        reason: "stopped",
      });
      expect(wake).toHaveBeenCalledExactlyOnceWith(expect.anything(), runtimeId);
      const [released] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(released?.processUnconfirmedAt).toBeNull();
      expect(released?.processUnconfirmedIncarnationId).toBeNull();
      await append({ type: "AgentLifecycleSpawned", ...identity, pid: 43, turnEpoch: 0 });
      await append({ type: "AgentLifecycleDisconnected", ...identity });
      const discovered = await activeAgentsUnconfirmedProcessOwnersQuery(db, runtimeId);
      expect(
        discovered.some(
          (agent) => agent.id === agentId && agent.pid === null && agent.retryNotBefore === null,
        ),
      ).toBe(true);
      await append({
        type: "AgentLifecycleReconciled",
        ...identity,
        processAbsent: true,
        state: "unknown",
        pid: null,
        turnEpoch: null,
        runtimeObservedState: "unknown",
        runtimeObservedTurnEpoch: null,
        runtimeObservedAt: new Date().toISOString(),
      });
      expect(wake).toHaveBeenCalledTimes(2);
      const [absent] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(absent?.processUnconfirmedAt).toBeNull();
      await append({ type: "AgentLifecycleSpawned", ...identity, pid: 44, turnEpoch: 0 });
      await append({ type: "AgentLifecycleDisconnected", ...identity });
      await append({ type: "AgentLifecycleSpawnFailed", ...identity, error: "spawn cancelled" });
      expect(wake).toHaveBeenCalledTimes(3);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, subject.taskId, agentId));
    } finally {
      wake.mockRestore();
    }
  });

  it("allocates a plan claim once in one statement under its exact task owner", async () => {
    const subject = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    const observed = observeTestDatabase(pglite);
    await observed.db.transaction(async (tx) => {
      const owners = OwnerContext.open(tx);
      await lockTaskOwnerRow(tx, owners, subject.taskId, "no_key_update");
      const before = observed.queries.length;
      expect(await ensureTaskPlanCycleClaimTx(tx, subject.taskId, 1)).toBe(true);
      expect(await ensureTaskPlanCycleClaimTx(tx, subject.taskId, 1)).toBe(false);
      expect(observed.queries.length - before).toBe(2);
    });
    const [claim] = await db
      .select()
      .from(taskPlanCycleClaims)
      .where(eq(taskPlanCycleClaims.taskId, subject.taskId));
    const [counter] = await db
      .select()
      .from(projectSerials)
      .where(and(eq(projectSerials.projectId, subject.projectId), eq(projectSerials.kind, "plan")));
    expect(claim?.number).toBe(1);
    expect(counter?.value).toBe(1);
  });

  it.each(["fresh", "savepoint", "invalidated", "forged"] as const)(
    "uses only live one-use append facts: %s",
    async (mode) => {
      const subject = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        const owners = OwnerContext.open(tx);
        await lockTaskOwnerRow(tx, owners, subject.taskId, "no_key_update");
        const dedupeKey = `prepared:${mode}`;
        const prepared = await lockTaskAppendOwner(tx, owners, subject.taskId, dedupeKey, {
          allocateAgentId: true,
        });
        if (!prepared) throw new Error("append owner missing");
        if (mode === "savepoint") await tx.transaction(() => Promise.resolve());
        if (mode === "invalidated") owners.invalidate(tx, "taskState", subject.taskId, ["phase"]);
        const token = mode === "forged" ? { ...prepared } : prepared;
        const facts = readTaskAppendPreparation(tx, owners, subject.taskId, dedupeKey, token);
        expect(facts?.recorded).toBe(mode === "fresh" ? null : undefined);
        if (facts) {
          expect(facts.now).toBeInstanceOf(Date);
          expect(facts.allocatedAgentId).toBeGreaterThan(0);
        }
        const result = await appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          owners,
          appendOwner: token,
          previousLifecycleEventId: prepared.state.lastLifecycleEventId,
          dedupeKey,
          source: "system",
          payload: { type: "TaskPlanningStarted", cycle: 1 },
          lockOwners: noTaskOwners,
        });
        expect(result.applied).toBe(true);
        expect(
          observed.queries.filter(
            (q) =>
              q.sql.includes('from "task_states"') &&
              q.sql.includes('join "task_dormant_episode_owners"'),
          ),
        ).toHaveLength(mode === "fresh" ? 1 : 2);
      });
      await db.transaction((tx) => verifyTaskLifecycleProjection(tx, subject.taskId));
    },
  );

  it("appends a successor, duplicate, and obsolete task fact atomically", async () => {
    let effects = 0;
    const baseline = { event: { id: await taskLifecycleHead(db, fixture.taskId) } };

    const planning = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        dedupeKey: "planning",
        previousLifecycleEventId: baseline.event.id,
        source: "system",
        payload: { type: "TaskPlanningStarted", cycle: 1 },
        lockOwners: noTaskOwners,
        onApplied: () => {
          effects += 1;
          return Promise.resolve({ value: "planning", taskViewsChanged: false });
        },
      }),
    );
    expect(planning).toMatchObject({
      status: "inserted",
      applied: true,
      projectionChanged: true,
      appliedResult: "planning",
    });

    const [beforeDuplicate] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    await expect(
      db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: fixture.taskId,
          dedupeKey: "planning",
          previousLifecycleEventId: baseline.event.id,
          source: "system",
          payload: { type: "TaskPlanningStarted", cycle: 1 },
          lockOwners: noTaskOwners,
          onApplied: () => {
            effects += 1;
            return Promise.resolve({ value: undefined, taskViewsChanged: true });
          },
        }),
      ),
    ).rejects.toBeInstanceOf(LifecycleDuplicateError);
    const duplicateWinner = await loadTaskLifecycleDedupeWinner(db, {
      taskId: fixture.taskId,
      dedupeKey: "planning",
      source: "system",
      payload: { type: "TaskPlanningStarted", cycle: 1 },
    });
    await expect(
      db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: fixture.taskId,
          dedupeKey: "planning",
          previousLifecycleEventId: baseline.event.id,
          source: "user",
          payload: { type: "TaskPlanningStarted", cycle: 1 },
          lockOwners: noTaskOwners,
          onApplied: () => {
            effects += 1;
            return Promise.resolve({ value: undefined, taskViewsChanged: true });
          },
        }),
      ),
    ).rejects.toBeInstanceOf(LifecycleDuplicateError);
    await expect(
      loadTaskLifecycleDedupeWinner(db, {
        taskId: fixture.taskId,
        dedupeKey: "planning",
        source: "user",
        payload: { type: "TaskPlanningStarted", cycle: 1 },
      }),
    ).rejects.toBeInstanceOf(LifecycleDedupeConflictError);
    const [afterDuplicate] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    expect(duplicateWinner.id).toBe(planning.event.id);
    expect(afterDuplicate?.lastLifecycleEventId).toBe(beforeDuplicate?.lastLifecycleEventId);
    expect(afterDuplicate?.projectionUpdatedAt).toEqual(beforeDuplicate?.projectionUpdatedAt);

    const obsolete = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        dedupeKey: "future-cycle",
        previousLifecycleEventId: planning.event.id,
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: 2, planId: null },
        lockOwners: noTaskOwners,
        onApplied: () => {
          effects += 1;
          return Promise.resolve({ value: undefined, taskViewsChanged: true });
        },
      }),
    );
    expect(obsolete).toMatchObject({
      status: "inserted",
      applied: false,
      projectionChanged: false,
      publicationIntent: null,
    });
    expect(effects).toBe(1);
    const [afterObsolete] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    expect(afterObsolete).toMatchObject({
      phase: "plan",
      lastLifecycleEventId: obsolete.event.id,
    });
    expect(afterObsolete?.projectionUpdatedAt).toEqual(obsolete.event.createdAt);
  });

  it("rejects a stale predecessor without inserting a fact", async () => {
    const [state] = await db
      .select({ head: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    const before = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleTaskId, fixture.taskId));
    await expect(
      db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: fixture.taskId,
          dedupeKey: "stale-predecessor",
          previousLifecycleEventId: "not-the-head",
          source: "system",
          payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
        }),
      ),
    ).rejects.toBeInstanceOf(LifecyclePredecessorConflictError);
    const after = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleTaskId, fixture.taskId));
    expect(after).toHaveLength(before.length);
    const [unchanged] = await db
      .select({ head: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    expect(unchanged?.head).toBe(state?.head);
  });

  it.each(["execute", "assess"] as const)(
    "retains the exact dormant %s episode across obsolete facts until resume",
    async (ownedPhase) => {
      const subject = await scaffoldTask(db, {
        taskNumber: ownedPhase === "execute" ? 6457 : 6458,
        taskSlug: `lifecycle-dormant-${ownedPhase}`,
        taskStatus: "created",
        withWorker: false,
        withoutLifecycle: true,
      });
      let head = await taskLifecycleHead(db, subject.taskId);
      head = (
        await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: subject.taskId,
            dedupeKey: "dormant-assessment:execution",
            previousLifecycleEventId: head,
            source: "system",
            payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
          }),
        )
      ).event.id;
      if (ownedPhase === "assess") {
        head = (
          await db.transaction((tx) =>
            appendAndProjectTaskLifecycle(tx, {
              taskId: subject.taskId,
              dedupeKey: `${ownedPhase}:assessment`,
              previousLifecycleEventId: head,
              source: "system",
              payload: { type: "TaskAssessmentStarted", cycle: 1, resultId: null },
            }),
          )
        ).event.id;
      }
      const dormant = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: `${ownedPhase}:dormant`,
          previousLifecycleEventId: head,
          source: "system",
          payload: { type: "TaskBecameDormant", cycle: 1, phase: ownedPhase },
        }),
      );
      const staleResume = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: `${ownedPhase}:stale-resume`,
          previousLifecycleEventId: dormant.event.id,
          source: "system",
          payload: {
            type: "TaskResumed",
            cycle: 1,
            dormantEventId: ulid(),
            phase: ownedPhase,
          },
        }),
      );
      expect(staleResume.applied).toBe(false);
      const unrelated = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: `${ownedPhase}:unrelated`,
          previousLifecycleEventId: staleResume.event.id,
          source: "system",
          payload: { type: "TaskPlanningStarted", cycle: 1 },
        }),
      );
      expect(unrelated.applied).toBe(false);
      const [dormantState] = await db
        .select({
          phase: taskStates.phase,
          assessMode: taskStates.assessMode,
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, subject.taskId));
      expect(dormantState).toEqual({
        phase: "assess",
        assessMode: "dormant",
      });
      const [dormantOwner] = await db
        .select({
          dormantEventId: taskDormantEpisodeOwners.dormantEventId,
          returnPhase: taskDormantEpisodeOwners.returnPhase,
        })
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, subject.taskId));
      expect(dormantOwner).toEqual({
        dormantEventId: dormant.event.id,
        returnPhase: ownedPhase,
      });
      await expect(
        db.transaction((tx) => verifyTaskLifecycleProjection(tx, subject.taskId)),
      ).resolves.toBeUndefined();
      const resumed = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: `${ownedPhase}:resume`,
          previousLifecycleEventId: unrelated.event.id,
          source: "system",
          payload: {
            type: "TaskResumed",
            cycle: 1,
            dormantEventId: dormant.event.id,
            phase: ownedPhase,
          },
        }),
      );
      expect(resumed).toMatchObject({ applied: true, projectionChanged: true });
      const [state] = await db
        .select({
          phase: taskStates.phase,
          assessMode: taskStates.assessMode,
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, subject.taskId));
      expect(state).toEqual({
        phase: ownedPhase,
        assessMode: ownedPhase === "assess" ? "deliverable" : "none",
      });
      expect(
        await db
          .select({ taskId: taskDormantEpisodeOwners.taskId })
          .from(taskDormantEpisodeOwners)
          .where(eq(taskDormantEpisodeOwners.taskId, subject.taskId)),
      ).toEqual([]);
      await expect(
        db.transaction((tx) => verifyTaskLifecycleProjection(tx, subject.taskId)),
      ).resolves.toBeUndefined();
    },
  );

  it.each([
    {
      name: "ResultInvalidated",
      slug: "invalidated",
      nextPhase: "execute" as const,
      payload: (resultId: string, attemptId: string): TaskLifecycleEventPayload => ({
        type: "ResultInvalidated",
        cycle: 1,
        resultId,
        attemptId,
      }),
    },
    {
      name: "ResultChangesRequested",
      slug: "changes",
      nextPhase: "execute" as const,
      payload: (resultId: string, attemptId: string): TaskLifecycleEventPayload => ({
        type: "ResultChangesRequested",
        cycle: 1,
        resultId,
        attemptId,
        reviewId: ulid(),
      }),
    },
    {
      name: "ResultRejected",
      slug: "rejected",
      nextPhase: "execute" as const,
      payload: (resultId: string, attemptId: string): TaskLifecycleEventPayload => ({
        type: "ResultRejected",
        cycle: 1,
        resultId,
        attemptId,
        decision: { kind: "review", reviewId: ulid() },
      }),
    },
    {
      name: "ResultReadyForReview",
      slug: "ready-for-review",
      nextPhase: "assess" as const,
      payload: (resultId: string, attemptId: string): TaskLifecycleEventPayload => ({
        type: "ResultReadyForReview",
        cycle: 1,
        resultId,
        attemptId,
      }),
    },
  ])("removes the dormant owner when $name ends the episode", async (scenario) => {
    const subject = await scaffoldTask(db, {
      taskSlug: `dormant-result-${scenario.slug}`,
      taskStatus: "created",
      withWorker: false,
      withoutLifecycle: true,
    });
    const resultId = ulid();
    const attemptId = ulid();
    let head: string | null = await taskLifecycleHead(db, subject.taskId);
    const append = async (
      dedupeKey: string,
      payload: TaskLifecycleEventPayload,
      lockOwners?: () => Promise<TaskLifecycleOwnerSnapshot>,
    ) => {
      const appended = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey,
          previousLifecycleEventId: head,
          source: "system",
          payload,
          lockOwners,
        }),
      );
      head = appended.event.id;
      return appended;
    };

    await append("execution", { type: "TaskExecutionStarted", cycle: 1, planId: null });
    await append("result", { type: "ResultSubmitted", cycle: 1, resultId, attemptId });
    const dormant = await append(
      "dormant",
      { type: "TaskBecameDormant", cycle: 1, phase: "execute" },
      () =>
        Promise.resolve(
          taskOwners({ currentResultId: resultId, currentResultAttemptId: attemptId }),
        ),
    );
    const ended = await append("episode-ended", scenario.payload(resultId, attemptId), () =>
      Promise.resolve(taskOwners({ currentResultId: resultId, currentResultAttemptId: attemptId })),
    );
    expect(dormant.applied).toBe(true);
    expect(ended.applied).toBe(true);
    expect(
      await db
        .select({ taskId: taskDormantEpisodeOwners.taskId })
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, subject.taskId)),
    ).toEqual([]);
    await expect(
      db.transaction((tx) => verifyTaskLifecycleProjection(tx, subject.taskId)),
    ).resolves.toBeUndefined();

    const nextDormant = await append("next-dormant", {
      type: "TaskBecameDormant",
      cycle: 1,
      phase: scenario.nextPhase,
    });
    expect(nextDormant.applied).toBe(true);
    expect(
      await db
        .select({
          dormantEventId: taskDormantEpisodeOwners.dormantEventId,
          returnPhase: taskDormantEpisodeOwners.returnPhase,
        })
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, subject.taskId)),
    ).toEqual([{ dormantEventId: nextDormant.event.id, returnPhase: scenario.nextPhase }]);
    await expect(
      db.transaction((tx) => verifyTaskLifecycleProjection(tx, subject.taskId)),
    ).resolves.toBeUndefined();
  });

  it("detects projection drift and rebuilds from the linked chain", async () => {
    await db
      .update(taskStates)
      .set({ planGate: "awaiting_user" })
      .where(eq(taskStates.taskId, fixture.taskId));
    await expect(
      db.transaction((tx) => verifyTaskLifecycleProjection(tx, fixture.taskId)),
    ).rejects.toBeInstanceOf(LifecycleProjectionMismatchError);
    const [drifted] = await db
      .select({ head: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId));
    if (!drifted?.head) throw new Error("expected lifecycle head");
    const rebuilt = await db.transaction((tx) =>
      rebuildTaskLifecycleProjection(tx, fixture.taskId),
    );
    expect(rebuilt).toMatchObject({ phase: "plan", planGate: "authoring" });
    await expect(
      db.transaction((tx) => verifyTaskLifecycleProjection(tx, fixture.taskId)),
    ).resolves.toBeUndefined();
  });

  it("publishes an applicable domain-only TaskViews change after owner locking", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6452,
      taskSlug: "lifecycle-domain-view",
      taskStatus: "created",
      withWorker: false,
      withoutLifecycle: true,
    });
    const baseline = { event: { id: await taskLifecycleHead(db, subject.taskId) } };
    const execution = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: subject.taskId,
        dedupeKey: "domain-view:execution",
        previousLifecycleEventId: baseline.event.id,
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
      }),
    );
    const submitted = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: subject.taskId,
        dedupeKey: "domain-view:submitted",
        previousLifecycleEventId: execution.event.id,
        source: "agent",
        payload: { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-1" },
      }),
    );

    const statements: string[] = [];
    const accepted = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: subject.taskId,
        dedupeKey: "domain-view:accepted",
        previousLifecycleEventId: submitted.event.id,
        source: "user",
        payload: {
          type: "ResultAccepted",
          cycle: 1,
          resultId: "result-1",
          attemptId: "a-1",
          reviewId: "review-1",
        },
        lockOwners: (ownerTx) => {
          void ownerTx;
          statements.push("owners");
          return Promise.resolve({
            currentPlanId: null,
            activePlanValidationRoundId: null,
            currentResultId: "result-1",
            currentResultAttemptId: "a-1",
            activeResultValidationRoundId: null,
            currentRepositoryHead: null,
          });
        },
        onApplied: () => {
          statements.push("domain");
          return Promise.resolve({ value: "accepted", taskViewsChanged: true });
        },
      }),
    );
    expect(statements).toEqual(["owners", "domain"]);
    expect(accepted).toMatchObject({
      applied: true,
      projectionChanged: false,
      domainTaskViewsChanged: true,
      appliedResult: "accepted",
    });
    expect(accepted.publicationIntent).not.toBeNull();
  });

  it("journals delayed validation facts without applying them to a newer request", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6454,
      taskSlug: "lifecycle-validation-owner",
      taskStatus: "created",
      withWorker: false,
      withoutLifecycle: true,
    });
    let head: string | null = await taskLifecycleHead(db, subject.taskId);
    let delayedEffects = 0;
    const append = async (
      key: string,
      payload: TaskLifecycleEventPayload,
      owners: TaskLifecycleOwnerSnapshot,
    ) => {
      const result = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: `validation-owner:${key}`,
          previousLifecycleEventId: head,
          source: "system",
          payload,
          lockOwners: () => Promise.resolve(owners),
          onApplied: () => {
            if (key.startsWith("delayed")) delayedEffects += 1;
            return Promise.resolve({ value: undefined, taskViewsChanged: true });
          },
        }),
      );
      head = result.event.id;
      return result;
    };

    await append("planning", { type: "TaskPlanningStarted", cycle: 1 }, taskOwners());
    await append(
      "plan-submitted",
      { type: "PlanSubmitted", cycle: 1, planId: "plan-1" },
      taskOwners(),
    );
    await append(
      "pv1-start",
      { type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-1" },
      taskOwners({ currentPlanId: "plan-1" }),
    );
    await append(
      "pv1-unavailable",
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "pv-1",
        owner: { kind: "plan", planId: "plan-1" },
        reason: "offline",
      },
      taskOwners({ currentPlanId: "plan-1", activePlanValidationRoundId: "pv-1" }),
    );
    await append(
      "pv2-start",
      { type: "PlanValidationStarted", cycle: 1, planId: "plan-1", roundId: "pv-2" },
      taskOwners({ currentPlanId: "plan-1" }),
    );
    const delayedPlanUnavailable = await append(
      "delayed-plan-unavailable",
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "pv-1",
        owner: { kind: "plan", planId: "plan-1" },
        reason: "stopped",
      },
      taskOwners({ currentPlanId: "plan-1", activePlanValidationRoundId: "pv-2" }),
    );
    const delayedPlanCompletion = await append(
      "delayed-plan-completion",
      {
        type: "PlanValidationCompleted",
        cycle: 1,
        planId: "plan-1",
        roundId: "pv-1",
      },
      taskOwners({ currentPlanId: "plan-1", activePlanValidationRoundId: "pv-2" }),
    );

    await append(
      "execution",
      { type: "TaskExecutionStarted", cycle: 1, planId: "plan-1" },
      taskOwners({ currentPlanId: "plan-1" }),
    );
    await append(
      "result-submitted",
      { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "a-1" },
      taskOwners(),
    );
    await append(
      "rv1-start",
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-1",
      },
      taskOwners({ currentResultId: "result-1", currentResultAttemptId: "a-1" }),
    );
    await append(
      "rv1-unavailable",
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "rv-1",
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        reason: "offline",
      },
      taskOwners({
        currentResultId: "result-1",
        currentResultAttemptId: "a-1",
        activeResultValidationRoundId: "rv-1",
      }),
    );
    await append(
      "rv2-start",
      {
        type: "ResultValidationStarted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-2",
      },
      taskOwners({ currentResultId: "result-1", currentResultAttemptId: "a-1" }),
    );
    const delayedResultUnavailable = await append(
      "delayed-result-unavailable",
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "rv-1",
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        reason: "stopped",
      },
      taskOwners({
        currentResultId: "result-1",
        currentResultAttemptId: "a-1",
        activeResultValidationRoundId: "rv-2",
      }),
    );
    const delayedResultCompletion = await append(
      "delayed-result-completion",
      {
        type: "ResultValidationCompleted",
        cycle: 1,
        owner: { kind: "result", resultId: "result-1", attemptId: "a-1" },
        roundId: "rv-1",
      },
      taskOwners({
        currentResultId: "result-1",
        currentResultAttemptId: "a-1",
        activeResultValidationRoundId: "rv-2",
      }),
    );

    for (const delayed of [
      delayedPlanUnavailable,
      delayedPlanCompletion,
      delayedResultUnavailable,
      delayedResultCompletion,
    ]) {
      expect(delayed).toMatchObject({
        applied: false,
        projectionChanged: false,
        domainTaskViewsChanged: false,
        publicationIntent: null,
      });
    }
    expect(delayedEffects).toBe(0);
    const lifecycleRows = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleTaskId, subject.taskId));
    expect(lifecycleRows).toHaveLength(15);
  });

  it("replays lifecycle history when a caller omits the owner snapshot", async () => {
    const observed = observeTestDatabase(pglite);
    const subject = await scaffoldTask(observed.db, {
      taskNumber: 6453,
      taskSlug: "lifecycle-bounded-append",
      taskStatus: "created",
      withWorker: false,
      withoutLifecycle: true,
    });
    let head = await taskLifecycleHead(observed.db, subject.taskId);

    observed.queries.length = 0;
    head = (
      await observed.db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: "bounded:short",
          previousLifecycleEventId: head,
          source: "system",
          payload: { type: "TaskExecutionStarted", cycle: 2, planId: null },
        }),
      )
    ).event.id;
    const shortCount = observed.queries.length;

    for (let index = 0; index < 32; index += 1) {
      head = (
        await observed.db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: subject.taskId,
            dedupeKey: `bounded:filler:${String(index)}`,
            previousLifecycleEventId: head,
            source: "system",
            payload: { type: "TaskExecutionStarted", cycle: 2, planId: null },
          }),
        )
      ).event.id;
    }

    observed.queries.length = 0;
    await observed.db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: subject.taskId,
        dedupeKey: "bounded:long",
        previousLifecycleEventId: head,
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: 2, planId: null },
      }),
    );
    expect(observed.queries).toHaveLength(shortCount);
    expect(observed.queries.some((query) => /order by.*events/i.test(query.sql))).toBe(true);
  });

  it("uses explicit-null owners and exact repository heads for task applicability", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6456,
      taskSlug: "lifecycle-exact-owners",
      taskStatus: "created",
      withWorker: false,
      withoutLifecycle: true,
    });
    await ensureTaskPlanCycleClaimTx(db, subject.taskId, 1);
    await db.insert(plans).values({
      id: "legacy-plan",
      taskId: subject.taskId,
      content: "legacy",
      approvalStatus: "pending",
      revision: 1,
      cycle: 1,
      isCurrent: true,
    });

    let head: string | null = await taskLifecycleHead(db, subject.taskId);
    let domainEffects = 0;
    const append = async (
      key: string,
      payload: TaskLifecycleEventPayload,
      owners: TaskLifecycleOwnerSnapshot,
    ) => {
      const result = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: subject.taskId,
          dedupeKey: `exact-owners:${key}`,
          previousLifecycleEventId: head,
          source: "system",
          payload,
          lockOwners: () => Promise.resolve(owners),
          onApplied: () => {
            domainEffects += 1;
            return Promise.resolve({ value: undefined, taskViewsChanged: true });
          },
        }),
      );
      head = result.event.id;
      return result;
    };

    await append("planning", { type: "TaskPlanningStarted", cycle: 1 }, taskOwners());
    const delayedApproval = await append(
      "delayed-approval",
      { type: "PlanApproved", cycle: 1, planId: "legacy-plan" },
      taskOwners(),
    );
    const delayedExecution = await append(
      "delayed-execution",
      { type: "TaskExecutionStarted", cycle: 1, planId: "legacy-plan" },
      taskOwners(),
    );
    await append(
      "plan-submitted",
      { type: "PlanSubmitted", cycle: 1, planId: "current-plan" },
      taskOwners(),
    );
    const exactExecution = await append(
      "exact-execution",
      { type: "TaskExecutionStarted", cycle: 1, planId: "current-plan" },
      taskOwners({ currentPlanId: "current-plan" }),
    );
    const obsoleteValidationStart = await append(
      "obsolete-validation-start",
      {
        type: "ResultValidationStarted",
        cycle: 1,
        roundId: "head-validation",
        owner: { kind: "repository_head", headSha: "bbbbbbb" },
      },
      taskOwners({ currentRepositoryHead: "aaaaaaaa" }),
    );
    const currentValidationStart = await append(
      "current-validation-start",
      {
        type: "ResultValidationStarted",
        cycle: 1,
        roundId: "head-validation",
        owner: { kind: "repository_head", headSha: "aaaaaaaa" },
      },
      taskOwners({ currentRepositoryHead: "aaaaaaaa" }),
    );
    const obsoleteValidationCompletion = await append(
      "obsolete-validation-completion",
      {
        type: "ResultValidationCompleted",
        cycle: 1,
        roundId: "head-validation",
        owner: { kind: "repository_head", headSha: "bbbbbbb" },
      },
      taskOwners({
        currentRepositoryHead: "aaaaaaaa",
        activeResultValidationRoundId: "head-validation",
      }),
    );
    const currentValidationCompletion = await append(
      "current-validation-completion",
      {
        type: "ResultValidationCompleted",
        cycle: 1,
        roundId: "head-validation",
        owner: { kind: "repository_head", headSha: "aaaaaaaa" },
      },
      taskOwners({
        currentRepositoryHead: "aaaaaaaa",
        activeResultValidationRoundId: "head-validation",
      }),
    );
    const obsoleteHead = await append(
      "obsolete-head",
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: null,
        owner: { kind: "repository_head", headSha: "bbbbbbb" },
        reason: "stopped",
      },
      taskOwners({ currentRepositoryHead: "aaaaaaaa" }),
    );
    const currentHead = await append(
      "current-head",
      {
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: null,
        owner: { kind: "repository_head", headSha: "aaaaaaaa" },
        reason: "validator unavailable",
      },
      taskOwners({ currentRepositoryHead: "aaaaaaaa" }),
    );
    await append(
      "result-submitted",
      { type: "ResultSubmitted", cycle: 1, resultId: "result-1", attemptId: "attempt-1" },
      taskOwners(),
    );
    const delayedAssessment = await append(
      "delayed-assessment",
      { type: "TaskAssessmentStarted", cycle: 1, resultId: "result-1" },
      taskOwners(),
    );
    const exactAssessment = await append(
      "exact-assessment",
      { type: "TaskAssessmentStarted", cycle: 1, resultId: "result-1" },
      taskOwners({ currentResultId: "result-1", currentResultAttemptId: "attempt-1" }),
    );

    for (const obsolete of [
      delayedApproval,
      delayedExecution,
      obsoleteValidationStart,
      obsoleteValidationCompletion,
      obsoleteHead,
      delayedAssessment,
    ]) {
      expect(obsolete).toMatchObject({
        applied: false,
        projectionChanged: false,
        domainTaskViewsChanged: false,
        publicationIntent: null,
      });
    }
    expect(exactExecution.applied).toBe(true);
    expect(currentValidationStart.applied).toBe(true);
    expect(currentValidationCompletion.applied).toBe(true);
    expect(currentHead).toMatchObject({
      applied: true,
      projectionChanged: false,
      domainTaskViewsChanged: true,
    });
    expect(exactAssessment.applied).toBe(true);
    expect(domainEffects).toBe(8);
  });

  it.each(["same transaction", "different task", "different transaction"] as const)(
    "reuses only the exact held lifecycle task prefix: %s",
    async (scope) => {
      const subject = await scaffoldTask(db, {
        taskStatus: "created",
        withWorker: false,
        withoutLifecycle: true,
      });
      const other =
        scope === "different task"
          ? await scaffoldTask(db, {
              taskStatus: "created",
              withWorker: false,
            })
          : subject;
      let previous: LockedLifecycleTaskPrefix | undefined;
      if (scope === "different transaction")
        previous = await db.transaction(async (tx) => {
          await lockLifecycleTaskPrefix(tx, subject.taskId);
          return lifecycleTaskPrefixFromLockedRows(
            tx,
            { id: subject.taskId },
            { taskId: subject.taskId },
          );
        });
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        await lockLifecycleTaskPrefix(tx, other.taskId);
        const proof =
          previous ??
          lifecycleTaskPrefixFromLockedRows(tx, { id: other.taskId }, { taskId: other.taskId });
        expect(() =>
          lifecycleTaskPrefixFromLockedRows(tx, { id: subject.taskId }, { taskId: "different" }),
        ).toThrow("prefix rows do not match");
        observed.queries.length = 0;
        await appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId: subject.coordinator.id,
          dedupeKey: `prefix-proof:${scope}`,
          previousLifecycleEventId: null,
          source: "system",
          lockedTaskPrefix: proof,
          payload: {
            type: "AgentLifecycleCreated",
            agentId: subject.coordinator.id,
            executionGeneration: 0,
          },
        });
        const prefixReads = observed.queries.filter(
          ({ sql }) =>
            /^select "id",.* from "tasks" .*for no key update$/i.test(sql) ||
            /^select "task_id",.* from "task_states" .*for update$/i.test(sql),
        );
        expect(prefixReads).toHaveLength(scope === "same transaction" ? 0 : 2);
      });
    },
  );

  it("rejects mismatched agent payload subjects before journaling or effects", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6457,
      taskSlug: "lifecycle-agent-subject",
      taskStatus: "created",
      withWorker: false,
      withoutLifecycle: true,
    });
    const agentId = subject.coordinator.id;
    let effects = 0;
    const mismatchedAgentId = agentId + 100_000;

    await expect(
      db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          dedupeKey: "subject-mismatch:baseline",
          previousLifecycleEventId: null,
          source: "system",
          payload: {
            type: "AgentLifecycleCreated",
            agentId: mismatchedAgentId,
            executionGeneration: 0,
          },
          lockOwners: () => Promise.resolve(),
          onApplied: () => {
            effects += 1;
            return Promise.resolve({ value: undefined, taskViewsChanged: true });
          },
        }),
      ),
    ).rejects.toBeInstanceOf(LifecycleCorruptionError);

    const baselineInput = {
      taskId: subject.taskId,
      agentId,
      dedupeKey: "subject-mismatch:exact-baseline",
      previousLifecycleEventId: null,
      source: "system" as const,
      payload: { type: "AgentLifecycleCreated" as const, agentId, executionGeneration: 0 },
    };
    const baseline = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, baselineInput),
    );
    const incarnation = crypto.randomUUID();
    await expect(
      db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          dedupeKey: "subject-mismatch:successor",
          previousLifecycleEventId: baseline.event.id,
          source: "system",
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: mismatchedAgentId,
            runtimeId,
            executionGeneration: 1,
            spawnIncarnationId: incarnation,
          },
          lockOwners: () => Promise.resolve(),
          onApplied: () => {
            effects += 1;
            return Promise.resolve({ value: undefined, taskViewsChanged: true });
          },
        }),
      ),
    ).rejects.toBeInstanceOf(LifecycleCorruptionError);

    const exactSuccessor = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "subject-mismatch:exact-successor",
        previousLifecycleEventId: baseline.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
        },
      }),
    );

    const winner = await loadAgentLifecycleDedupeWinner(db, baselineInput);
    expect(winner.id).toBe(baseline.event.id);
    await expect(
      loadAgentLifecycleDedupeWinner(db, { ...baselineInput, source: "runtime" }),
    ).rejects.toBeInstanceOf(LifecycleDedupeConflictError);
    const lifecycleRows = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.lifecycleAgentId, agentId));
    const [agent] = await db
      .select({ head: agents.lastLifecycleEventId })
      .from(agents)
      .where(and(eq(agents.taskId, subject.taskId), eq(agents.id, agentId)));
    expect(lifecycleRows).toHaveLength(2);
    expect(agent?.head).toBe(exactSuccessor.event.id);
    expect(effects).toBe(0);
    await expect(
      db.transaction((tx) => verifyAgentLifecycleProjection(tx, subject.taskId, agentId)),
    ).resolves.toBeUndefined();
  });

  it("projects exact agent process identity and advances obsolete facts", async () => {
    const agentId = fixture.coordinator.id;
    const incarnation = crypto.randomUUID();
    const baseline = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-created",
        previousLifecycleEventId: null,
        source: "system",
        payload: { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 },
      }),
    );
    const requested = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-spawn-requested",
        previousLifecycleEventId: baseline.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
        },
      }),
    );
    const spawned = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-spawned",
        previousLifecycleEventId: requested.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          pid: 645,
          turnEpoch: 0,
        },
      }),
    );
    const stateChanged = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-state-4",
        previousLifecycleEventId: spawned.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 4,
          state: "dreaming",
        },
      }),
    );
    let effects = 0;
    const olderTurn = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-state-3",
        previousLifecycleEventId: stateChanged.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 3,
          state: "idle",
        },
        lockOwners: () => Promise.resolve(),
        onApplied: () => {
          effects += 1;
          return Promise.resolve({ value: undefined, taskViewsChanged: true });
        },
      }),
    );
    expect(olderTurn).toMatchObject({
      applied: false,
      projectionChanged: false,
      publicationIntent: null,
    });
    expect(effects).toBe(0);
    const staleReconcile = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-reconcile-stale-stream",
        previousLifecycleEventId: olderTurn.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleReconciled",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          state: "idle",
          pid: 645,
          turnEpoch: 0,
          runtimeObservedState: "idle",
          runtimeObservedTurnEpoch: 0,
          runtimeObservedAt: new Date(0).toISOString(),
        },
        preclassifiedObsoleteReason: "older same-turn runtime stream sequence",
        lockOwners: () => Promise.resolve(),
        onApplied: () => {
          effects += 1;
          return Promise.resolve({ value: undefined, taskViewsChanged: true });
        },
      }),
    );
    const staleDisconnect = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId,
        dedupeKey: "agent-disconnect-stale-stream",
        previousLifecycleEventId: staleReconcile.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleDisconnected",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
        },
        preclassifiedObsoleteReason: "older terminal runtime stream sequence",
        lockOwners: () => Promise.resolve(),
        onApplied: () => {
          effects += 1;
          return Promise.resolve({ value: undefined, taskViewsChanged: true });
        },
      }),
    );
    expect(staleReconcile).toMatchObject({ applied: false, publicationIntent: null });
    expect(staleDisconnect).toMatchObject({ applied: false, publicationIntent: null });
    expect(effects).toBe(0);
    const [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.taskId, fixture.taskId), eq(agents.id, agentId)));
    expect(agent).toMatchObject({
      state: "dreaming",
      runtimeId,
      executionGeneration: 1,
      pid: 645,
      turnIncarnationId: incarnation,
      turnEpoch: 4,
      lastLifecycleEventId: staleDisconnect.event.id,
    });
    await expect(
      db.transaction((tx) => verifyAgentLifecycleProjection(tx, fixture.taskId, agentId)),
    ).resolves.toBeUndefined();

    await db.update(agents).set({ state: "idle" }).where(eq(agents.id, agentId));
    await expect(
      db.transaction((tx) => verifyAgentLifecycleProjection(tx, fixture.taskId, agentId)),
    ).rejects.toBeInstanceOf(LifecycleProjectionMismatchError);
    const rebuilt = await db.transaction((tx) =>
      rebuildAgentLifecycleProjection(tx, fixture.taskId, agentId),
    );
    expect(rebuilt.state).toBe("dreaming");
  });

  it("replays control-plane breaker state through exit and user reset", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6469,
      taskSlug: "breaker-replay",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withWorker: false,
    });
    const agentId = subject.coordinator.id;
    const append = async (payload: import("@/lib/lifecycle-events").AgentLifecycleEventPayload) => {
      const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
      if (!owner) throw new Error("missing agent");
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          dedupeKey: `breaker-replay:${payload.type}:${ulid()}`,
          source: "system",
          payload,
        }),
      );
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, subject.taskId, agentId));
    };
    await db.transaction((tx) => rebuildAgentLifecycleProjection(tx, subject.taskId, agentId));
    const process = { agentId, runtimeId, executionGeneration: 0, spawnIncarnationId: null };
    await append({
      type: "AgentLifecycleStateChanged",
      ...process,
      turnEpoch: 1,
      state: "working",
    });
    const [observed] = await db.select().from(agents).where(eq(agents.id, agentId));
    await append({
      type: "AgentLifecycleStateChanged",
      ...process,
      turnEpoch: 1,
      state: "errored",
      stateSource: "control_plane",
    });
    const [tripped] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(tripped).toMatchObject({
      state: "errored",
      runtimeObservedState: "working",
      runtimeObservedAt: observed?.runtimeObservedAt,
      runtimeObservedTurnEpoch: 1,
    });
    await append({
      type: "AgentLifecycleExited",
      ...process,
      exitCode: 0,
      signal: null,
      reason: "stopped",
      state: "errored",
    });
    await append({ type: "AgentLifecycleUserReset", ...process, reason: "nudge_loop" });
    const [revived] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(revived).toMatchObject({ state: "unknown", pid: null });
  });

  it("clears process-hosted services only when an accepted fact proves the current process gone", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6470,
      taskSlug: "lifecycle-service-cleanup",
      taskStatus: "created",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withWorker: false,
      withoutLifecycle: true,
    });
    const agentId = subject.coordinator.id;
    const services = {
      devServerId: "dev-1",
      devServerUrl: "http://127.0.0.1:4100",
      playwrightSessions: [{ name: "main", browser: "chromium", startedAt: 1 }],
    };
    const cleared = { devServerId: null, devServerUrl: null, playwrightSessions: null };
    const read = async () =>
      must((await db.select().from(agents).where(eq(agents.id, agentId)))[0], "agent");
    const seed = () => db.update(agents).set(services).where(eq(agents.id, agentId));
    const append = async (payload: AgentLifecycleEventPayload, noDomainChange = false) => {
      const owner = await read();
      const base = {
        taskId: subject.taskId,
        agentId,
        previousLifecycleEventId: owner.lastLifecycleEventId,
        dedupeKey: `service-cleanup:${payload.type}:${ulid()}`,
        source: "runtime" as const,
        payload,
      };
      return db.transaction((tx) =>
        noDomainChange
          ? appendAndProjectAgentLifecycle(tx, {
              ...base,
              lockOwners: () => Promise.resolve(),
              onApplied: () =>
                Promise.resolve({ value: undefined, taskViewsChanged: false, sources: [] }),
            })
          : appendAndProjectAgentLifecycle(tx, base),
      );
    };
    await append({ type: "AgentLifecycleCreated", agentId, executionGeneration: 0 });
    const spawn = async (incarnation: string) => {
      await append({
        type: "AgentLifecycleSpawnRequested",
        agentId,
        runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
      });
      await append({
        type: "AgentLifecycleSpawned",
        agentId,
        runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: incarnation,
        pid: 700,
        turnEpoch: 1,
      });
      await seed();
      return { agentId, runtimeId, executionGeneration: 1, spawnIncarnationId: incarnation };
    };

    // Live-process facts keep the services.
    let process = await spawn(crypto.randomUUID());
    await append({
      type: "AgentLifecycleStateChanged",
      ...process,
      turnEpoch: 1,
      state: "working",
    });
    await append({ type: "AgentLifecycleStateChanged", ...process, turnEpoch: 1, state: "idle" });
    await append({ type: "AgentLifecycleStopRequested", ...process, reason: "idle_ttl" });
    await append({
      type: "AgentLifecycleReconciled",
      ...process,
      state: "idle",
      pid: 700,
      turnEpoch: 1,
      runtimeObservedState: "idle",
      runtimeObservedTurnEpoch: 1,
      runtimeObservedAt: new Date().toISOString(),
    });
    expect(await read()).toMatchObject({ state: "idle", pid: 700, ...services });

    // Each process-loss fact clears them in the projection write.
    const losses: ((p: typeof process) => AgentLifecycleEventPayload)[] = [
      (p) => ({ type: "AgentLifecycleExited", ...p, exitCode: 0, signal: null, reason: "clean" }),
      (p) => ({ type: "AgentLifecycleDisconnected", ...p }),
      (p) => ({ type: "AgentLifecycleStateChanged", ...p, turnEpoch: 1, state: "unknown" }),
      (p) => ({ type: "AgentLifecycleStopRequested", ...p, reason: "stop", state: "unknown" }),
      (p) => ({ type: "AgentLifecycleUserReset", ...p, reason: "nudge_loop" }),
      (p) => ({
        type: "AgentLifecycleReconciled",
        ...p,
        state: "unknown",
        pid: null,
        turnEpoch: 1,
        runtimeObservedState: "unknown",
        runtimeObservedTurnEpoch: null,
        runtimeObservedAt: new Date().toISOString(),
      }),
    ];
    for (const loss of losses) {
      const result = await append(loss(process));
      expect(result.applied).toBe(true);
      expect(await read()).toMatchObject(cleared);
      process = await spawn(crypto.randomUUID());
    }

    // A predecessor's late exit releases its slot but leaves the replacement's services.
    const predecessor = process;
    await append({ type: "AgentLifecycleDisconnected", ...predecessor });
    const replacement = {
      agentId,
      runtimeId,
      executionGeneration: 1,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await append({ type: "AgentLifecycleSpawnRequested", ...replacement });
    await seed();
    const late = await append({
      type: "AgentLifecycleExited",
      ...predecessor,
      exitCode: 0,
      signal: null,
      reason: "stopped",
    });
    expect(late.applied).toBe(true);
    expect(await read()).toMatchObject({
      turnIncarnationId: replacement.spawnIncarnationId,
      processUnconfirmedAt: null,
      ...services,
    });
    await append({ type: "AgentLifecycleSpawned", ...replacement, pid: 701, turnEpoch: 1 });

    // Cleanup alone publishes the service columns even when nothing else a view reads moved.
    await append({
      type: "AgentLifecycleStopRequested",
      ...replacement,
      reason: "s",
      state: "unknown",
    });
    const reconcileGone = (): AgentLifecycleEventPayload => ({
      type: "AgentLifecycleReconciled",
      ...replacement,
      state: "unknown",
      pid: null,
      turnEpoch: 1,
      runtimeObservedState: "unknown",
      runtimeObservedTurnEpoch: null,
      runtimeObservedAt: new Date().toISOString(),
    });
    expect((await append(reconcileGone(), true)).publicationIntent).toBeNull();
    await seed();
    const cleanupOnly = await append(reconcileGone(), true);
    expect(cleanupOnly.publicationIntent?.sources).toEqual(["agents.status"]);
    expect(await read()).toMatchObject(cleared);
  });

  it("backfills legacy blocked agent rows and lifecycle payloads to idle", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6470,
      taskSlug: "blocked-backfill",
      withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    });
    if (!subject.worker) throw new Error("worker missing");
    const agentId = subject.coordinator.id;
    const workerId = subject.worker.id;
    const append = async (payload: import("@/lib/lifecycle-events").AgentLifecycleEventPayload) => {
      const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
      if (!owner) throw new Error("missing agent");
      const appended = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          dedupeKey: `blocked-backfill:${payload.type}:${ulid()}`,
          source: "runtime",
          payload,
        }),
      );
      return appended.event.id;
    };
    await db.transaction((tx) => rebuildAgentLifecycleProjection(tx, subject.taskId, agentId));
    const process = { agentId, runtimeId, executionGeneration: 0, spawnIncarnationId: null };
    const observedAt = new Date(Date.UTC(2026, 9, 1)).toISOString();
    const changedId = await append({
      type: "AgentLifecycleStateChanged",
      ...process,
      turnEpoch: 1,
      state: "dreaming",
      runtimeObservedAt: observedAt,
    });
    const reconciledId = await append({
      type: "AgentLifecycleReconciled",
      ...process,
      state: "dreaming",
      pid: 77,
      turnEpoch: 1,
      runtimeObservedState: "dreaming",
      runtimeObservedTurnEpoch: 1,
      runtimeObservedAt: observedAt,
    });
    const exitedId = await append({
      type: "AgentLifecycleExited",
      ...process,
      exitCode: 0,
      signal: null,
      reason: "clean",
      priorState: "dreaming",
    });
    const legacyIds = [changedId, reconciledId, exitedId];
    // Seed legacy `blocked` values into the facts and a row for the backfill to map.
    for (const field of ["state", "priorState", "runtimeObservedState"]) {
      await db.execute(
        sql`UPDATE events SET payload = jsonb_set(payload, ${`{${field}}`}::text[], '"blocked"')
          WHERE id IN (${sql.join(legacyIds, sql`, `)}) AND payload->>${field} = 'dreaming'`,
      );
    }
    await db.execute(
      sql`UPDATE agents SET state = 'blocked', runtime_observed_state = 'blocked' WHERE id = ${workerId}`,
    );
    const payloads = async () =>
      new Map(
        (await db.select().from(events).where(inArray(events.id, legacyIds))).map((row) => [
          row.id,
          row.payload,
        ]),
      );
    const legacy = await payloads();
    expect(legacy.get(changedId)).toMatchObject({ state: "blocked", turnEpoch: 1 });
    expect(legacy.get(reconciledId)).toMatchObject({
      state: "blocked",
      runtimeObservedState: "blocked",
      pid: 77,
    });
    expect(legacy.get(exitedId)).toMatchObject({ priorState: "blocked", reason: "clean" });
    await expect(
      db.transaction((tx) => rebuildAgentLifecycleProjection(tx, subject.taskId, agentId)),
    ).rejects.toBeInstanceOf(LifecycleCorruptionError);

    const migration = await readFile(
      resolve(
        "drizzle/migrations/20261030063152_remove-blocked-agent-state-backfill/migration.sql",
      ),
      "utf8",
    );
    await db.transaction(async (tx) => {
      for (const statement of migration.split("--> statement-breakpoint")) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
    });

    const migrated = await payloads();
    const idle = (
      payload: (typeof events.$inferSelect)["payload"] | undefined,
      fields: string[],
    ) => ({
      ...payload,
      ...Object.fromEntries(fields.map((field) => [field, "idle"])),
    });
    expect(migrated.get(changedId)).toEqual(idle(legacy.get(changedId), ["state"]));
    expect(migrated.get(reconciledId)).toEqual(
      idle(legacy.get(reconciledId), ["state", "runtimeObservedState"]),
    );
    expect(migrated.get(exitedId)).toEqual(idle(legacy.get(exitedId), ["priorState"]));
    for (const payload of migrated.values()) {
      expect(agentLifecycleEventPayloadSchema.safeParse(payload).success).toBe(true);
    }
    const rebuilt = await db.transaction((tx) =>
      rebuildAgentLifecycleProjection(tx, subject.taskId, agentId),
    );
    expect(rebuilt).toMatchObject({ state: "unknown", pid: null });
    await expect(
      db.transaction((tx) => verifyAgentLifecycleProjection(tx, subject.taskId, agentId)),
    ).resolves.toBeUndefined();
    const [worker] = await db.select().from(agents).where(eq(agents.id, workerId));
    expect(worker).toMatchObject({ state: "idle", runtimeObservedState: "idle" });
    const [index] = (
      await db.execute<{ indexdef: string }>(
        sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'agents_runtime_live_capacity_idx'`,
      )
    ).rows;
    expect(index?.indexdef).toContain("'idle'");
    expect(index?.indexdef).toContain("'dreaming'");
    expect(index?.indexdef).not.toContain("blocked");
  });

  it("journals stop intent before an authoritative runtime exit", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6458,
      taskSlug: "agent-stop-request-lifecycle",
      taskStatus: "created",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withoutLifecycle: true,
    });
    const agentId = subject.coordinator.id;
    const incarnation = crypto.randomUUID();
    const baseline = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "stop-request:created",
        previousLifecycleEventId: null,
        source: "system",
        payload: { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 },
      }),
    );
    const requested = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "stop-request:spawn-requested",
        previousLifecycleEventId: baseline.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
        },
      }),
    );
    const spawned = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "stop-request:spawned",
        previousLifecycleEventId: requested.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          pid: 6458,
          turnEpoch: 0,
        },
      }),
    );
    const idle = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "stop-request:idle",
        previousLifecycleEventId: spawned.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 1,
          state: "idle",
        },
      }),
    );
    const stop = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "stop-request:intent",
        previousLifecycleEventId: idle.event.id,
        source: "user",
        payload: {
          type: "AgentLifecycleStopRequested",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          reason: "user_stop",
        },
      }),
    );
    expect(stop).toMatchObject({
      applied: true,
      projectionChanged: false,
      publicationIntent: null,
    });
    const [afterRequest] = await db
      .select({
        state: agents.state,
        pid: agents.pid,
        runtimeObservedState: agents.runtimeObservedState,
      })
      .from(agents)
      .where(and(eq(agents.taskId, subject.taskId), eq(agents.id, agentId)));
    expect(afterRequest).toEqual({ state: "idle", pid: 6458, runtimeObservedState: "idle" });

    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "stop-request:exited",
        previousLifecycleEventId: stop.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    const [afterExit] = await db
      .select({
        state: agents.state,
        pid: agents.pid,
        runtimeObservedState: agents.runtimeObservedState,
      })
      .from(agents)
      .where(and(eq(agents.taskId, subject.taskId), eq(agents.id, agentId)));
    expect(afterExit).toEqual({ state: "unknown", pid: null, runtimeObservedState: "unknown" });
    await expect(
      db.transaction((tx) => verifyAgentLifecycleProjection(tx, subject.taskId, agentId)),
    ).resolves.toBeUndefined();
  });

  it.each([null, 4242])(
    "revokes spawn evidence on observation-only reconciliation with pid %s",
    async (pid) => {
      const subject = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        withoutLifecycle: true,
      });
      const agentId = subject.coordinator.id;
      const incarnation = crypto.randomUUID();
      const created = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          dedupeKey: `reservation:${String(agentId)}:created`,
          previousLifecycleEventId: null,
          source: "system",
          payload: { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 },
        }),
      );
      let previous = await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          dedupeKey: `reservation:${String(agentId)}:requested`,
          previousLifecycleEventId: created.event.id,
          source: "system",
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId,
            runtimeId,
            executionGeneration: 1,
            spawnIncarnationId: incarnation,
          },
        }),
      );
      if (pid !== null) {
        previous = await db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: subject.taskId,
            agentId,
            dedupeKey: `reservation:${String(agentId)}:spawned`,
            previousLifecycleEventId: previous.event.id,
            source: "runtime",
            payload: {
              type: "AgentLifecycleSpawned",
              agentId,
              runtimeId,
              executionGeneration: 1,
              spawnIncarnationId: incarnation,
              pid,
              turnEpoch: 0,
            },
          }),
        );
      }
      const deadline = new Date("2030-01-02T10:00:00Z");
      await db
        .update(agents)
        .set({
          runtimeSpawnAcceptedIncarnationId: incarnation,
          runtimeSpawnAcceptedConnectionSeq: 1,
          strandedRepairAt: deadline,
        })
        .where(eq(agents.id, agentId));
      const observed = observeTestDatabase(pglite);
      const reconciled = await observed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: subject.taskId,
          agentId,
          dedupeKey: `reservation:${String(agentId)}:reconciled`,
          previousLifecycleEventId: previous.event.id,
          source: "runtime",
          payload: {
            type: "AgentLifecycleReconciled",
            agentId,
            runtimeId,
            executionGeneration: 1,
            spawnIncarnationId: incarnation,
            pid,
            state: pid === null ? "unknown" : "working",
            turnEpoch: 0,
            runtimeObservedState: pid === null ? "unknown" : "working",
            runtimeObservedTurnEpoch: 0,
            runtimeObservedAt: (pid === null ? previous.event.createdAt : new Date()).toISOString(),
          },
          lockOwners: () => Promise.resolve(),
          onApplied: () =>
            Promise.resolve({ value: undefined, taskViewsChanged: false, sources: [] }),
        }),
      );
      expect(reconciled.applied).toBe(true);
      expect(reconciled.publicationIntent).toBeNull();
      const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(owner).toMatchObject({
        runtimeSpawnAcceptedIncarnationId: null,
        runtimeSpawnAcceptedConnectionSeq: null,
        runtimeSpawnTerminalIncarnationId: pid === null ? incarnation : null,
        strandedRepairAt: deadline,
      });
      expect(
        observed.queries.filter(({ sql }) => /^WITH\s+"?due_work_/.test(sql.trim())),
      ).toHaveLength(0);
      await db.transaction((tx) => verifyAgentLifecycleProjection(tx, subject.taskId, agentId));
    },
  );

  it("publishes nothing when a state signal moves only the observation timestamp", async () => {
    const subject = await scaffoldTask(db, {
      taskNumber: 6461,
      taskSlug: "lifecycle-agent-steady-working",
      taskStatus: "created",
      withRuntime: { coordinatorRuntimeId: runtimeId },
      withWorker: false,
      withoutLifecycle: true,
    });
    const agentId = subject.coordinator.id;
    const incarnation = crypto.randomUUID();
    const created = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:created",
        previousLifecycleEventId: null,
        source: "system",
        payload: { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 },
      }),
    );
    const requested = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:spawn-requested",
        previousLifecycleEventId: created.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
        },
      }),
    );
    const spawned = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:spawned",
        previousLifecycleEventId: requested.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          pid: 4242,
          turnEpoch: 1,
        },
      }),
    );
    const working = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:working",
        previousLifecycleEventId: spawned.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 1,
          state: "working",
          runtimeObservedAt: new Date("2026-09-10T10:29:35.803Z").toISOString(),
        },
        lockOwners: () => Promise.resolve(),
        onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true, sources: [] }),
      }),
    );

    // The next tool call. Same state, later observation, nothing a view reads.
    const dueQueries = observeTestDatabase(pglite);
    const steady = await dueQueries.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:working-again",
        previousLifecycleEventId: working.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 1,
          state: "working",
          runtimeObservedAt: new Date("2026-09-10T10:29:35.872Z").toISOString(),
        },
        lockOwners: () => Promise.resolve(),
        onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true, sources: [] }),
      }),
    );
    // The row still moves — `runtimeObservedAt` is real bookkeeping — but no
    // frame ships, which is the whole point.
    // The spawn already moved the agent into `working`, so this first state
    // signal only fills in the observation columns. Nothing a view reads.
    expect(working.publicationIntent).toBeNull();
    expect(steady.projectionChanged).toBe(true);
    expect(steady.publicationIntent).toBeNull();

    const observationArming = dueQueries.queries.filter(({ sql }) =>
      /^(SELECT 1 FROM|UPDATE |WITH\s+"?due_work_)/.test(sql.trim()),
    );
    dueQueries.queries.length = 0;
    // A real transition through the same helper still publishes, and names the
    // agent sources rather than the coarse triple.
    const idle = await dueQueries.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:idle",
        previousLifecycleEventId: steady.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 1,
          state: "idle",
          runtimeObservedAt: new Date("2026-09-10T10:29:40.000Z").toISOString(),
        },
        lockOwners: () => Promise.resolve(),
        onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true, sources: [] }),
      }),
    );
    expect(idle.publicationIntent?.sources).toContain("agents.live");
    const transitionArming = dueQueries.queries.filter(({ sql }) =>
      /^(SELECT 1 FROM|UPDATE |WITH\s+"?due_work_)/.test(sql.trim()),
    );
    expect(observationArming).toHaveLength(0);
    expect(transitionArming).toHaveLength(2);
    console.info(
      `Lifecycle arming: observation=${observationArming.length}, transition=${transitionArming.length}`,
    );

    // A caller that reports no sources keeps the original coarse answer.
    const legacy = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: subject.taskId,
        agentId,
        dedupeKey: "steady:legacy",
        previousLifecycleEventId: idle.event.id,
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId,
          runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          turnEpoch: 1,
          state: "idle",
          runtimeObservedAt: new Date("2026-09-10T10:29:41.000Z").toISOString(),
        },
      }),
    );
    expect(legacy.projectionChanged).toBe(true);
    expect(legacy.publicationIntent).not.toBeNull();
    expect(legacy.publicationIntent?.sources).toBeUndefined();
  });
});

it("rediscovers a moved agent task once before invoking the lifecycle owner writer", async () => {
  const { db, pglite } = await createTestDatabase();
  const transaction = db.transaction.bind(db);
  try {
    const first = await scaffoldTask(db, { taskStatus: "running" });
    const second = await scaffoldTask(db, {
      accountId: first.accountId,
      userId: first.userId,
      taskStatus: "running",
      withWorker: false,
    });
    if (!first.worker) throw new Error("worker missing");
    const workerId = first.worker.id;
    const moveBeforeLock: typeof db.transaction = async (work, config) => {
      await db
        .update(agents)
        .set({ taskId: second.taskId, lastLifecycleEventId: null, projectionUpdatedAt: null })
        .where(eq(agents.id, workerId));
      return transaction(work, config);
    };
    const transactions = vi.spyOn(db, "transaction").mockImplementationOnce(moveBeforeLock);
    let invoked = 0;
    try {
      const ownerTask = await withAgentLifecycleOwner(db, workerId, (_tx, owner) => {
        invoked++;
        return Promise.resolve(owner.taskId);
      });
      expect(ownerTask).toBe(second.taskId);
      expect(invoked).toBe(1);
      expect(transactions).toHaveBeenCalledTimes(2);
    } finally {
      transactions.mockRestore();
    }
  } finally {
    await destroyTestDatabase(pglite);
  }
});
