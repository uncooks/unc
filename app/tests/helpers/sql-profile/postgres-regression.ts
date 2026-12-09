/* oxlint-disable typescript/unbound-method -- Identity assertions verify driver ownership and restoration. */
import pg from "pg";
import { trackOwnedPostgresPool, expectPostgresPoolEvictions } from "../postgres-pool-ownership";
import { drizzle, NodePgSession, NodePgTransaction } from "drizzle-orm/node-postgres";
import type { AppDb } from "@/server/db/client";
import { appRelations } from "@/server/db/schema";
import { discoverTaskRetentionGroup } from "@/server/db/task-retention-group";
import { expect } from "vitest";
import { instrumentPostgresPool, postgresTestUrl, trackPostgresPoolClosure } from "../postgres";
import { ProfileCollector } from "./core";
import { newProfileRuntime, profileRuntime, setProfileRuntime } from "./context";
import { installPostgresProfiler } from "./postgres";

/** Runs in two shared specs, both with and without the suite profiler enabled. */
export async function postgresProfilerRegression(): Promise<void> {
  const previous = profileRuntime();
  const collector = new ProfileCollector({
    runId: "regression",
    workerId: "one",
    attemptId: "one",
    file: "regression",
    lane: "postgres",
  });
  const bucket = collector.bucket("test", "regression", "test");
  const runtime = newProfileRuntime((scope) =>
    scope
      ? {
          collector,
          bucket: collector.bucket(
            scope.token.bucket.id,
            scope.token.bucket.name,
            scope.token.bucket.kind,
          ),
        }
      : { collector, bucket },
  );
  setProfileRuntime(runtime);
  const original = pg.Client.prototype.query;
  const prepare = NodePgSession.prototype.prepareQuery,
    transaction = NodePgSession.prototype.transaction,
    nested = NodePgTransaction.prototype.transaction;
  const restore = installPostgresProfiler();
  const installed = pg.Client.prototype.query;
  const duplicate = installPostgresProfiler();
  duplicate();
  expect(pg.Client.prototype.query).toBe(installed);
  const pool = new pg.Pool({ connectionString: postgresTestUrl(), max: 1 });
  const closePool = trackPostgresPoolClosure(pool);
  const ownership = trackOwnedPostgresPool(pool, "profiler-coexistence");
  let budget = instrumentPostgresPool(pool);
  try {
    budget.start();
    await pool.query("SELECT $1::int AS n", [7]);
    await new Promise<void>((resolve, reject) => {
      pool.query("SELECT 8", (error: Error | undefined) => {
        if (error) reject(error);
        else resolve();
      });
    });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SAVEPOINT nested");
      await client.query("ROLLBACK TO SAVEPOINT nested");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await pool.query("SELECT 1; SELECT 2");
    expectPostgresPoolEvictions(pool, "22012", 1);
    await expect(pool.query("SELECT 3; SELECT 1/0; SELECT 4")).rejects.toThrow();
    expect(budget.queries).toHaveLength(8);
    expect(bucket.logicalCalls).toBe(8);
    expect(bucket.statements.reduce((n, s) => n + s.statements, 0)).toBe(10);
    expect(bucket.failures).toBe(1);
    expect(bucket.batches.map((b) => [b.statements, b.failures])).toEqual([
      [2, 0],
      [2, 1],
    ]);
    budget.restore();
    await pool.query("SELECT 5");
    budget = instrumentPostgresPool(pool);
    budget.start();
    await pool.query("SELECT 6");
    expect(budget.queries).toHaveLength(1);
    expect(bucket.logicalCalls).toBe(10);
    expect(ownership.snapshot().opens).toBe(2);
    ownership.assert();
    const direct = new pg.Client({ connectionString: postgresTestUrl() });
    await direct.connect();
    try {
      await new Promise<void>((resolve, reject) => {
        const returned = Reflect.apply(direct.query, direct, [
          "SELECT 9",
          (error: Error | undefined) => {
            if (error) reject(error);
            else resolve();
          },
        ]) as undefined;
        expect(returned).toBeUndefined();
      });
      await new Promise<void>((resolve, reject) => {
        direct.query({ text: "SELECT $1::int", values: [10] }, (error: Error | undefined) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await new Promise<void>((resolve, reject) => {
        direct
          .query(new pg.Query("SELECT 11"))
          .on("end", () => {
            resolve();
          })
          .on("error", reject);
      });
      await direct.query({ name: "profile_named", text: "SELECT $1::int", values: [12] });
      await direct.query({ name: "profile_named", text: "", values: [13] });
      expect(bucket.logicalCalls).toBe(15);
      // oxlint-disable-next-line typescript/no-restricted-types -- A checked-out pg Client exposes the same query API as the application Pool.
      const root = drizzle({ client: direct, relations: appRelations }) as unknown as AppDb;
      const pooled = drizzle({ client: pool, relations: appRelations });
      for (const mode of ["root", "pooled", "transaction"] as const) {
        const b = collector.bucket(`source:${mode}`, mode, "test");
        await runtime.als.run(
          { token: { collector, bucket: b, ended: { value: false } } },
          async () => {
            if (mode === "transaction")
              await pooled.transaction(async (tx) => {
                await discoverTaskRetentionGroup(
                  tx,
                  "profile-missing-project",
                  "profile-missing-task",
                );
              });
            else
              await discoverTaskRetentionGroup(
                mode === "root" ? root : pooled,
                "profile-missing-project",
                "profile-missing-task",
              );
          },
        );
        const statements = b.statements.filter((s) => s.sql.includes("result_attempts"));
        expect(statements, mode).toHaveLength(1);
        expect(statements[0]?.statements, mode).toBe(1);
        expect(
          statements[0]?.callSites.some((frame) =>
            /[/\\]src[/\\]server[/\\]db[/\\]task-retention-group\.ts:\d+/.test(frame),
          ),
          mode,
        ).toBe(true);
        expect(b.logicalCalls).toBe(mode === "transaction" ? 3 : 1);
      }
    } finally {
      await direct.end();
    }
  } finally {
    budget.restore();
    await closePool();
    ownership.assert();
    restore();
    expect(pg.Client.prototype.query).toBe(original);
    expect(NodePgSession.prototype.prepareQuery).toBe(prepare);
    expect(NodePgSession.prototype.transaction).toBe(transaction);
    expect(NodePgTransaction.prototype.transaction).toBe(nested);
    runtime.als.disable();
    setProfileRuntime(previous);
  }
}
