import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { seedAccount } from "../helpers/secrets";
import { RUNTIME_CONNECTION_LEASE_TTL_SECONDS } from "@/server/runtime/connection-lease";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes, schedulerWakeups } from "@/server/db/schema";
import {
  assertWakeupLease,
  claimDueWakeups,
  completeWakeup,
  renewWakeupLease,
  requestDispatch,
  WakeupLeaseLostError,
} from "@/server/scheduler/wakeups";
import { claimDueRows, completeDueRow } from "@/server/scheduler/due-work";
import { connectedRuntimeIdsDb, isRuntimeConnectedDb } from "@/server/runtime/presence";
import {
  localReadySessions,
  markRuntimeReady,
  markRuntimeUnready,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { markReconciledRuntimeReady } from "@/server/runtime/signals/handshake";
import { sessionAuthority, type SessionAuthority } from "@/server/runtime/session-authority";

import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { activeAgentsSignal, testSignalContext } from "../helpers/runtime-signal";
import { handleRuntimeSignal } from "@/server/runtime/signals";

vi.mock("@/server/engine/user-signals", () => ({
  publishForRuntime: vi.fn(),
  publishRoleChanged: vi.fn(),
}));

const now = new Date("2030-01-02T10:00:00Z");
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let runtimeId: string;
const session = () => ({ runtimeId, connectionId: "connection-1", activeConnectionSeq: 1 });
const claim = (at = now) => claimDueWakeups(db, { localSessions: [session()], limit: 1, now: at });

beforeEach(async () => {
  resetRuntimeConnectionsForTests();
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: "wake-account", slug: "wake-account" });
  ({ runtimeId } = await createTestRuntime(db, {
    accountId: "wake-account",
    assigneeUserId: "wake-owner",
  }));
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: "connection-1",
      activeConnectionSeq: 1,
      connectionLeaseAt: now,
    })
    .where(eq(runtimes.id, runtimeId));
});
afterEach(async () => {
  resetRuntimeConnectionsForTests();
  await destroyTestDatabase(pglite);
});

const columns = () => ({
  table: runtimes,
  idColumn: runtimes.id,
  dueColumn: runtimes.safetyCheckAt,
  retryAttemptsColumn: runtimes.safetyRetryAttempts,
  retryNotBeforeColumn: runtimes.safetyRetryNotBefore,
  retryLastErrorColumn: runtimes.safetyRetryLastError,
  claimTokenColumn: runtimes.claimToken,
  claimUntilColumn: runtimes.claimUntil,
  rowLock: "update" as const,
});

describe("durable scheduler foundation", () => {
  it("merges leased producer demand and keeps dormant waiting dependencies", async () => {
    await db.transaction((tx) => requestDispatch(tx, [runtimeId, null, runtimeId], { now }));
    const [first] = await claim();
    expect(first?.seq).toBe(1);
    expect(first?.dueAt).toBeNull();
    if (!first) throw new Error("missing claim");
    await expect(
      db.transaction(async (tx) => {
        await requestDispatch(tx, runtimeId, { now });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await db.transaction((tx) =>
      requestDispatch(tx, runtimeId, { dueAt: new Date(now.getTime() + 5000), now }),
    );
    await completeWakeup(db, runtimeId, first.leaseToken, {
      failed: false,
      nextDueAt: new Date(now.getTime() + 10_000),
      now,
    });
    const [row] = await db.select().from(schedulerWakeups);
    expect(row?.seq).toBe(2);
    expect(row?.dueAt).toEqual(new Date(now.getTime() + 5000));
    expect(await claim(new Date(now.getTime() + 4999))).toEqual([]);
    const [second] = await claim(new Date(now.getTime() + 5000));
    if (!second) throw new Error("missing future claim");
    await db
      .update(schedulerWakeups)
      .set({ waitingRuntimeIds: ["waiting"] })
      .where(eq(schedulerWakeups.runtimeId, runtimeId));
    await completeWakeup(db, runtimeId, second.leaseToken, { failed: false, nextDueAt: null, now });
    const [dormant] = await db.select().from(schedulerWakeups);
    expect(dormant?.dueAt).toBeNull();
    expect(dormant?.waitingRuntimeIds).toEqual(["waiting"]);
    expect(dormant?.seq).toBe(2);
  });

  it("recovers an expired lease without producer demand and fences replaced sessions", async () => {
    await db.transaction((tx) => requestDispatch(tx, runtimeId, { now }));
    const [first] = await claim();
    if (!first) throw new Error("missing claim");
    const future = new Date(now.getTime() + 61_000);
    await db.update(runtimes).set({ connectionLeaseAt: future }).where(eq(runtimes.id, runtimeId));
    expect(await claim(future)).toEqual([]);
    const [reclaimed] = await claim(new Date(future.getTime() + 1000));
    expect(reclaimed?.leaseToken).not.toBe(first.leaseToken);
    expect(
      await completeWakeup(db, runtimeId, first.leaseToken, {
        failed: false,
        nextDueAt: null,
        now: future,
      }),
    ).toBe(false);
    if (!reclaimed) throw new Error("missing expired claim");
    await db
      .update(runtimes)
      .set({ activeConnectionId: "connection-2", activeConnectionSeq: 2 })
      .where(eq(runtimes.id, runtimeId));
    expect(await renewWakeupLease(db, runtimeId, reclaimed.leaseToken, { now: future })).toBe(
      false,
    );
    const [replacement] = await claimDueWakeups(db, {
      localSessions: [{ runtimeId, connectionId: "connection-2", activeConnectionSeq: 2 }],
      limit: 1,
      now: new Date(future.getTime() + 1000),
    });
    expect(replacement?.leaseToken).not.toBe(reclaimed.leaseToken);
    await expect(
      db.transaction((tx) =>
        assertWakeupLease(tx, runtimeId, reclaimed.leaseToken, { now: future }),
      ),
    ).rejects.toBeInstanceOf(WakeupLeaseLostError);
  });

  it("uses injected time for failure backoff and DB presence", async () => {
    expect(await connectedRuntimeIdsDb(db, { now })).toEqual([runtimeId]);
    expect(
      await isRuntimeConnectedDb(db, runtimeId, {
        now: new Date(now.getTime() + RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000),
      }),
    ).toBe(false);
    await db.transaction((tx) => requestDispatch(tx, runtimeId, { now }));
    const [first] = await claim();
    if (!first) throw new Error("missing claim");
    await completeWakeup(db, runtimeId, first.leaseToken, { failed: true, nextDueAt: null, now });
    const [row] = await db.select().from(schedulerWakeups);
    expect(row?.attempts).toBe(1);
    expect(row?.dueAt).toEqual(new Date(now.getTime() + 1000));
    expect(await claim(new Date(now.getTime() + 999))).toEqual([]);
    const [retry] = await claim(new Date(now.getTime() + 1000));
    if (!retry) throw new Error("missing retry claim");
    await completeWakeup(db, runtimeId, retry.leaseToken, { failed: false, nextDueAt: null, now });
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
  });

  it("claims typed due rows and preserves mid-run producer writes through completion", async () => {
    await db.update(runtimes).set({ safetyCheckAt: now }).where(eq(runtimes.id, runtimeId));
    const [first] = await claimDueRows(db, { ...columns(), limit: 1, now });
    expect(first?.claimUntil).toBeInstanceOf(Date);
    expect(first?.safetyCheckAt).toBeNull();
    if (!first?.claimToken) throw new Error("missing due claim");
    expect(await claimDueRows(db, { ...columns(), limit: 1, now })).toEqual([]);
    await db
      .update(runtimes)
      .set({ safetyCheckAt: new Date(now.getTime() + 1000) })
      .where(eq(runtimes.id, runtimeId));
    expect(
      await completeDueRow(db, {
        ...columns(),
        id: runtimeId,
        token: "wrong",
        nextDueAt: null,
        now,
      }),
    ).toBe(false);
    expect(
      await completeDueRow(db, {
        ...columns(),
        id: runtimeId,
        token: first.claimToken,
        nextDueAt: new Date(now.getTime() + 5000),
        now,
      }),
    ).toBe(true);
    const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    expect(row?.safetyCheckAt).toEqual(new Date(now.getTime() + 1000));
    expect(row?.claimToken).toBeNull();
    const [retry] = await claimDueRows(db, {
      ...columns(),
      limit: 1,
      now: new Date(now.getTime() + 1000),
    });
    if (!retry?.claimToken) throw new Error("missing retry");
    expect(
      await claimDueRows(db, {
        ...columns(),
        limit: 1,
        now: new Date(now.getTime() + 62_000),
      }),
    ).toEqual([]);
    const [expired] = await claimDueRows(db, {
      ...columns(),
      limit: 1,
      now: new Date(now.getTime() + 63_000),
    });
    expect(expired?.claimToken).toBeTruthy();
    expect(expired?.claimToken).not.toBe(retry.claimToken);
    expect(
      await completeDueRow(db, {
        ...columns(),
        id: runtimeId,
        token: retry.claimToken,
        nextDueAt: null,
        now,
      }),
    ).toBe(false);
  });

  it("keeps an obsolete ActiveAgents snapshot unready through the signal handler", async () => {
    const authority = sessionAuthority(runtimeId, "connection-1", 1);
    const snapshot = activeAgentsSignal([], "connection-1");
    await setRuntimeStateStream(db, runtimeId, {
      epoch: snapshot.streamEpoch,
      sequence: snapshot.stateSequenceHighWater + 1,
    });
    await handleRuntimeSignal(
      snapshot,
      testSignalContext({
        runtimeId,
        connectionId: "connection-1",
        sessionAuthority: authority,
        isSocketValid: () => true,
      }),
    );
    expect(localReadySessions()).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    const [runtime] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(runtime?.sequence).toBe(snapshot.stateSequenceHighWater + 1);
  });

  it("clears exact local readiness if the connect-wakeup transaction rolls back", async () => {
    const authority = sessionAuthority(runtimeId, "connection-1", 1);
    await setRuntimeStateStream(db, runtimeId, { epoch: "epoch", sequence: 3 });
    const rollbackAuthority: SessionAuthority = {
      ...authority,
      runFenced: (database, fn) =>
        database.transaction(async (tx) => {
          await authority.assertHeld(tx);
          await fn(tx);
          expect(localReadySessions()).toEqual([session()]);
          throw new Error("commit failed");
        }),
    };
    await expect(
      markReconciledRuntimeReady(
        db,
        rollbackAuthority,
        { connectionId: "connection-1", streamEpoch: "epoch", stateSequenceHighWater: 3 },
        testSignalContext({ isSocketValid: () => true }),
      ),
    ).rejects.toThrow("commit failed");
    expect(localReadySessions()).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
  });

  it("marks only reconciled accepted sessions ready and ignores old closes", async () => {
    const authority = sessionAuthority(runtimeId, "connection-1", 1);
    const ctx = testSignalContext({ isSocketValid: () => true });
    const blockedAt = new Date("2030-01-02T09:00:00Z");
    await db
      .update(runtimes)
      .set({ usageProbeBlockedAt: blockedAt, usageProbeSentSeq: 4, usageProbeSeq: 4 })
      .where(eq(runtimes.id, runtimeId));
    const usageProbe = async () => {
      const [row] = await db
        .select({
          blockedAt: runtimes.usageProbeBlockedAt,
          sentSeq: runtimes.usageProbeSentSeq,
          seq: runtimes.usageProbeSeq,
        })
        .from(runtimes)
        .where(eq(runtimes.id, runtimeId));
      return row;
    };
    expect(localReadySessions()).toEqual([]);
    await markReconciledRuntimeReady(
      db,
      authority,
      { connectionId: "connection-1", streamEpoch: "epoch", stateSequenceHighWater: 3 },
      ctx,
    );
    expect(localReadySessions()).toEqual([]);
    expect(await db.select().from(schedulerWakeups)).toEqual([]);
    await setRuntimeStateStream(db, runtimeId, { epoch: "epoch", sequence: 3 });
    await markReconciledRuntimeReady(
      db,
      authority,
      { connectionId: "connection-1", streamEpoch: "epoch", stateSequenceHighWater: 2 },
      ctx,
    );
    expect(localReadySessions()).toEqual([]);
    // An unreconciled session leaves the usage-probe block and its witness.
    expect(await usageProbe()).toEqual({ blockedAt, sentSeq: 4, seq: 4 });
    await markReconciledRuntimeReady(
      db,
      authority,
      { connectionId: "connection-1", streamEpoch: "epoch", stateSequenceHighWater: 3 },
      ctx,
    );
    expect(localReadySessions()).toEqual([session()]);
    expect(await usageProbe()).toEqual({ blockedAt: null, sentSeq: null, seq: 5 });
    // A resnapshot on the already-ready session keeps a block set since.
    await db
      .update(runtimes)
      .set({ usageProbeBlockedAt: blockedAt, usageProbeSentSeq: 5 })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(db, runtimeId, { epoch: "epoch", sequence: 4 });
    expect(
      await markReconciledRuntimeReady(
        db,
        authority,
        { connectionId: "connection-1", streamEpoch: "epoch", stateSequenceHighWater: 4 },
        ctx,
      ),
    ).toBe(true);
    expect(await usageProbe()).toEqual({ blockedAt, sentSeq: 5, seq: 5 });
    markRuntimeReady(runtimeId, "connection-2", 2);
    markRuntimeUnready(runtimeId, "connection-1", 1);
    expect(localReadySessions()[0]?.connectionId).toBe("connection-2");
    markRuntimeUnready(runtimeId, "connection-2", 2);
    expect(localReadySessions()).toEqual([]);
  });
});

it("runs independent job polls while a claimed item holds its only slot", async () => {
  const { registerDueWorkJob, startDueWorkRunner } = await import("@/server/scheduler/due-work");
  vi.useFakeTimers();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slowClaim = vi.fn().mockResolvedValueOnce([1]).mockResolvedValue([]);
  const fastClaim = vi.fn().mockResolvedValue([1]);
  const slowComplete = vi.fn().mockResolvedValue(undefined);
  const fastComplete = vi.fn().mockResolvedValue(undefined);
  const unregisterSlow = registerDueWorkJob({
    planCases: () => [],
    name: "foundation-slow",
    pollMs: 1000,
    concurrency: 1,
    claim: slowClaim,
    run: async () => {
      await gate;
      return { next: null };
    },
    complete: slowComplete,
  });
  const unregisterFast = registerDueWorkJob({
    planCases: () => [],
    name: "foundation-fast",
    pollMs: 1000,
    concurrency: 1,
    claim: fastClaim,
    run: () => Promise.resolve({ next: null }),
    complete: fastComplete,
  });
  const runner = startDueWorkRunner(db, { now: () => new Date() });
  try {
    await runner.poll();
    await vi.advanceTimersByTimeAsync(3000);
    expect(slowClaim).toHaveBeenCalledTimes(1);
    expect(fastClaim.mock.calls.length).toBeGreaterThan(1);
    expect(slowComplete).not.toHaveBeenCalled();
    expect(fastComplete).toHaveBeenCalled();
    release?.();
    await runner.stop();
    const count = fastClaim.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(fastClaim).toHaveBeenCalledTimes(count);
    expect(slowComplete).toHaveBeenCalledTimes(1);
  } finally {
    release?.();
    await runner.stop();
    unregisterSlow();
    unregisterFast();
    vi.useRealTimers();
  }
});
