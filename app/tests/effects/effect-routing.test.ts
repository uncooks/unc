import * as dueWorkPoke from "@/server/scheduler/due-work-poke";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { armAgentSpawnRepairInTransaction, recoverAgentSpawn } from "@/server/engine/spawn-repair";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  agents,
  gitPushRequests,
  runtimes,
  schedulerWakeups,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { claimEffects, leaseEffects } from "@/server/task-state/effects/claim";
import { effectRoutingSql } from "@/server/task-state/effects/lanes";
import {
  derivedWireCommandIdSql,
  loadCurrentPushId,
} from "@/server/task-state/effects/current-push";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { newWireCommandId } from "@/server/runtime/command-id";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { recoverExpiredEffectLeases } from "@/server/task-state/effects/recovery";
import { dispatchArmedRuntimeSpawn } from "@/server/task-state/effects/runtime-spawn";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import { pinTaskRuntime, resolveTaskRuntimeCandidates } from "@/server/engine/runtime-pinning";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { completeEffect } from "@/server/task-state/effects/lease";
import { must } from "../helpers/assert";
import { describeErrorForLog } from "@/server/logging/console-errors";

vi.mock("@/server/scheduler/due-work-poke", { spy: true });

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const now = new Date("2030-01-02T03:04:05Z");
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

async function fixture() {
  const task = await scaffoldTask(db, {
    withWorker: true,
    workerState: "unknown",
    taskStatus: "running",
  });
  const { runtimeId: a } = await createTestRuntime(db, {
    accountId: task.accountId,
  });
  const { runtimeId: b } = await createTestRuntime(db, {
    accountId: task.accountId,
  });
  for (const runtimeId of [a, b]) {
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: `session-${runtimeId}`,
        activeConnectionSeq: 1,
        connectionLeaseAt: now,
        capabilities: ["test-capability"],
      })
      .where(eq(runtimes.id, runtimeId));
  }
  return { ...task, a, b };
}

async function route(id: string) {
  const [row] = await db
    .select({ runtimeId: effectRoutingSql() })
    .from(taskEffects)
    .where(eq(taskEffects.id, id));
  return row?.runtimeId;
}

async function insertEffect(
  taskId: string,
  values: Omit<typeof taskEffects.$inferInsert, "id" | "taskId" | "originCycle">,
) {
  const id = ulid();
  const runtimeFence = ["runtime_spawn", "runtime_stop", "runtime_wake", "runtime_input"].includes(
    values.effectKind,
  )
    ? { agentId: values.target, executionGeneration: 0, spawnIncarnationId: randomUUID() }
    : {};
  await db.insert(taskEffects).values({
    id,
    taskId,
    originCycle: 1,
    availableAt: now,
    ...runtimeFence,
    ...(values.effectKind === "result_publish"
      ? { resultPublishStage: "intent" as const, resultPublishCallAttempts: 0 }
      : {}),
    ...values,
  });
  return id;
}

describe("current-fact effect affinity", () => {
  it("wakes the socket-free job after committing effect insertion or rearm, not on rollback", async () => {
    const { taskId } = await scaffoldTask(db, { taskStatus: "running" });
    const resume = vi.fn();
    const unregister = dueWorkPoke.registerDueWorkPoll(
      "socket-free-effects",
      () => Promise.resolve(),
      resume,
    );
    try {
      vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
      const effectId = await db.transaction(async (tx) => {
        const [row] = await armOriginKeyEffects(
          tx,
          {
            taskId,
            originKey: stableTaskEffectOriginKey("queue_membership", randomUUID()),
            originCycle: 1,
          },
          preallocateEffectIntents([
            { kind: "queue_hint", target: "test-queue", payload: { queueId: "test-queue" } },
          ]),
        );
        expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["socket-free-effects"]);
        expect(resume).not.toHaveBeenCalled();
        return must(row, "armed socket-free effect").id;
      });
      expect(resume).toHaveBeenCalledOnce();
      resume.mockClear();
      vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
      await expect(
        db.transaction(async (tx) => {
          await rearmEffect(tx, effectId);
          expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["socket-free-effects"]);
          expect(resume).not.toHaveBeenCalled();
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(resume).not.toHaveBeenCalled();
      await rearmEffect(db, effectId);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      unregister();
    }
  });

  it("retires durable repeat effects at cutover without blocking generic DB or runtime claims", async () => {
    const f = await fixture();
    const legacy = [];
    for (const state of ["pending", "leased", "ambiguous", "succeeded", "dead"] as const) {
      const id = await insertEffect(f.taskId, {
        effectKind: "queue_hint",
        target: `obsolete-${state}`,
        state,
        leaseToken: state === "leased" ? "obsolete-token" : null,
        leaseExpiresAt: state === "leased" ? new Date(now.getTime() + 60_000) : null,
        lastError: "retained-history",
      });
      await db.execute(
        sql`UPDATE task_effects SET effect_kind = 'periodic_clone' WHERE id = ${id}`,
      );
      legacy.push({ id, state });
    }
    const retry = await insertEffect(f.taskId, {
      effectKind: "queue_hint",
      target: "obsolete-retry",
      availableAt: new Date(now.getTime() + 60_000),
      retryAttempts: 1,
      retryFirstFailedAt: now,
      retryNotBefore: new Date(now.getTime() + 60_000),
    });
    await db.execute(
      sql`UPDATE task_effects SET effect_kind = 'periodic_clone' WHERE id = ${retry}`,
    );
    const free = await insertEffect(f.taskId, { effectKind: "queue_hint", target: "ordinary" });
    const runtime = await insertEffect(f.taskId, {
      effectKind: "runtime_stop",
      target: String(f.coordinator.id),
      runtimeId: f.a,
    });
    const beforeTasks = await db.select({ id: tasks.id }).from(tasks);
    const migration = await readFile(
      "drizzle/migrations/20261027170008_goal_data_repairs/migration.sql",
      "utf8",
    );
    await pglite.exec(migration);
    const after = await db.select().from(taskEffects);
    for (const original of legacy) {
      expect(after.find((row) => row.id === original.id)).toMatchObject({
        state: original.state === "succeeded" ? "succeeded" : "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: ["succeeded", "dead"].includes(original.state)
          ? "retained-history"
          : "periodic_clone_retired",
      });
    }
    expect(after.find((row) => row.id === retry)).toMatchObject({
      state: "dead",
      lastError: "periodic_clone_retired",
    });
    await pglite.exec(migration);
    expect(await db.select().from(taskEffects)).toEqual(after);
    const leased = legacy.find((row) => row.state === "leased");
    if (!leased) throw new Error("Missing obsolete lease fixture");
    expect(await completeEffect(db, { id: leased.id, leaseToken: "obsolete-token" })).toMatchObject(
      { outcome: "lost_lease" },
    );
    expect((await claimEffects(db, { lane: "db", now, limit: 10 })).map((row) => row.id)).toEqual([
      free,
    ]);
    expect(
      (
        await claimEffects(db, {
          lane: "runtime",
          now,
          limit: 10,
          localSessions: [
            { runtimeId: f.a, connectionId: `session-${f.a}`, activeConnectionSeq: 1 },
          ],
        })
      ).map((row) => row.id),
    ).toEqual([runtime]);
    expect(await db.select({ id: tasks.id }).from(tasks)).toEqual(beforeTasks);
  });
  it("leaves foreign effects untouched, hands them off, and claims socket-free work", async () => {
    const f = await fixture();
    const owned = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.a,
    });
    const foreign = await insertEffect(f.taskId, {
      effectKind: "runtime_stop",
      target: String(f.worker?.id),
      runtimeId: f.b,
    });
    const free = await insertEffect(f.taskId, {
      effectKind: "queue_hint",
      target: "queue",
      payload: { queueId: "queue" },
    });
    const claims = await claimEffects(db, {
      now,
      limit: 10,
      localSessions: [{ runtimeId: f.a, connectionId: `session-${f.a}`, activeConnectionSeq: 1 }],
    });
    expect(claims.map((row) => row.id).sort()).toEqual([owned, free].sort());
    const [untouched] = await db.select().from(taskEffects).where(eq(taskEffects.id, foreign));
    expect(untouched).toMatchObject({ state: "pending", attempts: 0, leaseToken: null });
    const [wake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, f.b));
    expect(wake?.dueAt).toEqual(now);
    expect(await claimEffects(db, { now, limit: 10, lane: "db", localSessions: [] })).toEqual([]);
    expect(
      await claimEffects(db, {
        now,
        limit: 10,
        runtimeId: f.b,
        lane: "runtime",
        localSessions: [{ runtimeId: f.b, connectionId: `session-${f.b}`, activeConnectionSeq: 1 }],
      }),
    ).toHaveLength(1);
  });

  it("keeps future handoffs at their deadline and claims only at the injected due boundary", async () => {
    const f = await fixture();
    const due = new Date(now.getTime() + 1000);
    const id = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.b,
      availableAt: due,
    });
    expect(await claimEffects(db, { now, effectIds: [id], limit: 1, localSessions: [] })).toEqual(
      [],
    );
    const [wake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, f.b));
    expect(wake?.dueAt).toEqual(due);
    const session = [{ runtimeId: f.b, connectionId: `session-${f.b}`, activeConnectionSeq: 1 }];
    expect(
      await claimEffects(db, {
        now: new Date(due.getTime() - 1),
        effectIds: [id],
        limit: 1,
        localSessions: session,
      }),
    ).toEqual([]);
    const [before] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
    expect(before).toMatchObject({ state: "pending", attempts: 0, leaseToken: null });
    expect(
      await claimEffects(db, { now: due, effectIds: [id], limit: 1, localSessions: session }),
    ).toHaveLength(1);
  });

  it("wakes an explicit future foreign effect while leasing a due local one", async () => {
    const f = await fixture();
    const due = new Date(now.getTime() + 1000);
    const local = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.a,
    });
    const future = await insertEffect(f.taskId, {
      effectKind: "runtime_stop",
      target: String(f.worker?.id),
      runtimeId: f.b,
      availableAt: due,
    });
    const claims = await claimEffects(db, {
      now,
      effectIds: [local, future],
      limit: 10,
      localSessions: [{ runtimeId: f.a, connectionId: `session-${f.a}`, activeConnectionSeq: 1 }],
    });
    expect(claims.map((row) => row.id)).toEqual([local]);
    const [wake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, f.b));
    expect(wake?.dueAt).toEqual(due);
  });

  it("treats a recipient without a connection lease as foreign", async () => {
    const f = await fixture();
    await db.update(runtimes).set({ connectionLeaseAt: null }).where(eq(runtimes.id, f.b));
    const id = await insertEffect(f.taskId, {
      effectKind: "runtime_stop",
      target: String(f.worker?.id),
      runtimeId: f.b,
    });
    const session = [{ runtimeId: f.b, connectionId: `session-${f.b}`, activeConnectionSeq: 1 }];
    expect(await claimEffects(db, { now, limit: 10, localSessions: session })).toEqual([]);
    expect(
      await claimEffects(db, { now, limit: 10, lane: "runtime", localSessions: session }),
    ).toEqual([]);
    const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
    expect(row).toMatchObject({ state: "pending", attempts: 0, leaseToken: null });
    const [wake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, f.b));
    expect(wake?.dueAt).toEqual(now);
  });

  it("claims a kind armed after the lease probe on the next call", async () => {
    const f = await fixture();
    const first = await insertEffect(f.taskId, {
      effectKind: "queue_hint",
      target: "queue",
      payload: { queueId: "queue" },
    });
    let late: string | undefined;
    // The probe is the first statement; a kind armed right after it is not routed.
    const query = pglite.query.bind(pglite);
    const armed = vi.spyOn(pglite, "query").mockImplementationOnce(async (...args) => {
      const probed = await query(...args);
      late = await insertEffect(f.taskId, { effectKind: "goal_cascade", target: "goal" });
      return probed;
    });
    const claimed = await leaseEffects(db, { now, limit: 10, lane: "db" });
    armed.mockRestore();
    expect(claimed.map((row) => row.id)).toEqual([first]);
    expect(late).toBeDefined();
    const next = await leaseEffects(db, { now, limit: 10, lane: "db" });
    expect(next.map((row) => row.id)).toEqual([late]);
  });

  it("settles exhausted spawn demand dead alongside never-failed work", async () => {
    const f = await fixture();
    await db
      .update(runtimes)
      .set({ connectedAt: new Date(now.getTime() - 25 * 3600_000) })
      .where(eq(runtimes.id, f.a));
    const exhausted = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.a,
      retryAttempts: 9,
      retryFirstFailedAt: new Date(now.getTime() - 26 * 3600_000),
    });
    const free = await insertEffect(f.taskId, {
      effectKind: "queue_hint",
      target: "queue",
      payload: { queueId: "queue" },
    });
    const claims = await claimEffects(db, {
      now,
      limit: 10,
      localSessions: [{ runtimeId: f.a, connectionId: `session-${f.a}`, activeConnectionSeq: 1 }],
    });
    expect(claims.map((row) => row.id)).toEqual([free]);
    const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, exhausted));
    expect(row).toMatchObject({ state: "dead", lastError: "retry_exhausted_24h" });
  });

  it("uses the same injected presence clock for explicit and exhaustive conversation routes", async () => {
    const f = await fixture();
    const id = await insertEffect(f.taskId, {
      effectKind: "db_repair",
      target: String(f.coordinator.id),
      payload: { repairKey: `conversation_wake:${"a".repeat(64)}` },
    });
    for (const kind of [undefined, "db_repair"] as const) {
      const [fresh] = await db
        .select({ runtimeId: effectRoutingSql(kind, { now }) })
        .from(taskEffects)
        .where(eq(taskEffects.id, id));
      expect([f.a, f.b]).toContain(fresh?.runtimeId);
      const [expired] = await db
        .select({ runtimeId: effectRoutingSql(kind, { now: new Date(now.getTime() + 90_000) }) })
        .from(taskEffects)
        .where(eq(taskEffects.id, id));
      expect(expired?.runtimeId).toBeNull();
    }
  });

  it("Manual Start hands off a foreign child without leasing or counting an attempt", async () => {
    const f = await fixture();
    const id = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.b,
      payload: { requestId: ulid() },
      availableAt: new Date(0),
    });
    expect(
      await dispatchArmedRuntimeSpawn(db, {
        effectId: id,
        taskId: f.taskId,
        agentId: f.coordinator.id,
        runtimeId: f.b,
        executionGeneration: 0,
        spawnIncarnationId: randomUUID(),
        commandId: newWireCommandId(),
        originKey: `test:${id}`,
        originCycle: 1,
        restartBudget: "manual_reset",
      }),
    ).toBe("handed_off");
    const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
    expect(row).toMatchObject({ state: "pending", attempts: 0, leaseToken: null });
    expect(
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b)),
    ).toHaveLength(1);
  });

  it.each(["commit_artifact_reconcile", "repository_mergeability_probe"] as const)(
    "%s resolves agent fallback and pin changes, and deleted-runtime cleanup routes to DB",
    async (effectKind) => {
      const f = await fixture();
      const id = await insertEffect(f.taskId, {
        effectKind,
        target: "branch",
        payload: { agentId: f.coordinator.id },
      });
      await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.taskId));
      await db.update(agents).set({ runtimeId: f.b }).where(eq(agents.id, f.coordinator.id));
      expect(await route(id)).toBe(f.b);
      await db.update(tasks).set({ runtimeId: f.a }).where(eq(tasks.id, f.taskId));
      expect(await route(id)).toBe(f.a);
      await db.update(tasks).set({ runtimeId: f.b }).where(eq(tasks.id, f.taskId));
      expect(await route(id)).toBe(f.b);
      expect(
        await claimEffects(db, {
          now,
          effectIds: [id],
          limit: 1,
          localSessions: [
            { runtimeId: f.a, connectionId: `session-${f.a}`, activeConnectionSeq: 1 },
          ],
        }),
      ).toEqual([]);
      const cleanup = await insertEffect(f.taskId, {
        effectKind: "worktree_cleanup",
        target: "owner",
        payload: { runtimeId: f.a },
      });
      expect(await route(cleanup)).toBe(f.a);
      await db.delete(runtimes).where(eq(runtimes.id, f.a));
      expect(await route(cleanup)).toBeNull();
      expect(
        await claimEffects(db, { now, effectIds: [cleanup], limit: 1, lane: "db" }),
      ).toHaveLength(1);
    },
  );

  it("re-arm and wake roll back together, retain CAS, and recover an expired foreign lease", async () => {
    const f = await fixture();
    const id = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.b,
    });
    const due = new Date(now.getTime() + 10_000);
    await expect(
      db.transaction(async (tx) => {
        await rearmEffect(tx, id, { availableAt: due, now });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(schedulerWakeups)).toHaveLength(0);
    const [claimed] = await claimEffects(db, {
      now,
      limit: 1,
      effectIds: [id],
      localSessions: [{ runtimeId: f.b, connectionId: `session-${f.b}`, activeConnectionSeq: 1 }],
    });
    expect(claimed).toBeDefined();
    const later = new Date(now.getTime() + 31_000);
    expect(await recoverExpiredEffectLeases(db, { now: later, limit: 1 })).toMatchObject({
      inspected: 1,
      rearmed: 1,
    });
    const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
    expect(row).toMatchObject({ state: "pending", attempts: 1, leaseToken: null });
    expect(row?.availableAt).toEqual(new Date(later.getTime() + 1000));
    expect(
      await rearmEffect(db, id, {
        availableAt: due,
        predicate: eq(taskEffects.leaseToken, "stale"),
        now,
      }),
    ).toEqual([]);
    const [wake] = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, f.b));
    expect(wake?.dueAt).toEqual(row?.availableAt);
  });

  it("still recovers expired leases when retained document-application recovery fails", async () => {
    const f = await fixture();
    const id = await insertEffect(f.taskId, {
      effectKind: "runtime_spawn",
      target: String(f.coordinator.id),
      runtimeId: f.b,
    });
    const [claimed] = await claimEffects(db, {
      now,
      limit: 1,
      effectIds: [id],
      localSessions: [{ runtimeId: f.b, connectionId: `session-${f.b}`, activeConnectionSeq: 1 }],
    });
    expect(claimed).toBeDefined();
    // A retained candidate whose task was hard-deleted after selection.
    const owner = await import("@/server/engine/results/document-application-owner");
    const missing = new Error(`task ${randomUUID()} not found`);
    const retained = vi
      .spyOn(owner, "sweepRetainedResultDocumentApplications")
      .mockRejectedValueOnce(missing);
    try {
      const error = await recoverExpiredEffectLeases(db, {
        now: new Date(now.getTime() + 31_000),
        limit: 1,
      }).catch((reason: Error) => reason);
      expect(error).toBeInstanceOf(AggregateError);
      expect(error).toMatchObject({
        message: "effect lease recovery phases failed: retained_document_applications",
        cause: missing,
      });
      expect(describeErrorForLog(error)).toContain(missing.message);
      expect(retained).toHaveBeenCalledTimes(1);
    } finally {
      retained.mockRestore();
    }
    const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
    expect(row).toMatchObject({ state: "pending", attempts: 1, leaseToken: null });
  });

  it.each(["dormancy", "coordinator_review", "worker_shutdown", "fork_source"])(
    "dream %s routes the target live process and leaves stopped admission socket-free",
    async (mode) => {
      const f = await fixture();
      if (!f.worker) throw new Error("missing worker");
      await db.update(agents).set({ runtimeId: f.b, pid: 42 }).where(eq(agents.id, f.worker.id));
      await db.update(agents).set({ runtimeId: f.a }).where(eq(agents.id, f.coordinator.id));
      const id = await insertEffect(f.taskId, {
        effectKind: "db_repair",
        target: String(f.worker.id),
        payload: {
          repairKey: `dream_wake:${"a".repeat(64)}`,
          dreamWake: { mode, agentId: f.worker.id },
        },
      });
      expect(await route(id)).toBe(f.b);
      await db.update(agents).set({ pid: null }).where(eq(agents.id, f.worker.id));
      expect(await route(id)).toBeNull();
    },
  );

  it("converts a DB spawn request and adopts its child with no local socket", async () => {
    const f = await fixture();
    if (!f.worker) throw new Error("missing worker");
    await pinTaskRuntime(db, f.taskId, f.b);
    expect(
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b)),
    ).toHaveLength(1);
    await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b));
    const identity = { agentId: f.worker.id, executionGeneration: 0 };
    const parent = await armAgentSpawnRepairInTransaction(db, {
      taskId: f.taskId,
      ...identity,
      restartBudget: "manual_reset",
    });
    if (!parent) throw new Error("missing parent");
    const [claimed] = await claimEffects(db, {
      effectIds: [parent.effectId],
      limit: 1,
      lane: "db",
      localSessions: [],
    });
    if (!claimed) throw new Error("missing claimed parent");
    const converted = await recoverAgentSpawn(db, { taskId: f.taskId, identity, effect: claimed });
    expect(converted.outcome).toBe("already_settled");
    if (converted.outcome !== "already_settled" || !converted.childEffectId)
      throw new Error("missing child");
    const [child] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, converted.childEffectId));
    expect(child).toMatchObject({
      effectKind: "runtime_spawn",
      runtimeId: f.b,
      state: "pending",
      attempts: 0,
      leaseToken: null,
    });
    await db.delete(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b));
    const adopted = await armAgentSpawnRepairInTransaction(db, {
      taskId: f.taskId,
      ...identity,
      restartBudget: "manual_reset",
    });
    expect(adopted?.effectId).toBe(child?.id);
    const [same] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, converted.childEffectId));
    // A manual Start owns the unsent child it adopts: only its budget changes.
    const adoptedChild = must(same, "adopted child");
    const original = must(child, "child");
    expect(adoptedChild).toEqual({
      ...original,
      payload: { ...(original.payload as object), restartBudget: "manual_reset" },
      updatedAt: adoptedChild.updatedAt,
    });
    expect(
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, f.b)),
    ).toHaveLength(1);
  });

  it("uses DB presence and persisted capabilities for a foreign runtime", async () => {
    const f = await fixture();
    expect(await isRuntimeConnectedDb(db, f.b, { now })).toBe(true);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, f.taskId));
    if (!task) throw new Error("missing task");
    expect(
      (await resolveTaskRuntimeCandidates(db, { ...task, runtimeId: f.b }, { now }))[0]?.id,
    ).toBe(f.b);
    expect(await isRuntimeConnectedDb(db, f.b, { now: new Date(now.getTime() + 90_000) })).toBe(
      false,
    );
  });

  it("routes a rejected goal push's next identity and leaves running and SSH pushes socket-free", async () => {
    const f = await fixture();
    await pinTaskRuntime(db, f.taskId, f.b);
    const id = await insertEffect(f.taskId, {
      effectKind: "goal_reached_publish",
      target: f.taskId,
      payload: { goalTaskId: f.taskId },
    });
    const first = await loadCurrentPushId(db, id, "goal_reached_publish");
    expect(await route(id)).toBe(f.b);
    const pushValues = {
      taskId: f.taskId,
      projectId: f.projectId,
      runtimeId: f.b,
      coordinatorAgentId: f.coordinator.id,
      repoUrl: "https://github.com/o/r",
      gitProvider: "github" as const,
      defaultBranch: "main",
      branch: "branch",
      timeoutSeconds: 300,
      deadlineAt: now,
    };
    await db.insert(gitPushRequests).values({
      id: first,
      ...pushValues,
      ownerEffectId: id,
      origin: "goal",
      state: "failed",
      completedAt: now,
    });
    const next = await loadCurrentPushId(db, id, "goal_reached_publish");
    expect(next).toBe(derivedWireCommandId(`goal-push:${id}:1`));
    expect(await route(id)).toBe(f.b);
    await db
      .insert(gitPushRequests)
      .values({ id: next, ...pushValues, ownerEffectId: id, origin: "goal", state: "running" });
    await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, f.b));
    expect(await route(id)).toBeNull();
    await db
      .update(gitPushRequests)
      .set({ state: "succeeded", completedAt: now })
      .where(eq(gitPushRequests.id, next));
    const ssh = ulid();
    const owner = await insertEffect(f.taskId, {
      effectKind: "git_push",
      target: ssh,
      payload: { pushId: ssh },
    });
    await db.insert(gitPushRequests).values({
      id: ssh,
      ...pushValues,
      ownerEffectId: owner,
      origin: "ssh",
      state: "dispatching",
    });
    expect(await route(owner)).toBeNull();
  });

  it.each(["git_push", "goal_reached_publish", "result_publish"] as const)(
    "routes the single replacement for %s without advancing its root sequence",
    async (effectKind) => {
      const f = await fixture();
      await pinTaskRuntime(db, f.taskId, f.b);
      const commandId = ulid();
      const id = await insertEffect(f.taskId, {
        effectKind,
        target: f.taskId,
        payload: { pushId: commandId, runtimeCommandId: commandId, goalTaskId: f.taskId },
      });
      let root =
        effectKind === "git_push" ? commandId : await loadCurrentPushId(db, id, effectKind);
      const values = {
        taskId: f.taskId,
        projectId: f.projectId,
        runtimeId: f.b,
        coordinatorAgentId: f.coordinator.id,
        repoUrl: "https://github.com/o/r",
        gitProvider: "github" as const,
        defaultBranch: "main",
        branch: "branch",
        timeoutSeconds: 300,
        deadlineAt: now,
        ownerEffectId: id,
        origin:
          effectKind === "git_push"
            ? ("auto" as const)
            : effectKind === "result_publish"
              ? ("publication" as const)
              : ("goal" as const),
      };
      if (effectKind === "goal_reached_publish") {
        await db.insert(gitPushRequests).values({
          ...values,
          id: root,
          state: "failed",
          completedAt: now,
          errorClass: "permanent",
        });
        root = await loadCurrentPushId(db, id, effectKind);
      }
      await db.insert(gitPushRequests).values({
        ...values,
        id: root,
        state: "failed",
        completedAt: now,
        credentialPrincipal: "user:link",
        errorClass: "credential_expired",
      });
      let child = ulid();
      await db
        .insert(gitPushRequests)
        .values({ ...values, id: child, credentialReissueOf: root, state: "dispatching" });
      expect(await route(id)).toBe(f.b);
      await db
        .update(gitPushRequests)
        .set({ state: "failed", completedAt: now, errorClass: "credential_expired" })
        .where(eq(gitPushRequests.id, child));
      const fallback = ulid();
      await db.insert(gitPushRequests).values({
        ...values,
        id: fallback,
        credentialReissueOf: child,
        credentialReissueReason: "link_changed",
        state: "dispatching",
      });
      child = fallback;
      expect(await route(id)).toBe(f.b);
      if (effectKind !== "git_push")
        expect(await loadCurrentPushId(db, id, effectKind)).toBe(child);
      await db
        .update(gitPushRequests)
        .set({ state: "running" })
        .where(eq(gitPushRequests.id, child));
      expect(await route(id)).toBeNull();
      await db
        .update(gitPushRequests)
        .set({ state: "failed", completedAt: now, errorClass: "credential_reissue_exhausted" })
        .where(eq(gitPushRequests.id, child));
      expect(await route(id)).toBeNull();
    },
  );

  it("shares the exact derived push identity with runtime command ids", async () => {
    for (const seed of [
      "result-publish-push:01COMMAND:1",
      "goal-push:effect:2",
      "unicode-hello-世界",
    ]) {
      const [row] = await db
        .select({ id: derivedWireCommandIdSql(sql`${seed}`) })
        .from(sql`(SELECT 1) probe`);
      expect(row?.id).toBe(derivedWireCommandId(seed));
    }
    const f = await fixture();
    await db.update(tasks).set({ runtimeId: f.b }).where(eq(tasks.id, f.taskId));
    const commandId = ulid();
    const id = await insertEffect(f.taskId, {
      effectKind: "result_publish",
      target: "attempt",
      payload: { runtimeCommandId: commandId },
    });
    expect(await loadCurrentPushId(db, id, "result_publish")).toBe(commandId);
    expect(await route(id)).toBe(f.b);
    await db.insert(gitPushRequests).values({
      id: commandId,
      taskId: f.taskId,
      coordinatorAgentId: f.coordinator.id,
      runtimeId: f.b,
      branch: "branch",
      origin: "publication",
      projectId: f.projectId,
      repoUrl: "https://github.com/o/r",
      gitProvider: "github",
      defaultBranch: "main",
      timeoutSeconds: 300,
      deadlineAt: now,
      completedAt: now,
      state: "failed",
      ownerEffectId: id,
    });
    expect(await route(id)).toBeNull();
    await db
      .update(taskEffects)
      .set({ resultPublishPushSequence: 1 })
      .where(eq(taskEffects.id, id));
    expect(await loadCurrentPushId(db, id, "result_publish")).toBe(
      derivedWireCommandId(`result-publish-push:${commandId}:1`),
    );
    expect(await route(id)).toBe(f.b);
  });
});
