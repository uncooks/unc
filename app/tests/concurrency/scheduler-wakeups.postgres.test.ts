import * as wakeupModule from "@/server/scheduler/wakeups";
import {
  SCHEDULER_POLL_WATCHDOG_MS,
  startSchedulerWorker,
  type SchedulerWorkerOptions,
} from "@/server/scheduler/worker";
import { armMemoryConflictMaterialize } from "@/server/engine/memory/conflict-materialization";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { runRuntimeServicePass } from "@/server/scheduler/runtime-service-pass";
import {
  agents,
  pendingAgentInputs,
  taskStates,
  runtimes,
  schedulerServiceWakeups,
  schedulerWakeups,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { IDLE_AGENT_PROCESS_TTL_MS } from "@/server/engine/idle-agent-rest";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { SessionSupersededError, sessionAuthority } from "@/server/runtime/session-authority";
import { runtimeAdmissionHooks, withSchedulerAdmission } from "@/server/scheduler/admission";
import { flushDispatch } from "@/server/scheduler/dispatch-collection";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import type { RuntimeStageContext } from "@/server/scheduler/types";
import {
  WakeupLeaseLostError,
  assertWakeupLease,
  claimDueWakeups,
  completeWakeup,
  renewWakeupLease,
  requestDispatch,
  wakeupTable,
} from "@/server/scheduler/wakeups";
import { DORMANCY_IDLE_TTL_MS } from "@/server/task-state/dormancy-policy";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import * as preExecution from "@/server/task-state/effects/pre-execution";
import { and, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { must } from "../helpers/assert";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

// Every claim/complete uses the production helper on an independent backend.
describePostgres("durable runtime wakeups under PostgreSQL overlap", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let seq = 0;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "scheduler-wakeups", schema: { kind: "app" } });
    seed = await env.session("seed");
  }, 180_000);
  afterAll(async () => env.destroy());
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const fresh = async () => {
    seq += 1;
    const session = await seedSchedulerRuntime(seed.db, `wakeup-${String(seq)}`);
    await requestDispatch(seed.db, session.runtimeId, { now: NOW });
    return session;
  };
  const read = (id: string) =>
    env.readCommitted<{
      seq: string;
      due_at: Date | null;
      lease_token: string | null;
      attempts: number;
    }>(
      "SELECT seq::text, due_at, lease_token, attempts FROM scheduler_wakeups WHERE runtime_id = $1",
      [id],
    );

  it("dispatches freshly armed materialization while a serial service batch holds its effect lease, not the runtime row", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const session = await fresh();
    const closed = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "cancelled" });
    const [state] = await seed.db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, closed.taskId));
    const rows = await seed.db.transaction((tx) =>
      armLifecycleEffects(
        tx,
        {
          taskId: closed.taskId,
          originCycle: 1,
          lifecycleEventId: must(state, "closed state").lastLifecycleEventId,
        },
        preallocateEffectIntents(
          Array.from({ length: 30 }, (_, index) => ({
            kind: "worktree_cleanup" as const,
            target: String(200_000 + index),
            payload: {
              runtimeId: session.runtimeId,
              worktreePath: `/pg-cleanup/${String(index)}`,
              executionGeneration: 0,
              spawnIncarnationId: null,
            },
          })),
        ),
        NOW,
      ),
    );
    const normalSession = await env.session("materialize-pass"),
      serviceSession = await env.session("slow-service-pass"),
      producer = await env.session("materialize-producer");
    await normalSession.query("SET statement_timeout = '3s'");
    const [serviceWake] = await claimDueWakeups(serviceSession.db, {
      lane: "service",
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    const release = barrier(),
      entered = barrier();
    let started = 0,
      completed = 0,
      inFlight = 0,
      maxInFlight = 0;
    let blockedEffectId = "";
    vi.spyOn(EFFECT_HANDLERS, "worktree_cleanup").mockImplementation(async (effect) => {
      started += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (started === 5) {
          blockedEffectId = effect.id;
          entered.release();
          await release.wait;
        }
        completed += 1;
        return { outcome: "succeeded" };
      } finally {
        inFlight -= 1;
      }
    });
    const materialize = vi
      .spyOn(EFFECT_HANDLERS, "memory_conflict_materialize")
      .mockResolvedValue({ outcome: "succeeded" });
    const passing = runRuntimeServicePass(must(serviceWake, "service wake"), {
      db: serviceSession.db,
      now: () => NOW,
    });
    void Promise.allSettled([passing]);
    try {
      await Promise.race([entered.wait, passing]);
      expect(started).toBe(5);
      expect(completed).toBe(4);
      await assertSessionConnectionFree(serviceSession);
      const [blocked] = await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, blockedEffectId));
      expect(blocked?.state).toBe("leased");
      expect(blocked?.leaseToken).toBeTypeOf("string");
      const batch = await seed.db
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
      expect(
        (
          await seed.db
            .select()
            .from(schedulerServiceWakeups)
            .where(eq(schedulerServiceWakeups.runtimeId, session.runtimeId))
        )[0]?.leaseToken,
      ).toBe(serviceWake?.leaseToken);
      // NOWAIT proves a handler owns no runtime row lock or open admission transaction.
      await producer.db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT id FROM runtimes WHERE id=${session.runtimeId} FOR NO KEY UPDATE NOWAIT`,
        );
      });
      const live = await scaffoldTask(producer.db, {
        withWorker: false,
        coordinatorState: "unknown",
        withRuntime: { coordinatorRuntimeId: session.runtimeId },
      });
      const pendingInputId = ulid();
      await producer.db.insert(pendingAgentInputs).values({
        id: pendingInputId,
        taskId: live.taskId,
        targetAgentId: live.coordinator.id,
        kind: "review_notice",
        payload: "PG conflict",
        contentHash: pendingInputId,
      });
      await producer.db.transaction((tx) =>
        armMemoryConflictMaterialize(tx, {
          taskId: live.taskId,
          pendingInputId,
          recipientAgentId: live.coordinator.id,
          heads: [],
        }),
      );
      const [normalWake] = await claimDueWakeups(normalSession.db, {
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      await runRuntimePass(must(normalWake, "normal wake"), {
        db: normalSession.db,
        now: () => NOW,
      });
      await env.assertNotBlocked(normalSession);
      expect(materialize).toHaveBeenCalledTimes(1);
      const [normalEffect] = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, live.taskId),
            eq(taskEffects.effectKind, "memory_conflict_materialize"),
          ),
        );
      expect(normalEffect?.state).toBe("succeeded");
      expect(completed).toBe(4);
      expect(inFlight).toBe(1);
    } finally {
      release.release();
      await Promise.allSettled([passing]);
    }
    await passing;
    expect(completed).toBe(30);
    expect(maxInFlight).toBe(1);
    expect(
      (
        await seed.db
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

  it("accepts an old-shape upsert and cascades both lanes on runtime deletion", async () => {
    seq += 1;
    const session = await seedSchedulerRuntime(seed.db, `old-writer-${String(seq)}`);
    await requestDispatch(seed.db, session.runtimeId, { lane: "service", now: NOW });
    for (let index = 0; index < 2; index += 1) {
      await seed.query(
        `INSERT INTO scheduler_wakeups (runtime_id, seq, due_at, created_at, updated_at)
         VALUES ($1, 1, $2, $2, $2)
         ON CONFLICT (runtime_id) DO UPDATE SET
           seq = scheduler_wakeups.seq + excluded.seq,
           due_at = least(scheduler_wakeups.due_at, excluded.due_at),
           updated_at = excluded.updated_at`,
        [session.runtimeId, NOW],
      );
    }
    expect((await read(session.runtimeId))[0]?.seq).toBe("2");
    expect(
      await seed.db
        .select()
        .from(schedulerServiceWakeups)
        .where(eq(schedulerServiceWakeups.runtimeId, session.runtimeId)),
    ).toHaveLength(1);
    await seed.db.delete(runtimes).where(eq(runtimes.id, session.runtimeId));
    for (const lane of ["normal", "service"] as const) {
      const table = wakeupTable(lane);
      expect(
        await seed.db.select().from(table).where(eq(table.runtimeId, session.runtimeId)),
      ).toEqual([]);
    }
  });

  it.each([
    { lost: "normal" as const, mode: "replace" },
    { lost: "service" as const, mode: "replace" },
    { lost: "normal" as const, mode: "expire" },
    { lost: "service" as const, mode: "expire" },
  ])(
    "isolates concurrent lane leases when $lost loses its lease by $mode",
    async ({ lost, mode }) => {
      const session = await fresh();
      await requestDispatch(seed.db, session.runtimeId, { lane: "service", now: NOW });
      const normal = await env.session("independent-normal");
      const service = await env.session("independent-service");
      await service.query("SET statement_timeout = '3s'");
      const claims = await Promise.all(
        [normal, service].map(async (actor, index) => {
          const [claim] = await claimDueWakeups(actor.db, {
            lane: index === 0 ? "normal" : "service",
            localSessions: [session],
            limit: 1,
            now: NOW,
          });
          return must(claim, "lane lease");
        }),
      );
      expect(claims.map((claim) => claim.lane)).toEqual(["normal", "service"]);
      const entered = barrier(),
        release = barrier();
      const holding = normal.db.transaction(async (tx) => {
        await assertWakeupLease(tx, session.runtimeId, must(claims[0], "normal claim").leaseToken, {
          lane: "normal",
          now: NOW,
        });
        entered.release();
        await release.wait;
      });
      try {
        await Promise.race([entered.wait, holding]);
        await service.db.transaction((tx) =>
          assertWakeupLease(tx, session.runtimeId, must(claims[1], "service claim").leaseToken, {
            lane: "service",
            now: NOW,
          }),
        );
        await env.assertNotBlocked(service);
      } finally {
        release.release();
        await holding;
      }
      const table = wakeupTable(lost);
      await seed.db
        .update(table)
        .set(mode === "replace" ? { leaseToken: randomUUID() } : { leaseUntil: at(-1) })
        .where(eq(table.runtimeId, session.runtimeId));
      for (const claim of claims) {
        const ctx: RuntimeStageContext = {
          db: seed.db,
          runtimeId: session.runtimeId,
          lane: claim.lane,
          leaseToken: claim.leaseToken,
          authority: sessionAuthority(
            session.runtimeId,
            session.connectionId,
            session.activeConnectionSeq,
          ),
          now: NOW,
          passStartedAt: NOW,
          leaseNow: () => NOW,
        };
        const admitting = withSchedulerAdmission(seed.db, runtimeAdmissionHooks(ctx)).transaction(
          () => Promise.resolve(),
        );
        if (claim.lane === lost)
          await expect(admitting).rejects.toBeInstanceOf(WakeupLeaseLostError);
        else {
          await expect(admitting).resolves.toBeUndefined();
          expect(
            await renewWakeupLease(seed.db, session.runtimeId, claim.leaseToken, {
              lane: claim.lane,
              now: NOW,
            }),
          ).toBe(true);
        }
      }
    },
  );

  it("flushes reciprocal mixed-lane demand in runtime-id then normal/service lock order and rolls back", async () => {
    const sessions = [await fresh(), await fresh()].sort((a, b) =>
      a.runtimeId.localeCompare(b.runtimeId),
    );
    const low = must(sessions[0], "low"),
      high = must(sessions[1], "high");
    for (const session of sessions)
      await requestDispatch(seed.db, session.runtimeId, { lane: "service", now: NOW });
    const identities = sessions.flatMap(({ runtimeId }) =>
      (["normal", "service"] as const).map((lane) => ({ runtimeId, lane })),
    );
    const gate = await env.session("mixed-gate"),
      first = await env.session("mixed-first"),
      second = await env.session("mixed-second"),
      probe = await env.session("mixed-probe");
    const write = (actor: PostgresSession, reverse: boolean) =>
      actor.db.transaction(async (tx) => {
        for (const { runtimeId, lane } of reverse ? [...identities].reverse() : identities)
          await requestDispatch(tx, runtimeId, { lane, now: at(1) });
      });
    await gate.query("BEGIN");
    await gate.query("SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id=$1 FOR UPDATE", [
      high.runtimeId,
    ]);
    let a: Promise<void> | undefined, b: Promise<void> | undefined;
    try {
      a = write(first, true);
      void Promise.allSettled([a]);
      await env.waitUntilBlocked(first, { operation: a });
      for (const name of ["scheduler_wakeups", "scheduler_service_wakeups"]) {
        const code = await probe
          .query(`SELECT runtime_id FROM ${name} WHERE runtime_id=$1 FOR UPDATE NOWAIT`, [
            low.runtimeId,
          ])
          .then(
            () => null,
            (error: Error) => pgErrorInfo(error).code,
          );
        expect(code).toBe("55P03");
      }
      // The high runtime's service row follows its normal row.
      await probe.query(
        "SELECT runtime_id FROM scheduler_service_wakeups WHERE runtime_id=$1 FOR UPDATE NOWAIT",
        [high.runtimeId],
      );
      b = write(second, false);
      void Promise.allSettled([b]);
      expect(await env.waitUntilBlocked(second, { operation: b })).toContain(first.pid);
    } finally {
      await gate.query("ROLLBACK");
      await Promise.allSettled([a, b]);
    }
    await Promise.all([a, b]);
    const snapshots = await Promise.all(
      identities.map(async ({ runtimeId, lane }) => {
        const table = wakeupTable(lane);
        return seed.db.select().from(table).where(eq(table.runtimeId, runtimeId));
      }),
    );
    expect(snapshots.map((rows) => rows[0]?.seq)).toEqual([3, 3, 3, 3]);
    const rollback = new Error("rollback mixed flush");
    await expect(
      first.db.transaction(async (tx) => {
        for (const { runtimeId, lane } of [...identities].reverse())
          await requestDispatch(tx, runtimeId, { lane, now: at(2) });
        await flushDispatch(tx);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    for (const [index, { runtimeId, lane }] of identities.entries()) {
      const table = wakeupTable(lane);
      expect(await seed.db.select().from(table).where(eq(table.runtimeId, runtimeId))).toEqual(
        snapshots[index],
      );
    }
  });

  it.each([
    { admitted: "service" as const, demand: "service" as const, rearmed: true },
    { admitted: "normal" as const, demand: "service" as const, rearmed: false },
    { admitted: "service" as const, demand: "normal" as const, rearmed: false },
  ])(
    "self-rearms $admitted only for own-lane demand ($demand)",
    async ({ admitted, demand, rearmed }) => {
      const session = await fresh();
      await requestDispatch(seed.db, session.runtimeId, { lane: "service", now: NOW });
      const [claim] = await claimDueWakeups(seed.db, {
        lane: admitted,
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      const ctx: RuntimeStageContext = {
        db: seed.db,
        runtimeId: session.runtimeId,
        lane: admitted,
        leaseToken: must(claim, "claim").leaseToken,
        authority: sessionAuthority(
          session.runtimeId,
          session.connectionId,
          session.activeConnectionSeq,
        ),
        now: NOW,
        passStartedAt: NOW,
        leaseNow: () => NOW,
      };
      await withSchedulerAdmission(seed.db, runtimeAdmissionHooks(ctx)).transaction((tx) =>
        requestDispatch(tx, session.runtimeId, { lane: demand, now: NOW }),
      );
      expect(ctx.selfRearmed === true).toBe(rearmed);
      for (const lane of ["normal", "service"] as const) {
        const table = wakeupTable(lane);
        const [row] = await seed.db
          .select()
          .from(table)
          .where(eq(table.runtimeId, session.runtimeId));
        expect(row?.seq).toBe(lane === demand ? 2 : 1);
      }
    },
  );

  it("skips a held wakeup and claims a free wakeup without waiting", async () => {
    const held = await fresh();
    const free = await fresh();
    const holder = await env.session("held-wakeup");
    const worker = await env.session("skip-worker");
    await holder.query("BEGIN");
    await holder.query(
      "SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id = $1 FOR UPDATE",
      [held.runtimeId],
    );
    await worker.query("SET statement_timeout = '3s'");
    try {
      const rows = await claimDueWakeups(worker.db, {
        localSessions: [held, free],
        limit: 2,
        now: NOW,
      });
      expect(rows.map((row) => row.runtimeId)).toEqual([free.runtimeId]);
      await env.assertNotBlocked(worker);
      expect((await read(held.runtimeId))[0]?.lease_token).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
    }
    const rows = await claimDueWakeups(worker.db, {
      localSessions: [held, free],
      limit: 2,
      now: NOW,
    });
    expect(rows.map((row) => row.runtimeId)).toEqual([held.runtimeId]);
  });

  it("returns one lease to simultaneous workers for the same runtime", async () => {
    const session = await fresh();
    const first = await env.session("claim-first");
    const second = await env.session("claim-second");
    const batches = await Promise.all(
      [first, second].map((worker) =>
        claimDueWakeups(worker.db, { localSessions: [session], limit: 1, now: NOW }),
      ),
    );
    expect(batches.map((batch) => batch.length).sort()).toEqual([0, 1]);
    const winner = batches.flat()[0];
    expect(winner?.runtimeId).toBe(session.runtimeId);
    expect((await read(session.runtimeId))[0]?.lease_token).toBe(winner?.leaseToken);
    await env.assertNotBlocked(first);
    await env.assertNotBlocked(second);
  });

  it("releases a committed late service wakeup without running its pass", async () => {
    const session = await seedSchedulerRuntime(seed.db, "late-service-wakeup");
    await requestDispatch(seed.db, session.runtimeId, { lane: "service", now: NOW });
    const connection = await env.session("late-wakeup worker");
    const replacement = await env.session("late-wakeup replacement");
    const committed = barrier();
    const mayReturn = barrier();
    const original = wakeupModule.claimDueWakeups;
    const claim = vi
      .spyOn(wakeupModule, "claimDueWakeups")
      .mockImplementation(async (db, options) => {
        const wakeups = await original(db, options);
        if (options.lane === "service" && db === connection.db) {
          committed.release();
          await mayReturn.wait;
        }
        return wakeups;
      });
    const readService = async () =>
      must(
        (
          await env.readCommitted<{
            due_at: Date | null;
            lease_token: string | null;
            lease_until: Date | null;
            attempts: number;
            retry_not_before: Date | null;
          }>(
            `SELECT due_at, lease_token, lease_until, attempts, retry_not_before
           FROM scheduler_service_wakeups WHERE runtime_id = $1`,
            [session.runtimeId],
          )
        )[0],
        "service wakeup",
      );
    const runPass = vi
      .fn<NonNullable<SchedulerWorkerOptions["runPass"]>>()
      .mockResolvedValue({ nextDueAt: null });
    const onError = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const worker = startSchedulerWorker(connection.db, {
      now: () => NOW,
      pollMs: 120_000,
      localSessions: () => [session],
      runPass,
      onError,
    });
    try {
      await committed.wait;
      const leased = await readService();
      expect(leased).toMatchObject({ due_at: null, attempts: 0 });
      expect(leased.lease_token).toBeTypeOf("string");
      await vi.advanceTimersByTimeAsync(SCHEDULER_POLL_WATCHDOG_MS);
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "TickWatchdogExpiredError" }),
        "poll",
      );
      await worker.stop();
      mayReturn.release();
      await vi.waitFor(
        async () => {
          expect(await readService()).toEqual({
            due_at: NOW,
            lease_token: null,
            lease_until: null,
            attempts: 0,
            retry_not_before: null,
          });
        },
        { timeout: 5000 },
      );
      expect(runPass).not.toHaveBeenCalled();
      expect(await read(session.runtimeId)).toEqual([]);
      const [reclaimed] = await claimDueWakeups(replacement.db, {
        lane: "service",
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      expect(reclaimed).toMatchObject({ lane: "service", runtimeId: session.runtimeId });
      expect(reclaimed?.leaseToken).not.toBe(leased.lease_token);
    } finally {
      mayReturn.release();
      await worker.stop();
      claim.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reclaims a crashed NULL-due lease and refuses the old token", async () => {
    const session = await fresh();
    const old = await env.session("crashed-worker");
    const replacement = await env.session("replacement-worker");
    const [claimed] = await claimDueWakeups(old.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing initial lease");
    expect((await read(session.runtimeId))[0]?.due_at).toBeNull();
    await seed.db
      .update(runtimes)
      .set({ connectionLeaseAt: at(60_001) })
      .where(eq(runtimes.id, session.runtimeId));
    expect(
      await claimDueWakeups(replacement.db, {
        localSessions: [session],
        limit: 1,
        now: at(60_001),
      }),
    ).toEqual([]);
    const [retry] = await env.readCommitted<{ retry_not_before: Date }>(
      "SELECT retry_not_before FROM scheduler_wakeups WHERE runtime_id = $1",
      [session.runtimeId],
    );
    expect(retry?.retry_not_before).toEqual(at(61_001));
    expect(
      await claimDueWakeups(replacement.db, {
        localSessions: [session],
        limit: 1,
        now: at(61_000),
      }),
    ).toEqual([]);
    const [reclaimed] = await claimDueWakeups(replacement.db, {
      localSessions: [session],
      limit: 1,
      now: at(61_001),
    });
    if (!reclaimed) throw new Error("missing reclaimed lease");
    expect(reclaimed.leaseToken).not.toBe(claimed.leaseToken);
    const before = await read(session.runtimeId);
    expect(
      await completeWakeup(old.db, session.runtimeId, claimed.leaseToken, {
        nextDueAt: null,
        failed: false,
        now: at(61_001),
      }),
    ).toBe(false);
    expect(
      await renewWakeupLease(old.db, session.runtimeId, claimed.leaseToken, { now: at(61_001) }),
    ).toBe(false);
    await expect(
      old.db.transaction((tx) =>
        assertWakeupLease(tx, session.runtimeId, claimed.leaseToken, { now: at(61_001) }),
      ),
    ).rejects.toBeInstanceOf(WakeupLeaseLostError);
    expect(await read(session.runtimeId)).toEqual(before);
  });

  it("lets a replacement connection claim an unexpired lease without TTL advancement", async () => {
    const session = await fresh();
    const first = await env.session("old-session-worker");
    const second = await env.session("new-session-worker");
    const [claimed] = await claimDueWakeups(first.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing initial lease");
    const next = { ...session, connectionId: "replacement-connection", activeConnectionSeq: 2 };
    await seed.db
      .update(runtimes)
      .set({ activeConnectionId: next.connectionId, activeConnectionSeq: 2 })
      .where(eq(runtimes.id, session.runtimeId));
    const [replacement] = await claimDueWakeups(second.db, {
      localSessions: [next],
      limit: 1,
      now: NOW,
    });
    if (!replacement) throw new Error("missing replacement lease");
    expect(replacement.leaseToken).not.toBe(claimed.leaseToken);
    expect(replacement.claimedConnectionId).toBe(next.connectionId);
    const before = await read(session.runtimeId);
    expect(
      await renewWakeupLease(first.db, session.runtimeId, claimed.leaseToken, { now: NOW }),
    ).toBe(false);
    expect(
      await completeWakeup(first.db, session.runtimeId, claimed.leaseToken, {
        nextDueAt: null,
        failed: false,
        now: NOW,
      }),
    ).toBe(false);
    expect(await read(session.runtimeId)).toEqual(before);
  });

  it.each(["producer-first", "completion-first"] as const)(
    "gates producer demand behind a self re-arm completion whichever commits %s, and refuses a second replica until the gate",
    async (order) => {
      const session = await fresh();
      const [claimed] = await claimDueWakeups(seed.db, {
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      if (!claimed) throw new Error("missing initial lease");
      const holder = await env.session(`rearm-holder-${order}`);
      const producer = await env.session(`rearm-producer-${order}`);
      const completer = await env.session(`rearm-completer-${order}`);
      await holder.query("BEGIN");
      await holder.query(
        "SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id = $1 FOR UPDATE",
        [session.runtimeId],
      );
      const write = () =>
        requestDispatch(producer.db, session.runtimeId, { now: at(1) }).then(() => true);
      const complete = () =>
        completeWakeup(completer.db, session.runtimeId, claimed.leaseToken, {
          nextDueAt: null,
          failed: false,
          selfRearm: true,
          now: at(2),
        });
      let first: Promise<boolean> | undefined;
      let second: Promise<boolean> | undefined;
      try {
        first = order === "producer-first" ? write() : complete();
        expect(
          await env.waitUntilBlocked(order === "producer-first" ? producer : completer),
        ).toContain(holder.pid);
        second = order === "producer-first" ? complete() : write();
        await env.waitUntilBlocked(order === "producer-first" ? completer : producer);
        expect(await settleState(first)).toBe("pending");
        expect(await settleState(second)).toBe("pending");
      } finally {
        await holder.query("COMMIT");
        await Promise.allSettled([first, second].filter((pending) => pending !== undefined));
      }
      expect(await Promise.all([first, second])).toEqual([true, true]);
      const gate = at(1002);
      expect(
        await env.readCommitted<{
          seq: string;
          due_at: Date | null;
          retry_not_before: Date | null;
          attempts: number;
          lease_token: string | null;
        }>(
          "SELECT seq::text, due_at, retry_not_before, attempts, lease_token FROM scheduler_wakeups WHERE runtime_id = $1",
          [session.runtimeId],
        ),
      ).toEqual([
        { seq: "2", due_at: gate, retry_not_before: gate, attempts: 1, lease_token: null },
      ]);
      const replicaA = await env.session(`rearm-replica-a-${order}`);
      const replicaB = await env.session(`rearm-replica-b-${order}`);
      expect(
        await claimDueWakeups(replicaB.db, { localSessions: [session], limit: 1, now: at(1001) }),
      ).toEqual([]);
      const batches = await Promise.all(
        [replicaA, replicaB].map((replica) =>
          claimDueWakeups(replica.db, { localSessions: [session], limit: 1, now: gate }),
        ),
      );
      expect(batches.map((batch) => batch.length).sort()).toEqual([0, 1]);
      await env.assertNotBlocked(replicaA);
      await env.assertNotBlocked(replicaB);
    },
  );

  it.each(["producer-first", "completion-first"] as const)(
    "keeps demand when the row lock orders commits %s",
    async (order) => {
      const session = await fresh();
      const [claimed] = await claimDueWakeups(seed.db, {
        localSessions: [session],
        limit: 1,
        now: NOW,
      });
      if (!claimed) throw new Error("missing initial lease");
      const holder = await env.session(`order-holder-${order}`);
      const producer = await env.session(`producer-${order}`);
      const completer = await env.session(`completer-${order}`);
      await holder.query("BEGIN");
      await holder.query(
        "SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id = $1 FOR UPDATE",
        [session.runtimeId],
      );
      const write = () =>
        requestDispatch(producer.db, session.runtimeId, { now: at(1) }).then(() => true);
      const complete = () =>
        completeWakeup(completer.db, session.runtimeId, claimed.leaseToken, {
          nextDueAt: null,
          failed: false,
          now: at(2),
        });
      let first: Promise<boolean> | undefined;
      let second: Promise<boolean> | undefined;
      try {
        first = order === "producer-first" ? write() : complete();
        expect(
          await env.waitUntilBlocked(order === "producer-first" ? producer : completer),
        ).toContain(holder.pid);
        second = order === "producer-first" ? complete() : write();
        await env.waitUntilBlocked(order === "producer-first" ? completer : producer);
        expect(await settleState(first)).toBe("pending");
        expect(await settleState(second)).toBe("pending");
      } finally {
        await holder.query("COMMIT");
        await Promise.allSettled([first, second].filter((pending) => pending !== undefined));
      }
      await Promise.all([first, second]);
      expect((await read(session.runtimeId))[0]).toMatchObject({
        due_at: at(1),
        lease_token: null,
        seq: order === "producer-first" ? "2" : "1",
      });
      const [again] = await claimDueWakeups(seed.db, {
        localSessions: [session],
        limit: 1,
        now: at(2),
      });
      expect(again?.runtimeId).toBe(session.runtimeId);
    },
  );

  it("orders multi-runtime producers by runtime id even when callers supply reciprocal orders", async () => {
    const a = await fresh();
    const b = await fresh();
    const ordered = [a.runtimeId, b.runtimeId].sort();
    const low = ordered[0];
    const high = ordered[1];
    if (!low || !high) throw new Error("missing ordered runtime ids");
    const gate = await env.session("multi-producer-gate");
    const first = await env.session("multi-producer-first");
    const second = await env.session("multi-producer-second");
    const probe = await env.session("multi-producer-low-probe");
    await gate.query("BEGIN");
    await gate.query("SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id = $1 FOR UPDATE", [
      high,
    ]);
    let writeA: Promise<void> | undefined;
    let writeB: Promise<void> | undefined;
    try {
      writeA = first.db.transaction((tx) => requestDispatch(tx, [high, low], { now: at(1) }));
      expect(await env.waitUntilBlocked(first)).toContain(gate.pid);
      const probeCode = await probe
        .query("SELECT runtime_id FROM scheduler_wakeups WHERE runtime_id = $1 FOR UPDATE NOWAIT", [
          low,
        ])
        .then(
          () => null,
          (error: Error) => pgErrorInfo(error).code,
        );
      expect(probeCode).toBe("55P03");
      writeB = second.db.transaction((tx) => requestDispatch(tx, [low, high], { now: at(1) }));
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    } finally {
      await gate.query("ROLLBACK");
      await Promise.allSettled([writeA, writeB]);
    }
    await Promise.all([writeA, writeB]);
    expect((await read(low))[0]?.seq).toBe("3");
    expect((await read(high))[0]?.seq).toBe("3");
  });

  it("holds runtime authority before lease admission so takeover waits for the admitted stage", async () => {
    const session = await fresh();
    const [claimed] = await claimDueWakeups(seed.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing initial lease");
    const stage = await env.session("admission-stage");
    const takeover = await env.session("admission-takeover");
    const locked = barrier();
    const finish = barrier();
    const authority = sessionAuthority(
      session.runtimeId,
      session.connectionId,
      session.activeConnectionSeq,
    );
    const admitting = stage.db.transaction(async (tx) => {
      await authority.assertHeld(tx);
      await assertWakeupLease(tx, session.runtimeId, claimed.leaseToken, { now: NOW });
      locked.release();
      await finish.wait;
      await tx
        .update(schedulerWakeups)
        .set({ updatedAt: at(1) })
        .where(eq(schedulerWakeups.runtimeId, session.runtimeId));
    });
    let replacing: Promise<void> | undefined;
    try {
      await Promise.race([locked.wait, admitting]);
      replacing = takeover.db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [session.runtimeId], "update");
        await tx
          .update(runtimes)
          .set({ activeConnectionId: "new", activeConnectionSeq: 2 })
          .where(eq(runtimes.id, session.runtimeId));
      });
      expect(await env.waitUntilBlocked(takeover)).toContain(stage.pid);
      expect(await settleState(replacing)).toBe("pending");
    } finally {
      finish.release();
      await Promise.allSettled([admitting, replacing].filter((pending) => pending !== undefined));
    }
    await Promise.all([admitting, replacing]);
    expect(
      await renewWakeupLease(seed.db, session.runtimeId, claimed.leaseToken, { now: at(1) }),
    ).toBe(false);
    await expect(
      authority.runFenced(stage.db, (tx) =>
        assertWakeupLease(tx, session.runtimeId, claimed.leaseToken, { now: at(1) }),
      ),
    ).resolves.toBeUndefined();
  });

  it("refuses stage admission after takeover commits beyond the stage's initial session read", async () => {
    const session = await fresh();
    const [claimed] = await claimDueWakeups(seed.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing wakeup lease");
    const stage = await env.session("stale-stage");
    const takeover = await env.session("stale-stage-takeover");
    const selected = barrier(),
      continueStage = barrier();
    let wrote = false;
    const passing = runRuntimePass(claimed, {
      db: stage.db,
      now: () => NOW,
      stages: [
        async (ctx) => {
          selected.release();
          await continueStage.wait;
          await withSchedulerAdmission(ctx.db, runtimeAdmissionHooks(ctx)).transaction(
            async (tx) => {
              await tx
                .update(runtimes)
                .set({ name: "obsolete stage write" })
                .where(eq(runtimes.id, ctx.runtimeId));
              wrote = true;
            },
          );
          return { more: false, nextDueAt: null };
        },
      ],
    });
    const rejection = expect(passing).rejects.toBeInstanceOf(SessionSupersededError);
    try {
      await Promise.race([selected.wait, passing]);
      await takeover.db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [session.runtimeId], "update");
        await tx
          .update(runtimes)
          .set({ activeConnectionId: "replacement", activeConnectionSeq: 2 })
          .where(eq(runtimes.id, session.runtimeId));
      });
    } finally {
      continueStage.release();
      await Promise.allSettled([passing]);
    }
    await rejection;
    expect(wrote).toBe(false);
    expect(
      (
        await env.readCommitted<{ name: string }>("SELECT name FROM runtimes WHERE id=$1", [
          session.runtimeId,
        ])
      )[0]?.name,
    ).toBe(session.runtimeId);
  });

  it("allows an owner-lock producer to commit its wakeup while an admitted stage waits on that owner", async () => {
    const session = await fresh();
    const fixture = await scaffoldTask(seed.db, { withWorker: false });
    const [claimed] = await claimDueWakeups(seed.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing wakeup lease");
    const stage = await env.session("owner-wait-stage");
    const producer = await env.session("owner-wait-producer");
    await producer.query("BEGIN");
    await producer.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [fixture.taskId]);
    const passing = runRuntimePass(claimed, {
      db: stage.db,
      now: () => NOW,
      stages: [
        async (ctx) => {
          await withSchedulerAdmission(ctx.db, runtimeAdmissionHooks(ctx)).transaction(
            async (tx) => {
              await tx
                .update(tasks)
                .set({ title: "stage admitted" })
                .where(eq(tasks.id, fixture.taskId));
            },
          );
          return { more: false, nextDueAt: null };
        },
      ],
    });
    let requested: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(stage)).toContain(producer.pid);
      requested = requestDispatch(producer.db, session.runtimeId, { now: NOW });
      await requested;
      await env.assertNotBlocked(producer);
    } finally {
      await producer.query("COMMIT");
      await Promise.allSettled([passing, requested]);
    }
    expect(await passing).toEqual({ more: false, nextDueAt: null, selfRearm: false });
    expect((await read(session.runtimeId))[0]).toMatchObject({ seq: "2", due_at: NOW });
    expect(
      (
        await env.readCommitted<{ title: string }>("SELECT title FROM tasks WHERE id=$1", [
          fixture.taskId,
        ])
      )[0]?.title,
    ).toBe("stage admitted");
  });

  /* ── pass-level fence: one entry fence, in-transaction admission after it ── */

  /** Another worker took the lease after this pass's entry fence; it has since expired. */
  const loseLease = (runtimeId: string) =>
    seed.db
      .update(schedulerWakeups)
      .set({ leaseToken: randomUUID(), leaseUntil: at(-1_000) })
      .where(eq(schedulerWakeups.runtimeId, runtimeId));
  const quietMaintenance = (runtimeId: string) =>
    seed.db
      .update(runtimes)
      .set({ worktreeSweepDueAt: at(3_600_000), usageProbeDueAt: null })
      .where(eq(runtimes.id, runtimeId));
  const stageContext = (
    db: PostgresSession["db"],
    session: Awaited<ReturnType<typeof fresh>>,
    leaseToken: string,
  ): RuntimeStageContext => ({
    db,
    runtimeId: session.runtimeId,
    leaseToken,
    authority: sessionAuthority(
      session.runtimeId,
      session.connectionId,
      session.activeConnectionSeq,
    ),
    passStartedAt: NOW,
    now: NOW,
    leaseNow: () => NOW,
  });

  it("a lease lost after the entry fence leases no effect and parks, stops or refuses nothing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", "");
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const session = await fresh();
    await quietMaintenance(session.runtimeId);
    const fixture = await scaffoldTask(seed.db, {
      withRuntime: { coordinatorRuntimeId: session.runtimeId, workerRuntimeId: session.runtimeId },
    });
    const worker = fixture.worker;
    if (!worker) throw new Error("missing worker");
    const incarnation = randomUUID();
    await seed.db
      .update(agents)
      .set({
        state: "idle",
        pid: 4242,
        turnIncarnationId: incarnation,
        runtimeObservedState: "idle",
        runtimeObservedSpawnIncarnationId: incarnation,
        runtimeIdleSince: at(-2 * IDLE_AGENT_PROCESS_TTL_MS),
      })
      .where(eq(agents.id, worker.id));
    await seed.db.update(agents).set({ pid: 4241 }).where(eq(agents.id, fixture.coordinator.id));
    const effectId = ulid();
    await seed.db.insert(taskEffects).values({
      id: effectId,
      taskId: fixture.taskId,
      originCycle: 1,
      originKey: "lease-loss:wake",
      effectKind: "runtime_wake",
      target: String(fixture.coordinator.id),
      runtimeId: session.runtimeId,
      agentId: String(fixture.coordinator.id),
      executionGeneration: 7,
      spawnIncarnationId: randomUUID(),
      availableAt: at(-1_000),
      payload: { reason: "lease-loss" },
    });
    await seed.db
      .update(tasks)
      .set({ dormancyBlockedReason: null, updatedAt: at(-2 * DORMANCY_IDLE_TTL_MS) })
      .where(eq(tasks.id, fixture.taskId));
    const [before] = await seed.db.select().from(agents).where(eq(agents.id, worker.id));
    const [claimed] = await claimDueWakeups(seed.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing wakeup lease");
    const stage = await env.session("lease-loss-stage-1");
    await expect(
      runRuntimePass(claimed, {
        db: stage.db,
        now: () => NOW,
        beforeStage: async (index) => {
          if (index === 1) await loseLease(session.runtimeId);
        },
      }),
    ).rejects.toBeInstanceOf(WakeupLeaseLostError);
    const [effect] = await seed.db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
    expect(effect).toMatchObject({ state: "pending", leaseToken: null });
    expect(
      await seed.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.agentId, String(worker.id)),
          ),
        ),
    ).toEqual([]);
    const [after] = await seed.db.select().from(agents).where(eq(agents.id, worker.id));
    expect(after).toMatchObject({
      state: "idle",
      intentionalStopAt: null,
      lastLifecycleEventId: before?.lastLifecycleEventId,
    });
    const [task] = await seed.db
      .select({ reason: tasks.dormancyBlockedReason })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    expect(task?.reason).toBeNull();
  });

  it("an admitted effect claim whose wakeup lease is replaced after discovery commits no effect lease", async () => {
    const session = await fresh();
    await quietMaintenance(session.runtimeId);
    const fixture = await scaffoldTask(seed.db, {
      withRuntime: { coordinatorRuntimeId: session.runtimeId, workerRuntimeId: session.runtimeId },
    });
    const effectId = ulid();
    await seed.db.insert(taskEffects).values({
      id: effectId,
      taskId: fixture.taskId,
      originCycle: 1,
      originKey: "lease-replaced:wake",
      effectKind: "runtime_wake",
      target: String(fixture.coordinator.id),
      runtimeId: session.runtimeId,
      agentId: String(fixture.coordinator.id),
      executionGeneration: 7,
      spawnIncarnationId: randomUUID(),
      availableAt: at(-1_000),
      payload: { reason: "lease-replaced" },
    });
    const [claimed] = await claimDueWakeups(seed.db, {
      localSessions: [session],
      limit: 1,
      now: NOW,
    });
    if (!claimed) throw new Error("missing wakeup lease");
    const claimer = await env.session("lease-replaced-claimer");
    const writer = await env.session("lease-replaced-writer");
    const ctx = stageContext(claimer.db, session, claimed.leaseToken);
    // The writer holds the runtime row, so the claim discovers its candidate and
    // then waits in its admission prelock while the lease changes hands.
    await writer.query("BEGIN");
    await writer.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE", [
      session.runtimeId,
    ]);
    const sweeping = runEffectSweep(claimer.db, {
      effectIds: [effectId],
      limit: 1,
      lane: "runtime",
      runtimeId: session.runtimeId,
      localSessions: [session],
      now: NOW,
      claimAdmission: runtimeAdmissionHooks(ctx),
    });
    try {
      expect(await env.waitUntilBlocked(claimer)).toContain(writer.pid);
      await loseLease(session.runtimeId);
    } finally {
      await writer.query("COMMIT");
      await Promise.allSettled([sweeping]);
    }
    await expect(sweeping).rejects.toBeInstanceOf(WakeupLeaseLostError);
    const [effect] = await seed.db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
    expect(effect).toMatchObject({
      state: "pending",
      leaseToken: null,
      attemptState: null,
      dispatchedAt: null,
    });
  });

  it("leases each runtime effect from a fresh database instant under the database clock", async () => {
    vi.stubEnv("WORKTREE_SWEEP_DISABLED", "true");
    const [{ now: dbNow }] = (await env.readCommitted<{ now: Date }>("SELECT now() AS now")) as [
      { now: Date },
    ];
    seq += 1;
    const session = await seedSchedulerRuntime(seed.db, `effect-clock-${String(seq)}`, dbNow);
    await seed.db
      .update(runtimes)
      .set({ worktreeSweepDueAt: new Date(dbNow.getTime() + 3_600_000), usageProbeDueAt: null })
      .where(eq(runtimes.id, session.runtimeId));
    const fixture = await scaffoldTask(seed.db, { withWorker: false });
    await seed.db.insert(taskEffects).values(
      [0, 1].map((index) => ({
        id: ulid(),
        taskId: fixture.taskId,
        originCycle: 1,
        originKey: `effect-clock:${String(index)}`,
        effectKind: "runtime_wake" as const,
        target: String(fixture.coordinator.id),
        runtimeId: session.runtimeId,
        agentId: String(fixture.coordinator.id),
        executionGeneration: index + 1,
        spawnIncarnationId: randomUUID(),
        availableAt: new Date(dbNow.getTime() - 1_000),
        payload: { reason: "clock-test" },
      })),
    );
    await requestDispatch(seed.db, session.runtimeId);
    const [claimed] = await claimDueWakeups(seed.db, { localSessions: [session], limit: 1 });
    if (!claimed) throw new Error("missing wakeup lease");
    const delayMs = 400;
    const leases: { leaseExpiresAt: Date; dbNow: Date }[] = [];
    const recheck = preExecution.recheckEffectExecution;
    vi.spyOn(preExecution, "recheckEffectExecution").mockImplementation(
      async (db, claimedEffect) => {
        const [row] = await env.readCommitted<{ now: Date }>("SELECT now() AS now");
        leases.push({
          leaseExpiresAt: must(claimedEffect.leaseExpiresAt, "lease"),
          dbNow: must(row, "now").now,
        });
        // The first handler is slow; the second effect is leased only after it.
        if (leases.length === 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return recheck(db, claimedEffect);
      },
    );
    const stop = new Error("maintenance measured");
    const stage = await env.session("effect-clock");
    await expect(
      runRuntimePass(claimed, {
        db: stage.db,
        beforeStage: (index) => (index === 2 ? Promise.reject(stop) : Promise.resolve()),
      }),
    ).rejects.toBe(stop);
    expect(leases).toHaveLength(2);
    const [firstLease, secondLease] = leases as [(typeof leases)[0], (typeof leases)[0]];
    expect(secondLease.leaseExpiresAt.getTime()).toBeGreaterThanOrEqual(
      firstLease.leaseExpiresAt.getTime() + delayMs,
    );
    expect(secondLease.leaseExpiresAt.getTime()).toBeGreaterThan(secondLease.dbNow.getTime());
  });
});
