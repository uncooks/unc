import { taskEffectKindEnum, type TaskEffectKind } from "@/lib/task-state/effects";
import { effectRoutingSql } from "@/server/task-state/effects/lanes";
import { effectiveEffectDueSql } from "@/server/task-state/effects/eligibility";
import { goalPushIdSql } from "@/server/task-state/effects/current-push";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import { armMemoryConflictMaterialize } from "@/server/engine/memory/conflict-materialization";
import * as worktreeSweep from "@/server/engine/worktree-sweep";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { checkRuntimeSafety, checkRuntimeServiceSafetySql } from "@/server/scheduler/due-work-jobs";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { barrier } from "../helpers/postgres";
import { must } from "../helpers/assert";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  gitPushRequests,
  resultAttempts,
  runtimes,
  tasks,
  taskResults,
  taskEffects,
  taskStates,
  pendingAgentInputs,
  schedulerWakeups,
  schedulerServiceWakeups,
} from "@/server/db/schema";
import { claimEffects, EFFECT_LEASE_TTL_SECONDS } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import {
  probeRuntimeMaintenance,
  runtimeEffectDeadlineSql,
  runtimeEffectDueSql,
} from "@/server/scheduler/runtime-probes";
import {
  SELF_REARM_ERROR,
  claimDueWakeups,
  completeWakeup,
  requestDispatch,
} from "@/server/scheduler/wakeups";
import { runtimeAdmissionHooks, withSchedulerAdmission } from "@/server/scheduler/admission";
import type { RuntimePassDeps } from "@/server/scheduler/types";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

const clock = vi.hoisted(() => ({ now: new Date("2030-01-02T10:00:00Z") }));

vi.mock("@/server/engine/delivery", async (original) => ({
  ...(await original<typeof import("@/server/engine/delivery")>()),
  drainPendingInputsForRuntime: vi.fn(() => {
    clock.now = new Date(clock.now.getTime() + 31_000);
    return Promise.resolve({ more: false, nextDueAt: null });
  }),
}));

vi.mock("@/server/task-state/effects/dispatcher", async (original) => ({
  ...(await original<typeof import("@/server/task-state/effects/dispatcher")>()),
  runEffectSweep: vi.fn(),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it.each([1, 501])(
  "refreshes the effect claim clock after a slow input drain and between batches of %i effects",
  async (count) => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "clock-runtime", NOW);
      const fixture = await scaffoldTask(db, { withWorker: false });
      await db.insert(taskEffects).values(
        Array.from({ length: count }, (_, index) => ({
          id: ulid(),
          taskId: fixture.taskId,
          originCycle: 1,
          originKey: `clock:${String(index)}`,
          effectKind: "runtime_wake" as const,
          target: String(fixture.coordinator.id),
          runtimeId: session.runtimeId,
          agentId: String(fixture.coordinator.id),
          executionGeneration: index,
          spawnIncarnationId: randomUUID(),
          availableAt: NOW,
          payload: { reason: "clock-test" },
        })),
      );
      await requestDispatch(db, session.runtimeId, { now: NOW });
      const [wakeup] = await claimDueWakeups(db, {
        limit: 1,
        localSessions: [session],
        now: NOW,
      });
      if (!wakeup) throw new Error("expected runtime wakeup");
      clock.now = NOW;
      let claimedCount = 0;
      const stop = new Error("effect batches checked");
      vi.mocked(runEffectSweep).mockImplementation(async (claimDb, options) => {
        // The sweep samples its clock before each claim; the pass supplies a refreshing one.
        if (typeof options?.now !== "function") throw new Error("expected a sampled sweep clock");
        const claimed = await claimEffects(claimDb, {
          ...options,
          now: await options.now(),
          limit: options.limit ?? 500,
        });
        expect(claimed).toHaveLength(Math.min(count - claimedCount, 500));
        for (const effect of claimed) {
          expect(effect.leaseExpiresAt).toEqual(
            new Date(clock.now.getTime() + EFFECT_LEASE_TTL_SECONDS * 1000),
          );
          expect(effect.leaseExpiresAt.getTime()).toBeGreaterThan(clock.now.getTime());
        }
        claimedCount += claimed.length;
        if (claimedCount === count) throw stop;
        // Model slow handlers and a heartbeat during the first batch.
        clock.now = new Date(clock.now.getTime() + 31_000);
        await db
          .update(runtimes)
          .set({ connectionLeaseAt: clock.now })
          .where(eq(runtimes.id, session.runtimeId));
        return {
          claimed: claimed.length,
          completed: claimed.length,
          failed: 0,
          ambiguous: 0,
          notImplemented: 0,
          lostLease: 0,
        };
      });
      await expect(runRuntimePass(wakeup, { db, now: () => clock.now })).rejects.toBe(stop);
      expect(claimedCount).toBe(count);
      expect(runEffectSweep).toHaveBeenCalledTimes(Math.ceil(count / 500));
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

describe("service lane effect execution", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    const actual = await vi.importActual<typeof import("@/server/task-state/effects/dispatcher")>(
      "@/server/task-state/effects/dispatcher",
    );
    vi.mocked(runEffectSweep).mockImplementation(actual.runEffectSweep);
    vi.mocked(drainPendingInputsForRuntime).mockResolvedValue({ more: false, nextDueAt: null });
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  const cleanupRows = async (runtimeId: string, count: number) => {
    const fixture = await scaffoldTask(db, { withWorker: false, taskStatus: "cancelled" });
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId));
    const rows = await db.transaction((tx) =>
      armLifecycleEffects(
        tx,
        {
          taskId: fixture.taskId,
          originCycle: 1,
          lifecycleEventId: must(state, "closure").lastLifecycleEventId,
        },
        preallocateEffectIntents(
          Array.from({ length: count }, (_, index) => ({
            kind: "worktree_cleanup" as const,
            target: String(100_000 + index),
            payload: {
              runtimeId,
              worktreePath: `/cleanup/${String(index)}`,
              executionGeneration: 0,
              spawnIncarnationId: null,
            },
          })),
        ),
        NOW,
      ),
    );
    return rows;
  };
  const materialize = async (runtimeId: string) => {
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "unknown",
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const pendingInputId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: pendingInputId,
      taskId: fixture.taskId,
      targetAgentId: fixture.coordinator.id,
      kind: "review_notice",
      payload: "Conflict notice",
      contentHash: pendingInputId,
    });
    const [beforeWake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, runtimeId));
    await db.transaction((tx) =>
      armMemoryConflictMaterialize(tx, {
        taskId: fixture.taskId,
        pendingInputId,
        recipientAgentId: fixture.coordinator.id,
        heads: [],
      }),
    );
    const [afterWake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, runtimeId));
    expect(afterWake?.seq).toBe((beforeWake?.seq ?? 0) + 1);
    return must(
      (await db.select().from(taskEffects).where(eq(taskEffects.taskId, fixture.taskId))).find(
        (row) => row.effectKind === "memory_conflict_materialize",
      ),
      "materialize effect",
    );
  };
  const claim = async (
    session: Awaited<ReturnType<typeof seedSchedulerRuntime>>,
    lane: "normal" | "service",
    now = NOW,
  ) => {
    await requestDispatch(db, session.runtimeId, { lane, now });
    return must(
      (await claimDueWakeups(db, { lane, localSessions: [session], limit: 1, now }))[0],
      "wakeup",
    );
  };

  it("dispatches materialization armed mid-batch before 30 slow cleanups finish", async () => {
    const session = await seedSchedulerRuntime(db, "incident");
    const rows = await cleanupRows(session.runtimeId, 30);
    const release = barrier(),
      entered = barrier();
    let inFlight = 0,
      maxInFlight = 0,
      started = 0,
      completed = 0;
    const cleanup = vi.spyOn(EFFECT_HANDLERS, "worktree_cleanup").mockImplementation(async () => {
      started += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (started === 5) {
          entered.release();
          await release.wait;
        }
        completed += 1;
        return { outcome: "succeeded" };
      } finally {
        inFlight -= 1;
      }
    });
    const normal = vi
      .spyOn(EFFECT_HANDLERS, "memory_conflict_materialize")
      .mockResolvedValue({ outcome: "succeeded" });
    const errors: Error[] = [];
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => [session],
      onError: (error) => {
        errors.push(error);
      },
    });
    try {
      await worker.poll();
      await entered.wait;
      expect(completed).toBe(4);
      const batch = await db
        .select()
        .from(taskEffects)
        .where(
          inArray(
            taskEffects.id,
            rows.map((row) => row.id),
          ),
        );
      expect(batch.filter((row) => row.state === "leased")).toHaveLength(1);
      expect(batch.filter((row) => row.state === "pending")).toHaveLength(25);
      const effect = await materialize(session.runtimeId);
      expect(await db.select().from(schedulerWakeups)).toHaveLength(1);
      await worker.poll();
      await vi.waitFor(async () => {
        expect(normal).toHaveBeenCalledTimes(1);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).toBe("succeeded");
      });
      expect(completed).toBe(4);
      expect(inFlight).toBe(1);
      expect(cleanup).toHaveBeenCalledTimes(5);
    } finally {
      release.release();
      await worker.stop();
      vi.useRealTimers();
    }
    expect(errors).toEqual([]);
    expect(completed).toBe(30);
    expect(maxInFlight).toBe(1);
    expect(
      (
        await db
          .select()
          .from(taskEffects)
          .where(
            inArray(
              taskEffects.id,
              rows.map((row) => row.id),
            ),
          )
      ).every((row) => row.state === "succeeded"),
    ).toBe(true);
  });

  it("arms only the recipient lane and each pass claims only its own kinds", async () => {
    const session = await seedSchedulerRuntime(db, "isolation");
    const [cleanup] = await cleanupRows(session.runtimeId, 1);
    const service = must(cleanup, "cleanup");

    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    expect(await db.select().from(schedulerServiceWakeups)).toHaveLength(1);
    const normal = await materialize(session.runtimeId);
    const [serviceDemand] = await db.select().from(schedulerServiceWakeups);
    expect(serviceDemand?.seq).toBe(1);
    expect(await db.select().from(schedulerWakeups)).toHaveLength(1);
    const cleanupHandler = vi
      .spyOn(EFFECT_HANDLERS, "worktree_cleanup")
      .mockResolvedValue({ outcome: "succeeded" });
    const normalHandler = vi
      .spyOn(EFFECT_HANDLERS, "memory_conflict_materialize")
      .mockResolvedValue({ outcome: "succeeded" });
    await runRuntimePass(await claim(session, "normal"), { db, now: () => NOW });
    expect(normalHandler).toHaveBeenCalledTimes(1);
    expect(cleanupHandler).not.toHaveBeenCalled();
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, service.id)))[0]?.state,
    ).toBe("pending");
    // A fresh pending normal effect must survive the service pass untouched.
    await db
      .update(taskEffects)
      .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
      .where(eq(taskEffects.id, normal.id));
    await runRuntimeServicePass(await claim(session, "service"), { db, now: () => NOW });
    expect(cleanupHandler).toHaveBeenCalledTimes(1);
    expect(normalHandler).toHaveBeenCalledTimes(1);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, normal.id)))[0]?.state,
    ).toBe("pending");
  });

  it.each(["pending", "leased", "sweep", "disabled"] as const)(
    "retains only the service %s deadline through completion and reclaim",
    async (kind) => {
      vi.stubEnv("WORKTREE_SWEEP_DISABLED", kind === "disabled" ? "true" : "false");
      const session = await seedSchedulerRuntime(db, `deadline-${kind}`);
      const rows = await cleanupRows(session.runtimeId, 2);
      const first = must(rows[0], "first"),
        second = must(rows[1], "second");
      await db
        .update(taskEffects)
        .set({ availableAt: at(20_000) })
        .where(eq(taskEffects.id, first.id));
      await db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken: randomUUID(),
          leaseExpiresAt: at(kind === "leased" ? 10_000 : 30_000),
        })
        .where(eq(taskEffects.id, second.id));
      const sweep = at(kind === "sweep" || kind === "disabled" ? 5_000 : 40_000);
      await db
        .update(runtimes)
        .set({ worktreeSweepDueAt: sweep })
        .where(eq(runtimes.id, session.runtimeId));
      const normal = await runRuntimePass(await claim(session, "normal"), { db, now: () => NOW });
      expect(normal.nextDueAt).toBeNull();
      const wake = await claim(session, "service");
      const result = await runRuntimeServicePass(wake, { db, now: () => NOW });
      const expected = at(kind === "leased" ? 10_000 : kind === "sweep" ? 5_000 : 20_000);
      expect(result).toEqual({ more: false, nextDueAt: expected, selfRearm: false });
      expect(
        await completeWakeup(db, session.runtimeId, wake.leaseToken, {
          ...result,
          lane: "service",
          failed: false,
          now: NOW,
        }),
      ).toBe(true);
      expect(
        await claimDueWakeups(db, {
          lane: "service",
          localSessions: [session],
          limit: 1,
          now: new Date(expected.getTime() - 1),
        }),
      ).toEqual([]);
      expect(
        await claimDueWakeups(db, {
          lane: "service",
          localSessions: [session],
          limit: 1,
          now: expected,
        }),
      ).toHaveLength(1);
    },
  );

  it("overdue cleanup and sweep do not heat the normal deadline or execute there", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const session = await seedSchedulerRuntime(db, "overdue");
    const [row] = await cleanupRows(session.runtimeId, 1);
    await db
      .update(taskEffects)
      .set({ availableAt: at(-1) })
      .where(eq(taskEffects.id, must(row, "cleanup").id));
    await db
      .update(runtimes)
      .set({ worktreeSweepDueAt: at(-1) })
      .where(eq(runtimes.id, session.runtimeId));
    const emptySweep = await worktreeSweep.sweepWorktrees(db, { runtimeId: "missing", now: NOW });
    const sweep = vi.spyOn(worktreeSweep, "sweepWorktrees").mockResolvedValue(emptySweep);
    const cleanup = vi
      .spyOn(EFFECT_HANDLERS, "worktree_cleanup")
      .mockResolvedValue({ outcome: "succeeded" });
    expect(
      (await runRuntimePass(await claim(session, "normal"), { db, now: () => NOW })).nextDueAt,
    ).toBeNull();
    expect(sweep).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
  });

  it.each([false, true])("NULL sweep safety bootstrap respects disabled=%s", async (disabled) => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", String(disabled));
    const session = await seedSchedulerRuntime(db, `safety-${String(disabled)}`);
    expect(
      (await db.execute(checkRuntimeServiceSafetySql(session.runtimeId, NOW))).rows,
    ).toHaveLength(disabled ? 0 : 1);
    await checkRuntimeSafety(db, session.runtimeId, NOW);
    expect(await db.select().from(schedulerServiceWakeups)).toHaveLength(disabled ? 0 : 1);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
  });

  it("self-rearms service only when an effect becomes due during the worktree sweep", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "false");
    const session = await seedSchedulerRuntime(db, "crossing-service");
    const [row] = await cleanupRows(session.runtimeId, 1);
    const id = must(row, "cleanup").id;
    await db
      .update(taskEffects)
      .set({ availableAt: at(5_000) })
      .where(eq(taskEffects.id, id));
    let now = NOW;
    const emptySweep = await worktreeSweep.sweepWorktrees(db, { runtimeId: "missing", now: NOW });
    const sweep = vi.spyOn(worktreeSweep, "sweepWorktrees").mockImplementation(() => {
      now = at(10_000);
      return Promise.resolve(emptySweep);
    });
    const cleanup = vi
      .spyOn(EFFECT_HANDLERS, "worktree_cleanup")
      .mockResolvedValue({ outcome: "succeeded" });
    const wake = await claim(session, "service");
    const result = await runRuntimeServicePass(wake, { db, now: () => now });
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(cleanup).not.toHaveBeenCalled();
    expect(result).toEqual({ more: false, nextDueAt: now, selfRearm: true });
    await completeWakeup(db, session.runtimeId, wake.leaseToken, {
      ...result,
      lane: "service",
      failed: false,
      now,
    });
    const [demand] = await db.select().from(schedulerServiceWakeups);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    const next = must(demand?.dueAt, "rearmed service deadline");
    const [again] = await claimDueWakeups(db, {
      lane: "service",
      localSessions: [session],
      limit: 1,
      now: next,
    });
    await runRuntimeServicePass(must(again, "follow-up"), { db, now: () => next });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect((await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0]?.state).toBe(
      "succeeded",
    );
  });
});

it("the maintenance probe's effect flag and deadline agree with the effect due and deadline statements", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const session = await seedSchedulerRuntime(db, "probe-runtime", NOW);
    const other = await seedSchedulerRuntime(db, "probe-other", NOW);
    const fixture = await scaffoldTask(db, { withWorker: false });
    const effect = (
      index: number,
      runtimeId: string,
      values: Partial<typeof taskEffects.$inferInsert>,
    ) => ({
      id: ulid(),
      taskId: fixture.taskId,
      originCycle: 1,
      originKey: `probe:${String(index)}`,
      effectKind: "runtime_wake" as const,
      target: String(fixture.coordinator.id),
      runtimeId,
      agentId: String(fixture.coordinator.id),
      executionGeneration: index,
      spawnIncarnationId: randomUUID(),
      availableAt: NOW,
      payload: { reason: "probe-test" },
      ...values,
    });
    const compare = async (now: Date, passStartedAt: Date) => {
      const probe = await probeRuntimeMaintenance({
        db,
        runtimeId: session.runtimeId,
        now,
        passStartedAt,
      });
      const context = { runtimeId: session.runtimeId, now, passStartedAt };
      const due = await db.execute<{ due: boolean }>(
        sql`SELECT ${runtimeEffectDueSql(context)} AS due`,
      );
      const deadline = await db.execute<{ due: string | null }>(runtimeEffectDeadlineSql(context));
      const at = deadline.rows[0]?.due;
      expect({ effects: probe.effects, effectsAt: probe.effectsAt }).toEqual({
        effects: due.rows[0]?.due,
        effectsAt: at ? new Date(at) : null,
      });
      return probe;
    };
    expect(await compare(NOW, NOW)).toMatchObject({ effects: false, effectsAt: null });
    await db.insert(taskEffects).values([
      effect(1, session.runtimeId, { availableAt: at(5_000) }),
      effect(2, session.runtimeId, {
        state: "leased",
        leaseToken: "probe",
        leaseExpiresAt: at(9_000),
      }),
      effect(3, session.runtimeId, {
        state: "leased",
        leaseToken: "probe",
        leaseExpiresAt: at(2_000),
        retryGaveUpAt: NOW,
      }),
      effect(4, other.runtimeId, { availableAt: at(-1_000) }),
      effect(5, session.runtimeId, { availableAt: at(-1_000), retryNotBefore: at(7_000) }),
    ]);
    expect(await compare(NOW, NOW)).toMatchObject({ effects: false, effectsAt: at(5_000) });
    expect(await compare(at(5_000), at(5_000))).toMatchObject({
      effects: true,
      effectsAt: at(7_000),
    });
    expect(await compare(at(9_000), at(9_000))).toMatchObject({ effects: true, effectsAt: null });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("matches indexed effect route candidates to the routing predicate for every effect kind", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const home = await seedSchedulerRuntime(db, "parity-home", NOW);
    const other = await seedSchedulerRuntime(db, "parity-other", NOW);
    const fixture = await scaffoldTask(db, {
      accountId: "parity-home-owner-account",
      userId: "parity-home-owner",
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: other.runtimeId },
    });
    await db.update(tasks).set({ runtimeId: home.runtimeId }).where(eq(tasks.id, fixture.taskId));
    const agentId = fixture.coordinator.id;
    await db.update(agents).set({ pid: 42 }).where(eq(agents.id, agentId));
    const resultId = ulid();
    const attemptId = ulid();
    await db.insert(taskResults).values({
      id: resultId,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      cycle: 1,
      number: 1,
      state: "open",
    });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      coordinatorAgentId: agentId,
      commandId: ulid(),
      summary: "parity",
      requestHash: "0".repeat(64),
      validationRequired: false,
      state: "submitted",
    });
    const pushId = ulid();
    const resultPushId = ulid();
    const makeEffect = (
      effectKind: TaskEffectKind,
      index: number,
      overrides: Partial<typeof taskEffects.$inferInsert> = {},
    ): typeof taskEffects.$inferInsert => ({
      id: ulid(),
      taskId: fixture.taskId,
      originCycle: 1,
      originKey: `parity:${effectKind}:${String(index)}`,
      effectKind,
      target: effectKind === "agent_spawn_request" ? `spawn-${String(index)}` : String(agentId),
      agentId: String(agentId),
      executionGeneration:
        index * taskEffectKindEnum.length + taskEffectKindEnum.indexOf(effectKind),
      spawnIncarnationId: randomUUID(),
      runtimeId: home.runtimeId,
      availableAt: at(-1_000),
      ...(effectKind === "result_publish"
        ? {
            resultPublishStage: "intent" as const,
            resultPublishCallAttempts: 0,
          }
        : {}),
      payload: {
        agentId,
        attemptId,
        pushId,
        runtimeCommandId: resultPushId,
        recipientAgentId: agentId,
        runtimeId: other.runtimeId,
        repairKey: `conversation_wake:${String(agentId)}`,
      },
      ...overrides,
    });
    const seedPush = async (
      id: string,
      ownerEffectId: string,
      origin: "manual" | "publication" | "goal",
    ) => {
      await db.insert(gitPushRequests).values({
        id,
        ownerEffectId,
        origin,
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        coordinatorAgentId: agentId,
        runtimeId: other.runtimeId,
        repoUrl: "https://example.test/repo.git",
        gitProvider: "github",
        defaultBranch: "main",
        branch: "task/parity",
        timeoutSeconds: 30,
        deadlineAt: at(60_000),
      });
    };
    const due = taskEffectKindEnum.map((kind) => makeEffect(kind, 1));
    const future = taskEffectKindEnum.map((kind) =>
      makeEffect(kind, 2, { retryNotBefore: at(7000) }),
    );
    await db.insert(taskEffects).values([...due, ...future]);
    const effectId = (kind: TaskEffectKind): string =>
      must(
        due.find((row) => row.effectKind === kind),
        kind,
      ).id;
    await seedPush(pushId, effectId("git_push"), "manual");
    const check = async (kind: TaskEffectKind, runtimeId: string, label: string) => {
      const kinds = [kind];
      const context = { now: NOW, passStartedAt: NOW, runtimeId };
      const route = sql`task_effects.effect_kind = ${kind}
        AND ${effectRoutingSql(undefined, { now: NOW, kinds })} = ${runtimeId}`;
      const [row] = (
        await db.execute<{
          due: boolean;
          deadline: string | null;
          expected_due: boolean;
          expected_deadline: string | null;
        }>(sql`SELECT
        ${runtimeEffectDueSql(context, kinds)} AS due,
        (${runtimeEffectDeadlineSql(context, kinds)}) AS deadline,
        EXISTS (SELECT 1 FROM task_effects
          WHERE ${route} AND state = 'pending' AND ${effectiveEffectDueSql()} <= ${NOW}::timestamptz) AS expected_due,
        (SELECT min(due)::text FROM (
          SELECT CASE WHEN state = 'pending' THEN ${effectiveEffectDueSql()} ELSE lease_expires_at END AS due
          FROM task_effects WHERE ${route} AND (state = 'pending' OR (state = 'leased' AND retry_gave_up_at IS NULL))
        ) routed WHERE due > ${NOW}::timestamptz) AS expected_deadline`)
      ).rows;
      expect(row, `${kind} / ${label} / ${runtimeId}`).toMatchObject({
        due: row?.expected_due,
        deadline: row?.expected_deadline,
      });
      return row;
    };
    for (const kind of taskEffectKindEnum) {
      await check(kind, home.runtimeId, "pinned, coordinator moved");
      await check(kind, other.runtimeId, "pinned, coordinator moved");
    }
    expect(await check("result_publish", home.runtimeId, "pre-push")).toMatchObject({
      due: true,
    });
    expect(await check("runtime_stop", home.runtimeId, "frozen owner")).toMatchObject({
      due: true,
    });
    await db
      .update(gitPushRequests)
      .set({ state: "succeeded", completedAt: NOW })
      .where(eq(gitPushRequests.id, pushId));
    await seedPush(resultPushId, effectId("result_publish"), "publication");
    expect(await check("result_publish", other.runtimeId, "push continuation")).toMatchObject({
      due: true,
    });
    expect(await check("result_publish", home.runtimeId, "push displaced fallback")).toMatchObject({
      due: false,
    });
    await db
      .update(gitPushRequests)
      .set({ state: "succeeded", completedAt: NOW })
      .where(eq(gitPushRequests.id, resultPushId));
    const [goalPush] = (
      await db.execute<{ id: string }>(
        sql`SELECT ${goalPushIdSql(sql`${effectId("goal_reached_publish")}::text`, sql`0`)} AS id`,
      )
    ).rows;
    await seedPush(
      must(goalPush, "derived goal push").id,
      effectId("goal_reached_publish"),
      "goal",
    );
    expect(await check("goal_reached_publish", other.runtimeId, "goal push")).toMatchObject({
      due: true,
    });
    await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, fixture.taskId));
    for (const kind of [
      "repository_lineage_probe",
      "repository_mergeability_probe",
      "commit_artifact_reconcile",
    ] as const) {
      expect(await check(kind, other.runtimeId, "agent fallback")).toMatchObject({ due: true });
      expect(await check(kind, home.runtimeId, "wrong runtime")).toMatchObject({ due: false });
    }
    await db
      .update(taskEffects)
      .set({ state: "leased", leaseToken: "leased", leaseExpiresAt: at(3000) })
      .where(eq(taskEffects.id, effectId("runtime_stop")));
    expect(await check("runtime_stop", home.runtimeId, "live lease")).toMatchObject({ due: false });
    const repair = makeEffect("db_repair", 3, {
      payload: {
        repairKey: "dream_wake:parity",
        dreamWake: { agentId, mode: "dormancy" },
      },
    });
    const revive = makeEffect("db_repair", 5, {
      payload: { repairKey: "conversation_revive:parity" },
    });
    await db.insert(taskEffects).values([repair, revive]);
    expect(await check("db_repair", other.runtimeId, "dream recipient")).toMatchObject({
      due: true,
    });
    await db.delete(taskEffects).where(inArray(taskEffects.id, [repair.id, revive.id]));
    await db.update(agents).set({ runtimeId: null }).where(eq(agents.id, agentId));
    expect(
      await check("db_repair", home.runtimeId, "unpinned conversation without assigned agent"),
    ).toMatchObject({
      due: true,
    });
    await db.update(tasks).set({ runtimeId: home.runtimeId }).where(eq(tasks.id, fixture.taskId));
    expect(
      await check("repository_lineage_probe", home.runtimeId, "pin with unassigned coordinator"),
    ).toMatchObject({
      due: true,
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("normal lane effect progress", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    const actual = await vi.importActual<typeof import("@/server/task-state/effects/dispatcher")>(
      "@/server/task-state/effects/dispatcher",
    );
    vi.mocked(runEffectSweep).mockImplementation(actual.runEffectSweep);
    vi.mocked(drainPendingInputsForRuntime).mockResolvedValue({ more: false, nextDueAt: null });
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  /** A recipient whose `arm` writes one normal effect and same-runtime demand. */
  const recipient = async (runtimeId: string) => {
    const fixture = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "unknown",
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    const pendingInputId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: pendingInputId,
      taskId: fixture.taskId,
      targetAgentId: fixture.coordinator.id,
      kind: "review_notice",
      payload: "Conflict notice",
      contentHash: pendingInputId,
    });
    return {
      arm: (tx: Parameters<typeof armMemoryConflictMaterialize>[0]) =>
        armMemoryConflictMaterialize(tx, {
          taskId: fixture.taskId,
          pendingInputId,
          recipientAgentId: fixture.coordinator.id,
          heads: [],
        }),
      effect: async () =>
        must(
          (await db.select().from(taskEffects).where(eq(taskEffects.taskId, fixture.taskId))).find(
            (row) => row.effectKind === "memory_conflict_materialize",
          ),
          "materialize effect",
        ),
    };
  };
  const wakeOf = async (runtimeId: string) =>
    must(
      (
        await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId))
      )[0],
      "wakeup",
    );
  /** Pass deps whose maintenance stage is followed by an admitted transaction arming `arm`. */
  const armingAfterMaintenance = (
    arm: (tx: Parameters<typeof armMemoryConflictMaterialize>[0]) => Promise<void>,
  ): Pick<RuntimePassDeps, "db" | "now" | "afterStage"> => {
    let armed = false;
    return {
      db,
      now: () => NOW,
      afterStage: async (index, _result, context) => {
        if (index !== 1 || armed) return;
        armed = true;
        await withSchedulerAdmission(db, runtimeAdmissionHooks(context)).transaction(arm);
      },
    };
  };

  it("a pass that completed effects clears a prior backoff episode and reaches its follow-up at the same clock", async () => {
    const session = await seedSchedulerRuntime(db, "productive");
    const first = await recipient(session.runtimeId);
    await db.transaction(first.arm);
    const followUp = await recipient(session.runtimeId);
    await db
      .update(schedulerWakeups)
      .set({ attempts: 10, retryLastError: SELF_REARM_ERROR, retryNotBefore: NOW, dueAt: NOW })
      .where(eq(schedulerWakeups.runtimeId, session.runtimeId));
    const handler = vi
      .spyOn(EFFECT_HANDLERS, "memory_conflict_materialize")
      .mockResolvedValue({ outcome: "succeeded" });
    const [claimed] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    const wake = must(claimed, "backed-off wakeup");
    const outcome = await runRuntimePass(wake, armingAfterMaintenance(followUp.arm));
    expect(handler).toHaveBeenCalledTimes(1);
    expect((await first.effect()).state).toBe("succeeded");
    expect((await followUp.effect()).state).toBe("pending");
    expect(outcome).toMatchObject({ selfRearm: true, continuation: true });
    await completeWakeup(db, session.runtimeId, wake.leaseToken, {
      ...outcome,
      failed: false,
      selfRearmWhenDue: true,
      now: NOW,
    });
    const row = await wakeOf(session.runtimeId);
    expect(row).toMatchObject({ attempts: 0, retryNotBefore: null, retryLastError: null });
    expect(must(row.dueAt, "follow-up demand").getTime()).toBeLessThanOrEqual(NOW.getTime());
    const [again] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    await runRuntimePass(must(again, "immediate follow-up"), { db, now: () => NOW });
    expect(handler).toHaveBeenCalledTimes(2);
    expect((await followUp.effect()).state).toBe("succeeded");
  });

  it("a self re-armed pass that completed no effect starts the 1 s backoff", async () => {
    const session = await seedSchedulerRuntime(db, "unproductive");
    const first = await recipient(session.runtimeId);
    await db.transaction(first.arm);
    const followUp = await recipient(session.runtimeId);
    const handler = vi
      .spyOn(EFFECT_HANDLERS, "memory_conflict_materialize")
      .mockResolvedValue({ outcome: "retryable", error: "runtime busy" });
    const [claimed] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
    const wake = must(claimed, "fresh wakeup");
    const outcome = await runRuntimePass(wake, armingAfterMaintenance(followUp.arm));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(outcome.selfRearm).toBe(true);
    expect(outcome).not.toHaveProperty("continuation");
    await completeWakeup(db, session.runtimeId, wake.leaseToken, {
      ...outcome,
      failed: false,
      selfRearmWhenDue: true,
      now: NOW,
    });
    expect(await wakeOf(session.runtimeId)).toMatchObject({
      attempts: 1,
      dueAt: at(1000),
      retryNotBefore: at(1000),
      retryLastError: SELF_REARM_ERROR,
    });
    expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW })).toEqual([]);
  });
});
