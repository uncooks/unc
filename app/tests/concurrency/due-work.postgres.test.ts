import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { appRelations, runtimes, tasks, userNotifications } from "@/server/db/schema";
import {
  DUE_WORK_CLAIM_WATCHDOG_MS,
  claimDueRows,
  completeDueRow,
  defineDueClaim,
  registerDueWorkJob,
  releaseDueRow,
  runDueWorkJobBatch,
  type DueWorkJob,
  startDueWorkRunner,
} from "@/server/scheduler/due-work";
import { runTasklessExpiry, type TasklessExpiryEntry } from "@/server/scheduler/taskless-expiry";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  pgErrorInfo,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import type { AppDb } from "@/server/db/client";
import * as dueWorkModule from "@/server/scheduler/due-work";
import {
  createTaskNotificationConditionsJob,
  registerSchedulerDueWorkJobs,
} from "@/server/scheduler/due-work-jobs";
import type { NotificationPushClaim } from "@/server/notifications/push-sender";
import { must } from "../helpers/assert";
import { scaffoldTask } from "../helpers/fixtures";
import {
  addNotificationSubscription,
  makeNotificationDue,
  notificationRow,
  raiseTestNotification,
} from "../helpers/notifications";
import { NOW, at, safetyColumns, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

describePostgres("generic due work under PostgreSQL overlap", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let sequence = 0;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "due-work", schema: { kind: "app" } });
    seed = await env.session("seed");
  }, 180_000);
  beforeEach(async () => {
    await seed.db.update(runtimes).set({ safetyCheckAt: null, claimToken: null, claimUntil: null });
  });
  afterAll(async () => env.destroy());
  const fresh = async () => {
    sequence += 1;
    const id = `due-${String(sequence)}`;
    await seedSchedulerRuntime(seed.db, id);
    await seed.db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, id));
    return id;
  };
  const read = (id: string) =>
    env.readCommitted<{
      safety_check_at: Date | null;
      claim_token: string | null;
      claim_until: Date | null;
    }>("SELECT safety_check_at, claim_token, claim_until FROM runtimes WHERE id = $1", [id]);

  it("skips a held row, claims free rows, and recovers the held row after commit", async () => {
    const held = await fresh();
    const free = await fresh();
    await seed.db
      .update(runtimes)
      .set({ safetyCheckAt: at(-1000) })
      .where(eq(runtimes.id, held));
    const holder = await env.session("due-holder");
    const worker = await env.session("due-worker");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE", [held]);
    await worker.query("SET statement_timeout = '3s'");
    try {
      const rows = await claimDueRows(worker.db, { ...safetyColumns, limit: 1, now: NOW });
      expect(rows.map((row) => row.id)).toEqual([free]);
      expect(rows[0]?.claimUntil).toEqual(at(60_000));
      await env.assertNotBlocked(worker);
      expect((await read(held))[0]?.claim_token).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
    }
    expect(
      (await claimDueRows(worker.db, { ...safetyColumns, limit: 1, now: NOW })).map(
        (row) => row.id,
      ),
    ).toEqual([held]);
  });

  it("rechecks a positive explicit batch after a due row is disarmed and skips a held sibling", async () => {
    const disarmed = await fresh();
    const held = await fresh();
    const free = await fresh();
    const writer = await env.session("explicit-batch writer");
    const worker = await env.session("explicit-batch worker");
    const name = "explicit-batch-recheck";
    const claim = defineDueClaim({ ...safetyColumns, name });
    const entered = barrier();
    const release = barrier();
    const readProbe = claim.idleMiss.bind(claim);
    const spy = vi.spyOn(claim, "idleMiss").mockImplementation(async (...args) => {
      const missed = await readProbe(...args);
      entered.release();
      await release.wait;
      return missed;
    });
    const run = vi.fn<(id: string) => Promise<{ next: null }>>(() =>
      Promise.resolve({ next: null }),
    );
    const stop = registerDueWorkJob({
      name,
      pollMs: 1000,
      concurrency: 1,
      probeExplicitBatch: true,
      planCases: () => claim.planCases(),
      claim: (connection, options) => claimDueRows(connection, claim, options),
      run: (row) => run(row.id),
      complete: () => Promise.resolve(),
    });
    await worker.query("SET statement_timeout = '3s'");
    const recorder = instrumentPostgresPool(worker.db.$client);
    recorder.start();
    const pending = runDueWorkJobBatch(worker.db, name, { now: NOW });
    try {
      await entered.wait;
      expect(recorder.queries.map(({ kind }) => kind)).toEqual(["statement"]);
      expect(recorder.queries[0]).toMatchObject({ transaction: null, rowCount: 1 });
      await seed.db.update(runtimes).set({ safetyCheckAt: null }).where(eq(runtimes.id, disarmed));
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE", [held]);
      release.release();
      expect(await pending).toEqual({ claimed: 1, failed: 0, errors: [] });
      expect(run).toHaveBeenCalledExactlyOnceWith(free);
      expect((await read(disarmed))[0]?.claim_token).toBeNull();
      expect((await read(held))[0]?.claim_token).toBeNull();
      expect(recorder.queries.some(({ sql: query }) => query.includes("SET LOCAL jit = off"))).toBe(
        true,
      );
    } finally {
      release.release();
      await writer.query("ROLLBACK");
      await pending;
      recorder.restore();
      spy.mockRestore();
      stop();
    }
  });

  it.each([false, true])(
    "uses one policy snapshot but does not lease a rewritten tuple (rewrite=%s)",
    async (rewrite) => {
      const id = await fresh();
      const policyId = await fresh();
      await seed.db.update(runtimes).set({ safetyCheckAt: null }).where(eq(runtimes.id, policyId));
      const writer = await env.session("suppression-policy writer");
      const worker = await env.session("suppression-policy claim");
      const gate = 2334002;
      const externalSettlement = vi.fn(() => Promise.resolve());
      const claim = {
        ...safetyColumns,
        now: NOW,
        limit: 1,
        extraPredicate: eq(runtimes.id, id),
        externalSuppressed: sql<boolean>`EXISTS (SELECT 1 FROM runtimes AS policy
          WHERE policy.id = ${policyId} AND policy.safety_check_at IS NOT NULL)`,
        externalSettlement,
      };
      await writer.query("BEGIN");
      await writer.query("SELECT pg_advisory_xact_lock($1)", [gate]);
      const pending = claimDueRows(worker.db, {
        ...claim,
        extraPredicate: sql`${claim.extraPredicate}
          AND (SELECT ${runtimes.id} IS NOT NULL FROM pg_advisory_xact_lock(${gate}::bigint))`,
      });
      try {
        expect(await env.waitUntilBlocked(worker, { operation: pending })).toContain(writer.pid);
        await writer.query("UPDATE runtimes SET safety_check_at = $1 WHERE id = $2", [
          NOW,
          policyId,
        ]);
        if (rewrite) {
          // An identical due clock on a new version must not inherit the decision.
          await writer.query("UPDATE runtimes SET safety_check_at = $1 WHERE id = $2", [NOW, id]);
        }
      } finally {
        await writer.query("COMMIT");
        await pending;
      }
      expect((await pending).map((row) => row.id)).toEqual(rewrite ? [] : [id]);
      expect(externalSettlement).not.toHaveBeenCalled();
      if (rewrite) {
        expect((await read(id))[0]?.claim_token).toBeNull();
        expect(await claimDueRows(worker.db, claim)).toEqual([]);
        expect(externalSettlement).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each(["default", "skip-locked-prefix"] as const)(
    "expires rows behind a locked victim in the %s handler",
    async (handler) => {
      const held = await fresh();
      const free = await fresh();
      const ids = [held, free];
      await seed.db
        .update(runtimes)
        .set({ connectionLeaseAt: at(-23.5 * 60 * 60_000) })
        .where(eq(runtimes.id, held));
      await seed.db
        .update(runtimes)
        .set({ connectionLeaseAt: at(-23.25 * 60 * 60_000) })
        .where(eq(runtimes.id, free));
      const table: TasklessExpiryEntry = {
        table: runtimes,
        keyColumns: [runtimes.id],
        createdColumn: runtimes.connectionLeaseAt,
        ownerFree: inArray(runtimes.id, ids),
      };
      if (handler === "skip-locked-prefix") {
        table.handler = async (tx, candidate, guards) => {
          const prefix = await tx.execute(
            sql`SELECT id FROM runtimes WHERE id = ${candidate.keys[0]} FOR UPDATE SKIP LOCKED`,
          );
          return prefix.rows.length > 0 && (await guards.lock()) && guards.delete();
        };
      }
      const holder = await env.session("expiry-holder");
      const worker = await env.session("expiry-worker");
      await worker.query("SET statement_timeout = '3s'");
      await holder.query("BEGIN");
      const recorder = instrumentPostgresPool(worker.db.$client);
      try {
        await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE", [held]);
        recorder.start();
        expect((await runTasklessExpiry(worker.db, { tables: [table], now: NOW })).deleted).toBe(1);
        expect(recorder.queries.filter((query) => query.errorCode)).toEqual([]);
        expect(await read(held)).toHaveLength(1);
        expect(await read(free)).toHaveLength(0);
      } finally {
        recorder.restore();
        await holder.query("ROLLBACK");
      }
      expect((await runTasklessExpiry(worker.db, { tables: [table], now: NOW })).deleted).toBe(1);
      expect(await read(held)).toHaveLength(0);
    },
  );

  it("two actual runners claim disjoint rows of the same job while handlers overlap", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 6; n += 1) ids.push(await fresh());
    const first = await env.session("runner-first");
    const second = await env.session("runner-second");
    const release = barrier();
    const firstClaimed = barrier();
    const returnFirstClaim = barrier();
    const claimedIds: string[] = [];
    const completions = vi.fn();
    const remove = registerDueWorkJob({
      planCases: () => [],
      name: "postgres-concurrent-runners",
      pollMs: 60_000,
      concurrency: 3,
      claim: async (db, options) => {
        const rows = await claimDueRows(db, { ...safetyColumns, ...options });
        if (db === first.db) {
          firstClaimed.release();
          await returnFirstClaim.wait;
        }
        return rows;
      },
      run: async (row) => {
        claimedIds.push(row.id);
        await release.wait;
        return { next: null };
      },
      complete: async (row, outcome) => {
        if (!row.claimToken) throw new Error("missing due token");
        const won = await completeDueRow(seed.db, {
          ...safetyColumns,
          id: row.id,
          token: row.claimToken,
          outcome,
          now: NOW,
        });
        completions(row.id, won);
      },
    });
    const runnerA = startDueWorkRunner(first.db, { now: () => NOW });
    await firstClaimed.wait;
    const runnerB = startDueWorkRunner(second.db, { now: () => NOW });
    try {
      await runnerB.poll();
      expect(claimedIds).toHaveLength(3);
      returnFirstClaim.release();
      await runnerA.poll();
      expect(claimedIds).toHaveLength(6);
      expect(new Set(claimedIds)).toEqual(new Set(ids));
      expect(completions).not.toHaveBeenCalled();
      const rows = await env.readCommitted<{
        id: string;
        claim_token: string | null;
        safety_check_at: Date | null;
      }>("SELECT id, claim_token, safety_check_at FROM runtimes WHERE id = ANY($1::text[])", [
        `{${ids.join(",")}}`,
      ]);
      expect(rows).toHaveLength(6);
      expect(rows.every((row) => row.claim_token !== null && row.safety_check_at === null)).toBe(
        true,
      );
    } finally {
      returnFirstClaim.release();
      release.release();
      await Promise.all([runnerA.stop(), runnerB.stop()]);
      remove();
    }
    expect(completions).toHaveBeenCalledTimes(6);
    expect(completions.mock.calls.every((call) => call[1] === true)).toBe(true);
  });

  async function checkLateClaim<T>(
    db: AppDb,
    job: Omit<DueWorkJob<T>, "run" | "complete">,
    whileClaimIsHeld: (items: T[]) => Promise<void>,
    afterRelease: (items: T[], errors: Error[]) => Promise<void>,
    limit = 1,
  ) {
    const committed = barrier();
    const mayReturn = barrier();
    const run = vi.fn<DueWorkJob<T>["run"]>().mockResolvedValue({ next: null });
    const errors: Error[] = [];
    let followUp = false;
    let items: T[] = [];
    const remove = registerDueWorkJob({
      ...job,
      pollMs: 120_000,
      concurrency: limit,
      claim: async (connection, options, signal) => {
        if (items.length) {
          followUp = true;
          return [];
        }
        try {
          items = await job.claim(connection, { ...options, limit }, signal);
        } finally {
          committed.release();
        }
        await mayReturn.wait;
        return items;
      },
      run,
      complete: vi.fn<DueWorkJob<T>["complete"]>().mockResolvedValue(undefined),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const runner = startDueWorkRunner(db, {
      now: () => NOW,
      lateReleaseLockMs: 50,
      onError: (_name, error) => errors.push(error),
    });
    try {
      await committed.wait;
      expect(items).toHaveLength(limit);
      await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
      expect(errors).toEqual([expect.objectContaining({ name: "TickWatchdogExpiredError" })]);
      await whileClaimIsHeld(items);
      expect(await runDueWorkJobBatch(db, job.name, { now: NOW })).toMatchObject({ gated: true });
      mayReturn.release();
      // The refused batch schedules a follow-up only after the release phase retires.
      await vi.waitFor(
        () => {
          expect(followUp).toBe(true);
        },
        { timeout: 5000 },
      );
      expect(run).not.toHaveBeenCalled();
      await afterRelease(items, errors);
    } finally {
      mayReturn.release();
      await runner.stop();
      remove();
      vi.useRealTimers();
    }
  }

  it.each(["unchanged token", "replacement token"] as const)(
    "fences a committed late claim release (%s)",
    async (ownership) => {
      const replaced = ownership === "replacement token";
      const id = await fresh();
      const worker = await env.session("late claim");
      const replacement = await env.session("replacement claim");
      const readRetry = () =>
        env.readCommitted(
          "SELECT safety_retry_attempts, safety_retry_not_before, safety_retry_last_error FROM runtimes WHERE id = $1",
          [id],
        );
      await seed.db
        .update(runtimes)
        .set({
          safetyRetryAttempts: 2,
          safetyRetryLastError: "earlier failure",
          safetyRetryNotBefore: at(-500),
        })
        .where(eq(runtimes.id, id));
      const retryBefore = await readRetry();
      let replacementState: Awaited<ReturnType<typeof read>> = [];
      await checkLateClaim(
        worker.db,
        {
          name: "postgres-late-safety-check",
          pollMs: 120_000,
          concurrency: 1,
          planCases: () => [],
          claim: (connection, options) =>
            claimDueRows(connection, { ...safetyColumns, ...options }),
          release: (row) => releaseDueRow(safetyColumns, row.id, row.claimToken, NOW),
        },
        async ([item]) => {
          expect(item?.id).toBe(id);
          expect((await read(id))[0]).toMatchObject({
            safety_check_at: null,
            claim_token: item?.claimToken,
            claim_until: at(60_000),
          });
          if (replaced) {
            expect(
              await claimDueRows(replacement.db, { ...safetyColumns, limit: 1, now: at(60_001) }),
            ).toEqual([]);
            const [retry] = await env.readCommitted<{ safety_retry_not_before: Date }>(
              "SELECT safety_retry_not_before FROM runtimes WHERE id = $1",
              [id],
            );
            const [reclaimed] = await claimDueRows(replacement.db, {
              ...safetyColumns,
              limit: 1,
              now: must(retry, "retry gate").safety_retry_not_before,
            });
            expect(reclaimed?.id).toBe(id);
            expect(reclaimed?.claimToken).not.toBe(item?.claimToken);
            replacementState = await read(id);
          } else {
            // The late release is still allowed after this lease expires.
            await replacement.db
              .update(runtimes)
              .set({ claimUntil: at(-1) })
              .where(eq(runtimes.id, id));
          }
        },
        async () => {
          if (replaced) {
            expect(await read(id)).toEqual(replacementState);
          } else {
            expect(await read(id)).toEqual([
              { safety_check_at: NOW, claim_token: null, claim_until: null },
            ]);
            expect(await readRetry()).toEqual(retryBefore);
            expect(
              (await claimDueRows(replacement.db, { ...safetyColumns, limit: 1, now: NOW }))[0]?.id,
            ).toBe(id);
          }
        },
      );
    },
  );

  async function checkHeldReleases<T>(
    db: AppDb,
    job: DueWorkJob<T>,
    table: typeof tasks | typeof userNotifications,
    identify: (item: T) => { id: string; token: string | null },
    readClaim: (
      id: string,
    ) => Promise<{ token: string | null; until: Date | null; attempts: number }>,
    claimedAttempts: number,
  ) {
    const holder = await env.session(`${job.name} lock holder`);
    await holder.query("BEGIN");
    try {
      await checkLateClaim(
        db,
        job,
        async (items) => {
          const claims = items.map(identify);
          for (const { id, token } of claims) {
            expect(token).not.toBeNull();
            expect(await readClaim(id)).toMatchObject({ token, attempts: claimedAttempts });
          }
          await holder.db
            .select({ id: table.id })
            .from(table)
            .where(
              inArray(
                table.id,
                claims.slice(0, 4).map(({ id }) => id),
              ),
            )
            .for("update");
        },
        async (items, errors) => {
          const claims = items.map(identify);
          const fifth = must(claims[4], "fifth claim");
          expect(await readClaim(fifth.id)).toEqual({
            token: null,
            until: null,
            attempts: claimedAttempts === 0 ? 0 : claimedAttempts - 1,
          });
          for (const { id, token } of claims.slice(0, 4)) {
            expect(await readClaim(id)).toMatchObject({ token, attempts: claimedAttempts });
          }
          expect(errors.slice(1).map((error) => pgErrorInfo(error).code)).toEqual(
            Array.from({ length: 4 }, () => "55P03"),
          );
        },
        5,
      );
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  }

  it("releases the fifth task condition claim while the four timed-out task rows stay locked", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 5; n++) {
      ids.push((await scaffoldTask(seed.db, { withWorker: false, taskStatus: "created" })).taskId);
    }
    await seed.db.update(tasks).set({ conditionCheckDueAt: null });
    await seed.db.update(tasks).set({ conditionCheckDueAt: NOW }).where(inArray(tasks.id, ids));
    const db = drizzle({ client: env.pool(5), relations: appRelations });
    await checkHeldReleases(
      db,
      createTaskNotificationConditionsJob(db),
      tasks,
      ({ row }) => ({ id: row.id, token: row.conditionCheckClaimToken }),
      async (id) =>
        must(
          (
            await env.readCommitted<{
              token: string | null;
              until: Date | null;
              attempts: number;
            }>(
              `SELECT condition_check_claim_token AS token, condition_check_claim_until AS until,
                condition_check_retry_attempts AS attempts FROM tasks WHERE id = $1`,
              [id],
            )
          )[0],
          "task claim",
        ),
      0,
    );
    await seed.db.update(tasks).set({ conditionCheckDueAt: null }).where(inArray(tasks.id, ids));
  });

  it("releases the fifth web push claim while the four timed-out notification rows stay locked", async () => {
    for (let n = 0; n < 5; n++) {
      const f = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "created" });
      await addNotificationSubscription(seed.db, f.userId, `due-race-device-${String(n)}`);
      const notification = await raiseTestNotification(seed.db, f);
      await makeNotificationDue(seed.db, notification.id);
    }
    const db = drizzle({ client: env.pool(5), relations: appRelations });
    const register = vi.spyOn(dueWorkModule, "registerDueWorkJob");
    const dispose = registerSchedulerDueWorkJobs(db);
    const job = must(
      register.mock.calls.find(([entry]) => entry.name === "web-push")?.[0],
      "push job",
    );
    register.mockRestore();
    dispose();
    await checkHeldReleases(
      db,
      job as DueWorkJob<NotificationPushClaim>,
      userNotifications,
      ({ id, token }) => ({ id, token }),
      async (id) => {
        const { pushClaimToken, pushClaimedUntil, pushAttempts } = await notificationRow(
          seed.db,
          id,
        );
        return { token: pushClaimToken, until: pushClaimedUntil, attempts: pushAttempts };
      },
      1,
    );
  });

  it("recovers an expired NULL-due claim and makes the old completion a no-op", async () => {
    const id = await fresh();
    const old = await env.session("old-due-owner");
    const replacement = await env.session("replacement-due-owner");
    const [initial] = await claimDueRows(old.db, { ...safetyColumns, limit: 1, now: NOW });
    if (!initial?.claimToken) throw new Error("missing due claim");
    expect(initial.id).toBe(id);
    expect(
      await claimDueRows(replacement.db, { ...safetyColumns, limit: 1, now: at(59_999) }),
    ).toEqual([]);
    expect(
      await claimDueRows(replacement.db, { ...safetyColumns, limit: 1, now: at(60_001) }),
    ).toEqual([]);
    const [reclaimed] = await claimDueRows(replacement.db, {
      ...safetyColumns,
      limit: 1,
      now: at(61_001),
    });
    expect(reclaimed?.id).toBe(id);
    expect(reclaimed?.claimToken).not.toBe(initial.claimToken);
    const before = await read(id);
    expect(
      await completeDueRow(old.db, {
        ...safetyColumns,
        id,
        token: initial.claimToken,
        nextDueAt: null,
        now: at(60_001),
      }),
    ).toBe(false);
    expect(await read(id)).toEqual(before);
  });

  it.each(["producer-first", "completion-first"] as const)(
    "preserves producer due with blocked writers ordered %s",
    async (order) => {
      const id = await fresh();
      const [initial] = await claimDueRows(seed.db, { ...safetyColumns, limit: 1, now: NOW });
      if (!initial?.claimToken) throw new Error("missing due claim");
      expect(initial.id).toBe(id);
      const holder = await env.session(`due-order-holder-${order}`);
      const producer = await env.session(`due-producer-${order}`);
      const completer = await env.session(`due-completer-${order}`);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR UPDATE", [id]);
      const write = () =>
        producer.db
          .update(runtimes)
          .set({ safetyCheckAt: at(5000) })
          .where(eq(runtimes.id, id))
          .then(() => true);
      const token = initial.claimToken;
      const complete = () =>
        completeDueRow(completer.db, {
          ...safetyColumns,
          id,
          token,
          nextDueAt: null,
          now: NOW,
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
        await Promise.allSettled([first, second]);
      }
      await Promise.all([first, second]);
      expect((await read(id))[0]).toEqual({
        safety_check_at: at(5000),
        claim_token: null,
        claim_until: null,
      });
      expect(
        await claimDueRows(seed.db, {
          ...safetyColumns,
          limit: 1,
          now: at(4999),
          extraPredicate: eq(runtimes.id, id),
        }),
      ).toEqual([]);
      expect(
        (
          await claimDueRows(seed.db, {
            ...safetyColumns,
            limit: 1,
            now: at(5000),
            extraPredicate: eq(runtimes.id, id),
          })
        )[0]?.id,
      ).toBe(id);
    },
  );
});
