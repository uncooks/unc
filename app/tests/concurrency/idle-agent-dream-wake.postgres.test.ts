import { createForkSlotAdmissionJob } from "@/server/engine/fork-spawn-reissue";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { wakeRuntimeSlotWaiters } from "@/server/task-state/runtime-slot-wake";
import { agentSlotWaitSql } from "@/server/task-state/agent-slot-wait";
import { dreamWakeBlocksDelivery } from "@/server/engine/dream-wake";
import { admitRuntimeSlots, lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { forkSpawnAttempts, runtimes } from "@/server/db/schema";
import { updateTaskPolicy } from "../helpers/fixtures";
import { drainTaskQuiescenceJobs } from "@/server/engine/task-quiescence-job";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { settleEffectOwnerMutation } from "@/server/task-state/effects/settlement";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { AppDb } from "@/server/db/client";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { setTestDb } from "@/server/db/client";
import { ulid } from "ulid";
import {
  agents,
  events,
  artifacts,
  pendingAgentInputs,
  tasks,
  taskStates,
  taskEffects,
  todos,
  validations,
} from "@/server/db/schema";
import { validatedPendingAgentInput } from "@/lib/pending-agent-input";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { submitResult } from "@/server/engine/results/service";
import { completeValidationPass } from "@/server/engine/validation";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { maybeQueueIncompleteTodosNudge } from "@/server/engine/incomplete-todos-nudge";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { authorityForRuntime } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { RuntimeCloseAbortedError } from "@/server/runtime/close-aborted-error";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { deliverOrQueueToAgent, PENDING_INPUT_FLUSH_MAX_EXAMINED } from "@/server/engine/delivery";
import { resolveForkContext, completeForkContext } from "@/server/runtime/fork-context-waiter";
import { mcpForkAgent } from "@/server/engine/plan";
import { mcpStopAgent } from "@/server/engine/plan";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  armDreamWakeInTransaction,
  continueDreamWakeAfterIdle as rearmDreamWakeAfterIdle,
  requestDreamWake,
  dreamWakeDemandFromEffect,
  readDreamWakeOwners,
} from "@/server/engine/dream-wake";
import {
  sweepAbandonedWorkerDreams,
  dispatchNextWorkerDreamWithRuntimeAuthority,
} from "@/server/engine/lifecycle";
import { SQL_BUDGETS } from "./sql-budgets";
import {
  accumulateSqlBudgetRuns,
  sqlTarget,
  valueRange,
  writeSqlBudgetSection,
} from "../helpers/sql-budget";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import {
  scaffoldTask,
  buildMcpSession,
  makeWorkerValidator,
  addWorkerRole,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { identifiedRuntimeSignal, testSignalContext } from "../helpers/runtime-signal";
import {
  seedIdleDreamTask,
  seedAbandonedWorkerDream,
  restDreamAgents,
  dreamAgent,
  appendDreamLifecycle,
  reportDreamSpawned,
  reportDreamIdle,
} from "../helpers/idle-dream-wake";
import { runSendBoundary, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { answerResultProbe, connectResultProbeRuntime } from "../helpers/result-probe-runtime";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
    { runtimeHasCapability: vi.fn(() => true) },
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

async function runWakeStages(db: AppDb, agentId?: number) {
  const repairs =
    agentId === undefined
      ? undefined
      : await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.effectKind, "db_repair"),
              sql`${taskEffects.payload}->'dreamWake'->>'agentId' = ${String(agentId)}`,
            ),
          );
  await runEffectSweep(db, {
    kinds: ["db_repair", "agent_spawn_request"],
    ...(repairs ? { effectIds: repairs.map((row) => row.id) } : {}),
  });
  await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });
}
async function continueDreamWakeAfterIdle(
  db: AppDb,
  agentId: number,
  executionGeneration: number,
  spawnIncarnationId: string,
) {
  const result = await rearmDreamWakeAfterIdle(
    db,
    agentId,
    executionGeneration,
    spawnIncarnationId,
  );
  await runWakeStages(db, agentId);
  return result;
}

describePostgres("rested stop_agent dream queue serialization", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let blocker: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "idle-dream-wake", schema: { kind: "app" } });
    seed = await env.session("rested worker seeder");
    first = await env.session("first stop_agent");
    second = await env.session("second stop_agent");
    blocker = await env.session("task lock holder");
    setTestDb(seed.db);
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });

  it("a dream dispatcher racing stop_agent retains the admitted prompt", async () => {
    const s = await seedIdleDreamTask(seed.db);
    if (!s.worker) throw new Error("missing worker");
    await seed.db
      .update(agents)
      .set({ dreamingQueuedAt: new Date() })
      .where(eq(agents.id, s.worker.id));
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [s.taskId]);
    const dispatch = dispatchNextWorkerDreamWithRuntimeAuthority(first.db, s.taskId);
    const stop = mcpStopAgent(second.db, buildMcpSession(s, "coordinator"), s.worker.wireName);
    try {
      await env.waitUntilBlockedBy([first, second], blocker);
    } finally {
      await blocker.query("COMMIT");
    }
    await Promise.all([dispatch, stop]);
    const admitted = await dreamAgent(seed.db, s.worker.id);
    expect(admitted.dreamingRequestedAt).not.toBeNull();
    expect(admitted.shutdownRequestedAt).not.toBeNull();
    const pending = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, admitted.id));
    expect(pending).toHaveLength(1);
    expect(pending[0]?.kind).toBe("memory_review");
  });

  it("an abandoned-dream sweep racing queue dispatch settles and stops exactly once", async () => {
    const s = await seedAbandonedWorkerDream(seed.db);
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [s.taskId]);
    const sweep = sweepAbandonedWorkerDreams(first.db, {
      runtimeId: s.runtimeId,
      now: s.now,
      authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
    });
    const dispatch = dispatchNextWorkerDreamWithRuntimeAuthority(second.db, s.taskId);
    try {
      await env.waitUntilBlockedBy([first, second], blocker);
    } finally {
      await blocker.query("COMMIT");
    }
    await Promise.all([sweep, dispatch]);
    const after = await dreamAgent(seed.db, s.abandonedWorker.id);
    expect(after.dreamingRequestedAt).toBeNull();
    expect(after.dreamingQueuedAt).toBeNull();
    expect(after.lastDreamCompletedAt).not.toBeNull();
    expect(after.shutdownRequestedAt).toEqual(s.requestedAt);
    const stops = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(
        (call) => call[1].type === "StopAgent" && call[1].agentId === String(s.abandonedWorker.id),
      );
    expect(stops).toHaveLength(1);
    expect(stops[0]?.[1]).toMatchObject({
      expectedExecutionGeneration: s.abandonedWorker.executionGeneration,
      expectedSpawnIncarnationId: s.abandonedWorker.turnIncarnationId,
    });
  });

  it("an abort while an abandoned-dream settlement waits for the task lock rolls it back", async () => {
    const s = await seedAbandonedWorkerDream(seed.db);
    const controller = new AbortController();
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [s.taskId]);
    const sweep = sweepAbandonedWorkerDreams(first.db, {
      runtimeId: s.runtimeId,
      now: s.now,
      authority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      signal: controller.signal,
    });
    void Promise.allSettled([sweep]);
    try {
      await env.waitUntilBlockedBy([first], blocker);
      controller.abort();
    } finally {
      await blocker.query("COMMIT");
    }
    await expect(sweep).rejects.toBeInstanceOf(RuntimeCloseAbortedError);
    const after = await dreamAgent(seed.db, s.abandonedWorker.id);
    expect(after.dreamingRequestedAt).toEqual(s.abandonedWorker.dreamingRequestedAt);
    expect(after.lastDreamCompletedAt).toEqual(s.abandonedWorker.lastDreamCompletedAt);
    expect(
      await env.readCommitted(
        "SELECT id FROM task_effects WHERE task_id=$1 AND effect_kind='runtime_stop'",
        [s.taskId],
      ),
    ).toEqual([]);
  });

  it("an abort while a queued dream wake waits for the task lock arms nothing", async () => {
    const s = await seedIdleDreamTask(seed.db);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(seed.db, [s.worker.id]);
    const queuedAt = new Date();
    await seed.db
      .update(agents)
      .set({ dreamingQueuedAt: queuedAt })
      .where(eq(agents.id, s.worker.id));
    const queued = await dreamAgent(seed.db, s.worker.id);
    const demand = {
      mode: "worker_shutdown" as const,
      agentId: queued.id,
      executionGeneration: queued.executionGeneration,
      witness: queuedAt.toISOString(),
    };
    const wakes = () =>
      env.readCommitted(
        "SELECT id FROM task_effects WHERE task_id=$1 AND effect_kind='db_repair' AND payload->'dreamWake'->>'agentId' = $2",
        [s.taskId, String(queued.id)],
      );
    const controller = new AbortController();
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [s.taskId]);
    const wake = requestDreamWake(first.db, queued, demand, { signal: controller.signal });
    void Promise.allSettled([wake]);
    try {
      await env.waitUntilBlockedBy([first], blocker);
      controller.abort();
    } finally {
      await blocker.query("COMMIT");
    }
    await expect(wake).rejects.toBeInstanceOf(RuntimeCloseAbortedError);
    expect(await wakes()).toEqual([]);
    // The same request without the abort arms the wake.
    expect(await requestDreamWake(first.db, queued, demand)).not.toBeNull();
    await flushBackgroundWork();
    expect(await wakes()).toHaveLength(1);
  });

  it("parallel calls queue both workers but wake and dream only the admitted head", async () => {
    const s = await seedIdleDreamTask(seed.db);
    if (!s.worker) throw new Error("missing first worker");
    const source = await dreamAgent(seed.db, s.worker.id);
    const [other] = await seed.db
      .insert(agents)
      .values({
        taskId: s.taskId,
        roleId: source.roleId,
        state: "unknown",
        wireName: "worker_2",
        instanceIndex: 2,
        runtimeId: s.runtimeId,
        agentConfig: source.agentConfig,
        executionRepo: source.executionRepo,
        executionProjectId: source.executionProjectId,
        worktreePath: "/test/worker_2",
        branchName: "test/worker_2",
        sessionId: "second-worker-session",
        promptSnapshot: source.promptSnapshot,
        promptSnapshotFingerprint: source.promptSnapshotFingerprint,
      })
      .returning();
    if (!other) throw new Error("missing second worker");
    await appendDreamLifecycle(seed.db, other.id, {
      type: "AgentLifecycleCreated",
      agentId: other.id,
      executionGeneration: 0,
    });
    const identity = {
      agentId: other.id,
      runtimeId: s.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await appendDreamLifecycle(seed.db, other.id, {
      type: "AgentLifecycleSpawnRequested",
      ...identity,
    });
    await appendDreamLifecycle(seed.db, other.id, {
      type: "AgentLifecycleSpawned",
      ...identity,
      pid: 991,
      turnEpoch: 1,
    });
    await appendDreamLifecycle(seed.db, other.id, {
      type: "AgentLifecycleStateChanged",
      ...identity,
      state: "idle",
      turnEpoch: 1,
      runtimeObservedAt: s.idleSince.toISOString(),
    });
    await restDreamAgents(seed.db, [source.id, other.id]);
    const session = buildMcpSession(s, "coordinator");
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [s.taskId]);
    const a = mcpStopAgent(first.db, session, source.wireName);
    const b = mcpStopAgent(second.db, session, other.wireName);
    try {
      await env.waitUntilBlockedBy([first, second], blocker);
      const before = await env.readCommitted<{ queued: boolean }>(
        "SELECT dreaming_queued_at IS NOT NULL AS queued FROM agents WHERE id IN ($1,$2)",
        [source.id, other.id],
      );
      expect(before).toHaveLength(2);
      expect(before.every((row) => !row.queued)).toBe(true);
    } finally {
      await blocker.query("COMMIT");
    }
    expect(await Promise.all([a, b])).toEqual([
      { ok: true, retired: false },
      { ok: true, retired: false },
    ]);
    await flushBackgroundWork();
    await runWakeStages(seed.db);
    const queued = await env.readCommitted<{ id: number; queued: boolean }>(
      "SELECT id, dreaming_queued_at IS NOT NULL AS queued FROM agents WHERE id IN ($1,$2)",
      [source.id, other.id],
    );
    expect(queued).toHaveLength(2);
    expect(queued.every((row) => row.queued)).toBe(true);
    const wakes = await env.readCommitted<{ agent_id: string; state: string }>(
      "SELECT agent_id,state FROM task_effects WHERE task_id=$1 AND effect_kind='runtime_wake'",
      [s.taskId],
    );
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.state).toBe("ambiguous");
    const head = Number(wakes[0]?.agent_id);
    const tail = head === source.id ? other.id : source.id;
    await reportDreamSpawned(seed.db, head);
    await reportDreamIdle(seed.db, head);
    const resumed = await dreamAgent(seed.db, head);
    await continueDreamWakeAfterIdle(seed.db, head, 0, resumed.turnIncarnationId ?? "");
    await dispatchNextWorkerDreamWithRuntimeAuthority(second.db, s.taskId);
    await flushBackgroundWork();
    await runWakeStages(second.db);
    expect(
      await env.readCommitted(
        "SELECT id FROM task_effects WHERE task_id=$1 AND effect_kind='runtime_wake'",
        [s.taskId],
      ),
    ).toHaveLength(1);
    const dreams = await env.readCommitted<{ id: number }>(
      "SELECT id FROM agents WHERE task_id=$1 AND dreaming_requested_at IS NOT NULL",
      [s.taskId],
    );
    expect(dreams).toEqual([{ id: head }]);
    expect((await dreamAgent(seed.db, tail)).pid).toBeNull();
    // Completion releases the queue slot; the next request owns its own free wake.
    await seed.db
      .update(agents)
      .set({
        dreamingRequestedAt: null,
        shutdownRequestedAt: null,
        lastDreamCompletedAt: new Date(),
      })
      .where(eq(agents.id, head));
    await dispatchNextWorkerDreamWithRuntimeAuthority(second.db, s.taskId);
    await flushBackgroundWork();
    await runWakeStages(second.db);
    const final = await env.readCommitted<{ agent_id: string }>(
      "SELECT agent_id FROM task_effects WHERE task_id=$1 AND effect_kind='runtime_wake' ORDER BY created_at",
      [s.taskId],
    );
    expect(final.map((row) => Number(row.agent_id))).toEqual([head, tail]);
  });
});

describePostgres("deferred forks acquire runtime capacity before task locks", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  const liveSources = new Set<string>();
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "fork-lock-order", schema: { kind: "app" } });
    seeder = await env.session("fork fixtures");
    first = await env.session("first fork continuation");
    second = await env.session("second fork or input fence");
    holder = await env.session("runtime share holder");
    setTestDb(seeder.db);
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });
  beforeEach(() => {
    liveSources.clear();
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "SpawnAgent" || !command.forkFrom) return acceptRuntimeCommand(...args);
      const sourceId = command.forkFrom.agentId;
      await runSendBoundary(args, () => {
        if (!liveSources.has(sourceId)) throw new Error("fork source is absent");
      });
      await completeForkContext(seeder.db, args[0], {
        attemptId: command.forkFrom.attemptId,
        agentId: Number(command.agentId),
      });
      resolveForkContext(command.forkFrom.attemptId, Number(command.agentId));
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "fork", accepted: true };
    });
  });
  async function fixturePair() {
    const a = await seedIdleDreamTask(seeder.db);
    if (!a.worker) throw new Error("missing first source");
    const b = await scaffoldTask(seeder.db, {
      freezeGitExecution: true,
      accountId: a.accountId,
      userId: a.userId,
      coordinatorState: "unknown",
      workerState: "unknown",
      withRuntime: { coordinatorRuntimeId: a.runtimeId, workerRuntimeId: a.runtimeId },
    });
    if (!b.worker) throw new Error("missing second source");
    await seeder.db.update(tasks).set({ runtimeId: a.runtimeId }).where(eq(tasks.id, b.taskId));
    for (const agent of [b.coordinator, b.worker]) {
      const identity = {
        agentId: agent.id,
        runtimeId: a.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
      };
      await appendDreamLifecycle(seeder.db, agent.id, {
        type: "AgentLifecycleSpawnRequested",
        ...identity,
      });
      await appendDreamLifecycle(seeder.db, agent.id, {
        type: "AgentLifecycleSpawned",
        ...identity,
        pid: 700 + agent.id,
        turnEpoch: 1,
      });
      await appendDreamLifecycle(seeder.db, agent.id, {
        type: "AgentLifecycleStateChanged",
        ...identity,
        state: "idle",
        turnEpoch: 1,
        runtimeObservedAt: a.idleSince.toISOString(),
      });
      await seeder.db
        .update(agents)
        .set({
          sessionId: `session-${String(agent.id)}`,
          promptSnapshot: "retained fork prompt",
          promptSnapshotFingerprint: {
            version: 1,
            audience: agent.id === b.coordinator.id ? "coordinator" : "worker",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
        })
        .where(eq(agents.id, agent.id));
    }
    await restDreamAgents(seeder.db, [a.worker.id, b.worker.id]);
    for (const fixture of [a, b]) {
      if (!fixture.worker) throw new Error("missing source");
      await mcpForkAgent(
        seeder.db,
        buildMcpSession(fixture, "coordinator", { requirePlanApproval: false }),
        {
          source_agent_id: fixture.worker.wireName,
          n: 1,
          assignments: ["fork target work"],
          source_assignment: "source after capture",
        },
      );
    }
    await flushBackgroundWork();
    await runWakeStages(seeder.db);
    for (const id of [a.worker.id, b.worker.id]) {
      await reportDreamSpawned(seeder.db, id);
      await reportDreamIdle(seeder.db, id);
      liveSources.add(String(id));
    }
    return { a: { ...a, worker: a.worker }, b: { ...b, worker: b.worker }, runtimeId: a.runtimeId };
  }
  async function continueSource(actor: PostgresSession, id: number) {
    const source = await dreamAgent(actor.db, id);
    return continueDreamWakeAfterIdle(
      actor.db,
      id,
      source.executionGeneration,
      source.turnIncarnationId ?? "",
    );
  }
  async function assertForksSucceeded(ids: number[]) {
    for (const id of ids) {
      const source = await dreamAgent(seeder.db, id);
      const forks = (
        await seeder.db.select().from(agents).where(eq(agents.taskId, source.taskId))
      ).filter((agent) => agent.id !== source.id && agent.wireName !== "coordinator");
      expect(forks).toHaveLength(1);
      expect(forks[0]?.forkCleanupAttemptId).toBeNull();
      expect(forks[0]?.stopReason).not.toBe("fork_setup_failed");
      const assignments = await seeder.db.select().from(todos).where(eq(todos.targetAgentId, id));
      expect(assignments).toHaveLength(1);
      expect(assignments[0]?.content).toBe("source after capture");
    }
    expect(
      (await seeder.db.select().from(taskEffects)).filter(
        (effect) =>
          effect.effectKind === "runtime_stop" &&
          typeof effect.payload === "object" &&
          effect.payload !== null &&
          "reason" in effect.payload &&
          effect.payload.reason === "fork_setup_failed",
      ),
    ).toHaveLength(0);
  }

  it("releases unsent destination reservations when the paired source wake is superseded", async () => {
    const s = await seedIdleDreamTask(seeder.db);
    if (!s.worker) throw new Error("missing source");
    await restDreamAgents(seeder.db, [s.worker.id]);
    await seeder.db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, s.coordinator.id));
    await seeder.db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, s.runtimeId));
    await mcpForkAgent(
      seeder.db,
      buildMcpSession(s, "coordinator", { requirePlanApproval: false }),
      {
        source_agent_id: s.worker.wireName,
        n: 1,
        assignments: ["cannot capture superseded source"],
      },
    );
    await flushBackgroundWork();
    const [attempt] = await seeder.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.taskId, s.taskId));
    expect(attempt?.state).toBe("dispatching");
    await seeder.db
      .update(agents)
      .set({ sessionId: crypto.randomUUID() })
      .where(eq(agents.id, s.worker.id));
    await seeder.db
      .update(taskEffects)
      .set({ availableAt: new Date(0) })
      .where(
        and(
          eq(taskEffects.taskId, s.taskId),
          sql`${taskEffects.payload}->>'repairKey' LIKE 'dream_wake:%'`,
        ),
      );
    await runEffectSweep(seeder.db, { kinds: ["db_repair"] });
    const [failed] = await seeder.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.taskId, s.taskId));
    expect(failed?.state).toBe("failed");
    const [target] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, attempt?.agentId ?? -1));
    expect(target).toMatchObject({ state: "errored", pid: null, processUnconfirmedAt: null });
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter((call) => call[1].type === "SpawnAgent" && call[1].forkFrom),
    ).toEqual([]);
  });

  it.each([
    { restAgain: false, failCapture: false },
    { restAgain: true, failCapture: false },
    { restAgain: false, failCapture: true },
  ])(
    "keeps rested-source FIFO and originating deferred semantics %j",
    async ({ restAgain, failCapture }) => {
      const s = await seedIdleDreamTask(seeder.db);
      if (!s.worker) throw new Error("missing source");
      await restDreamAgents(seeder.db, [s.worker.id]);
      await seeder.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          processUnconfirmedAt: null,
          processUnconfirmedIncarnationId: null,
        })
        .where(eq(agents.id, s.coordinator.id));
      await seeder.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, s.runtimeId));
      const result = await mcpForkAgent(
        seeder.db,
        buildMcpSession(s, "coordinator", { requirePlanApproval: false }),
        {
          source_agent_id: s.worker.wireName,
          n: 2,
          assignments: ["first fork", "second fork"],
          source_assignment: "source after both captures",
        },
      );
      expect(result.forks.map((f) => f.status)).toEqual(["waiting", "waiting"]);
      const before = await seeder.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.taskId, s.taskId))
        .orderBy(forkSpawnAttempts.demandAt, forkSpawnAttempts.demandOrderId);
      expect(before).toHaveLength(2);
      const waits = await seeder.db
        .select({ wait: agentSlotWaitSql() })
        .from(agents)
        .where(
          sql`${agents.id} IN (${sql.join(
            before.map((a) => sql`${a.agentId}`),
            sql`,`,
          )})`,
        );
      expect(waits.map((w) => w.wait?.reason)).toEqual(["limit_too_small", "limit_too_small"]);
      expect(
        await first.db.transaction(async (tx) => {
          const runtime = await lockRuntimeCapacity(tx, s.runtimeId);
          if (!runtime) throw new Error("runtime missing");
          return admitRuntimeSlots(tx, {
            runtime,
            candidate: { demandAt: new Date(Date.now() + 1000), demandOrderId: "younger-unit" },
            requiredSlots: 1,
          });
        }),
      ).toBe(true);
      const admission = createForkSlotAdmissionJob(first.db);
      expect(await admission.claim(first.db, { limit: 1 })).toEqual([]);
      await seeder.db.transaction(async (tx) => {
        await tx.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, s.runtimeId));
        await wakeRuntimeSlotWaiters(tx, s.runtimeId);
      });
      const [initial] = await admission.claim(first.db, { limit: 1 });
      expect(initial?.attemptId).toBe(before[0]?.attemptId);
      if (!initial) throw new Error("missing initial admission");
      await executeDueWorkItem(admission, initial);
      await flushBackgroundWork();
      await runWakeStages(seeder.db);
      await reportDreamSpawned(seeder.db, s.worker.id);
      await reportDreamIdle(seeder.db, s.worker.id);
      liveSources.add(String(s.worker.id));
      await continueSource(first, s.worker.id);
      expect(await dreamWakeBlocksDelivery(seeder.db, s.taskId, s.worker.id)).toBe(true);
      expect(
        await seeder.db.select().from(todos).where(eq(todos.targetAgentId, s.worker.id)),
      ).toEqual([]);
      if (restAgain) {
        await seeder.db
          .update(agents)
          .set({ runtimeIdleSince: new Date(Date.now() - 12 * 60_000) })
          .where(eq(agents.id, s.worker.id));
        await restDreamAgents(seeder.db, [s.worker.id]);
      }
      const firstFork = before[0];
      if (!firstFork) throw new Error("missing first fork");
      await seeder.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          processUnconfirmedAt: null,
          processUnconfirmedIncarnationId: null,
        })
        .where(eq(agents.id, firstFork.agentId));
      await seeder.db.transaction((tx) => wakeRuntimeSlotWaiters(tx, s.runtimeId));
      const [next] = await admission.claim(first.db, { limit: 1 });
      expect(next?.attemptId).toBe(before[1]?.attemptId);
      if (!next) throw new Error("missing second admission");
      if (failCapture) {
        const send = vi.mocked(sendRuntimeCommand).getMockImplementation();
        if (!send) throw new Error("missing runtime command mock");
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const command = args[1];
          if (
            command.type !== "SpawnAgent" ||
            !command.forkFrom ||
            Number(command.agentId) !== next.agentId
          )
            return send(...args);
          await runSendBoundary(args, () => {
            expect(liveSources.has(command.forkFrom?.agentId ?? "")).toBe(true);
          });
          await completeForkContext(seeder.db, args[0], {
            attemptId: command.forkFrom.attemptId,
            agentId: Number(command.agentId),
            error: "deferred capture failed",
          });
          resolveForkContext(command.forkFrom.attemptId, Number(command.agentId));
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "fork-failed",
            accepted: true,
          };
        });
      }
      await executeDueWorkItem(admission, next);
      if (restAgain) {
        await flushBackgroundWork();
        await runWakeStages(seeder.db);
        await reportDreamSpawned(seeder.db, s.worker.id);
        await reportDreamIdle(seeder.db, s.worker.id);
        await continueSource(first, s.worker.id);
      }
      await seeder.db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            sql`${taskEffects.payload}->>'repairKey' LIKE 'fork_batch:%'`,
          ),
        );
      await runEffectSweep(seeder.db, { kinds: ["db_repair"] });
      expect(await dreamWakeBlocksDelivery(seeder.db, s.taskId, s.worker.id)).toBe(false);
      const assignments = await seeder.db
        .select()
        .from(todos)
        .where(eq(todos.targetAgentId, s.worker.id));
      expect(assignments).toHaveLength(failCapture ? 0 : 1);
      if (!failCapture) expect(assignments[0]?.content).toBe("source after both captures");
      else {
        const notices = await seeder.db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, s.taskId), sql`${events.payload}->>'kind'='fork_failure_notice'`),
          );
        expect(notices).toHaveLength(1);
      }
      const after = await seeder.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.taskId, s.taskId))
        .orderBy(forkSpawnAttempts.demandAt, forkSpawnAttempts.demandOrderId);
      expect(after.map((a) => [a.state, a.demandAt, a.demandOrderId])).toEqual(
        before.map((a, index) => [
          failCapture && index === 1 ? "failed" : "captured",
          a.demandAt,
          a.demandOrderId,
        ]),
      );
      if (!failCapture) expect(after.map((a) => a.retryAttempts)).toEqual([0, 0]);
    },
  );

  it("a younger allocator observes a committed reissue before its first due-job claim", async () => {
    const s = await seedIdleDreamTask(seeder.db);
    if (!s.worker) throw new Error("missing source");
    await seeder.db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        processUnconfirmedAt: null,
        processUnconfirmedIncarnationId: null,
      })
      .where(eq(agents.taskId, s.taskId));
    await seeder.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, s.runtimeId));
    const incarnation = crypto.randomUUID();
    const [target] = await seeder.db
      .insert(agents)
      .values({
        taskId: s.taskId,
        roleId: s.workerRoleId,
        runtimeId: s.runtimeId,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "fork-reissue",
        wireName: "fork_reissue",
        instanceIndex: 2,
        turnIncarnationId: incarnation,
        sessionId: crypto.randomUUID(),
      })
      .returning();
    if (!target) throw new Error("missing fork");
    const attemptId = crypto.randomUUID();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE", [s.runtimeId]);
    await holder.db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      taskId: s.taskId,
      agentId: target.id,
      runtimeId: s.runtimeId,
      generation: target.executionGeneration,
      incarnation,
      sourceAgentId: s.worker.id,
      sourceSessionId: "frozen source",
      captureId: "retained capture",
      reissued: true,
      repoExpiries: [],
      runtimeCommandId: attemptId,
      state: "reissue_pending",
      dueAt: new Date(),
      demandAt: new Date(1000),
      demandOrderId: attemptId,
    });
    const younger = first.db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, s.runtimeId);
      if (!runtime) throw new Error("runtime missing");
      return admitRuntimeSlots(tx, {
        runtime,
        candidate: { demandAt: new Date(2000), demandOrderId: "younger" },
        requiredSlots: 1,
      });
    });
    try {
      await env.waitUntilBlocked(first, { operation: younger });
      expect(
        await env.readCommitted("SELECT attempt_id FROM fork_spawn_attempts WHERE attempt_id=$1", [
          attemptId,
        ]),
      ).toEqual([]);
    } finally {
      await holder.query("COMMIT");
    }
    expect(await younger).toBe(false);
    const [pending] = await seeder.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, attemptId));
    expect(pending).toMatchObject({ state: "reissue_pending", claimToken: null, retryAttempts: 0 });
  });

  it("two continuations on one runtime wait before taking either task lock and both settle", async () => {
    const s = await fixturePair();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR SHARE", [s.runtimeId]);
    const a = continueSource(first, s.a.worker.id);
    const b = continueSource(second, s.b.worker.id);
    try {
      await env.waitUntilBlockedBy([first, second], holder);
      // Waiting capacity claims hold no task row that could close a lock cycle.
      await holder.query("SELECT id FROM tasks WHERE id IN ($1,$2) ORDER BY id FOR UPDATE NOWAIT", [
        s.a.taskId,
        s.b.taskId,
      ]);
      expect(
        await env.readCommitted(
          "SELECT id FROM agents WHERE task_id IN ($1,$2) AND fork_cleanup_attempt_id IS NOT NULL",
          [s.a.taskId, s.b.taskId],
        ),
      ).toHaveLength(2);
    } finally {
      await holder.query("COMMIT");
      await Promise.allSettled([a, b]);
    }
    await Promise.all([a, b]);
    await assertForksSucceeded([s.a.worker.id, s.b.worker.id]);
  });

  it("a pending-input final fence shares authority with disjoint forks and excludes session writers", async () => {
    const s = await fixturePair();
    const entered = barrier();
    const release = barrier();
    const input = deliverOrQueueToAgent(second.db, {
      taskId: s.b.taskId,
      targetAgentId: s.b.coordinator.id,
      payload: "input owns the final send fence",
      kind: "review_notice",
      interruptAfterInput: false,
      dispatchFence: async (dispatch) => {
        entered.release();
        await release.wait;
        dispatch();
      },
    });
    await entered.wait;
    const fork = continueSource(first, s.a.worker.id);
    let sessionWriter: ReturnType<typeof first.query> | undefined;
    try {
      // Authority SHARE uses the gate, independently of the runtime capacity
      // row. A disjoint fork can claim capacity and finish during the send.
      await fork;
      await assertForksSucceeded([s.a.worker.id]);
      await first.query("BEGIN");
      sessionWriter = first.query(
        "SELECT runtime_id FROM runtime_authority_gates WHERE runtime_id=$1 FOR UPDATE",
        [s.runtimeId],
      );
      expect(await env.waitUntilBlocked(first)).toContain(second.pid);
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [s.a.taskId]);
      } finally {
        await holder.query("ROLLBACK");
      }
    } finally {
      release.release();
      await Promise.allSettled([input, fork, sessionWriter]);
      await first.query("ROLLBACK");
    }
    expect(await input).toMatchObject({ outcome: "sent" });
    await fork;
    await sessionWriter;
    await continueSource(second, s.b.worker.id);
    await assertForksSucceeded([s.a.worker.id, s.b.worker.id]);
  });
});

describePostgres("settlement notice reaches a resting coordinator before its review dream", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "settlement-dream-wake", schema: { kind: "app" } });
    seed = await env.session("settlement dream seeder");
    setTestDb(seed.db);
  }, 180_000);
  const settlementRuns: SettlementBaseline[] = [];
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
    const out = process.env.UNC_SQL_BUDGET_BASELINE;
    if (!out) return;
    const rows = accumulateSqlBudgetRuns<SettlementBaseline>(
      `${out}.rested-review-settlement.runs.jsonl`,
      settlementRuns,
    );
    if (rows.length) {
      writeSqlBudgetSection(out, "rested-review-settlement", restedReviewSettlementMarkdown(rows));
    }
  });
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });

  async function coordinatorSignal(agentId: number, state: object) {
    const agent = await dreamAgent(seed.db, agentId);
    if (!agent.runtimeId || !agent.turnIncarnationId) throw new Error("missing incarnation");
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(agentId),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        turnEpoch: agent.turnEpoch,
        ...state,
      }),
      testSignalContext({
        runtimeId: agent.runtimeId,
        connectionId: `test:${agent.runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
      }),
    );
    await flushBackgroundWork();
    await runWakeStages(seed.db, agentId);
  }

  /** A resting coordinator with a held backlog receives a MINOR Result settlement. */
  async function settleMinorPastHeldBacklog(db: AppDb, settler: AppDb = db) {
    const s = await seedIdleDreamTask(db);
    if (!s.worker) throw new Error("missing validator worker");
    await makeWorkerValidator(db, s.workerRoleId);
    // A task-owned non-validator makes this a team; the Result round opens at submission.
    const builderRoleId = await addWorkerRole(db, s);
    await db.insert(agents).values({
      taskId: s.taskId,
      roleId: builderRoleId,
      wireName: "builder",
      state: "unknown",
      worktreePath: "",
      branchName: "",
      agentConfig: { type: "claude", model: "sonnet" },
    });
    await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, s.taskId));
    await db.insert(artifacts).values({
      seq: 901,
      id: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
      type: "commit",
      title: "integrated",
      refData: {
        branch: (await dreamAgent(db, s.coordinator.id)).branchName,
        sha: "d".repeat(40),
        message: "integrated",
      },
    });
    // Submission asks the coordinator's connected runtime where its branch points.
    await connectResultProbeRuntime(db, s.coordinator.id);
    vi.mocked(sendRuntimeCommand).mockImplementation(answerResultProbe(acceptRuntimeCommand));
    const submitted = await submitResult(
      db,
      {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
      },
      { commandId: "settlement-dream:submit", summary: "Deliverable", include: [] },
    );
    const [pass] = await db
      .select()
      .from(validations)
      .where(eq(validations.attemptId, submitted.attemptId));
    if (!pass?.assignmentTodoId) throw new Error("validation pass missing");
    await flushBackgroundWork();
    await restDreamAgents(db, [s.coordinator.id]);
    expect((await dreamAgent(db, s.coordinator.id)).pid).toBeNull();

    // Ordinary inputs queued while the coordinator rests. The review wake holds all of them.
    const held = Array.from({ length: PENDING_INPUT_FLUSH_MAX_EXAMINED + 1 }, (_, index) =>
      validatedPendingAgentInput({
        id: `held-${String(index).padStart(3, "0")}-${ulid()}`,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: `held input ${String(index)}`,
        kind: "review_notice",
        notificationId: `held-before-settlement:${s.taskId}:${String(index)}`,
        createdAt: new Date(Date.now() - 60_000 + index),
      }),
    );
    await db.insert(pendingAgentInputs).values(held);

    const advice = await reportFinding(db, {
      validationId: pass.id,
      callerAgentId: s.worker.id,
      commandId: "settlement-dream:minor",
      severity: "MINOR",
      title: "Small follow-up",
    });
    // Disputed before settlement, the advice closes accepted and the Result
    // releases; undisputed, it would hold the Result back.
    await decideFinding(db, {
      findingId: advice.id,
      commandId: "settlement-dream:dispute",
      actor: { kind: "coordinator", agentId: s.coordinator.id },
      decision: "wont_fix",
      comment: "Out of scope for this deliverable.",
    });
    const completion = await completeValidationPass(settler, {
      validationId: pass.id,
      todoId: pass.assignmentTodoId,
      summary: "One minor finding.",
      senderAgentId: s.worker.id,
      senderWire: s.worker.wireName,
      commandId: "settlement-dream:complete",
    });
    expect(completion.settled).toBe(true);
    await flushBackgroundWork();
    return { s, held, noticeId: `validation-round:${pass.roundId ?? ""}:settlement` };
  }

  it("arms the review wake in the settlement commit, before its spawn and drain", async () => {
    const settlementSql: string[] = [];
    const settler = await env.session("rested review settler", {
      onQuery: (query) => settlementSql.push(query),
    });
    const { s, held, noticeId } = await settleMinorPastHeldBacklog(seed.db, settler.db);
    // The settler's first transaction is the round settlement; the wake arm adds
    // its reads to that transaction only.
    const settlementTx = settlementSql.slice(
      settlementSql.indexOf("begin") + 1,
      settlementSql.indexOf("commit"),
    );
    settlementRuns.push({ statements: settlementTx.length, targets: targetCounts(settlementTx) });
    expect(settlementTx.length).toBeLessThanOrEqual(SQL_BUDGETS.restedReviewSettlement.statements);
    // No quiescence job has run: the settlement transaction armed the wake.
    const wakes = (await readDreamWakeOwners(seed.db, s.taskId)).map(dreamWakeDemandFromEffect);
    expect(wakes).toMatchObject([{ mode: "coordinator_review", agentId: s.coordinator.id }]);
    const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
    expect(
      commands.filter(
        (command) => command.type === "SpawnAgent" && command.agentId === String(s.coordinator.id),
      ),
    ).toHaveLength(1);
    const pending = await env.readCommitted<{
      notification_id: string;
      delivery_attempt_id: string | null;
    }>(
      "SELECT notification_id, delivery_attempt_id FROM pending_agent_inputs WHERE target_agent_id=$1",
      [s.coordinator.id],
    );
    expect(
      pending.filter(
        (row) =>
          row.notification_id.startsWith("held-before-settlement:") &&
          row.delivery_attempt_id === null,
      ),
    ).toHaveLength(held.length);
    const notice = pending.find((row) => row.notification_id === noticeId);
    const sent = commands.flatMap((command) =>
      command.type === "SendInput" && command.agentId === String(s.coordinator.id)
        ? [command.deliveryAttemptId]
        : [],
    );
    expect(sent.filter((attempt) => attempt !== notice?.delivery_attempt_id)).toEqual([]);
  });

  it("sends a MINOR settlement notice past a held backlog, then dreams on the next Idle", async () => {
    const db = seed.db;
    const { s, held, noticeId } = await settleMinorPastHeldBacklog(db);
    expect(
      await env.readCommitted(
        "SELECT id FROM events WHERE task_id=$1 AND event_type='ResultPublicationRequested'",
        [s.taskId],
      ),
    ).toHaveLength(1);
    await drainTaskQuiescenceJobs(db, { taskId: s.taskId });
    const wakes = (await readDreamWakeOwners(db, s.taskId)).map(dreamWakeDemandFromEffect);
    expect(wakes).toMatchObject([{ mode: "coordinator_review", agentId: s.coordinator.id }]);

    // The queued-input spawn and the dream wake resume the same process.
    await runWakeStages(db, s.coordinator.id);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(
          ([, command]) =>
            command.type === "SpawnAgent" && command.agentId === String(s.coordinator.id),
        ),
    ).toHaveLength(1);
    await reportDreamSpawned(db, s.coordinator.id);
    await coordinatorSignal(s.coordinator.id, { state: { newState: "idle" } });
    await drainTaskQuiescenceJobs(db, { taskId: s.taskId });

    const pending = await env.readCommitted<{
      notification_id: string;
      delivery_attempt_id: string | null;
    }>(
      "SELECT notification_id, delivery_attempt_id FROM pending_agent_inputs WHERE target_agent_id=$1",
      [s.coordinator.id],
    );
    const notice = pending.find((row) => row.notification_id === noticeId);
    expect(notice?.delivery_attempt_id).toEqual(expect.any(String));
    expect(
      pending.filter(
        (row) =>
          row.notification_id.startsWith("held-before-settlement:") &&
          row.delivery_attempt_id === null,
      ),
    ).toHaveLength(held.length);
    const sent = vi
      .mocked(sendRuntimeCommand)
      .mock.calls.flatMap(([, command]) =>
        command.type === "SendInput" && command.agentId === String(s.coordinator.id)
          ? [command]
          : [],
      );
    expect(sent).toHaveLength(1);
    expect(sent[0]?.deliveryAttemptId).toBe(notice?.delivery_attempt_id);
    expect((await dreamAgent(db, s.coordinator.id)).dreamingRequestedAt).toBeNull();

    // The notice's turn runs; its closing Idle claims the review dream.
    await coordinatorSignal(s.coordinator.id, {
      state: { newState: "working" },
      startedDeliveryId: notice?.delivery_attempt_id,
    });
    await coordinatorSignal(s.coordinator.id, { state: { newState: "idle" } });
    await drainTaskQuiescenceJobs(db, { taskId: s.taskId });
    expect((await dreamAgent(db, s.coordinator.id)).dreamingRequestedAt).not.toBeNull();
    expect(
      await env.readCommitted(
        "SELECT id FROM events WHERE task_id=$1 AND event_type='SystemInput' AND payload->>'kind'='memory_review'",
        [s.taskId],
      ),
    ).toHaveLength(1);
  });
});

/**
 * A second write of a task row in one transaction rechecks its foreign keys,
 * which takes KEY SHARE on the goal row. Goal-first lockers hold that row, so a
 * goal child's wake and effect settlement each write the child row once.
 */
describePostgres("goal child writers take no goal row lock", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let writer: PostgresSession;
  let goalHolder: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goal-child-wake", schema: { kind: "app" } });
    seed = await env.session("goal child seeder");
    writer = await env.session("child writer");
    goalHolder = await env.session("goal row holder");
    setTestDb(seed.db);
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });

  async function adoptGoal(db: AppDb, child: ScaffoldResult): Promise<string> {
    const goal = await scaffoldTask(db, {
      accountId: child.accountId,
      userId: child.userId,
      withWorker: false,
      taskNumber: 2,
      taskSlug: "goal-2",
    });
    await updateTaskPolicy(db, goal.taskId, { projectId: child.projectId, kind: "goal" });
    await updateTaskPolicy(db, child.taskId, { goalTaskId: goal.taskId });
    return goal.taskId;
  }
  /** With both deadlines NULL, the owner's due-work arm really writes the child row. */
  async function clearTaskDeadlines(db: AppDb, taskId: string) {
    await db
      .update(tasks)
      .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
      .where(eq(tasks.id, taskId));
  }
  async function completesUnblocked<T>(session: PostgresSession, work: Promise<T>): Promise<T> {
    try {
      while ((await settleState(work)) === "pending") await env.assertNotBlocked(session);
    } catch (error) {
      void work.catch(() => undefined);
      throw error;
    }
    return work;
  }

  it("a goal child's dream wake spawn completes while its goal row is held", async () => {
    const s = await seedIdleDreamTask(seed.db);
    if (!s.worker) throw new Error("missing worker");
    await restDreamAgents(seed.db, [s.worker.id]);
    const queuedAt = new Date();
    await seed.db
      .update(agents)
      .set({ dreamingQueuedAt: queuedAt })
      .where(eq(agents.id, s.worker.id));
    const goalId = await adoptGoal(seed.db, s);
    const worker = await dreamAgent(seed.db, s.worker.id);
    const repairId = await armDreamWakeInTransaction(seed.db, s.taskId, {
      agentId: worker.id,
      executionGeneration: worker.executionGeneration,
      witness: queuedAt.toISOString(),
      mode: "worker_shutdown",
    });
    await clearTaskDeadlines(seed.db, s.taskId);
    await goalHolder.query("BEGIN");
    await goalHolder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [goalId]);
    try {
      await completesUnblocked(
        writer,
        runEffectSweep(writer.db, { kinds: ["db_repair"], effectIds: [repairId] }),
      );
    } finally {
      await goalHolder.query("COMMIT");
    }
    const wakes = await env.readCommitted<{ state: string }>(
      "SELECT state FROM task_effects WHERE task_id=$1 AND agent_id=$2 AND effect_kind='runtime_wake'",
      [s.taskId, String(worker.id)],
    );
    expect(wakes).toHaveLength(1);
    const [child] = await env.readCommitted<{ armed: boolean }>(
      "SELECT review_notify_due_at IS NOT NULL AND condition_check_due_at IS NOT NULL AS armed FROM tasks WHERE id=$1",
      [s.taskId],
    );
    expect(child?.armed).toBe(true);
  });

  it("effect settlement on a goal child completes while its goal row is held", async () => {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    const goalId = await adoptGoal(seed.db, s);
    await clearTaskDeadlines(seed.db, s.taskId);
    const [before] = await env.readCommitted<{ seq: string | null }>(
      "SELECT card_change_seq::text AS seq FROM tasks WHERE id=$1",
      [s.taskId],
    );
    const effect = { taskId: s.taskId, effectKind: "runtime_input" } as TaskEffectRow;
    await goalHolder.query("BEGIN");
    await goalHolder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [goalId]);
    try {
      const result = await completesUnblocked(
        writer,
        settleEffectOwnerMutation(writer.db, effect, () =>
          Promise.resolve({ outcome: "applied" as const }),
        ),
      );
      expect(result.outcome).toBe("applied");
    } finally {
      await goalHolder.query("COMMIT");
    }
    const [after] = await env.readCommitted<{ seq: string | null; armed: boolean }>(
      "SELECT card_change_seq::text AS seq, review_notify_due_at IS NOT NULL AND condition_check_due_at IS NOT NULL AS armed FROM tasks WHERE id=$1",
      [s.taskId],
    );
    expect(after?.seq).not.toBe(before?.seq);
    expect(after?.armed).toBe(true);
  });
});

interface SettlementBaseline {
  statements: number;
  targets: Record<string, number>;
}

function targetCounts(statements: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const statement of statements) {
    const target = sqlTarget(statement);
    counts[target] = (counts[target] ?? 0) + 1;
  }
  return counts;
}

function restedReviewSettlementMarkdown(rows: SettlementBaseline[]): string {
  const last = rows.at(-1);
  const budget = SQL_BUDGETS.restedReviewSettlement;
  const lines = [
    "## Rested review settlement (`SQL_BUDGETS.restedReviewSettlement`)",
    "",
    "Generated by `idle-agent-dream-wake.postgres.test.ts`: the MINOR Result settlement transaction",
    "whose notice goes to a resting coordinator, statements between BEGIN and COMMIT. When the review",
    "dream is the only Result assessment blocker left, the transaction arms the `coordinator_review`",
    "wake itself, so the post-commit spawn and drain fence the input queued during the rest. The arm",
    "runs only on this path (reversibly rested coordinator target, settled Result round) and adds 23",
    "statements to the 183 of the same settlement without it: a narrow `task_states` read, the",
    "running-round check and the deliverable owner (3); `resultAssessmentSafetyBlocker` (12); the",
    "awaiting-response check (1); the existing wake lookup and the owner insert through",
    "`armOriginKeyEffects` (7).",
    "",
    "| runs | statements | transactions | budget |",
    "|---|---|---|---|",
    `| ${String(rows.length)} | ${valueRange(rows.map((row) => row.statements))} | 1 | ${String(budget.statements)} / ${String(budget.transactions)} |`,
  ];
  if (last) {
    lines.push("", "| statement (last run) | count |", "|---|---|");
    for (const [target, count] of Object.entries(last.targets).sort((a, b) => b[1] - a[1])) {
      lines.push(`| \`${target}\` | ${String(count)} |`);
    }
  }
  return lines.join("\n");
}

describePostgres("a late idle signal on a closed task queues no incomplete-todos nudge", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let closer: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "closed-task-idle-nudge", schema: { kind: "app" } });
    seed = await env.session("closed nudge seeder");
    closer = await env.session("auto-accept closer");
    setTestDb(seed.db);
  }, 180_000);
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
  });

  /** An idle coordinator with an open todo whose itemless optional Result auto-accepts. */
  async function seedAutoAcceptingCoordinator() {
    const s = await seedIdleDreamTask(seed.db, { withWorker: false });
    const [seeded] = await seed.db
      .select({ executionPolicy: tasks.executionPolicy })
      .from(tasks)
      .where(eq(tasks.id, s.taskId));
    if (!seeded) throw new Error("missing task");
    // Only an automated task accepts its Result without a member.
    await updateTaskPolicy(seed.db, s.taskId, {
      executionPolicy: {
        ...seeded.executionPolicy,
        autonomous: true,
        deliveryCode: "not_required",
        resultRequirement: "optional",
      },
      validationEffort: "off",
    });
    await seed.db.insert(todos).values({
      id: ulid(),
      taskId: s.taskId,
      seq: 900,
      content: "Left open at submission",
      kind: "todo",
      targetType: "agent",
      targetAgentId: s.coordinator.id,
      completed: false,
    });
    return s;
  }

  /** `submit_result`: the itemless Result auto-accepts and closes the task in its commit. */
  async function submitAndClose(s: Awaited<ReturnType<typeof seedAutoAcceptingCoordinator>>) {
    await submitResult(
      closer.db,
      {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
      },
      { commandId: `closed-nudge:${s.taskId}`, summary: "Done.", include: [] },
    );
    const [state] = await env.readCommitted<{ phase: string; outcome: string | null }>(
      "SELECT phase, outcome FROM task_states WHERE task_id = $1",
      [s.taskId],
    );
    expect(state).toEqual({ phase: "closed", outcome: "success" });
  }

  async function idle(agentId: number) {
    const agent = await dreamAgent(seed.db, agentId);
    if (!agent.runtimeId || !agent.turnIncarnationId) throw new Error("missing incarnation");
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(agentId),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        turnEpoch: agent.turnEpoch,
        state: { newState: "idle" },
      }),
      testSignalContext({
        runtimeId: agent.runtimeId,
        connectionId: `test:${agent.runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(agent.runtimeId, `test:${agent.runtimeId}`, 1),
      }),
    );
    await flushBackgroundWork();
  }

  async function nudges(taskId: string, agentId: number) {
    const rows = await env.readCommitted(
      "SELECT id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'incomplete_todos_nudge'",
      [taskId],
    );
    const events = await env.readCommitted(
      "SELECT id FROM events WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = 'incomplete_todos_nudge'",
      [taskId],
    );
    const [agent] = await env.readCommitted<{ system_input_count: number }>(
      "SELECT system_input_count FROM agents WHERE id = $1",
      [agentId],
    );
    return { rows: rows.length, events: events.length, budget: agent?.system_input_count };
  }

  it("submit_result auto-accept closes the task, then the idle signal arrives", async () => {
    const s = await seedAutoAcceptingCoordinator();
    await submitAndClose(s);
    const before = await nudges(s.taskId, s.coordinator.id);
    await idle(s.coordinator.id);
    expect(await nudges(s.taskId, s.coordinator.id)).toEqual({
      ...before,
      rows: 0,
      events: 0,
    });
  });

  it("a reminder settlement that waited on the closer's task lock settles held, charging nothing", async () => {
    const s = await seedAutoAcceptingCoordinator();
    const settler = await env.session("late reminder settler");
    const agent = await dreamAgent(seed.db, s.coordinator.id);
    const before = await nudges(s.taskId, s.coordinator.id);
    const locked = barrier(),
      release = barrier();
    const closing = closer.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, s.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          finishedAt: new Date(),
          assessMode: "none",
        })
        .where(eq(taskStates.taskId, s.taskId));
      locked.release();
      await release.wait;
    });
    const closeObserved = Promise.allSettled([closing]);
    await locked.wait;
    // Charge, marker and row settle in one transaction behind the task lock.
    const settling = maybeQueueIncompleteTodosNudge(settler.db, {
      agent,
      idle: {
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
        turnEpoch: agent.turnEpoch,
      },
    });
    const settleObserved = Promise.allSettled([settling]);
    try {
      expect(await env.waitUntilBlocked(settler, { operation: settling })).toContain(closer.pid);
    } finally {
      release.release();
      await closeObserved;
      await settleObserved;
    }
    await closing;
    expect(await settling).toBe("held");
    expect(await nudges(s.taskId, s.coordinator.id)).toEqual({ ...before, rows: 0, events: 0 });
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE task_id = $1", [s.taskId]),
    ).toEqual([]);
  });

  it("an insert that waited on the closer's task lock reads the committed close", async () => {
    const s = await seedAutoAcceptingCoordinator();
    const inserter = await env.session("late nudge inserter");
    const locked = barrier(),
      release = barrier();
    const closing = closer.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, s.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "user",
          finishedAt: new Date(),
          assessMode: "none",
        })
        .where(eq(taskStates.taskId, s.taskId));
      locked.release();
      await release.wait;
    });
    const closeObserved = Promise.allSettled([closing]);
    await locked.wait;
    // The insert's lock statement starts while the task is still open.
    const inserting = inserter.db.transaction((tx) =>
      insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          kind: "incomplete_todos_nudge",
          payload: "Finish your todos",
        },
        { emit: { kind: "incomplete_todos_nudge" } },
      ),
    );
    const insertObserved = Promise.allSettled([inserting]);
    try {
      expect(await env.waitUntilBlocked(inserter, { operation: inserting })).toContain(closer.pid);
    } finally {
      release.release();
      await closeObserved;
      await insertObserved;
    }
    await closing;
    expect(await inserting).toMatchObject({ row: undefined, refused: "task_closed" });
    expect(await nudges(s.taskId, s.coordinator.id)).toMatchObject({ rows: 0, events: 0 });
  });
});
