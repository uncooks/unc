import { setTestDb } from "@/server/db/client";
import { agents, taskEffects, tasks } from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { settleRoundIfTerminal } from "@/server/engine/validation-rounds";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  runPostgresCleanup,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { NOW, seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { seedAutomaticPlanRound, seedQueuedApprovedPlan } from "../helpers/scheduler-queue";

const wire = vi.hoisted(() => vi.fn<(command: Parameters<typeof sendRuntimeCommand>[1]) => void>());

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock, runSendBoundary } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof sendRuntimeCommand>) => {
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      },
    ),
  };
});

describePostgres("runtime passes sharing a personal runtime", () => {
  let env: PostgresTestEnv, seed: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "scheduler-personal", schema: { kind: "app" } });
    seed = await env.session("seed", { eager: true });
    // Connect the independent lock inspector before any holder transaction.
    await env.readCommitted("SELECT 1");
    setTestDb(seed.db);
  }, 180_000);
  afterEach(async () => {
    await runPostgresCleanup([() => flushBackgroundWork(), () => env.retireBackends([seed])]);
    resetRuntimeConnectionsForTests();
    vi.mocked(sendRuntimeCommand).mockClear();
    wire.mockClear();
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  it.each(["older_first", "younger_first"] as const)(
    "two spawn send-boundaries share an empty one-slot runtime, lock order=%s",
    async (order) => {
      const firstTask = await scaffoldTask(seed.db, {
        withWorker: false,
        repository: false,
        coordinatorState: "unknown",
      });
      const secondTask = await scaffoldTask(seed.db, {
        withWorker: false,
        repository: false,
        coordinatorState: "unknown",
        accountId: firstTask.accountId,
        userId: firstTask.userId,
      });
      const { runtimeId } = await createTestRuntime(seed.db, {
        accountId: firstTask.accountId,
        maxAgents: 1,
      });
      await connectTestRuntime(seed.db, runtimeId);
      const demandAt = new Date(Date.now() - 2000);
      const ids: string[] = [];
      for (const [index, task] of [firstTask, secondTask].entries()) {
        const incarnation = crypto.randomUUID();
        await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, task.taskId));
        await seed.db
          .update(agents)
          .set({ runtimeId, pid: null, state: "unknown", turnIncarnationId: incarnation })
          .where(eq(agents.id, task.coordinator.id));
        const id = ulid();
        ids.push(id);
        await seed.db.insert(taskEffects).values({
          id,
          taskId: task.taskId,
          originCycle: 1,
          effectKind: "runtime_spawn",
          target: String(task.coordinator.id),
          agentId: String(task.coordinator.id),
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          demandAt,
          demandOrderId: index === 0 ? "01-older" : "02-younger",
          availableAt: demandAt,
          payload: {
            requestId: ulid(),
            restartBudget: "none",
            launch: {
              initialPrompt: "Exercise capacity admission.",
              adapterType: "claude",
              model: "sonnet",
              jwtRole: "coordinator",
              gitConfig: null,
              linkedRepos: [],
            },
          },
        });
      }
      const olderId = ids[0],
        youngerId = ids[1];
      if (!olderId || !youngerId) throw new Error("spawn fixtures missing");
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM agents WHERE runtime_id=$1 AND pid IS NOT NULL",
          [runtimeId],
        ),
      ).toEqual([{ count: 0 }]);
      const one = await env.session("spawn-one", { eager: true }),
        two = await env.session("spawn-two", { eager: true }),
        holder = await env.session("spawn-holder", { eager: true });
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE", [runtimeId]);
      const firstId = order === "older_first" ? olderId : youngerId;
      const secondId = order === "older_first" ? youngerId : olderId;
      const first = dispatchRuntimeSpawnEffectById(one.db, firstId);
      const firstSettled = Promise.allSettled([first]);
      let second: ReturnType<typeof dispatchRuntimeSpawnEffectById> | undefined;
      try {
        await env.waitUntilBlocked(one, { operation: first });
        second = dispatchRuntimeSpawnEffectById(two.db, secondId);
        await env.waitUntilBlocked(two, { operation: second });
      } finally {
        await holder.query("COMMIT");
        await Promise.allSettled([firstSettled, second]);
      }
      await first;
      await second;
      const rows = await seed.db.select().from(taskEffects);
      const older = rows.find((row) => row.id === olderId),
        younger = rows.find((row) => row.id === youngerId);
      expect(older?.dispatchedAt).toBeInstanceOf(Date);
      expect(older?.capacityWaitingSince).toBeNull();
      expect(younger).toMatchObject({
        state: "pending",
        dispatchedAt: null,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryNotBefore: null,
        retryGaveUpAt: null,
        retryLastError: null,
      });
      expect(younger?.capacityWaitingSince).toBeInstanceOf(Date);
      expect(younger && younger.availableAt.getTime() - younger.updatedAt.getTime()).toBe(60000);
      const spawns = wire.mock.calls
        .map(([command]) => command)
        .filter((command) => command.type === "SpawnAgent");
      expect(spawns).toHaveLength(1);
      expect(spawns[0]).toMatchObject({
        type: "SpawnAgent",
        agentId: String(firstTask.coordinator.id),
      });
      expect(
        (await seed.db.select().from(agents).where(eq(agents.id, secondTask.coordinator.id)))[0],
      ).toMatchObject({
        pid: null,
        restartAttempts: 0,
        retryNotBefore: null,
      });
    },
  );

  it("commits independent RoundSettled producers while one pinned runtime wake is locked", async () => {
    const prefix = crypto.randomUUID();
    const a = await seedSchedulerRuntime(seed.db, `${prefix}-a`),
      b = await seedSchedulerRuntime(seed.db, `${prefix}-b`);
    const first = await seedQueuedApprovedPlan(seed.db, {
      sourceRuntimeId: a.runtimeId,
      targetRuntimeId: b.runtimeId,
    });
    const second = await seedQueuedApprovedPlan(seed.db, {
      sourceRuntimeId: b.runtimeId,
      targetRuntimeId: a.runtimeId,
      accountId: first.accountId,
      userId: first.userId,
    });
    const roundA = await seedAutomaticPlanRound(seed.db, first),
      roundB = await seedAutomaticPlanRound(seed.db, second);
    await requestDispatch(seed.db, [a.runtimeId, b.runtimeId], { now: NOW });
    const one = await env.session("round-a", { eager: true }),
      two = await env.session("round-b", { eager: true }),
      holder = await env.session("round-high-wakeup", { eager: true });
    await holder.query("BEGIN");
    await holder.query("SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id=$1 FOR UPDATE", [
      b.runtimeId,
    ]);
    const settledA = settleRoundIfTerminal(one.db, {
      validationId: roundA.validationId,
      status: "completed",
      summary: "PASS A",
    });
    const observedA = Promise.allSettled([settledA]);
    let settledB: ReturnType<typeof settleRoundIfTerminal> | undefined;
    let observedB: typeof observedA | undefined;
    try {
      expect(await env.waitUntilBlocked(one)).toContain(holder.pid);
      settledB = settleRoundIfTerminal(two.db, {
        validationId: roundB.validationId,
        status: "completed",
        summary: "PASS B",
      });
      observedB = Promise.allSettled([settledB]);
      await settledB;
      await env.assertNotBlocked(two);
    } finally {
      await holder.query("ROLLBACK");
      await Promise.all([observedA, observedB]);
    }
    expect(await settledA).toMatchObject({ settled: true, cancelled: false });
    expect(await settledB).toMatchObject({ settled: true, cancelled: false });
    expect(
      await env.readCommitted<{ plan_gate: string }>(
        "SELECT plan_gate FROM task_states WHERE task_id IN ($1,$2)",
        [first.taskId, second.taskId],
      ),
    ).toEqual([
      { plan_gate: "approved_release_pending" },
      { plan_gate: "approved_release_pending" },
    ]);
    expect(
      await env.readCommitted<{ count: number }>(
        "SELECT count(*)::integer AS count FROM events WHERE task_id IN ($1,$2) AND event_type='RoundSettled'",
        [first.taskId, second.taskId],
      ),
    ).toEqual([{ count: 2 }]);
    const rows = await env.readCommitted<{ seq: string; due_at: Date }>(
      "SELECT seq::text,due_at FROM scheduler_wakeups WHERE runtime_id IN ($1,$2)",
      [a.runtimeId, b.runtimeId],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(Number(row.seq)).toBeGreaterThan(1);
      expect(row.due_at.getTime()).toBeLessThanOrEqual(NOW.getTime());
    }
  });
});
