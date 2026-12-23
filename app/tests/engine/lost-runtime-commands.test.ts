import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { RuntimeGitProvider } from "@/server/git/provider";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimeSignalReceipts,
  runtimeStateStreamCursors,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskAgentResumeOwners,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { contentionRetryClock } from "@/server/db/retry";
import { IDLE_TTL_STOP_REASON } from "@/server/engine/idle-agent-rest";
import { runWithTickWatchdog, TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import { DUE_WORK_CLAIM_WATCHDOG_MS } from "@/server/scheduler/due-work";
import { insertTaskEventRow } from "@/server/engine/events";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
import {
  settleLostRuntimeCommands,
  settleLostRuntimeCommandsBackstop,
  settleRuntimeInputRefusal,
  stampRuntimeCommandProcessAbsence,
  type LostRuntimeCommandCursor,
  type ReportedExecution,
} from "@/server/engine/lost-runtime-commands";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
import * as commands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as connection from "@/server/runtime/connection";
import {
  authorityForRuntime,
  markRuntimeReady,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { rearmFirstStartAfterTransientFailure } from "@/server/runtime/signals/spawn-failure";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { markAmbiguous } from "@/server/task-state/effects/lease";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import * as entityPublication from "@/server/task-state/entity-publication";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { barrier } from "../helpers/postgres";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { createTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { TEST_STREAM_EPOCH, testSignalContext, testSignalId } from "../helpers/runtime-signal";

const faults = vi.hoisted(() => ({
  failPendingInsert: false,
  beforePendingInsert: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
vi.mock("@/server/runtime/signals/spawn-failure", { spy: true });
// Spy on the actual export so cached cyclic imports observe the same fault-injection seam.
vi.mock("@/server/engine/pending-input-insert", async (original) => {
  const actual = await original<typeof import("@/server/engine/pending-input-insert")>();
  const insertPendingAgentInput = actual.insertPendingAgentInput;
  return {
    ...actual,
    insertPendingAgentInput: vi
      .spyOn(actual, "insertPendingAgentInput")
      .mockImplementation(async (...args: Parameters<typeof actual.insertPendingAgentInput>) => {
        if (faults.failPendingInsert) throw new Error("injected pending input failure");
        if (faults.beforePendingInsert) await faults.beforePendingInsert();
        return insertPendingAgentInput(...args);
      }),
  };
});

const INSTANCE_A = "instance-a";
const INSTANCE_B = "instance-b";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  vi.spyOn(RuntimeGitProvider.prototype, "checkStartBranch").mockResolvedValue({
    signing: { ok: true, value: { requiresSignedCommits: false } },
    existence: { ok: true, value: { exists: true } },
  });
  checkedSpyOn(commands, "sendRuntimeCommand");
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);

  ({ db, pglite } = await createTestDatabase());
  faults.failPendingInsert = false;
  faults.beforePendingInsert = undefined;
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(authorityForRuntime).mockImplementation((id) => sessionAuthority(id, `test:${id}`, 1));
});
afterEach(async () => {
  await flushBackgroundWork();
  await destroyTestDatabase(pglite);
});

async function effectRow(id: string) {
  const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
  if (!row) throw new Error(`missing effect ${id}`);
  return row;
}

async function agentRow(id: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, id));
  if (!row) throw new Error(`missing agent ${String(id)}`);
  return row;
}

/** Process B now holds connection 2 of the runtime. */
async function connectSecondProcess(runtimeId: string, instanceId = INSTANCE_B) {
  await db
    .update(runtimes)
    .set({
      activeConnectionId: `test:${runtimeId}:2`,
      activeConnectionSeq: 2,
      activeInstanceId: instanceId,
      capabilities: [],
    })
    .where(eq(runtimes.id, runtimeId));
}

async function stamp(
  runtimeId: string,
  connectionSeq: number,
  instanceId: string | null,
  reported: ReportedExecution[] = [],
) {
  return db.transaction((tx) =>
    stampRuntimeCommandProcessAbsence(tx, { runtimeId, connectionSeq, instanceId, reported }),
  );
}

async function commandFixture() {
  const s = await scaffoldTask(db, {
    freezeGitExecution: true,
    taskStatus: "running",
    withWorker: false,
    coordinatorState: "unknown",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: `test:${runtimeId}`,
      activeConnectionSeq: 1,
      activeInstanceId: INSTANCE_A,
    })
    .where(eq(runtimes.id, runtimeId));
  const spawnIncarnationId = crypto.randomUUID();
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "unknown",
      pid: null,
      executionGeneration: 3,
      turnIncarnationId: spawnIncarnationId,
    })
    .where(eq(agents.id, s.coordinator.id));
  await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
  if (!state) throw new Error("missing task state");

  async function insertCommand(
    kind: "runtime_input" | "runtime_stop" | "input_interrupt" | "replanning_interrupt",
    overrides: Partial<typeof taskEffects.$inferInsert> = {},
  ) {
    const [row] = await db
      .insert(taskEffects)
      .values({
        id: ulid(),
        taskId: s.taskId,
        effectKind: kind,
        target: String(s.coordinator.id),
        runtimeId,
        agentId: String(s.coordinator.id),
        executionGeneration: 3,
        spawnIncarnationId,
        turnEpoch: 0,
        originCycle: state?.cycle ?? 0,
        payload:
          kind === "runtime_input"
            ? { input: "continue" }
            : kind === "runtime_stop"
              ? { reason: "test stop" }
              : {},
        state: "ambiguous",
        attemptState: "dispatched",
        dispatchedAt: new Date(),
        ambiguousAt: new Date(),
        dispatchConnectionSeq: 1,
        dispatchInstanceId: INSTANCE_A,
        ...overrides,
      })
      .returning();
    if (!row) throw new Error("missing command effect");
    return row;
  }

  return { ...s, runtimeId, spawnIncarnationId, insertCommand };
}

describe("recorded runtime stop exit backstop", () => {
  it("settles only the exact stop without another continuation", async () => {
    const s = await commandFixture();
    const clearTaskDueWork = () =>
      db
        .update(tasks)
        .set({ conditionCheckDueAt: null, reviewNotifyDueAt: null })
        .where(eq(tasks.id, s.taskId));
    const taskDueWork = async () =>
      (
        await db
          .select({
            conditionCheckDueAt: tasks.conditionCheckDueAt,
            reviewNotifyDueAt: tasks.reviewNotifyDueAt,
          })
          .from(tasks)
          .where(eq(tasks.id, s.taskId))
      )[0];
    const [plain, ...untouched] = await Promise.all([
      s.insertCommand("runtime_stop"),
      s.insertCommand("runtime_stop", { spawnIncarnationId: crypto.randomUUID() }),
      s.insertCommand("runtime_stop", { executionGeneration: 2 }),
      s.insertCommand("runtime_stop", { attemptState: "claimed" }),
      ...[
        "taskPause",
        "validatorRecycleToken",
        "goalAcceptanceFreezeToken",
        "manualReplacement",
        "conversationRolloverId",
      ].map((key) =>
        s.insertCommand("runtime_stop", {
          payload: { reason: "test stop", [key]: "other continuation" },
        }),
      ),
      s.insertCommand("runtime_stop", { payload: { reason: "idle_ttl" } }),
    ]);
    await clearTaskDueWork();
    expect(await settleLostRuntimeCommands(db, { effectId: plain.id, limit: 1 })).toBe(0);
    expect(await taskDueWork()).toEqual({ conditionCheckDueAt: null, reviewNotifyDueAt: null });
    const before = await agentRow(s.coordinator.id);
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        previousLifecycleEventId: before.lastLifecycleEventId,
        dedupeKey: ulid(),
        source: "runtime",
        preclassifiedObsoleteReason: "stale_turn_epoch",
        payload: {
          type: "AgentLifecycleExited",
          agentId: s.coordinator.id,
          runtimeId: s.runtimeId,
          executionGeneration: 3,
          spawnIncarnationId: s.spawnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    expect(await taskDueWork()).toEqual({ conditionCheckDueAt: null, reviewNotifyDueAt: null });
    expect(await settleLostRuntimeCommands(db, { limit: 20 })).toBe(1);
    const armed = await taskDueWork();
    expect(armed?.conditionCheckDueAt).toBeInstanceOf(Date);
    expect(armed?.reviewNotifyDueAt).toBeInstanceOf(Date);
    expect(await effectRow(plain.id)).toMatchObject({
      state: "succeeded",
      attemptState: "acked",
      ambiguousAt: null,
      ambiguityDetail: null,
    });
    for (const effect of untouched)
      expect(await effectRow(effect.id)).toMatchObject({
        state: effect.state,
        attemptState: effect.attemptState,
      });
    expect(await agentRow(s.coordinator.id)).toMatchObject({
      executionGeneration: before.executionGeneration,
      turnIncarnationId: before.turnIncarnationId,
      state: before.state,
      pid: before.pid,
      stopReason: before.stopReason,
    });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await settleLostRuntimeCommands(db, { effectId: plain.id, limit: 1 })).toBe(0);
  });
});

async function firstStartFixture() {
  const s = await scaffoldTask(db, {
    freezeGitExecution: true,
    taskStatus: "created",
    withWorker: false,
    coordinatorState: "unknown",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "opus" },
          { efforts: [], id: "sonnet" },
        ],
      },
    ],
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: `test:${runtimeId}`,
      activeConnectionSeq: 1,
      activeInstanceId: INSTANCE_A,
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
  await deferredPostCommitWork.run([], () => startFixtureTask(db, { taskId: s.taskId, runtimeId }));
  const [spawn] = await db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
  if (!spawn) throw new Error("missing spawn");
  return { ...s, runtimeId, spawn };
}

describe("retained task pause loss proof", () => {
  it.each([INSTANCE_A, INSTANCE_B])(
    "uses only conclusive exact loss, snapshot instance=%s",
    async (instanceId) => {
      const f = await commandFixture();
      const ownerId = ulid();
      const stop = await f.insertCommand("runtime_stop", {
        payload: {
          reason: "task paused by user",
          taskPause: { resumeOwnerId: ownerId, pauseEventId: ulid() },
        },
        processAbsentAtSeq: 2,
        processAbsentInstanceId: instanceId,
      });
      await db.insert(taskAgentResumeOwners).values({
        id: ownerId,
        agentId: f.coordinator.id,
        taskId: f.taskId,
        runtimeId: f.runtimeId,
        mode: "continue",
        state: "admitted",
        predecessorExecutionGeneration: 3,
        predecessorSpawnIncarnationId: f.spawnIncarnationId,
        stopEffectId: stop.id,
        demandOrderId: ulid(),
        continueNotificationId: ulid(),
        admittedAt: new Date(),
        admittedCommandId: ulid(),
      });
      await db
        .update(agents)
        .set({
          intentionalStopAt: new Date(),
          stopReason: "task_paused",
          state: "working",
          pid: 4242,
          restartAttempts: 2,
        })
        .where(eq(agents.id, f.coordinator.id));
      expect(await settleLostRuntimeCommands(db, { effectId: stop.id, limit: 1 })).toBe(
        instanceId === INSTANCE_B ? 1 : 0,
      );
      expect(
        (
          await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, ownerId))
        )[0]?.stopProvenAt !== null,
      ).toBe(instanceId === INSTANCE_B);
      expect((await effectRow(stop.id)).state).toBe(
        instanceId === INSTANCE_B ? "succeeded" : "ambiguous",
      );
      expect(await agentRow(f.coordinator.id)).toMatchObject({
        state: instanceId === INSTANCE_B ? "unknown" : "working",
        restartAttempts: 2,
      });
    },
  );
});

describe("send boundary stamps", () => {
  it("a SpawnAgent send records its connection and process instance", async () => {
    const s = await firstStartFixture();
    expect(await dispatchRuntimeSpawnEffectById(db, s.spawn.id)).toBe("accepted_unsettled");
    expect(await effectRow(s.spawn.id)).toMatchObject({
      state: "ambiguous",
      attemptState: "dispatched",
      ambiguityDetail: { kind: "spawn_ack_without_evidence" },
      dispatchConnectionSeq: 1,
      dispatchInstanceId: INSTANCE_A,
      processAbsentAtSeq: null,
      processAbsentInstanceId: null,
    });
  });
});

describe("lost first start", () => {
  it("an acked first start the next connection omits re-arms in place", async () => {
    const s = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    const dispatched = await effectRow(s.spawn.id);
    // Same process reconnects: the ACK alone proves admission (branch a).
    await connectSecondProcess(s.runtimeId, INSTANCE_A);
    expect(await stamp(s.runtimeId, 2, INSTANCE_A)).toEqual([s.spawn.id]);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    const rearmed = await effectRow(s.spawn.id);
    expect(rearmed).toMatchObject({
      state: "pending",
      attemptState: null,
      payload: { firstStart: true, transientRetries: 1 },
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
      processAbsentAtSeq: null,
      processAbsentInstanceId: null,
    });
    expect(rearmed.spawnIncarnationId).not.toBe(dispatched.spawnIncarnationId);
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.outcome,
    ).toBeNull();
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
  });

  it.each([
    { draining: INSTANCE_B, expected: "transient" },
    { draining: INSTANCE_A, expected: "shutdown_cancelled" },
  ] as const)(
    "a start lost by draining instance $draining settles as $expected",
    async ({ draining, expected }) => {
      const s = await firstStartFixture();
      await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
      await db
        .update(runtimes)
        .set({ drainingInstanceId: draining })
        .where(eq(runtimes.id, s.runtimeId));
      await connectSecondProcess(s.runtimeId);
      expect(await stamp(s.runtimeId, 2, INSTANCE_B)).toEqual([s.spawn.id]);
      expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
      const rearmed = await effectRow(s.spawn.id);
      const [failure] = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SpawnFailed")));
      if (expected === "shutdown_cancelled") {
        expect(rearmed).toMatchObject({ state: "pending", payload: { transientRetries: 0 } });
        expect(rearmed.availableAt.getTime()).toBe(rearmed.updatedAt.getTime());
        expect(failure?.payload).toMatchObject({
          errorClass: "shutdown_cancelled",
          error: `runtime ${s.runtimeId} shutdown cancelled the acknowledged spawn`,
        });
        expect(failure?.payload).not.toHaveProperty("retryAt");
      } else {
        expect(rearmed).toMatchObject({ state: "pending", payload: { transientRetries: 1 } });
        expect(rearmed.availableAt.getTime() - rearmed.updatedAt.getTime()).toBe(30_000);
        expect(failure?.payload).toMatchObject({
          errorClass: "transient",
          error: `runtime ${s.runtimeId} lost the acknowledged spawn`,
          retryAt: rearmed.availableAt.toISOString(),
        });
      }
    },
  );

  it("the dead process's replayed AgentSpawned does not revive the settled start", async () => {
    const s = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    const dispatched = await effectRow(s.spawn.id);
    // Process A was killed after the ACK; process B's snapshot omits the start.
    await connectSecondProcess(s.runtimeId);
    expect(await stamp(s.runtimeId, 2, INSTANCE_B)).toEqual([s.spawn.id]);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    const rearmed = await effectRow(s.spawn.id);
    const agentBefore = await agentRow(s.coordinator.id);
    // B's snapshot installed a high-water covering A's undelivered outbox frames.
    await setRuntimeStateStream(db, s.runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 5 });
    const connectionId = `test:${s.runtimeId}:2`;
    const authority = sessionAuthority(s.runtimeId, connectionId, 2);
    vi.mocked(authorityForRuntime).mockReturnValue(authority);

    // B replays A's durable AgentSpawned for the lost incarnation.
    const outcome = await handleRuntimeSignal(
      {
        type: "AgentSpawned",
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: 3,
        agentId: String(s.coordinator.id),
        executionGeneration: dispatched.executionGeneration ?? 0,
        spawnIncarnationId: dispatched.spawnIncarnationId ?? undefined,
        turnEpoch: 0,
        pid: 4242,
        worktreePath: "/tmp/lost-start",
      },
      testSignalContext({
        runtimeId: s.runtimeId,
        connectionId,
        sessionAuthority: authority,
        signalId: testSignalId(3),
      }),
    );

    // Acknowledged so the runtime's durable stream moves past the frame, and
    // journaled only as an obsolete fact of the superseded sequence.
    expect(outcome.ack).toBe("completed");
    const [receipt] = await db
      .select({ result: runtimeSignalReceipts.result })
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, s.runtimeId),
          eq(runtimeSignalReceipts.signalId, testSignalId(3)),
        ),
      );
    expect(receipt?.result).toBe("completed");
    const lifecycle = await db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.lifecycleAgentId, s.coordinator.id));
    expect(lifecycle.map((row) => row.payload)).toContainEqual(
      expect.objectContaining({
        type: "AgentLifecycleSpawned",
        spawnIncarnationId: dispatched.spawnIncarnationId,
        streamObsoleteReason: "sequence_superseded",
      }),
    );

    expect(await effectRow(s.spawn.id)).toMatchObject({
      state: rearmed.state,
      attemptState: rearmed.attemptState,
      spawnIncarnationId: rearmed.spawnIncarnationId,
    });
    expect(rearmed.spawnIncarnationId).not.toBe(dispatched.spawnIncarnationId);
    const agentAfter = await agentRow(s.coordinator.id);
    expect(agentAfter).toMatchObject({
      state: agentBefore.state,
      pid: agentBefore.pid,
      turnIncarnationId: agentBefore.turnIncarnationId,
    });
    expect(agentAfter.pid).not.toBe(4242);
    const spawns = await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
    expect(spawns).toEqual([{ id: s.spawn.id }]);
    const [cursor] = await db
      .select({ sequence: runtimeStateStreamCursors.sequence })
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, s.runtimeId));
    expect(cursor?.sequence).toBe(5);
  });
});

describe("lost runtime_input", () => {
  it("settles dead, queues one Continue and clears the recovery attention", async () => {
    const s = await commandFixture();
    const input = await s.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const before = await db.transaction((tx) =>
      recomputeTaskEntityFields(tx, s.taskId, {
        entityFields: ["hasAmbiguousRuntimeInputEffect"],
        internalFields: [],
      }),
    );
    expect(before?.entity.hasAmbiguousRuntimeInputEffect).toBe(true);

    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    expect(await effectRow(input.id)).toMatchObject({
      state: "dead",
      lastError: "runtime lost the target process",
    });
    const queued = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `lost-input:${input.id}`));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      targetAgentId: s.coordinator.id,
      kind: "resume_continue_nudge",
      payload: "continue",
    });
    const after = await db.transaction((tx) =>
      recomputeTaskEntityFields(tx, s.taskId, {
        entityFields: ["hasAmbiguousRuntimeInputEffect"],
        internalFields: [],
      }),
    );
    expect(after?.entity.hasAmbiguousRuntimeInputEffect).toBe(false);

    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `lost-input:${input.id}`)),
    ).toHaveLength(1);
  });

  it("reuses the continue's own transcript row when the effect carries one", async () => {
    const s = await commandFixture();
    const covering = await insertTaskEventRow(db, {
      taskId: s.taskId,
      agentId: s.coordinator.id,
      eventType: "SystemInput",
      source: "system",
      payload: { type: "SystemInput", kind: "resume_continue_nudge", text: "continue" },
    });
    if (!covering) throw new Error("expected the continue's transcript row");
    const input = await s.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
      payload: { input: "continue", triggeringEventId: covering.id },
    });

    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    const [queued] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `lost-input:${input.id}`));
    expect(queued?.triggeringEventId).toBe(covering.id);
    const systemInputs = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
    expect(systemInputs).toEqual([{ id: covering.id }]);
  });

  it("a failure after the kill rolls back the kill and the Continue", async () => {
    const s = await commandFixture();
    const input = await s.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    faults.failPendingInsert = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
    consoleError.mockRestore();
    expect(await effectRow(input.id)).toMatchObject({ state: "ambiguous" });
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `lost-input:${input.id}`)),
    ).toHaveLength(0);
    faults.failPendingInsert = false;
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    expect(await effectRow(input.id)).toMatchObject({ state: "dead" });
  });
});

describe("refused runtime_input", () => {
  const REJECTED = "runtime rejected input: unknown agent";
  const CLOSED = "task closed before the input delivery was resolved";
  const LEASE = "refusal-lease";

  const continues = (effectId: string) =>
    db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `lost-input:${effectId}`));

  async function closeTask(taskId: string, outcome: "success" | "abandoned" | "error") {
    await db
      .update(taskStates)
      .set({ phase: "closed", outcome, closureCause: "user", finishedAt: new Date() })
      .where(eq(taskStates.taskId, taskId));
  }

  async function leasedInput(
    s: Awaited<ReturnType<typeof commandFixture>>,
    overrides: Partial<typeof taskEffects.$inferInsert> = {},
  ) {
    return s.insertCommand("runtime_input", {
      state: "leased",
      leaseToken: LEASE,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      ambiguousAt: null,
      ...overrides,
    });
  }

  it("records the refusal on the leased attempt, settles it dead and queues one Continue", async () => {
    const s = await commandFixture();
    const input = await leasedInput(s);

    expect(await settleRuntimeInputRefusal(db, input, LEASE)).toBe("recorded");
    expect(await effectRow(input.id)).toMatchObject({
      state: "dead",
      leaseToken: null,
      lastError: REJECTED,
      ambiguityDetail: { kind: "runtime_input_unknown_agent" },
    });
    expect(await continues(input.id)).toMatchObject([
      { targetAgentId: s.coordinator.id, kind: "resume_continue_nudge", payload: "continue" },
    ]);
    expect(await settleLostRuntimeCommandsBackstop(db)).toBe(0);
    expect(await continues(input.id)).toHaveLength(1);
  });

  it("keeps the proof when lease recovery already made the attempt ambiguous", async () => {
    const s = await commandFixture();
    const input = await leasedInput(s, { leaseExpiresAt: new Date(Date.now() - 60_000) });
    await sweepExpiredLeases(db);
    expect(await effectRow(input.id)).toMatchObject({
      state: "ambiguous",
      ambiguityDetail: { kind: "dispatch_outcome_unresolved" },
    });

    expect(await settleRuntimeInputRefusal(db, input, LEASE)).toBe("recorded");
    expect(await effectRow(input.id)).toMatchObject({ state: "dead", lastError: REJECTED });
    expect(await continues(input.id)).toHaveLength(1);
  });

  it("ignores a refusal for another attempt", async () => {
    const s = await commandFixture();
    const input = await leasedInput(s);
    if (input.dispatchedAt === null) throw new Error("fixture input was not dispatched");
    const other = { ...input, dispatchedAt: new Date(input.dispatchedAt.getTime() - 1_000) };

    expect(await settleRuntimeInputRefusal(db, other, LEASE)).toBe("lost_lease");
    expect(await effectRow(input.id)).toMatchObject({ state: "leased", leaseToken: LEASE });
    expect(await continues(input.id)).toHaveLength(0);
  });

  it("a failed settlement leaves the proof to the backstop", async () => {
    const s = await commandFixture();
    const input = await leasedInput(s);
    faults.failPendingInsert = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await settleRuntimeInputRefusal(db, input, LEASE)).toBe("recorded");
    consoleError.mockRestore();
    expect(await effectRow(input.id)).toMatchObject({
      state: "ambiguous",
      lastError: REJECTED,
      ambiguityDetail: { kind: "runtime_input_unknown_agent" },
    });
    expect(await continues(input.id)).toHaveLength(0);

    faults.failPendingInsert = false;
    expect(await settleLostRuntimeCommandsBackstop(db)).toBe(1);
    expect(await effectRow(input.id)).toMatchObject({ state: "dead", lastError: REJECTED });
    expect(await continues(input.id)).toHaveLength(1);
  });

  it("a paused execution is settled without a Continue", async () => {
    const s = await commandFixture();
    const ownerId = ulid();
    const stop = await s.insertCommand("runtime_stop", {
      payload: {
        reason: "task paused by user",
        taskPause: { resumeOwnerId: ownerId, pauseEventId: ulid() },
      },
    });
    await db.insert(taskAgentResumeOwners).values({
      id: ownerId,
      agentId: s.coordinator.id,
      taskId: s.taskId,
      runtimeId: s.runtimeId,
      mode: "continue",
      state: "admitted",
      predecessorExecutionGeneration: 3,
      predecessorSpawnIncarnationId: s.spawnIncarnationId,
      stopEffectId: stop.id,
      demandOrderId: ulid(),
      continueNotificationId: ulid(),
      admittedAt: new Date(),
      admittedCommandId: ulid(),
    });
    const input = await leasedInput(s);

    expect(await settleRuntimeInputRefusal(db, input, LEASE)).toBe("recorded");
    expect(await effectRow(input.id)).toMatchObject({ state: "dead", lastError: REJECTED });
    expect(await continues(input.id)).toHaveLength(0);
  });

  it.each(["refusal first", "absence first"] as const)(
    "refusal and process absence settle once, %s",
    async (order) => {
      const s = await commandFixture();
      const input = await leasedInput(s, {
        processAbsentAtSeq: 2,
        processAbsentInstanceId: INSTANCE_B,
      });
      if (order === "absence first") {
        expect(await settleLostRuntimeCommands(db, { effectId: input.id, limit: 1 })).toBe(1);
        expect(await settleRuntimeInputRefusal(db, input, LEASE)).toBe("lost_lease");
      } else {
        expect(await settleRuntimeInputRefusal(db, input, LEASE)).toBe("recorded");
        expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
      }
      expect(await effectRow(input.id)).toMatchObject({
        state: "dead",
        lastError: order === "absence first" ? "runtime lost the target process" : REJECTED,
      });
      expect(await continues(input.id)).toHaveLength(1);
    },
  );

  it("unknown delivery after a cancel is retired whatever the attempt state", async () => {
    const s = await commandFixture();
    const claimed = await leasedInput(s, {
      attemptState: "claimed",
      dispatchedAt: null,
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
    });
    await closeTask(s.taskId, "abandoned");

    expect(
      await markAmbiguous(
        db,
        { id: claimed.id, leaseToken: LEASE },
        { kind: "dispatch_outcome_unresolved", summary: "preparation failed" },
        "preparation failed",
      ),
    ).toMatchObject({ outcome: "applied" });
    expect(await effectRow(claimed.id)).toMatchObject({
      state: "dead",
      lastError: CLOSED,
      failureNotice: null,
      ambiguityDetail: { kind: "dispatch_outcome_unresolved" },
    });
    expect(await continues(claimed.id)).toHaveLength(0);
  });

  it.each([
    ["abandoned", "dead"],
    ["success", "dead"],
    ["error", "ambiguous"],
  ] as const)(
    "lease expiry after a close with outcome %s leaves the input %s",
    async (outcome, state) => {
      const s = await commandFixture();
      const input = await leasedInput(s, { leaseExpiresAt: new Date(Date.now() - 60_000) });
      await closeTask(s.taskId, outcome);

      await sweepExpiredLeases(db);
      const settled = await effectRow(input.id);
      // Retired or not, the unresolved dispatch stays on the row as evidence.
      expect(settled).toMatchObject({
        state,
        failureNotice: null,
        lastError: state === "dead" ? CLOSED : "effect lease expired before completion",
        ambiguityDetail: {
          kind: "dispatch_outcome_unresolved",
          summary: "effect lease expired before completion",
        },
      });
      expect(settled.ambiguousAt).not.toBeNull();
      expect(await continues(input.id)).toHaveLength(0);
    },
  );
});

describe("lost stops and interrupts", () => {
  it.each(["runtime_stop", "input_interrupt", "replanning_interrupt"] as const)(
    "a lost %s settles dead",
    async (kind) => {
      const s = await commandFixture();
      const effect = await s.insertCommand(kind, {
        processAbsentAtSeq: 2,
        processAbsentInstanceId: INSTANCE_B,
      });
      expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
      expect(await effectRow(effect.id)).toMatchObject({
        state: "dead",
        leaseToken: null,
        lastError: "runtime lost the target process",
      });
    },
  );

  it.each([true, false])(
    "a lost goal-acceptance freeze stop confirms the freeze, exact exit durable=%s",
    async (withExit) => {
      const s = await commandFixture();
      const freezeToken = crypto.randomUUID();
      await db
        .update(agents)
        .set({ goalAcceptanceFreezeToken: freezeToken })
        .where(eq(agents.id, s.coordinator.id));
      if (withExit) {
        const { appendRuntimeAgentLifecycle } = await import("@/server/runtime/signals/lifecycle");
        await db.transaction((tx) =>
          appendRuntimeAgentLifecycle(tx, {
            taskId: s.taskId,
            agentId: s.coordinator.id,
            signalId: crypto.randomUUID(),
            payload: {
              type: "AgentLifecycleExited",
              agentId: s.coordinator.id,
              runtimeId: s.runtimeId,
              executionGeneration: 3,
              spawnIncarnationId: s.spawnIncarnationId,
              exitCode: 0,
              signal: null,
              reason: "stopped",
            },
          }),
        );
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, s.coordinator.id));
      }
      const stop = await s.insertCommand("runtime_stop", {
        payload: { reason: "goal acceptance freeze", goalAcceptanceFreezeToken: freezeToken },
        processAbsentAtSeq: 2,
        processAbsentInstanceId: INSTANCE_B,
      });
      expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
      expect(await effectRow(stop.id)).toMatchObject({
        state: "succeeded",
        attemptState: "acked",
      });
      expect((await agentRow(s.coordinator.id)).goalAcceptanceFreezeStopConfirmedAt).not.toBeNull();
    },
  );
});

describe("lost idle-TTL stop", () => {
  async function restingFixture() {
    const s = await commandFixture();
    const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
    const head = (await agentRow(s.coordinator.id)).lastLifecycleEventId;
    const identity = {
      agentId: s.coordinator.id,
      runtimeId: s.runtimeId,
      executionGeneration: 3,
      spawnIncarnationId: s.spawnIncarnationId,
    };
    const requested = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        dedupeKey: `test:idle-stop-requested:${s.taskId}`,
        previousLifecycleEventId: head,
        source: "system",
        payload: { type: "AgentLifecycleSpawnRequested", ...identity },
      }),
    );
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        dedupeKey: `test:idle-stop-spawned:${s.taskId}`,
        previousLifecycleEventId: requested.event.id,
        source: "runtime",
        payload: { type: "AgentLifecycleSpawned", ...identity, pid: 4242, turnEpoch: 0 },
      }),
    );
    const requestedAt = new Date();
    await db
      .update(agents)
      .set({ stopReason: "idle_ttl", intentionalStopAt: requestedAt })
      .where(eq(agents.id, s.coordinator.id));
    const stop = await s.insertCommand("runtime_stop", {
      payload: {
        reason: "idle_ttl",
        idleRest: {
          idleSince: requestedAt.toISOString(),
          turnEpoch: 0,
          requestedAt: requestedAt.toISOString(),
        },
      },
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    return { ...s, stop };
  }

  it.each([false, true])(
    "settles as a rest exit and starts the agent for owed input, claimed=%s",
    async (claimed) => {
      const s = await restingFixture();
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "work queued during the stop",
        kind: "review_notice",
        ...(claimed
          ? {
              dispatchClaimedAt: new Date(),
              deliveryAttemptId: ulid(),
              sentSpawnIncarnationId: s.spawnIncarnationId,
            }
          : {}),
      });
      expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
      await flushBackgroundWork();
      expect(await effectRow(s.stop.id)).toMatchObject({ state: "succeeded" });
      expect(await agentRow(s.coordinator.id)).toMatchObject({
        state: "unknown",
        pid: null,
        stopReason: "idle_ttl",
      });
      const [input] = await db.select().from(pendingAgentInputs);
      expect(input?.sentSpawnIncarnationId).not.toBe(s.spawnIncarnationId);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
          (e) => e.effectKind === "agent_spawn_request",
        ),
      ).toHaveLength(1);
    },
  );

  it("settles without a start when nothing is owed", async () => {
    const s = await restingFixture();
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    await flushBackgroundWork();
    expect(await effectRow(s.stop.id)).toMatchObject({ state: "succeeded" });
    expect(await agentRow(s.coordinator.id)).toMatchObject({ state: "unknown", pid: null });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
        (e) => e.effectKind === "agent_spawn_request",
      ),
    ).toEqual([]);
  });
});

describe("absence stamps and the loss predicate", () => {
  it("a snapshot on the dispatch connection stamps nothing", async () => {
    const s = await commandFixture();
    const input = await s.insertCommand("runtime_input");
    expect(await stamp(s.runtimeId, 1, INSTANCE_A)).toEqual([]);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
    expect((await effectRow(input.id)).state).toBe("ambiguous");
  });

  it("a command without a dispatch seq is never stamped", async () => {
    const s = await commandFixture();
    const input = await s.insertCommand("runtime_input", {
      dispatchConnectionSeq: null,
      dispatchInstanceId: null,
    });
    expect(await stamp(s.runtimeId, 2, INSTANCE_B)).toEqual([]);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
    expect((await effectRow(input.id)).state).toBe("ambiguous");
  });

  it("an exact snapshot entry keeps the command unstamped", async () => {
    const s = await commandFixture();
    await s.insertCommand("runtime_input");
    expect(
      await stamp(s.runtimeId, 2, INSTANCE_B, [
        {
          agentId: String(s.coordinator.id),
          executionGeneration: 3,
          spawnIncarnationId: s.spawnIncarnationId,
        },
      ]),
    ).toEqual([]);
  });

  it.each([
    ["dispatch", { dispatchInstanceId: null, processAbsentInstanceId: INSTANCE_B }],
    ["absence", { dispatchInstanceId: INSTANCE_A, processAbsentInstanceId: null }],
  ] as const)("a missing %s instance is not proof", async (_side, instances) => {
    const s = await commandFixture();
    const input = await s.insertCommand("runtime_input", {
      ...instances,
      processAbsentAtSeq: 2,
    });
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
    expect((await effectRow(input.id)).state).toBe("ambiguous");
  });

  it("an unacked command stays open until a new process strengthens the stamp", async () => {
    const s = await commandFixture();
    const input = await s.insertCommand("runtime_input");
    await connectSecondProcess(s.runtimeId, INSTANCE_A);
    expect(await stamp(s.runtimeId, 2, INSTANCE_A)).toEqual([input.id]);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(0);
    expect((await effectRow(input.id)).state).toBe("ambiguous");

    // A same-process snapshot cannot weaken or replace the inconclusive stamp
    // with another inconclusive one.
    expect(await stamp(s.runtimeId, 3, INSTANCE_A)).toEqual([]);
    expect(await stamp(s.runtimeId, 4, INSTANCE_B)).toEqual([input.id]);
    expect(await effectRow(input.id)).toMatchObject({
      processAbsentAtSeq: 4,
      processAbsentInstanceId: INSTANCE_B,
    });
    expect(await stamp(s.runtimeId, 5, "instance-c")).toEqual([]);
    expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
    expect((await effectRow(input.id)).state).toBe("dead");
  });
});

describe("durable backstop", () => {
  async function lostStart() {
    const s = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    await connectSecondProcess(s.runtimeId);
    await stamp(s.runtimeId, 2, INSTANCE_B);
    return s;
  }

  async function expireBackstopAt(
    reached: ReturnType<typeof barrier>,
    release: ReturnType<typeof barrier>,
    cursor: LostRuntimeCommandCursor,
  ) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const completed = Promise.withResolvers<number | Error>();
    const watchdog = runWithTickWatchdog(
      { name: "lost command claim", deadlineMs: DUE_WORK_CLAIM_WATCHDOG_MS },
      async (signal) => {
        const work = settleLostRuntimeCommands(db, { limit: 1, cursor, signal });
        void work.then(completed.resolve, completed.resolve);
        return work;
      },
    ).catch((error: Error) => error);
    try {
      const boundary = await Promise.race([
        reached.wait.then(() => "reached"),
        completed.promise.then(() => "completed"),
      ]);
      expect(boundary).toBe("reached");
      await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
      const error = await watchdog;
      expect(error).toBeInstanceOf(TickWatchdogExpiredError);
      release.release();
      expect(await completed.promise).toBe(error);
    } finally {
      release.release();
      await completed.promise;
      vi.useRealTimers();
    }
  }

  it("a replica without the runtime socket settles a lost start from durable evidence", async () => {
    const s = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    await connectSecondProcess(s.runtimeId);
    await stamp(s.runtimeId, 2, INSTANCE_B);
    await db.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, s.coordinator.id));
    await db
      .update(taskEffects)
      .set({ executionGeneration: 1 })
      .where(eq(taskEffects.id, s.spawn.id));
    vi.mocked(runtimeHasCapability).mockReturnValue(false);
    expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(1);
    expect(await effectRow(s.spawn.id)).toMatchObject({
      state: "pending",
      payload: { firstStart: true, transientRetries: 1 },
    });
  });

  it("a cascade that leaves the start open rolls back and stays retryable", async () => {
    const s = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    await connectSecondProcess(s.runtimeId);
    await stamp(s.runtimeId, 2, INSTANCE_B);
    await db.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, s.coordinator.id));
    await db
      .update(taskEffects)
      .set({ executionGeneration: 1 })
      .where(eq(taskEffects.id, s.spawn.id));
    // Leave the effect open after applying the failure lifecycle fact; rollback
    // must discard that fact and make the same dedupe key retryable.
    const before = await agentRow(s.coordinator.id);
    const beforeEffect = await effectRow(s.spawn.id);
    const beforeEvents = await db.select().from(events).where(eq(events.taskId, s.taskId));
    vi.mocked(rearmFirstStartAfterTransientFailure).mockClear().mockResolvedValueOnce(undefined);
    expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(0);
    expect(rearmFirstStartAfterTransientFailure).toHaveBeenCalledOnce();
    expect(await effectRow(s.spawn.id)).toEqual(beforeEffect);
    expect(await agentRow(s.coordinator.id)).toEqual(before);
    expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(beforeEvents);
    expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(1);
    expect((await effectRow(s.spawn.id)).state).toBe("pending");
  });

  it("a lost start on a disconnected runtime does not block other lost commands", async () => {
    const old = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, old.spawn.id);
    await connectSecondProcess(old.runtimeId);
    await stamp(old.runtimeId, 2, INSTANCE_B);
    await db
      .update(runtimes)
      .set({ activeConnectionId: null })
      .where(eq(runtimes.id, old.runtimeId));
    const newer = await commandFixture();
    const input = await newer.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    expect(await settleLostRuntimeCommands(db, { limit: 1 })).toBe(1);
    expect((await effectRow(input.id)).state).toBe("dead");
    expect((await effectRow(old.spawn.id)).state).toBe("ambiguous");
  });

  it("a lost start waits while the holding session's lease is expired", async () => {
    const s = await firstStartFixture();
    await dispatchRuntimeSpawnEffectById(db, s.spawn.id);
    await connectSecondProcess(s.runtimeId);
    await stamp(s.runtimeId, 2, INSTANCE_B);
    await db
      .update(runtimes)
      .set({ connectionLeaseAt: new Date(Date.now() - 120_000) })
      .where(eq(runtimes.id, s.runtimeId));
    expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(0);
    expect((await effectRow(s.spawn.id)).state).toBe("ambiguous");
    await db
      .update(runtimes)
      .set({ connectionLeaseAt: new Date() })
      .where(eq(runtimes.id, s.runtimeId));
    expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(1);
    expect((await effectRow(s.spawn.id)).state).toBe("pending");
  });

  it("resumes just after the last processed command when a backstop page is aborted", async () => {
    const s = await commandFixture();
    const first = await s.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const second = await s.insertCommand("runtime_stop", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const cursor: LostRuntimeCommandCursor = { afterId: null };
    const entered = barrier();
    const hold = barrier();
    const settled = barrier();
    const dispatchSeq = async () =>
      (
        await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, s.runtimeId))
      )[0]?.seq ?? 0;
    const beforeSeq = await dispatchSeq();
    faults.beforePendingInsert = async () => {
      entered.release();
      await hold.wait;
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pass = runWithTickWatchdog(
      { name: "lost command claim", deadlineMs: DUE_WORK_CLAIM_WATCHDOG_MS },
      async (signal) => {
        try {
          return await settleLostRuntimeCommands(db, { limit: 2, cursor, signal });
        } finally {
          settled.release();
        }
      },
    ).catch((error: Error) => error);
    try {
      await entered.wait;
      await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
      expect(await pass).toBeInstanceOf(TickWatchdogExpiredError);
      hold.release();
      await settled.wait;
      expect((await effectRow(first.id)).state).toBe("dead");
      expect((await effectRow(second.id)).state).toBe("ambiguous");
      expect(cursor.afterId).toBe(first.id);
      expect(await dispatchSeq()).toBeGreaterThan(beforeSeq);
      expect(await settleLostRuntimeCommands(db, { limit: 2, cursor })).toBe(1);
      expect((await effectRow(second.id)).state).toBe("dead");
    } finally {
      hold.release();
      await settled.wait;
      faults.beforePendingInsert = undefined;
      vi.useRealTimers();
    }
  });

  it("does not settle a lost spawn when the live runtime lookup returns after the watchdog", async () => {
    const earlier = await commandFixture();
    const first = await earlier.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const s = await lostStart();
    const cursor: LostRuntimeCommandCursor = { afterId: null };
    expect(await settleLostRuntimeCommands(db, { cursor, limit: 1 })).toBe(1);
    expect(cursor.afterId).toBe(first.id);
    const before = await effectRow(s.spawn.id);
    const reached = barrier();
    const release = barrier();
    const runQuery = pglite.query.bind(pglite);
    const query = vi.spyOn(pglite, "query").mockImplementation(async (sql, ...args) => {
      if (sql.includes('"draining_instance_id"') && sql.includes('from "runtimes"')) {
        reached.release();
        await release.wait;
      }
      return runQuery(sql, ...args);
    });
    const transaction = vi.spyOn(db, "transaction");
    const log = vi.spyOn(console, "error");
    try {
      await expireBackstopAt(reached, release, cursor);
      expect(transaction).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining("settlement failed"),
        expect.anything(),
      );
      expect(await effectRow(s.spawn.id)).toEqual(before);
      expect(cursor.afterId).toBe(first.id);
    } finally {
      log.mockRestore();
      query.mockRestore();
      transaction.mockRestore();
    }
    expect(await settleLostRuntimeCommands(db, { cursor, limit: 1 })).toBe(1);
    expect((await effectRow(s.spawn.id)).state).toBe("pending");
  });

  it("does not open a second receipt transaction when the first becomes retryable after the watchdog", async () => {
    const s = await lostStart();
    const cursor: LostRuntimeCommandCursor = { afterId: null };
    const before = await effectRow(s.spawn.id);
    const reached = barrier();
    const release = barrier();
    const sleep = vi.spyOn(contentionRetryClock, "sleep").mockResolvedValue(undefined);
    const runTransaction = db.transaction.bind(db);
    const transaction = vi.spyOn(db, "transaction").mockImplementationOnce((_fn, config) =>
      runTransaction(async () => {
        reached.release();
        await release.wait;
        throw Object.assign(new Error("lock not available"), { code: "55P03" });
      }, config),
    );
    try {
      await expireBackstopAt(reached, release, cursor);
      expect(sleep).toHaveBeenCalledOnce();
      expect(transaction).toHaveBeenCalledOnce();
      expect(cursor.afterId).toBeNull();
      expect(await effectRow(s.spawn.id)).toEqual(before);
    } finally {
      transaction.mockRestore();
      sleep.mockRestore();
    }
    expect(await settleLostRuntimeCommands(db, { cursor, limit: 1 })).toBe(1);
    expect((await effectRow(s.spawn.id)).state).toBe("pending");
  });

  it("does not open the idle-stop fallback after a journal transaction crosses the watchdog", async () => {
    const s = await commandFixture();
    const stop = await s.insertCommand("runtime_stop", {
      payload: { reason: IDLE_TTL_STOP_REASON },
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const cursor: LostRuntimeCommandCursor = { afterId: null };
    const reached = barrier();
    const release = barrier();
    const runTransaction = db.transaction.bind(db);
    const transaction = vi.spyOn(db, "transaction").mockImplementationOnce((fn, config) =>
      runTransaction(async (tx) => {
        const result = await fn(tx);
        reached.release();
        await release.wait;
        return result;
      }, config),
    );
    try {
      await expireBackstopAt(reached, release, cursor);
      expect(transaction).toHaveBeenCalledOnce();
      expect(cursor.afterId).toBeNull();
      expect(await effectRow(stop.id)).toEqual(stop);
    } finally {
      transaction.mockRestore();
    }
    expect(await settleLostRuntimeCommands(db, { cursor, limit: 1 })).toBe(1);
    expect((await effectRow(stop.id)).state).toBe("succeeded");
  });

  it("the backstop cursor moves past a command that keeps failing", async () => {
    const s = await commandFixture();
    const failing = await s.insertCommand("runtime_input", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const later = await s.insertCommand("runtime_stop", {
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    faults.failPendingInsert = true;
    const cursor: LostRuntimeCommandCursor = { afterId: null };
    expect(await settleLostRuntimeCommands(db, { limit: 1, cursor })).toBe(0);
    expect(cursor.afterId).toBe(failing.id);
    expect(await settleLostRuntimeCommands(db, { limit: 1, cursor })).toBe(1);
    expect((await effectRow(later.id)).state).toBe("dead");
    // The scan reached the end and wraps on the next poll.
    expect(await settleLostRuntimeCommands(db, { limit: 1, cursor })).toBe(0);
    expect(cursor.afterId).toBeNull();
    faults.failPendingInsert = false;
    expect(await settleLostRuntimeCommandsBackstop(db)).toBe(1);
    expect((await effectRow(failing.id)).state).toBe("dead");
  });
});

describe("lost freeze stop on an errored coordinator", () => {
  it("projects the process loss, confirms the freeze and settles the stop", async () => {
    const s = await commandFixture();
    const freezeToken = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        state: "errored",
        errorType: "quota_exceeded",
        pid: null,
        goalAcceptanceFreezeToken: freezeToken,
      })
      .where(eq(agents.id, s.coordinator.id));
    const stop = await s.insertCommand("runtime_stop", {
      payload: { reason: "goal acceptance freeze", goalAcceptanceFreezeToken: freezeToken },
      processAbsentAtSeq: 2,
      processAbsentInstanceId: INSTANCE_B,
    });
    const publish = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
    try {
      expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
      // The projected process loss reaches the cached task entity's agent part.
      expect(
        publish.mock.calls.some(([, frame]) => {
          const change = entityPublication.taskEntityChangeFrameFromMutation(frame);
          return (
            change.taskId === s.taskId &&
            (change.agentPatch !== undefined || change.lazySlices.includes("agents"))
          );
        }),
      ).toBe(true);
    } finally {
      publish.mockRestore();
    }
    expect((await effectRow(stop.id)).state).toBe("succeeded");
    const coordinator = await agentRow(s.coordinator.id);
    expect(coordinator.state).toBe("unknown");
    expect(coordinator.goalAcceptanceFreezeStopConfirmedAt).toBeInstanceOf(Date);
  });
});

async function startFixtureTask(
  db: Parameters<typeof spawnCoordinatorAndDeliverTask>[0],
  input: { taskId: string; runtimeId: string },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  const config = (await readScheduledDispatchConfigurations(db, [input.taskId])).get(input.taskId);
  const [existingAgent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
  if (!task || !config) throw new Error("First-start fixture configuration missing");
  return spawnCoordinatorAndDeliverTask(db, {
    task,
    project: config.project,
    coordinatorRoleId: config.coordinatorRole.id,
    rt: { id: input.runtimeId },
    spawnConfig: await resolveCoordinatorStartConfig(
      db,
      task,
      config.workflow,
      config.coordinatorRole,
    ),
    autoResumeOnQuota: false,
    action: { commandId: `test-start:${input.taskId}` },
    ingress: "browser",
    ...(existingAgent ? { existingAgent } : {}),
  });
}
