import { registerDueWorkPoll, wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { AppDb } from "@/server/db/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { disableTransactionJit, withoutJit } from "@/server/db/jit";
import {
  collectPostcommitPublication,
  collectPrecommitPreparation,
  collectReceiptFinalization,
  withDispatchCollection,
  withPostcommitPublicationAuthority,
} from "@/server/scheduler/dispatch-collection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runtimes, schedulerWakeups } from "@/server/db/schema";
import { requestDispatch, claimDueWakeups, assertWakeupLease } from "@/server/scheduler/wakeups";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
  type LoggedQuery,
} from "../helpers/db";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let queries: LoggedQuery[];
beforeEach(async () => {
  ({ pglite } = await createTestDatabase());
  ({ db, queries } = observeTestDatabase(pglite));
  for (const id of ["a", "b", "c"]) await seedSchedulerRuntime(db, id);
  queries.length = 0;
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});
const writes = () =>
  queries.filter((query) => query.sql.startsWith('insert into "scheduler_wakeups"'));
const rows = () => db.select().from(schedulerWakeups).orderBy(schedulerWakeups.runtimeId);

it("inherits transaction-local JIT disable across nested savepoints with one SET", async () => {
  await withoutJit(db, async (tx) => {
    await disableTransactionJit(tx);
    await tx.transaction(async (nested) => {
      await disableTransactionJit(nested);
      await nested.transaction((inner) => disableTransactionJit(inner));
    });
  });
  expect(queries.filter((query) => query.sql === "SET LOCAL jit = off")).toHaveLength(1);
});

it("reapplies JIT disable after a savepoint-local SET rolls back", async () => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL jit = on`);
    await expect(
      tx.transaction(async (nested) => {
        await disableTransactionJit(nested);
        expect((await nested.execute<{ jit: string }>(sql`SHOW jit`)).rows[0]?.jit).toBe("off");
        throw new Error("discard JIT setting");
      }),
    ).rejects.toThrow("discard JIT setting");
    expect((await tx.execute<{ jit: string }>(sql`SHOW jit`)).rows[0]?.jit).toBe("on");
    await disableTransactionJit(tx);
    expect((await tx.execute<{ jit: string }>(sql`SHOW jit`)).rows[0]?.jit).toBe("off");
    await tx.transaction((nested) => disableTransactionJit(nested));
  });
  expect(queries.filter((query) => query.sql === "SET LOCAL jit = off")).toHaveLength(2);
});

it("collects reverse-order requests into one ordered batch and keeps each runtime's earliest deadline", async () => {
  await db.transaction(async (tx) => {
    await requestDispatch(tx, "c", { dueAt: at(3000), now: NOW });
    await requestDispatch(tx, ["b", "a"], { dueAt: at(2000), now: NOW });
    await requestDispatch(tx, "c", { dueAt: at(1000), now: NOW });
    expect(await tx.select().from(schedulerWakeups)).toEqual([]);
  });
  expect(writes()).toHaveLength(1);
  expect(
    writes()[0]?.params.filter((value) => value === "a" || value === "b" || value === "c"),
  ).toEqual(["a", "b", "c"]);
  expect((await rows()).map((row) => [row.runtimeId, row.seq, row.dueAt])).toEqual([
    ["a", 1, at(2000)],
    ["b", 1, at(2000)],
    ["c", 2, at(1000)],
  ]);
});

it("restores a rolled-back savepoint and merges a released nested savepoint", async () => {
  await db.transaction(async (tx) => {
    await requestDispatch(tx, "b", { dueAt: at(4000), now: NOW });
    await expect(
      tx.transaction(async (nested) => {
        await requestDispatch(nested, ["a", "b"], { now: NOW });
        throw new Error("discard savepoint");
      }),
    ).rejects.toThrow("discard savepoint");
    await tx.transaction(async (nested) => {
      await nested.transaction((inner) => requestDispatch(inner, "c", { now: NOW }));
    });
  });
  expect(writes()).toHaveLength(1);
  expect((await rows()).map((row) => [row.runtimeId, row.seq, row.dueAt])).toEqual([
    ["b", 1, at(4000)],
    ["c", 1, NOW],
  ]);
});

it("drops the entire collection when the root body throws", async () => {
  await expect(
    db.transaction(async (tx) => {
      await requestDispatch(tx, ["c", "a"], { now: NOW });
      throw new Error("discard root");
    }),
  ).rejects.toThrow("discard root");
  expect(writes()).toEqual([]);
  expect(await rows()).toEqual([]);
});

it("includes an intermediate lease row in the ordered batch before the final assertion and rejects late demand", async () => {
  await requestDispatch(db, "b", { now: NOW });
  const [claim] = await claimDueWakeups(db, {
    localSessions: [{ runtimeId: "b", connectionId: "b-connection", activeConnectionSeq: 1 }],
    limit: 1,
    now: NOW,
  });
  if (!claim) throw new Error("missing B lease");
  queries.length = 0;
  await db.transaction(async (tx) => {
    await requestDispatch(tx, ["c", "a"], { now: NOW });
    await assertWakeupLease(tx, "b", claim.leaseToken, { now: NOW });
    await expect(requestDispatch(tx, "a", { now: NOW })).rejects.toThrow(
      "Dispatch requested after final wakeup lock",
    );
  });
  expect(writes()).toHaveLength(1);
  expect(
    writes()[0]?.params.filter((value) => value === "a" || value === "b" || value === "c"),
  ).toEqual(["a", "b", "c"]);
  expect(
    (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "b")))[0],
  ).toMatchObject({ seq: claim.seq, dueAt: null, leaseToken: claim.leaseToken });
});

it("writes demand immediately on a root handle", async () => {
  await requestDispatch(db, ["c", "a"], { now: NOW });
  expect(writes()).toHaveLength(1);
  expect((await rows()).map((row) => row.runtimeId)).toEqual(["a", "c"]);
});

it("shares transaction demand across separately loaded server modules", async () => {
  await db.transaction(async (tx) => {
    await requestDispatch(tx, "c", { now: NOW });
    vi.resetModules();
    const duplicate = await import("@/server/scheduler/wakeups");
    await duplicate.requestDispatch(tx, "a", { now: NOW });
    expect(await tx.select().from(schedulerWakeups)).toEqual([]);
  });
  expect(writes()).toHaveLength(1);
  expect((await rows()).map((row) => row.runtimeId)).toEqual(["a", "c"]);
});

it("drops collected demand for a runtime deleted by the owner transaction", async () => {
  await db.transaction(async (tx) => {
    await requestDispatch(tx, ["b", "a"], { now: NOW });
    await tx.delete(runtimes).where(eq(runtimes.id, "b"));
  });
  expect(writes()).toHaveLength(1);
  expect((await rows()).map((row) => row.runtimeId)).toEqual(["a"]);
});

it("retains the foreign-key error for a nonexistent runtime on a plain root handle", async () => {
  await expect(requestDispatch(db, "missing", { now: NOW })).rejects.toMatchObject({
    cause: { code: "23503" },
  });
  expect(await rows()).toEqual([]);
});

it("preserves one collector when a decorated root database is installed again", async () => {
  const decorated = withDispatchCollection(new Proxy(db, {}));
  await decorated.transaction(async (tx) => {
    await requestDispatch(tx, "c", { now: NOW });
    await tx.transaction((inner) => requestDispatch(inner, "a", { now: NOW }));
  });
  await db.transaction((tx) => requestDispatch(tx, "b", { now: NOW }));
  expect(writes()).toHaveLength(2);
  expect((await rows()).map((row) => [row.runtimeId, row.seq])).toEqual([
    ["a", 1],
    ["b", 1],
    ["c", 1],
  ]);
});

it("publishes once after the outer commit and sees committed rows", async () => {
  const publish = vi.fn(async (root: AppDb) => {
    expect((await root.select().from(schedulerWakeups)).map((row) => row.runtimeId)).toEqual(["a"]);
  });
  await db.transaction(async (tx) => {
    await requestDispatch(tx, "a", { now: NOW });
    expect(collectPostcommitPublication(tx, "event:a", publish)).toBe(true);
    await tx.transaction((nested) => {
      expect(collectPostcommitPublication(nested, "event:a", publish)).toBe(true);
      expect(publish).not.toHaveBeenCalled();
      return Promise.resolve();
    });
    expect(publish).not.toHaveBeenCalled();
  });
  expect(publish).toHaveBeenCalledExactlyOnceWith(db);
});

it("discards rolled-back savepoint publications and keeps the root publication", async () => {
  const publish = vi.fn(() => Promise.resolve());
  const rolledBack = vi.fn(() => Promise.resolve());
  await db.transaction(async (tx) => {
    collectPostcommitPublication(tx, "event:root", publish);
    await expect(
      tx.transaction((nested) => {
        collectPostcommitPublication(nested, "event:rollback", rolledBack);
        throw new Error("rollback publication savepoint");
      }),
    ).rejects.toThrow("rollback publication savepoint");
  });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(rolledBack).not.toHaveBeenCalled();
});

it("discards outer rollback publications and rejects collection on a root handle", async () => {
  const publish = vi.fn(() => Promise.resolve());
  expect(collectPostcommitPublication(db, "event:outside", publish)).toBe(false);
  await expect(
    db.transaction((tx) => {
      collectPostcommitPublication(tx, "event:rollback", publish);
      throw new Error("rollback root publication");
    }),
  ).rejects.toThrow("rollback root publication");
  expect(publish).not.toHaveBeenCalled();
});

it("retains scoped session authority through savepoints and restores the outer publication scope", async () => {
  const authority = sessionAuthority("a", "session-a", 1);
  const fenced = vi.fn(() => Promise.resolve());
  const unfenced = vi.fn(() => Promise.resolve());
  const prepared = vi.fn(() => Promise.resolve());
  await db.transaction(async (tx) => {
    await withPostcommitPublicationAuthority(tx, authority, async () => {
      await tx.transaction((nested) => {
        collectPostcommitPublication(nested, "event:fenced", fenced);
        collectPrecommitPreparation(nested, "prepare:fenced", (ownerTx) => {
          collectPostcommitPublication(ownerTx, "event:prepared-fenced", prepared);
          return Promise.resolve();
        });
        return Promise.resolve();
      });
    });
    collectPostcommitPublication(tx, "event:unfenced", unfenced);
    expect(fenced).not.toHaveBeenCalled();
  });
  expect(fenced).toHaveBeenCalledExactlyOnceWith(db, authority);
  expect(prepared).toHaveBeenCalledExactlyOnceWith(db, authority);
  expect(unfenced).toHaveBeenCalledExactlyOnceWith(db);
});

it("prepares final owner state only at outer commit and discards rollback preparations", async () => {
  const prepare = vi.fn(async (tx: AppDbOrTx, root: AppDb) => {
    expect(root).toBe(db);
    expect((await tx.select().from(runtimes).where(eq(runtimes.id, "a")))[0]?.name).toBe(
      "final owner",
    );
    collectPostcommitPublication(tx, "prepared", publish);
  });
  const publish = vi.fn(() => Promise.resolve());
  const discarded = vi.fn(() => Promise.resolve());
  expect(collectPrecommitPreparation(db, "outside", discarded)).toBe(false);
  await db.transaction(async (tx) => {
    collectPrecommitPreparation(tx, "final-owner", prepare);
    await expect(
      tx.transaction((nested) => {
        collectPrecommitPreparation(nested, "discarded", discarded);
        throw new Error("savepoint rollback");
      }),
    ).rejects.toThrow("savepoint rollback");
    await tx.transaction(async (nested) => {
      collectPrecommitPreparation(nested, "final-owner", prepare);
      await nested.update(runtimes).set({ name: "final owner" }).where(eq(runtimes.id, "a"));
      await requestDispatch(nested, "a", { now: NOW });
    });
    expect(prepare).not.toHaveBeenCalled();
  });
  expect(prepare).toHaveBeenCalledOnce();
  expect(publish).toHaveBeenCalledOnce();
  expect(discarded).not.toHaveBeenCalled();
  await expect(
    db.transaction((tx) => {
      collectPrecommitPreparation(tx, "root-rollback", discarded);
      throw new Error("root rollback");
    }),
  ).rejects.toThrow("root rollback");
  expect(discarded).not.toHaveBeenCalled();
});

it("finalizes receipts after all owner preparations, before wakeups, and restores savepoint registrations", async () => {
  const order: string[] = [];
  const discarded = vi.fn(() => Promise.resolve());
  expect(collectReceiptFinalization(db, "a", "outside", discarded)).toBe(false);
  await db.transaction(async (tx) => {
    collectReceiptFinalization(tx, "b", "receipt", async (ownerTx) => {
      expect((await ownerTx.select().from(runtimes).where(eq(runtimes.id, "a")))[0]?.name).toBe(
        "prepared",
      );
      expect(writes()).toHaveLength(0);
      order.push("b");
    });
    await expect(
      tx.transaction((nested) => {
        collectReceiptFinalization(nested, "a", "discard", discarded);
        throw new Error("discard finalizer");
      }),
    ).rejects.toThrow("discard finalizer");
    await tx.transaction((nested) => {
      collectReceiptFinalization(nested, "a", "receipt", () => {
        order.push("a");
        return Promise.resolve();
      });
      return Promise.resolve();
    });
    collectPrecommitPreparation(tx, "owner", async (ownerTx) => {
      await ownerTx.update(runtimes).set({ name: "prepared" }).where(eq(runtimes.id, "a"));
      order.push("owner");
    });
    await requestDispatch(tx, "a", { now: NOW });
    expect(order).toEqual([]);
  });
  expect(order).toEqual(["owner", "a", "b"]);
  expect(discarded).not.toHaveBeenCalled();
  expect(writes()).toHaveLength(1);
});

it("rolls back owner writes and preceding finalizers when finalization fails", async () => {
  const publish = vi.fn(() => Promise.resolve());
  await expect(
    db.transaction(async (tx) => {
      await tx.update(runtimes).set({ name: "uncommitted owner" }).where(eq(runtimes.id, "a"));
      collectPostcommitPublication(tx, "no-publication", publish);
      collectReceiptFinalization(tx, "a", "first", async (ownerTx) => {
        await ownerTx
          .update(runtimes)
          .set({ name: "uncommitted receipt" })
          .where(eq(runtimes.id, "b"));
      });
      collectReceiptFinalization(tx, "b", "second", () => {
        throw new Error("finalization failure");
      });
      await requestDispatch(tx, "a", { now: NOW });
    }),
  ).rejects.toThrow("finalization failure");
  expect((await db.select().from(runtimes).where(eq(runtimes.id, "a")))[0]?.name).toBe("a");
  expect((await db.select().from(runtimes).where(eq(runtimes.id, "b")))[0]?.name).toBe("b");
  expect(await rows()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

it("runs due-work wakes after the root commits, not on root or savepoint rollback", async () => {
  const name = "test-post-commit-wake";
  let driverCommitted = false;
  const transaction = pglite.transaction.bind(pglite);
  const driver = vi.spyOn(pglite, "transaction").mockImplementation(async (callback) => {
    const result = await transaction(callback);
    driverCommitted = true;
    return result;
  });
  const resume = vi.fn(() => driverCommitted);
  const remove = registerDueWorkPoll(name, () => Promise.resolve(), resume);
  try {
    await expect(
      db.transaction(() => {
        wakeDueWorkJobs([name]);
        expect(resume).not.toHaveBeenCalled();
        throw new Error("root rollback");
      }),
    ).rejects.toThrow("root rollback");
    await db.transaction(async (tx) => {
      await expect(
        tx.transaction(() => {
          wakeDueWorkJobs([name]);
          throw new Error("savepoint rollback");
        }),
      ).rejects.toThrow("savepoint rollback");
    });
    expect(resume).not.toHaveBeenCalled();
    driverCommitted = false;
    await db.transaction(() => {
      wakeDueWorkJobs([name]);
      expect(resume).not.toHaveBeenCalled();
      return Promise.resolve();
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveLastReturnedWith(true);
    wakeDueWorkJobs([name]);
    expect(resume).toHaveBeenCalledTimes(2);
  } finally {
    remove();
    driver.mockRestore();
  }
});
