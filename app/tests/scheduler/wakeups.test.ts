import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes, schedulerWakeups } from "@/server/db/schema";
import {
  addWaitingRuntime,
  claimDueWakeups,
  completeWakeup,
  requestDispatch,
} from "@/server/scheduler/wakeups";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedSchedulerRuntime(db, "a");
  await seedSchedulerRuntime(db, "b");
});
afterEach(async () => destroyTestDatabase(pglite));
const session = { runtimeId: "a", connectionId: "a-connection", activeConnectionSeq: 1 };
const claim = async (now = NOW) => {
  const [row] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now });
  if (!row) throw new Error("expected due wakeup");
  return row;
};
const load = () => db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a"));

describe("transactional runtime wakeups", () => {
  it.each(["normal", "service"] as const)(
    "probes an empty %s lane without a transaction",
    async (lane) => {
      const { db: observed, queries } = observeTestDatabase(pglite);
      expect(await claimDueWakeups(observed, { lane, localSessions: [], limit: 1 })).toEqual([]);
      expect(queries).toHaveLength(0);
      expect(await claimDueWakeups(observed, { lane, localSessions: [session], limit: 1 })).toEqual(
        [],
      );
      expect(queries.map((q) => q.sql)).toEqual([expect.stringMatching(/^select /i)]);
    },
  );
  it("sorts unique non-null runtime ids before writing, and collapses demand into one row", async () => {
    const { db: observedDb, queries } = observeTestDatabase(pglite);
    await observedDb.transaction((tx) =>
      requestDispatch(tx, ["b", null, "a", "b", undefined], { now: NOW }),
    );
    const writes = queries.filter((query) =>
      query.sql.startsWith('insert into "scheduler_wakeups"'),
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.params.filter((value) => value === "a" || value === "b")).toEqual(["a", "b"]);
    await requestDispatch(db, ["a", "a"], { now: NOW });
    expect(
      await db.select().from(schedulerWakeups).orderBy(schedulerWakeups.runtimeId),
    ).toMatchObject([
      { runtimeId: "a", seq: 2, dueAt: NOW },
      { runtimeId: "b", seq: 1, dueAt: NOW },
    ]);
    await requestDispatch(db, [null, undefined], { now: NOW });
    expect((await load())[0]?.seq).toBe(2);
  });

  it("uses SQL database time when the producer supplies no test clock", async () => {
    const { db: observed, queries } = observeTestDatabase(pglite);
    await requestDispatch(observed, "a");
    const write = queries.find((query) => query.sql.startsWith('insert into "scheduler_wakeups"'));
    expect(write?.sql).toContain("now()");
    expect(write?.params.some((param) => param instanceof Date)).toBe(false);
    const [row] = await load();
    expect(row?.dueAt).toBeInstanceOf(Date);
    expect(row?.dueAt).toEqual(row?.createdAt);
  });

  it("preserves the prior row and seq when the producer transaction rolls back", async () => {
    await requestDispatch(db, "a", { dueAt: at(10_000), now: NOW });
    const before = await load();
    await expect(
      db.transaction(async (tx) => {
        await requestDispatch(tx, "a", { now: at(1) });
        await requestDispatch(tx, "b", { now: at(1) });
        throw new Error("producer rejected");
      }),
    ).rejects.toThrow("producer rejected");
    expect(await load()).toEqual(before);
    expect(
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "b")),
    ).toEqual([]);
  });

  it("claims at the earliest deadline, with decoded fields and no premature claim", async () => {
    await requestDispatch(db, "a", { dueAt: at(5000), now: NOW });
    await requestDispatch(db, "a", { dueAt: at(10_000), now: NOW });
    await requestDispatch(db, "a", { dueAt: at(3000), now: NOW });
    expect(
      await claimDueWakeups(db, { localSessions: [session], limit: 1, now: at(2999) }),
    ).toEqual([]);
    const row = await claim(at(3000));
    expect(row).toMatchObject({
      seq: 3,
      claimedSeq: 3,
      claimedAt: at(3000),
      dueAt: null,
      claimedConnectionId: session.connectionId,
      claimedConnectionSeq: 1,
      leaseUntil: at(63_000),
    });
    expect(row.leaseToken).toEqual(expect.any(String));
    expect(row.createdAt).toEqual(NOW);
    expect(row.updatedAt).toEqual(at(3000));
    expect(
      await claimDueWakeups(db, { localSessions: [session], limit: 1, now: at(3000) }),
    ).toEqual([]);
  });

  it.each([null, 1000, 10_000])(
    "keeps a mid-pass immediate request when next deadline is %s",
    async (nextOffset) => {
      await requestDispatch(db, "a", { now: NOW });
      const row = await claim();
      await requestDispatch(db, "a", { now: at(10) });
      expect(
        await completeWakeup(db, "a", row.leaseToken, {
          failed: false,
          nextDueAt: nextOffset === null ? null : at(nextOffset),
          now: at(20),
        }),
      ).toBe(true);
      expect((await load())[0]).toMatchObject({
        seq: 2,
        dueAt: at(10),
        leaseToken: null,
        claimedSeq: null,
      });
      expect((await claim(at(20))).claimedSeq).toBe(2);
    },
  );

  it("retains future producer demand, then deletes completed demand and accepts a later request", async () => {
    await requestDispatch(db, "a", { now: NOW });
    const row = await claim();
    await requestDispatch(db, "a", { dueAt: at(5000), now: NOW });
    await completeWakeup(db, "a", row.leaseToken, { nextDueAt: at(7000), failed: false, now: NOW });
    expect((await load())[0]?.dueAt).toEqual(at(5000));
    const next = await claim(at(5000));
    await completeWakeup(db, "a", next.leaseToken, {
      nextDueAt: null,
      failed: false,
      now: at(5000),
    });
    expect(await load()).toEqual([]);
    await requestDispatch(db, "a", { now: at(5001) });
    expect((await claim(at(5001))).seq).toBe(1);
  });

  it("stores waiting dependencies without seq/due demand and retains dormant rows", async () => {
    await addWaitingRuntime(db, "a", ["b", "a", "b"], { now: NOW });
    await addWaitingRuntime(db, "a", "b", { now: NOW });
    expect((await load())[0]).toMatchObject({ seq: 0, dueAt: null, waitingRuntimeIds: ["b"] });
    expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW })).toEqual([]);
    await requestDispatch(db, "a", { now: NOW });
    const row = await claim();
    await addWaitingRuntime(db, "a", ["b", "a"], { now: NOW });
    expect((await load())[0]).toMatchObject({ seq: 1, dueAt: null });
    await completeWakeup(db, "a", row.leaseToken, { nextDueAt: null, failed: false, now: NOW });
    expect((await load())[0]).toMatchObject({
      waitingRuntimeIds: ["b"],
      dueAt: null,
      leaseToken: null,
    });
    await db
      .update(schedulerWakeups)
      .set({ waitingRuntimeIds: [] })
      .where(eq(schedulerWakeups.runtimeId, "a"));
    await requestDispatch(db, "a", { now: NOW });
    const final = await claim();
    await completeWakeup(db, "a", final.leaseToken, { nextDueAt: null, failed: false, now: NOW });
    expect(await load()).toEqual([]);
  });

  it("backs off failures to 300s, gates earlier producer due, and resets attempts on success", async () => {
    let clock = NOW;
    for (const seconds of [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
      await db.update(runtimes).set({ connectionLeaseAt: clock }).where(eq(runtimes.id, "a"));
      if (clock === NOW) await requestDispatch(db, "a", { now: clock });
      const row = await claim(clock);
      await completeWakeup(db, "a", row.leaseToken, { nextDueAt: null, failed: true, now: clock });
      const next = new Date(clock.getTime() + seconds * 1000);
      expect((await load())[0]?.dueAt).toEqual(next);
      clock = next;
    }
    await db.update(runtimes).set({ connectionLeaseAt: clock }).where(eq(runtimes.id, "a"));
    const row = await claim(clock);
    await requestDispatch(db, "a", { now: clock });
    await completeWakeup(db, "a", row.leaseToken, { nextDueAt: null, failed: true, now: clock });
    const gated = new Date(clock.getTime() + 300_000);
    expect((await load())[0]?.dueAt).toEqual(gated);
    expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now: clock })).toEqual(
      [],
    );
    await db.update(runtimes).set({ connectionLeaseAt: gated }).where(eq(runtimes.id, "a"));
    const retry = await claim(gated);
    await completeWakeup(db, "a", retry.leaseToken, {
      nextDueAt: new Date(gated.getTime() + 5000),
      failed: false,
      now: gated,
    });
    expect((await load())[0]).toMatchObject({
      attempts: 0,
      retryNotBefore: null,
      retryLastError: null,
      dueAt: new Date(gated.getTime() + 5000),
    });
  });

  it.each([0, -1, 1.5, Number.NaN])(
    "refuses invalid limit %s even with no local sessions",
    async (limit) => {
      await expect(claimDueWakeups(db, { localSessions: [], limit, now: NOW })).rejects.toThrow(
        RangeError,
      );
    },
  );
});

it("keeps reconnect demand behind backoff and gates connection-mismatch reclaim", async () => {
  await requestDispatch(db, "a", { now: NOW });
  const first = await claim();
  await completeWakeup(db, "a", first.leaseToken, { failed: true, nextDueAt: null, now: NOW });
  await db
    .update(runtimes)
    .set({ activeConnectionId: "reconnected", activeConnectionSeq: 2 })
    .where(eq(runtimes.id, "a"));
  await db.transaction(async (tx) => {
    await requestDispatch(tx, "a", { now: NOW });
    await requestDispatch(tx, "a", { now: NOW });
  });
  const localSessions = [{ runtimeId: "a", connectionId: "reconnected", activeConnectionSeq: 2 }];
  expect(await claimDueWakeups(db, { localSessions, limit: 1, now: NOW })).toEqual([]);
  expect((await load())[0]).toMatchObject({
    attempts: 1,
    dueAt: at(1000),
    retryNotBefore: at(1000),
  });
  await db
    .update(schedulerWakeups)
    .set({
      leaseToken: "old",
      leaseUntil: at(60000),
      claimedConnectionId: "a-connection",
      claimedConnectionSeq: 1,
    })
    .where(eq(schedulerWakeups.runtimeId, "a"));
  expect(await claimDueWakeups(db, { localSessions, limit: 1, now: at(999) })).toEqual([]);
  const [next] = await claimDueWakeups(db, { localSessions, limit: 1, now: at(1000) });
  expect(next).toMatchObject({ attempts: 1, retryNotBefore: at(1000), claimedConnectionSeq: 2 });
});

it("never exhausts heartbeat retries after 24h", async () => {
  const later = at(25 * 60 * 60 * 1000);
  await db.update(runtimes).set({ connectionLeaseAt: later }).where(eq(runtimes.id, "a"));
  await requestDispatch(db, "a", { now: later });
  await db
    .update(schedulerWakeups)
    .set({ attempts: 1000 })
    .where(eq(schedulerWakeups.runtimeId, "a"));
  const first = await claim(later);
  await completeWakeup(db, "a", first.leaseToken, { failed: true, nextDueAt: null, now: later });
  expect((await load())[0]).toMatchObject({
    attempts: 1001,
    retryNotBefore: new Date(later.getTime() + 300000),
    dueAt: new Date(later.getTime() + 300000),
  });
});

it("interrupted releases only its token and keeps the episode and producer demand", async () => {
  await requestDispatch(db, "a", { now: NOW });
  const first = await claim();
  await db
    .update(schedulerWakeups)
    .set({ attempts: 7, retryNotBefore: at(5000), retryLastError: "prior failure" })
    .where(eq(schedulerWakeups.runtimeId, "a"));
  await requestDispatch(db, "a", { now: NOW });
  expect(
    await completeWakeup(db, "a", "stale", {
      failed: true,
      interrupted: true,
      nextDueAt: null,
      now: NOW,
    }),
  ).toBe(false);
  await completeWakeup(db, "a", first.leaseToken, {
    failed: true,
    interrupted: true,
    nextDueAt: null,
    now: NOW,
  });
  expect((await load())[0]).toMatchObject({
    seq: 2,
    attempts: 7,
    retryNotBefore: at(5000),
    retryLastError: "prior failure",
    dueAt: at(5000),
    leaseToken: null,
  });
});

it("recovers a same-session expired claim as one heartbeat failure", async () => {
  await requestDispatch(db, "a", { now: NOW });
  await claim();
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: at(60001) })
    .where(eq(runtimes.id, "a"));
  expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now: at(60001) })).toEqual(
    [],
  );
  expect((await load())[0]).toMatchObject({
    attempts: 1,
    retryNotBefore: at(61001),
    leaseToken: null,
  });
  expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now: at(60001) })).toEqual(
    [],
  );
  expect((await claim(at(61001))).attempts).toBe(1);
});
