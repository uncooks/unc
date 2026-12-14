import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { RUNTIME_CONNECTION_LEASE_TTL_SECONDS } from "@/server/runtime/connection-lease";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes, schedulerWakeups, schedulerServiceWakeups } from "@/server/db/schema";
import { connectedRuntimeIdsDb, isRuntimeConnectedDb } from "@/server/runtime/presence";
import {
  localReadySessions,
  markRuntimeReady,
  markRuntimeUnready,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { markReconciledRuntimeReady } from "@/server/runtime/signals/handshake";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { claimDueWakeups, requestDispatch } from "@/server/scheduler/wakeups";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { testSignalContext } from "../helpers/runtime-signal";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

vi.mock("@/server/engine/user-signals", () => ({
  publishForRuntime: vi.fn(),
  publishRoleChanged: vi.fn(),
}));
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  resetRuntimeConnectionsForTests();
  ({ db, pglite } = await createTestDatabase());
  await seedSchedulerRuntime(db, "a");
  await seedSchedulerRuntime(db, "b");
});
afterEach(async () => {
  resetRuntimeConnectionsForTests();
  await destroyTestDatabase(pglite);
});
const session = { runtimeId: "a", connectionId: "a-connection", activeConnectionSeq: 1 };

describe("durable presence and local reconciliation readiness", () => {
  it("reads foreign session presence without a local socket and fences the exact TTL boundary", async () => {
    expect(localReadySessions()).toEqual([]);
    expect(await connectedRuntimeIdsDb(db, { now: NOW })).toEqual(["a", "b"]);
    expect(
      await isRuntimeConnectedDb(db, "a", {
        now: at(RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000 - 1),
      }),
    ).toBe(true);
    expect(
      await isRuntimeConnectedDb(db, "a", { now: at(RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000) }),
    ).toBe(false);
    expect(await isRuntimeConnectedDb(db, "missing", { now: NOW })).toBe(false);
    expect(await connectedRuntimeIdsDb(db, { runtimeIds: [], now: NOW })).toEqual([]);
    expect(
      await connectedRuntimeIdsDb(db, { runtimeIds: ["b", "b", "missing"], now: NOW }),
    ).toEqual(["b"]);
  });

  it.each([
    { status: "disconnected" as const },
    { activeConnectionId: null },
    { connectionLeaseAt: null },
    { connectionLeaseAt: at(-RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000) },
  ])("rejects incomplete/offline/stale presence %j", async (patch) => {
    await db.update(runtimes).set(patch).where(eq(runtimes.id, "a"));
    expect(await isRuntimeConnectedDb(db, "a", { now: NOW })).toBe(false);
    await requestDispatch(db, "a", { now: NOW });
    const before = await db.select().from(schedulerWakeups);
    expect(await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW })).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual(before);
  });

  it("claims only the supplied exact ready session, leaving foreign wakeups untouched", async () => {
    await requestDispatch(db, ["a", "b"], { now: NOW });
    const beforeB = await db
      .select()
      .from(schedulerWakeups)
      .where(eq(schedulerWakeups.runtimeId, "b"));
    for (const localSessions of [
      [],
      [{ ...session, connectionId: "stale" }],
      [{ ...session, activeConnectionSeq: 0 }],
    ]) {
      expect(await claimDueWakeups(db, { localSessions, limit: 2, now: NOW })).toEqual([]);
    }
    const claimed = await claimDueWakeups(db, { localSessions: [session], limit: 2, now: NOW });
    expect(claimed.map((row) => row.runtimeId)).toEqual(["a"]);
    expect(
      await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "b")),
    ).toEqual(beforeB);
  });

  it("publishes readiness and a wakeup only for the exact committed snapshot", async () => {
    expect(
      (await db.select().from(runtimes).where(eq(runtimes.id, "a")))[0]?.worktreeSweepDueAt,
    ).toBeNull();
    const authority = sessionAuthority("a", session.connectionId, 1);
    const snapshot = {
      connectionId: session.connectionId,
      streamEpoch: "epoch",
      stateSequenceHighWater: 3,
    };
    const ctx = testSignalContext({ isSocketValid: () => true });
    await markReconciledRuntimeReady(db, authority, snapshot, ctx);
    expect(localReadySessions()).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    expect(await db.select().from(schedulerServiceWakeups)).toEqual([]);
    await setRuntimeStateStream(db, "a", { epoch: "epoch", sequence: 3 });
    for (const invalid of [
      { ...snapshot, connectionId: "foreign" },
      { ...snapshot, streamEpoch: "foreign" },
      { ...snapshot, stateSequenceHighWater: 2 },
      { connectionId: session.connectionId },
    ]) {
      await markReconciledRuntimeReady(db, authority, invalid, ctx);
      expect(localReadySessions()).toEqual([]);
      expect(await db.select().from(schedulerWakeups)).toEqual([]);
      expect(await db.select().from(schedulerServiceWakeups)).toEqual([]);
    }
    await markReconciledRuntimeReady(
      db,
      authority,
      snapshot,
      testSignalContext({ isSocketValid: () => false }),
    );
    await markReconciledRuntimeReady(
      db,
      authority,
      snapshot,
      testSignalContext({ isSessionAuthoritative: () => false }),
    );
    expect(localReadySessions()).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    expect(await db.select().from(schedulerServiceWakeups)).toEqual([]);
    await markReconciledRuntimeReady(db, authority, snapshot, ctx);
    expect(localReadySessions()).toEqual([session]);
    const [serviceWake] = await db.select().from(schedulerServiceWakeups);
    expect(serviceWake).toMatchObject({ runtimeId: "a", seq: 1 });
    expect(serviceWake?.dueAt).toBeInstanceOf(Date);
    expect(
      (await db.select().from(runtimes).where(eq(runtimes.id, "a")))[0]?.worktreeSweepDueAt,
    ).toBeInstanceOf(Date);
    expect(await db.select().from(schedulerWakeups)).toMatchObject([{ runtimeId: "a", seq: 1 }]);
  });

  it("rejects a reconciled snapshot whose durable session has been replaced", async () => {
    await db
      .update(runtimes)
      .set({
        activeConnectionId: "replacement",
        activeConnectionSeq: 2,
      })
      .where(eq(runtimes.id, "a"));
    await setRuntimeStateStream(db, "a", { epoch: "epoch", sequence: 3 });
    await markReconciledRuntimeReady(
      db,
      sessionAuthority("a", session.connectionId, 1),
      { connectionId: session.connectionId, streamEpoch: "epoch", stateSequenceHighWater: 3 },
      testSignalContext({ isSocketValid: () => true }),
    );
    expect(localReadySessions()).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
  });

  it.each(["socket", "session"] as const)(
    "rechecks %s validity before retrying a rolled-back readiness commit",
    async (invalidated) => {
      await setRuntimeStateStream(db, "a", { epoch: "epoch", sequence: 3 });
      const transaction = db.transaction.bind(db);
      let valid = true;
      let attempts = 0;
      const spy = vi.spyOn(db, "transaction").mockImplementation((run, config) =>
        transaction(async (tx) => {
          attempts += 1;
          await run(tx);
          expect(localReadySessions()).toEqual([session]);
          valid = false;
          throw Object.assign(new Error("readiness commit lock timeout"), { code: "55P03" });
        }, config),
      );
      try {
        await markReconciledRuntimeReady(
          db,
          sessionAuthority("a", session.connectionId, 1),
          {
            connectionId: session.connectionId,
            streamEpoch: "epoch",
            stateSequenceHighWater: 3,
          },
          testSignalContext({
            isSocketValid: () => invalidated !== "socket" || valid,
            isSessionAuthoritative: () => invalidated !== "session" || valid,
          }),
        );
        expect(attempts).toBe(1);
        expect(localReadySessions()).toEqual([]);
        expect(await db.select().from(schedulerWakeups)).toEqual([]);
        expect(await db.select().from(schedulerServiceWakeups)).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("keeps readiness unpublished when the authoritative wakeup transaction fails", async () => {
    await setRuntimeStateStream(db, "a", { epoch: "epoch", sequence: 3 });
    await pglite.exec(`
      CREATE FUNCTION reject_ready_wakeup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'ready wakeup rejected'; END; $$;
      CREATE TRIGGER reject_ready_wakeup_trigger BEFORE INSERT ON scheduler_wakeups
        FOR EACH ROW EXECUTE FUNCTION reject_ready_wakeup();
    `);
    try {
      await expect(
        markReconciledRuntimeReady(
          db,
          sessionAuthority("a", session.connectionId, 1),
          { connectionId: session.connectionId, streamEpoch: "epoch", stateSequenceHighWater: 3 },
          testSignalContext({ isSocketValid: () => true }),
        ),
      ).rejects.toThrow();
      expect(localReadySessions()).toEqual([]);
      expect(await db.select().from(schedulerWakeups)).toEqual([]);
    } finally {
      await pglite.exec(
        "DROP TRIGGER reject_ready_wakeup_trigger ON scheduler_wakeups; DROP FUNCTION reject_ready_wakeup();",
      );
    }
  });

  it("keeps replacement readiness through stale marks and old closes, and returns defensive copies", () => {
    markRuntimeReady("a", "a-connection", 1);
    markRuntimeReady("a", "replacement", 2);
    markRuntimeReady("a", "a-connection", 1);
    markRuntimeUnready("a", "a-connection", 1);
    markRuntimeUnready("a", "replacement", 1);
    expect(localReadySessions()).toEqual([
      { runtimeId: "a", connectionId: "replacement", activeConnectionSeq: 2 },
    ]);
    localReadySessions().pop();
    expect(localReadySessions()).toHaveLength(1);
    markRuntimeUnready("a", "replacement", 2);
    expect(localReadySessions()).toEqual([]);
  });
});
