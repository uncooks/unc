import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import {
  claimDueRows,
  completeDueRow,
  defineDueClaim,
  registerDueWorkJob,
  runDueWorkJobBatch,
  startDueWorkRunner,
} from "@/server/scheduler/due-work";
import { runTasklessExpiry, type TasklessExpiryEntry } from "@/server/scheduler/taskless-expiry";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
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
    const claimedIds: string[] = [];
    const completions = vi.fn();
    const remove = registerDueWorkJob({
      planCases: () => [],
      name: "postgres-concurrent-runners",
      pollMs: 60_000,
      concurrency: 3,
      claim: (db, options) => claimDueRows(db, { ...safetyColumns, ...options }),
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
    const runnerB = startDueWorkRunner(second.db, { now: () => NOW });
    try {
      await Promise.all([runnerA.poll(), runnerB.poll()]);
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
      release.release();
      await Promise.all([runnerA.stop(), runnerB.stop()]);
      remove();
    }
    expect(completions).toHaveBeenCalledTimes(6);
    expect(completions.mock.calls.every((call) => call[1] === true)).toBe(true);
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
