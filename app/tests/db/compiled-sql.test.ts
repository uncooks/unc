import { eq, sql, type SQL } from "drizzle-orm";
import { drizzle as nodePgDrizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compiledSql, compiledSqlStats, dialectOf, type SqlArgs } from "@/server/db/compiled-sql";
import { runtimes } from "@/server/db/schema";
import {
  hasRuntimeDueWork,
  isRuntimeQuiet,
  runtimeHasDueWorkSql,
  runtimeQuietSql,
} from "@/server/runtime/idle";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

describe("compiledSql", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });
  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });
  const nodePg = nodePgDrizzle.mock() as never as AppDbOrTx;
  const render = (handle: AppDbOrTx, query: SQL) => dialectOf(handle).sqlToQuery(query);

  const echo = compiledSql(
    "echo",
    (variant: "plain" | "doubled", args: SqlArgs<{ name: string; n: number; at: Date }>) =>
      sql`SELECT ${args.name}::text AS name, ${args.n}::integer ${
        variant === "doubled" ? sql`* 2` : sql``
      } AS n, ${args.at}::timestamptz AS at, ${"constant"}::text AS c, EXISTS (SELECT 1 FROM ${runtimes} WHERE ${eq(runtimes.id, "rt-x")}) AS m
      FROM (SELECT 1) one`,
    (variant) => variant,
  );

  it("fills raw slots, keeps constants, and keys variants", async () => {
    const before = compiledSqlStats();
    const at = new Date("2030-01-02T03:04:05.678Z");
    const first = echo(db, "plain", { name: "a", n: 3, at });
    const second = echo(db, "plain", { name: "b", n: 4, at: new Date(0) });
    const doubled = echo(db, "doubled", { name: "c", n: 5, at });
    const after = compiledSqlStats();
    expect(after.compiles - before.compiles).toBe(2);
    expect(after.hits - before.hits).toBe(1);

    expect(render(db, first).params).toEqual(["a", 3, at, "constant", "rt-x"]);
    expect(render(db, second).sql).toBe(render(db, first).sql);
    expect(render(db, second).params).toEqual(["b", 4, new Date(0), "constant", "rt-x"]);
    expect(render(db, doubled).sql).toContain("* 2");

    const rows = (await db.execute<{ name: string; n: number; c: string; m: boolean }>(second))
      .rows;
    expect(rows).toEqual([expect.objectContaining({ name: "b", n: 4, c: "constant", m: false })]);
    expect((await db.execute<{ n: number }>(doubled)).rows[0]?.n).toBe(10);
  });

  it("caches per dialect", () => {
    const at = new Date(0);
    echo(db, "plain", { name: "a", n: 1, at });
    const before = compiledSqlStats();
    const pgQuery = render(nodePg, echo(nodePg, "plain", { name: "a", n: 1, at }));
    echo(nodePg, "plain", { name: "z", n: 2, at });
    const after = compiledSqlStats();
    expect(after.compiles - before.compiles).toBe(1);
    expect(after.hits - before.hits).toBe(1);
    expect(pgQuery.sql).toContain("$1::text");
  });

  it("validates only the slots the variant emits", () => {
    const optional = compiledSql(
      "optional",
      (variant: "bound" | "statement", args: SqlArgs<{ id: string; now: Date | null }>) =>
        sql`SELECT ${args.id}::text, ${variant === "bound" && args.now ? args.now : sql`now()`}`,
      (variant) => variant,
    );
    expect(() => optional(db, "statement", { id: "x" })).not.toThrow();
    expect(() => optional(db, "bound", { id: "x" })).toThrow(/slot "now"/);
    expect(() => optional(db, "bound", { id: "x", now: new Date(0) })).not.toThrow();
    const scalar = compiledSql(
      "scalar",
      (_variant: null, args: SqlArgs<{ ids: string }>) => sql`SELECT ${args.ids}`,
      () => "",
    );
    expect(() => scalar(db, null, { ids: ["a", "b"] as never })).toThrow(/scalar/);
    expect(() => scalar(db, null, { ids: { a: 1 } as never })).toThrow(/scalar/);
  });

  describe("idle statements", () => {
    const executed = async (run: () => Promise<boolean>) => {
      const spy = vi.spyOn(dialectOf(db), "sqlToQuery");
      try {
        await run();
        const statement = spy.mock.results.at(-1)?.value as ReturnType<typeof render> | undefined;
        if (!statement) throw new Error("expected an executed SQL statement");
        return statement;
      } finally {
        spy.mockRestore();
      }
    };
    const at = new Date("2030-01-02T10:00:07.123Z");

    it("bounds the shared repository predicate", () => {
      expect(
        Buffer.byteLength(render(db, runtimeRepositoryDemandSql("rt-idle", at)).sql),
      ).toBeLessThan(57_000);
    });

    it.each([undefined, at])(
      "hasRuntimeDueWork runs the direct statement (now %s)",
      async (now) => {
        const statement = await executed(() => hasRuntimeDueWork(db, "rt-idle", now));
        expect(Buffer.byteLength(statement.sql)).toBeLessThan(now ? 77_000 : 78_000);
        expect(statement).toEqual(
          render(
            db,
            sql`SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${"rt-idle"}
        AND ${runtimeHasDueWorkSql("rt-idle", now)} LIMIT 1`,
          ),
        );
      },
    );

    it("isRuntimeQuiet runs the direct statement", async () => {
      const statement = await executed(() => isRuntimeQuiet(db, "rt-idle", at));
      expect(Buffer.byteLength(statement.sql)).toBeLessThan(150_000);
      expect(statement).toEqual(
        render(db, sql`SELECT ${runtimeQuietSql("rt-idle", at)} AS "quiet"`),
      );
    });

    it("a second runtime and clock reuse the compiled statements", async () => {
      await hasRuntimeDueWork(db, "rt-warm", at);
      await hasRuntimeDueWork(db, "rt-warm");
      await isRuntimeQuiet(db, "rt-warm", at);
      const before = compiledSqlStats();
      const later = new Date(at.getTime() + 60_000);
      expect(await hasRuntimeDueWork(db, "rt-other", later)).toBe(false);
      expect(await hasRuntimeDueWork(db, "rt-other")).toBe(false);
      expect(await isRuntimeQuiet(db, "rt-other", later)).toBe(true);
      const after = compiledSqlStats();
      expect(after.compiles - before.compiles).toBe(0);
      expect(after.hits - before.hits).toBe(3);
    });
  });

  it("verification rejects a builder that branches on a value or binds through an encoder", () => {
    const branching = compiledSql(
      "branching",
      (_variant: null, args: SqlArgs<{ n: number }>) =>
        typeof args.n === "number" && args.n > 1
          ? sql`SELECT ${args.n} + 1`
          : sql`SELECT ${args.n}`,
      () => "",
    );
    expect(() => branching(db, null, { n: 0 })).not.toThrow();
    expect(() => branching(db, null, { n: 5 })).toThrow(/differs from its literal render/);
    const encoded = compiledSql(
      "encoded",
      (_variant: null, args: SqlArgs<{ at: Date }>) =>
        sql`SELECT 1 FROM ${runtimes} WHERE ${eq(runtimes.safetyCheckAt, args.at)}`,
      () => "",
    );
    expect(() => encoded(db, null, { at: new Date(0) })).toThrow(/differs from its literal render/);
  });
});
