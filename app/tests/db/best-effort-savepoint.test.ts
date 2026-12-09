import { DrizzleQueryError, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { describeDbError } from "@/server/db/error";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";

describe("bestEffortInSavepoint", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const accept = { isExpected: () => true };

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("rolls back an expected SQL failure, then commits the rest of the outer transaction", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`create temp table best_effort_savepoint_test (n integer)`);
        const result = await bestEffortInSavepoint(
          tx,
          "optional write",
          async (sp) => {
            await sp.execute(sql`insert into best_effort_savepoint_test values (1)`);
            await sp.execute(sql`select 1/0`);
          },
          { isExpected: (error) => describeDbError(error)?.code === "22012" },
        );
        expect(result).toEqual({ ok: false });
        await tx.execute(sql`insert into best_effort_savepoint_test values (2)`);
      });
      expect((await db.execute(sql`select n from best_effort_savepoint_test`)).rows).toEqual([
        { n: 2 },
      ]);
      expect(warn).toHaveBeenCalledWith(
        "[best-effort] optional write",
        expect.stringContaining("22012"),
      );
    } finally {
      warn.mockRestore();
      await db.execute(sql`drop table if exists pg_temp.best_effort_savepoint_test`);
    }
  });

  it("rethrows an unexpected callback failure with its original identity", async () => {
    const original = new Error("unexpected optional work failure");
    await expect(
      db.transaction((tx) =>
        bestEffortInSavepoint(tx, "unexpected", () => Promise.reject(original), {
          isExpected: () => false,
        }),
      ),
    ).rejects.toBe(original);
  });

  it.each(["40P01", "40001", "55P03", "23503", "25P02", "08006", "57P01", "ECONNRESET", undefined])(
    "propagates the driver error %s even when the matcher accepts it",
    async (code) => {
      const driver = Object.assign(new Error("driver error"), { code });
      const original = new DrizzleQueryError("select 1", [], driver);
      await expect(
        db.transaction((tx) =>
          bestEffortInSavepoint(tx, "driver failure", () => Promise.reject(original), accept),
        ),
      ).rejects.toBe(original);
    },
  );

  it("propagates session supersession even when the matcher accepts it", async () => {
    const original = new SessionSupersededError();
    await expect(
      db.transaction((tx) =>
        bestEffortInSavepoint(tx, "session superseded", () => Promise.reject(original), accept),
      ),
    ).rejects.toBe(original);
  });

  it("discards failed savepoint publications without discarding the outer publications", async () => {
    const published: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await db.transaction(async (tx) => {
        const enqueue = (name: string) => {
          expect(
            deferPublication(name, () => {
              published.push(name);
              return Promise.resolve();
            }),
          ).toBe(true);
        };
        enqueue("before");
        expect(
          await bestEffortInSavepoint(
            tx,
            "publication",
            () => {
              enqueue("discarded");
              return Promise.reject(new Error("optional refusal"));
            },
            accept,
          ),
        ).toEqual({ ok: false });
        expect(
          await bestEffortInSavepoint(
            tx,
            "publication",
            () => {
              enqueue("released");
              return Promise.resolve(42);
            },
            accept,
          ),
        ).toEqual({ ok: true, value: 42 });
        enqueue("after");
        expect(published).toEqual([]);
      });
      expect(published).toEqual(["before", "released", "after"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not classify a failed ROLLBACK TO SAVEPOINT as the callback failure", async () => {
    const rollbackFailure = new Error("rollback failed");
    const isExpected = vi.fn(() => true);
    await expect(
      db.transaction((tx) =>
        bestEffortInSavepoint(
          tx,
          "failed rollback",
          (sp) => {
            // Drizzle's next command on this child is ROLLBACK TO SAVEPOINT.
            vi.spyOn(sp, "execute").mockImplementationOnce(() => {
              throw rollbackFailure;
            });
            return Promise.reject(new Error("optional refusal"));
          },
          { isExpected },
        ),
      ),
    ).rejects.toBe(rollbackFailure);
    expect(isExpected).not.toHaveBeenCalled();
  });
});
