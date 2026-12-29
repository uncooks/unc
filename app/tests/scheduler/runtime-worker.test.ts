import { startDueWorkRunner } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import * as recovery from "@/server/task-state/effects/recovery";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { agents, runtimes, schedulerWakeups, taskEffects } from "@/server/db/schema";
import { RUNTIME_CONNECTION_LEASE_TTL_SECONDS } from "@/server/runtime/connection-lease";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import {
  runRuntimeRetryPass,
  runRuntimeSlotReleasePass,
  type SchedulerRuntimeDeps,
} from "@/server/scheduler/tick";
import {
  assertWakeupLease,
  claimDueWakeups,
  completeWakeup,
  renewWakeupLease,
  requestDispatch,
  WAKEUP_LEASE_MS,
  WakeupLeaseLostError,
} from "@/server/scheduler/wakeups";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { barrier } from "../helpers/postgres";
import { at, NOW, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

describe("affinity", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  it.each(["normal", "service"] as const)(
    "a saturated %s pool leaves the opposite lane free on the same runtime",
    async (saturated) => {
      const sessions = await Promise.all(
        ["pool-a", "pool-b", "pool-c", "pool-d", "pool-e"].map((id) =>
          seedSchedulerRuntime(db, id),
        ),
      );
      const cap = saturated === "normal" ? 4 : 2;
      const other = saturated === "normal" ? "service" : "normal";
      const release = barrier();
      const started: { runtimeId: string; lane: string }[] = [];
      const errors: Error[] = [];
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      await requestDispatch(
        db,
        sessions.map((s) => s.runtimeId),
        { lane: saturated, now: NOW },
      );
      const worker = startSchedulerWorker(db, {
        now: () => NOW,
        localSessions: () => sessions,
        runPass: async (wake) => {
          started.push({ runtimeId: wake.runtimeId, lane: wake.lane });
          if (wake.lane === saturated) await release.wait;
          return { nextDueAt: null };
        },
        onError: (error) => {
          errors.push(error);
        },
      });
      try {
        await worker.poll();
        expect(started.filter((w) => w.lane === saturated)).toHaveLength(cap);
        const runtimeId = must(started[0], "started pass").runtimeId;
        await requestDispatch(db, runtimeId, { lane: other, now: NOW });
        await worker.poll();
        expect(started.filter((w) => w.lane === other)).toEqual([{ runtimeId, lane: other }]);
        // Polling again neither steals a busy lease nor oversubscribes its pool.
        await worker.poll();
        expect(started.filter((w) => w.lane === saturated)).toHaveLength(cap);
      } finally {
        release.release();
        await worker.stop();
      }
      expect(errors).toEqual([]);
    },
  );

  it("still dispatches when expired-lease recovery throws", async () => {
    const session = await seedSchedulerRuntime(db, "recovery-isolation");
    const { taskId, coordinator } = await scaffoldTask(db, {
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: session.runtimeId },
    });
    const incarnation = randomUUID();
    const [agent] = await db
      .update(agents)
      .set({ turnIncarnationId: incarnation })
      .where(eq(agents.id, coordinator.id))
      .returning({ executionGeneration: agents.executionGeneration });
    const effectId = ulid();
    await db.insert(taskEffects).values({
      id: effectId,
      taskId,
      originCycle: 1,
      effectKind: "runtime_stop",
      target: String(coordinator.id),
      agentId: String(coordinator.id),
      executionGeneration: must(agent, "effect recipient").executionGeneration,
      spawnIncarnationId: incarnation,
      runtimeId: session.runtimeId,
      availableAt: NOW,
    });

    const failed = new Error("expired lease recovery failed");
    vi.spyOn(recovery, "recoverExpiredEffectLeases").mockRejectedValue(failed);
    const recoveryError = Promise.withResolvers<Error>();
    const dispatched = Promise.withResolvers<string>();
    vi.spyOn(EFFECT_HANDLERS, "runtime_stop").mockImplementation((effect) => {
      dispatched.resolve(effect.id);
      return Promise.resolve({ outcome: "succeeded" });
    });
    const unregister = registerSchedulerDueWorkJobs(db);
    const dueWork = startDueWorkRunner(db, {
      now: () => NOW,
      onError(name, error) {
        if (name === "effect-lease-recovery") recoveryError.resolve(error);
      },
    });
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => [session],
      onError(error) {
        dispatched.reject(error);
      },
    });
    try {
      expect(await recoveryError.promise).toBe(failed);
      await requestDispatch(db, session.runtimeId, { now: NOW });
      await worker.poll();
      expect(await dispatched.promise).toBe(effectId);
    } finally {
      await Promise.all([worker.stop(), dueWork.stop()]);
      unregister();
    }
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
    ).toMatchObject({
      state: "succeeded",
      attempts: 1,
    });
  });

  describe("replica affinity across both scheduler lanes", () => {
    it("a local poll and DB sweep finish socket-free work without touching foreign demand", async () => {
      const sessionA = await seedSchedulerRuntime(db, "a");
      await seedSchedulerRuntime(db, "b");
      const f = await scaffoldTask(db, { withWorker: false });
      const remoteId = ulid(),
        freeId = ulid();
      await db.insert(taskEffects).values([
        {
          id: remoteId,
          taskId: f.taskId,
          originCycle: 1,
          effectKind: "runtime_stop",
          target: String(f.coordinator.id),
          agentId: String(f.coordinator.id),
          executionGeneration: 0,
          spawnIncarnationId: randomUUID(),
          runtimeId: "b",
          availableAt: NOW,
        },
        {
          id: freeId,
          taskId: f.taskId,
          originCycle: 1,
          effectKind: "webhook_merge_conflict_notice",
          target: "notice",
          payload: {},
          availableAt: NOW,
        },
      ]);
      await requestDispatch(db, ["a", "b"], { now: NOW });
      const beforeWake = await db
        .select()
        .from(schedulerWakeups)
        .where(eq(schedulerWakeups.runtimeId, "b"));
      const beforeEffect = await db.select().from(taskEffects).where(eq(taskEffects.id, remoteId));
      const passes: string[] = [],
        errors: Error[] = [];
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const worker = startSchedulerWorker(db, {
        now: () => NOW,
        localSessions: () => [sessionA],
        runPass: (wake) => {
          passes.push(wake.runtimeId);
          return Promise.resolve({ more: false, nextDueAt: null });
        },
        onError: (error) => {
          errors.push(error);
        },
      });
      try {
        await worker.poll();
      } finally {
        await worker.stop();
      }
      expect(passes).toEqual(["a"]);
      expect(errors).toEqual([]);
      vi.spyOn(EFFECT_HANDLERS, "webhook_merge_conflict_notice").mockResolvedValue({
        outcome: "succeeded",
      });
      expect(
        await runSocketFreeEffects(db, {
          effectIds: [remoteId, freeId],
          now: NOW,
          localSessions: [sessionA],
        }),
      ).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, freeId)))[0],
      ).toMatchObject({ state: "succeeded", attempts: 1, leaseToken: null });
      expect(await db.select().from(taskEffects).where(eq(taskEffects.id, remoteId))).toEqual(
        beforeEffect,
      );
      expect(
        await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "b")),
      ).toEqual(beforeWake);
    });
  });
});

describe("full-scan", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });

  it.each(["retry", "long-idle"] as const)(
    "scans all 501 %s candidates in one pass even when the first page refuses",
    async (kind) => {
      const session = await seedSchedulerRuntime(db, "a");
      const fixture = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: kind === "long-idle",
        coordinatorState: "idle",
        workerState: "idle",
        withRuntime: { coordinatorRuntimeId: "a", workerRuntimeId: "a" },
      });

      const prefix = `${kind}-`;
      await db.execute(sql`
    INSERT INTO tasks (id,slug,number,project_id,workflow_id,title,content,delivery_code,result_requirement,execution_policy,created_by)
    SELECT ${prefix} || lpad(n::text,4,'0'), ${prefix} || n::text,1000+n,seed.project_id,seed.workflow_id,seed.title,seed.content,seed.delivery_code,seed.result_requirement,seed.execution_policy,seed.created_by
    FROM tasks seed,generate_series(1,501) n WHERE seed.id=${fixture.taskId}
  `);
      await db.execute(sql`
      INSERT INTO events (id,task_id,event_type,source,payload,lifecycle_subject_kind,lifecycle_task_id,dedupe_key,created_at)
      SELECT '0' || lpad(upper(to_hex(n)),25,'0'), ${prefix} || lpad(n::text,4,'0'),seed.event_type,seed.source,seed.payload,'task',${prefix} || lpad(n::text,4,'0'),'full-scan:head',${NOW}::timestamptz
      FROM events seed JOIN task_states state ON state.last_lifecycle_event_id=seed.id,generate_series(1,501) n WHERE state.task_id=${fixture.taskId}
    `);
      await db.execute(sql`
    INSERT INTO task_states
    SELECT (jsonb_populate_record(NULL::task_states, to_jsonb(seed) || jsonb_build_object(
      'task_id', ${prefix} || lpad(n::text, 4, '0'), 'last_lifecycle_event_id', '0' || lpad(upper(to_hex(n)),25,'0')
    ))).* FROM task_states seed, generate_series(1,501) n WHERE seed.task_id=${fixture.taskId}
  `);
      await db.execute(sql`
    INSERT INTO agents (task_id,runtime_id,role_id,state,agent_config,wire_name,worktree_path,branch_name,pid,turn_incarnation_id,retry_not_before)
    SELECT ${prefix} || lpad(n::text,4,'0'),'a',${fixture.coordinatorRoleId},${kind === "retry" ? "errored" : "idle"},'{"type":"claude","model":"opus"}'::jsonb,'coordinator','/worktree','branch',
      ${null}, ${null}::uuid, ${kind === "retry" ? NOW : null}::timestamptz
    FROM generate_series(1,501) n
  `);
      if (kind === "long-idle")
        await db.execute(sql`
    INSERT INTO agents (task_id,runtime_id,role_id,state,agent_config,wire_name,worktree_path,branch_name)
    SELECT ${prefix} || lpad(n::text,4,'0'),'a',${fixture.workerRoleId},'idle','{"type":"claude","model":"opus"}'::jsonb,'worker','/worktree','branch' FROM generate_series(1,501) n
  `);
      // Remove the loop from the scan; the generated rows are read-only candidate fixtures.
      await db
        .update(agents)
        .set({ state: "unknown", retryNotBefore: null })
        .where(eq(agents.taskId, fixture.taskId));
      const attempted: string[] = [],
        accepted: string[] = [];
      let acceptTail = true;
      const candidate = (taskId: string) => {
        attempted.push(taskId);
        if (acceptTail && taskId.endsWith("0501")) accepted.push(taskId);
      };
      const deps: SchedulerRuntimeDeps = {
        db,
        runtimeId: "a",
        now: () => NOW,
        isRuntimeConnected: () => true,
        nudgeLongIdleWorkers: (_db, input) => {
          candidate(input.taskId);
          return Promise.resolve();
        },
        resumeRetryParked: async (_db, input) => {
          const [agent] = await db
            .select({ taskId: agents.taskId })
            .from(agents)
            .where(eq(agents.id, input.agentId));
          if (!agent) throw new Error("missing retry agent");
          candidate(agent.taskId);
        },
      };
      let passes = 0;
      const worker = startSchedulerWorker(db, {
        now: () => NOW,
        localSessions: () => [session],
        runPass: (wakeup) =>
          runRuntimePass(wakeup, {
            db,
            now: () => NOW,
            stages: [
              async () => {
                passes += 1;
                if (kind === "retry") await runRuntimeRetryPass(deps);
                else await runRuntimeSlotReleasePass(deps);
                return { more: false, nextDueAt: null };
              },
            ],
          }),
      });
      const poll = async () => {
        await vi.advanceTimersByTimeAsync(1000);
        await worker.poll();
        await vi.waitFor(async () => {
          expect(await db.select().from(schedulerWakeups)).toEqual([]);
        });
      };
      try {
        await worker.poll();
        await requestDispatch(db, "a", { now: NOW });
        await poll();
        expect(attempted).toHaveLength(501);
        expect(new Set(attempted).size).toBe(501);
        expect(accepted).toEqual([`${prefix}0501`]);
        expect(passes).toBe(1);
        attempted.length = 0;
        accepted.length = 0;
        acceptTail = false;
        await requestDispatch(db, "a", { now: NOW });
        await poll();
        expect(attempted).toHaveLength(501);
        expect(accepted).toEqual([]);
        expect(passes).toBe(2);
        await poll();
        expect(passes).toBe(2);
      } finally {
        await worker.stop();
      }
    },
  );
});

describe("lease-fencing", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const oldSession = { runtimeId: "a", connectionId: "a-connection", activeConnectionSeq: 1 };
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    await seedSchedulerRuntime(db, "a");
    await requestDispatch(db, "a", { now: NOW });
  });
  afterEach(async () => destroyTestDatabase(pglite));
  const claim = async (now = NOW, session = oldSession) => {
    const [row] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now });
    if (!row) throw new Error("expected due wakeup");
    return row;
  };
  const load = () => db.select().from(schedulerWakeups);

  describe("wakeup lease fencing", () => {
    it("renews an owned live lease from the injected clock and refuses wrong/expired tokens", async () => {
      const row = await claim();
      await expect(
        db.transaction((tx) => assertWakeupLease(tx, "a", row.leaseToken, { now: at(20_000) })),
      ).resolves.toEqual(at(20_000));
      const before = await load();
      expect(await renewWakeupLease(db, "a", "foreign", { now: at(20_000) })).toBe(false);
      expect(await load()).toEqual(before);
      expect(await renewWakeupLease(db, "a", row.leaseToken, { now: at(20_000) })).toBe(true);
      expect((await load())[0]?.leaseUntil).toEqual(at(80_000));
      await db
        .update(runtimes)
        .set({ connectionLeaseAt: at(80_001) })
        .where(eq(runtimes.id, "a"));
      expect(await renewWakeupLease(db, "a", row.leaseToken, { now: at(80_001) })).toBe(false);
      await expect(
        db.transaction((tx) => assertWakeupLease(tx, "a", row.leaseToken, { now: at(80_001) })),
      ).rejects.toBeInstanceOf(WakeupLeaseLostError);
    });

    it("recovers a crashed lease with NULL due without another producer and rejects the old owner", async () => {
      const first = await claim();
      expect((await load())[0]?.dueAt).toBeNull();
      expect(
        await claimDueWakeups(db, {
          localSessions: [oldSession],
          limit: 1,
          now: at(WAKEUP_LEASE_MS - 1),
        }),
      ).toEqual([]);
      const expiredAt = at(WAKEUP_LEASE_MS + 1);
      await db.update(runtimes).set({ connectionLeaseAt: expiredAt }).where(eq(runtimes.id, "a"));
      expect(
        await claimDueWakeups(db, { localSessions: [oldSession], limit: 1, now: expiredAt }),
      ).toEqual([]);
      const replacement = await claim(new Date(expiredAt.getTime() + 1000));
      expect(replacement.leaseToken).not.toBe(first.leaseToken);
      expect(replacement.claimedSeq).toBe(first.claimedSeq);
      const before = await load();
      expect(
        await completeWakeup(db, "a", first.leaseToken, {
          nextDueAt: at(999_000),
          failed: true,
          now: expiredAt,
        }),
      ).toBe(false);
      expect(await renewWakeupLease(db, "a", first.leaseToken, { now: expiredAt })).toBe(false);
      await expect(
        db.transaction((tx) => assertWakeupLease(tx, "a", first.leaseToken, { now: expiredAt })),
      ).rejects.toBeInstanceOf(WakeupLeaseLostError);
      expect(await load()).toEqual(before);
    });

    it.each([
      { connectionId: "new-connection", activeConnectionSeq: 1 },
      { connectionId: "a-connection", activeConnectionSeq: 2 },
      { connectionId: "new-connection", activeConnectionSeq: 2 },
    ])("takes over an unexpired lease immediately when session changes to %j", async (tuple) => {
      const first = await claim();
      await db
        .update(runtimes)
        .set({
          activeConnectionId: tuple.connectionId,
          activeConnectionSeq: tuple.activeConnectionSeq,
        })
        .where(eq(runtimes.id, "a"));
      expect(await renewWakeupLease(db, "a", first.leaseToken, { now: at(1) })).toBe(false);
      expect(
        await claimDueWakeups(db, { localSessions: [oldSession], limit: 1, now: at(1) }),
      ).toEqual([]);
      const replacement = await claim(at(1), { runtimeId: "a", ...tuple });
      expect(replacement.leaseToken).not.toBe(first.leaseToken);
      expect(replacement.leaseUntil).toEqual(at(60_001));
      expect(
        await completeWakeup(db, "a", first.leaseToken, {
          nextDueAt: null,
          failed: false,
          now: at(1),
        }),
      ).toBe(false);
      await expect(
        db.transaction((tx) => assertWakeupLease(tx, "a", replacement.leaseToken, { now: at(1) })),
      ).resolves.toEqual(at(1));
    });

    it("refuses lease renewal when the socket heartbeat has expired", async () => {
      const row = await claim();
      await db
        .update(runtimes)
        .set({ connectionLeaseAt: at(-RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000) })
        .where(eq(runtimes.id, "a"));
      const before = await load();
      expect(await renewWakeupLease(db, "a", row.leaseToken, { now: NOW })).toBe(false);
      expect(await load()).toEqual(before);
    });
  });
});
