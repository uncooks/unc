import { insertRevisionResultItem, revisionResultFixture } from "./revision-result-fixtures";
import { seedAcceptedResult } from "./result-fixtures";
import { createSqlStatementCounter, inSqlPhase, sqlPhaseLabel } from "./sql-budget";
import { requireProfileValue } from "./sql-profile/context";
import * as template from "./pglite-template";
import fs from "node:fs/promises";
import { parseTemplateMetadata, templateFilePath, templateMetadataPath } from "./pglite-template";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  instrumentPgliteStatements,
  createTestDatabase,
  destroyTestDatabase,
  type TestDb,
} from "./db";
import { CONCURRENT_TX_QUERY_MESSAGE } from "./tx-concurrency-guard";
import { PGlite } from "@electric-sql/pglite";

/** Drizzle wraps driver errors in `DrizzleQueryError`; the guard's message is on the cause chain. */
function messageChain(error: Error): string {
  const parts: string[] = [];
  for (let current: Error | undefined = error; current;) {
    parts.push(current.message);
    current = current.cause instanceof Error ? current.cause : undefined;
  }
  return parts.join(" <- ");
}

async function rejection(run: () => Promise<object>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return messageChain(error);
    throw error;
  }
  throw new Error("expected a rejection");
}

it("accepts only matching, structurally valid template metadata", async () => {
  const bytes = await fs.readFile(templateFilePath());
  const value = await fs.readFile(templateMetadataPath(), "utf8");
  expect(parseTemplateMetadata(value, bytes)).not.toBeNull();
  expect(parseTemplateMetadata(value, Buffer.from("other dump"))).toBeNull();
  expect(parseTemplateMetadata(JSON.stringify({ version: 1 }), bytes)).toBeNull();
  expect(parseTemplateMetadata("null", bytes)).toBeNull();
  expect(parseTemplateMetadata("{", bytes)).toBeNull();
});

describe("PGlite transaction concurrency guard", () => {
  let db: TestDb;
  let pglite: PGlite;

  beforeAll(async () => {
    const parse = template.parseTemplateMetadata;
    const metadata = vi
      .spyOn(template, "parseTemplateMetadata")
      .mockImplementationOnce((value) => parse(value, Buffer.from("mismatched template dump")));
    const queries = vi.spyOn(PGlite.prototype, "query");
    try {
      ({ db, pglite } = await createTestDatabase());
      expect(metadata).toHaveBeenCalledOnce();
      expect(queries.mock.calls.some(([query]) => query.includes("quote_ident(tablename)"))).toBe(
        true,
      );
      expect(queries.mock.calls.some(([query]) => query.includes("string_agg(sig"))).toBe(true);
    } finally {
      metadata.mockRestore();
      queries.mockRestore();
    }
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("rejects a second query on a transaction while the first is in flight", async () => {
    const message = await rejection(() =>
      db.transaction(async (tx) =>
        // oxlint-disable-next-line unc/no-single-connection-query-concurrency -- the overlap is what the guard must reject.
        Promise.all([tx.execute(sql`select pg_sleep(0.01)`), tx.execute(sql`select 2`)]),
      ),
    );
    expect(message).toContain(CONCURRENT_TX_QUERY_MESSAGE);
  });

  it("guards a nested savepoint transaction on the same connection", async () => {
    const message = await rejection(() =>
      db.transaction(async (tx) =>
        tx.transaction(async (nested) =>
          // oxlint-disable-next-line unc/no-single-connection-query-concurrency -- the overlap is what the guard must reject.
          Promise.all([nested.execute(sql`select 1`), nested.execute(sql`select 2`)]),
        ),
      ),
    );
    expect(message).toContain(CONCURRENT_TX_QUERY_MESSAGE);
  });

  it("lets sequential queries on a transaction through", async () => {
    const rows = await db.transaction(async (tx) => {
      const first = await tx.execute<{ n: number }>(sql`select 1 as n`);
      const second = await tx.execute<{ n: number }>(sql`select 2 as n`);
      return [...first.rows, ...second.rows];
    });
    expect(rows).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("leaves concurrent queries on the root handle alone", async () => {
    const [first, second] = await Promise.all([
      db.execute<{ n: number }>(sql`select 1 as n`),
      db.execute<{ n: number }>(sql`select 2 as n`),
    ]);
    expect([...first.rows, ...second.rows]).toEqual([{ n: 1 }, { n: 2 }]);
  });
});

describe("PGlite reset lifecycle", () => {
  it("reuses the shared instance, deletes rows, and restarts sequences", async () => {
    const first = await createTestDatabase();
    // oxlint-disable-next-line unc/no-unrestored-test-ddl -- reset lifecycle regression intentionally leaves DDL for the drift fence.
    await first.pglite.exec("CREATE TABLE reset_probe (id serial primary key, value text)");
    await destroyTestDatabase(first.pglite);
    const clean = await createTestDatabase();
    try {
      expect(clean.pglite).not.toBe(first.pglite);
      expect(first.pglite.closed).toBe(true);
      expect(
        (await clean.pglite.query("SELECT to_regclass('public.reset_probe') AS name")).rows,
      ).toEqual([{ name: null }]);
      const sequences = await clean.pglite.query<{ name: string }>(
        "SELECT quote_ident(sequencename) AS name FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename LIMIT 1",
      );
      const name = sequences.rows[0]?.name;
      expect(name).toBeDefined();
      await clean.pglite.exec(
        "INSERT INTO accounts (id, slug, created_at) VALUES ('reset-test', 'reset-test', now())",
      );
      await clean.pglite.query(`SELECT nextval('public.${name}')`);
      await clean.pglite.query(`SELECT nextval('public.${name}')`);
    } finally {
      await destroyTestDatabase(clean.pglite);
    }
    const reused = await createTestDatabase();
    try {
      expect(reused.pglite).toBe(clean.pglite);
      expect((await reused.pglite.query("SELECT id FROM accounts")).rows).toEqual([]);
      const sequences = await reused.pglite.query<{ name: string; start: string }>(
        "SELECT quote_ident(sequencename) AS name, start_value::text AS start FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename LIMIT 1",
      );
      const sequence = sequences.rows[0];
      if (!sequence) throw new Error("Expected a template sequence");
      const result = await reused.pglite.query<{ value: string }>(
        `SELECT nextval('public.${sequence.name}')::text AS value`,
      );
      expect(result.rows[0]?.value).toBe(sequence.start);
    } finally {
      await destroyTestDatabase(reused.pglite);
    }
  });

  it("keeps dedicated and overlapping checkouts independent and ready", async () => {
    const shared = await createTestDatabase();
    const fresh = await createTestDatabase({ fresh: true });
    const overlap = await createTestDatabase();
    try {
      expect(fresh.pglite.ready).toBe(true);
      expect(overlap.pglite.ready).toBe(true);
      expect(fresh.pglite).not.toBe(shared.pglite);
      expect(overlap.pglite).not.toBe(shared.pglite);
      await fresh.pglite.exec(
        "INSERT INTO accounts (id, slug, created_at) VALUES ('reset-test', 'reset-test', now())",
      );
      expect((await shared.pglite.query("SELECT id FROM accounts")).rows).toEqual([]);
      expect((await overlap.pglite.query("SELECT id FROM accounts")).rows).toEqual([]);
    } finally {
      await destroyTestDatabase(fresh.pglite);
      await destroyTestDatabase(overlap.pglite);
      await destroyTestDatabase(shared.pglite);
    }
    expect(fresh.pglite.closed).toBe(true);
    expect(overlap.pglite.closed).toBe(true);
  });
});

/* oxlint-disable typescript/unbound-method -- These assertions compare saved method identities. */
import { PGlite as ProfilePGlite } from "@electric-sql/pglite";
import {
  mkdtempSync,
  symlinkSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProfileCollector, snapshotSchema, splitSql } from "./sql-profile/core";
import { profileRuntime, withSqlProfileSetup } from "./sql-profile/context";
import {
  checkpoint,
  closeProfileFile,
  installProfileWorker,
  openProfileFile,
  profileToken,
  profileOutputDir,
  restoreProfileWorker,
} from "./sql-profile/worker";
import { mergeProfiles } from "./sql-profile/report";
import { guardTransactionConcurrency } from "./tx-concurrency-guard";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import { discoverTaskRetentionGroup } from "@/server/db/task-retention-group";
import { getAuth } from "@/server/auth/auth";
import { signUpAndCreateOrganization } from "./fixtures";

// Self-instrumentation regressions manage their own worker installation.
const profilerIt = process.env.UNC_SQL_PROFILE === "1" ? it.skip : it;

profilerIt("splits/redacts quoted, escaped, commented and dollar-body batches", () => {
  const sql = `select ';' as x; /* outer /* ; */ comment */ DO $body$ BEGIN RAISE NOTICE 'hidden'; END $body$; select E'\\\';hidden' as y; -- ;\nselect 3`;
  const shapes = splitSql(sql);
  expect(shapes).toHaveLength(4);
  expect(JSON.stringify(shapes.map((s) => s.sql))).not.toMatch(/hidden|RAISE|comment/);
  expect(shapes[1]?.sql).toBe("DO ?");
});

profilerIt(
  "profiles real root/transaction calls, failures, tuples, timing and restores the disabled driver",
  async () => {
    expect(profileRuntime()).toBeUndefined();
    const original = ProfilePGlite.prototype.execProtocolRawSync;
    const parser = (await import("@electric-sql/pglite")).protocol.Parser.prototype.parse;
    const pg = new ProfilePGlite(),
      other = new ProfilePGlite();
    await pg.waitReady;
    await other.waitReady;
    const dir = mkdtempSync(path.join(os.tmpdir(), "sql-profile-proof-"));
    const previous = process.env.UNC_SQL_PROFILE_DIR;
    process.env.UNC_SQL_PROFILE_DIR = dir;
    const collector = openProfileFile("protocol.test.ts"),
      runtime = requireProfileValue(profileRuntime());
    try {
      const patched = ProfilePGlite.prototype.execProtocolRawSync;
      installProfileWorker();
      expect(ProfilePGlite.prototype.execProtocolRawSync).toBe(patched);
      const scope = async (id: string, run: () => Promise<void>) =>
        runtime.als.run({ token: profileToken(collector, id, id, "test") }, run);
      await scope("root", async () => {
        await pg.query("select $1::int as n", [123456789]);
      });
      expect(collector.data.buckets.find((b) => b.id === "root")?.statements).toMatchObject([
        { statements: 1, calls: 1, failures: 0 },
      ]);
      await scope("instances", async () => {
        const results = await Promise.all([
          pg.query("select $1::int as first", [100]),
          other.query("select $1::text as other", ["private-value"]),
        ]);
        expect(results[0].rows).toEqual([{ first: 100 }]);
        expect(results[1].rows).toEqual([{ other: "private-value" }]);
      });
      expect(
        requireProfileValue(collector.data.buckets.find((b) => b.id === "instances")).statements,
      ).toHaveLength(2);
      await scope("transaction", async () => {
        await pg.transaction(async (tx) => {
          await tx.query("select 11 as tx");
          await tx.exec("select 12 as tx");
          await tx.sql`select ${13}::int as tx`;
        });
        await expect(
          pg.transaction(async (tx) => {
            await tx.query("select 14 as tx");
            throw Error("expected rollback");
          }),
        ).rejects.toThrow("expected rollback");
      });
      const tx = requireProfileValue(collector.data.buckets.find((b) => b.id === "transaction"));
      expect(tx.statements.find((s) => s.sql === "BEGIN")?.statements).toBe(2);
      expect(tx.statements.find((s) => s.sql === "COMMIT")?.statements).toBe(1);
      expect(tx.statements.find((s) => s.sql === "ROLLBACK")?.statements).toBe(1);
      expect(tx.logicalCalls).toBe(8);
      await scope("batch", async () => {
        await pg.exec("select 1 as batch; DO $$ BEGIN PERFORM 1; END $$; select 2 as batch");
      });
      const batch = requireProfileValue(collector.data.buckets.find((b) => b.id === "batch"));
      expect(batch.logicalCalls).toBe(1);
      expect(batch.batches[0]?.statements).toBe(3);
      expect(batch.statements.find((s) => s.sql.includes("batch"))).toMatchObject({
        calls: 1,
        statements: 2,
        totalMs: 0,
      });
      expect(batch.batches[0]?.totalMs).toBe(batch.totalMs);
      await scope("failure", async () => {
        await expect(
          pg.exec(
            "select 1 as before_error; select * from missing_profile_table; select 3 as not_executed",
          ),
        ).rejects.toHaveProperty("code", "42P01");
      });
      const failed = requireProfileValue(collector.data.buckets.find((b) => b.id === "failure"));
      expect(failed.logicalCalls).toBe(1);
      expect(failed.statements).toHaveLength(2);
      expect(failed.failures).toBe(1);
      expect(JSON.stringify(failed.statements)).not.toContain("not_executed");
      for (const [id, text] of [
        ["syntax", "select 1 as never_executed; SELEC 2 as syntax_error; select 3 as suffix"],
        [
          "unicode-syntax",
          "select $$😀;unicode-secret$$ as never_executed; /* member */ SELEC 2 as syntax_error; select 3 as suffix",
        ],
        ["eof-syntax", "select 1 as never_executed; select ("],
      ]) {
        await scope(requireProfileValue(id), async () => {
          await expect(pg.exec(requireProfileValue(text))).rejects.toHaveProperty("code", "42601");
        });
        const syntax = requireProfileValue(collector.data.buckets.find((b) => b.id === id));
        expect(syntax.logicalCalls).toBe(1);
        expect(syntax.failures).toBe(1);
        expect(syntax.statements).toMatchObject([
          {
            sql: id === "eof-syntax" ? "select (" : "SELEC N as syntax_error",
            calls: 1,
            statements: 1,
            failures: 1,
          },
        ]);
        expect(syntax.batches[0]?.statements).toBe(1);
        expect(JSON.stringify(syntax.statements)).not.toMatch(
          /never_executed|suffix|unicode-secret/,
        );
      }
      await scope("pre-execute", async () => {
        await expect(pg.query("select * from missing_profile_table")).rejects.toHaveProperty(
          "code",
          "42P01",
        );
        await expect(pg.query("select $1::int", ["not-an-int-secret"])).rejects.toHaveProperty(
          "code",
          "22P02",
        );
      });
      const pre = requireProfileValue(collector.data.buckets.find((b) => b.id === "pre-execute"));
      expect(pre.logicalCalls).toBe(2);
      expect(pre.failures).toBe(2);
      expect(pre.statements.reduce((n, s) => n + s.statements, 0)).toBe(2);
      await scope("literals", async () => {
        await pg.exec("select 11 as literal");
        await pg.exec("select 12 as literal");
        await pg.exec("select 11 as literal");
      });
      expect(collector.data.buckets.find((b) => b.id === "literals")?.statements[0]).toMatchObject({
        calls: 3,
        statements: 3,
        distinctParams: 2,
        sameParamsMax: 2,
      });
      await scope("query-literals", async () => {
        await pg.query("select 11 as literal");
        await pg.query("select 12 as literal");
        await pg.query("select 11 as literal");
      });
      expect(
        collector.data.buckets.find((b) => b.id === "query-literals")?.statements[0],
      ).toMatchObject({
        calls: 3,
        statements: 3,
        distinctParams: 2,
        sameParamsMax: 2,
      });
      await scope("query-parameters", async () => {
        await pg.query("select $1::int as literal", [11]);
        await pg.query("select $1::int as literal", [12]);
        await pg.query("select $1::int as literal", [11]);
      });
      expect(
        collector.data.buckets.find((b) => b.id === "query-parameters")?.statements[0],
      ).toMatchObject({
        calls: 3,
        statements: 3,
        distinctParams: 2,
        sameParamsMax: 2,
      });
      guardTransactionConcurrency(pg);
      await scope("guard", async () => {
        const message = await rejection(() =>
          pg.transaction(async (tx) => {
            // oxlint-disable-next-line unc/no-single-connection-query-concurrency -- prove profiling preserves the guard.
            await Promise.all([tx.query("select 1"), tx.query("select 2")]);
            return {};
          }),
        );
        expect(message).toContain(CONCURRENT_TX_QUERY_MESSAGE);
      });
      for (const b of collector.data.buckets) {
        const sum =
          b.statements.reduce((n, s) => n + s.totalMs, 0) +
          b.batches.reduce((n, s) => n + s.totalMs, 0);
        expect(sum).toBeCloseTo(b.totalMs, 8);
        expect(b.maxMs).toBeGreaterThan(0);
        expect(b.protocolOverheadMs).toBeGreaterThanOrEqual(0);
      }
      checkpoint(collector, true);
      const file = requireProfileValue(readdirSync(dir).find((f) => f.endsWith(".json")));
      expect(
        snapshotSchema.parse(JSON.parse(readFileSync(path.join(dir, file), "utf8"))).complete,
      ).toBe(false);
      closeProfileFile(collector);
      const output = readFileSync(path.join(dir, file), "utf8");
      expect(output).not.toMatch(
        /123456789|not-an-int-secret|private-value|unicode-secret|PERFORM/,
      );
      expect(snapshotSchema.parse(JSON.parse(output)).complete).toBe(true);
    } finally {
      restoreProfileWorker();
      await pg.close();
      await other.close();
      rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) delete process.env.UNC_SQL_PROFILE_DIR;
      else process.env.UNC_SQL_PROFILE_DIR = previous;
    }
    expect(ProfilePGlite.prototype.execProtocolRawSync).toBe(original);
    expect((await import("@electric-sql/pglite")).protocol.Parser.prototype.parse).toBe(parser);
    expect(profileRuntime()).toBeUndefined();
  },
);

profilerIt("separates DB/fixture setup from src product SQL and counts real decrypts", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sql-profile-fixtures-"));
  const previous = process.env.UNC_SQL_PROFILE_DIR;
  process.env.UNC_SQL_PROFILE_DIR = dir;
  const collector = openProfileFile("fixture-product.test.ts"),
    runtime = requireProfileValue(profileRuntime());
  try {
    await runtime.als.run(
      { token: profileToken(collector, "product", "product", "test") },
      async () => {
        const { db, pglite } = await createTestDatabase();
        try {
          const fixture = await signUpAndCreateOrganization({
            auth: await withSqlProfileSetup("auth", getAuth),
            email: "profile@example.com",
            password: "password12345",
            handle: "profile",
            organizationHandle: "profile-org",
          });
          expect(fixture.userId).toBeTruthy();
          const setup = collector.data.buckets.filter((b) => b.kind === "setup");
          expect(
            setup.some(
              (b) =>
                b.name === "signUpAndCreateOrganization" &&
                b.statements.some((s) => s.sql.includes('"members"')),
            ),
          ).toBe(true);
          expect(collector.data.buckets.find((b) => b.id === "product")?.statements ?? []).toEqual(
            [],
          );
          const revisions = await revisionResultFixture(db, {
            accountId: fixture.organizationId,
            userId: fixture.userId,
          });
          const accepted = await seedAcceptedResult(
            db,
            revisions.task.taskId,
            "Lazy fixture attribution",
            { acceptingReview: false },
          );
          await insertRevisionResultItem(db, {
            projectId: revisions.task.projectId,
            attemptId: accepted.attemptId,
            documentId: revisions.first.id,
            revisionId: revisions.first.revision.id,
          });
          const itemSetup = requireProfileValue(
            collector.data.buckets.find((b) => b.name === "insertRevisionResultItem"),
          );
          expect(itemSetup.kind).toBe("setup");
          expect(
            itemSetup.statements.filter((s) => /^insert into "result_items"/i.test(s.sql)),
          ).toMatchObject([{ calls: 1, statements: 1 }]);
          expect(collector.data.buckets.find((b) => b.id === "product")?.statements ?? []).toEqual(
            [],
          );
          const project = crypto.randomUUID(),
            task = crypto.randomUUID();
          await discoverTaskRetentionGroup(db, project, task);
          await db.transaction(async (tx) => {
            await discoverTaskRetentionGroup(tx, project, task);
          });
          const frames = requireProfileValue(
            collector.data.buckets.find((b) => b.id === "product"),
          ).statements.flatMap((s) => s.callSites);
          expect(frames.some((f) => f.includes("src/server/db/task-retention-group.ts"))).toBe(
            true,
          );
          // Each bucket has an independent origin-sampling budget.
          await runtime.als.run(
            { token: profileToken(collector, "tx-product", "tx-product", "test") },
            () =>
              db.transaction(async (tx) => {
                await discoverTaskRetentionGroup(tx, project, task);
              }),
          );
          expect(
            requireProfileValue(collector.data.buckets.find((b) => b.id === "tx-product"))
              .statements.filter((s) => s.sql.includes("result_attempts"))
              .flatMap((s) => s.callSites)
              .some((f) => f.includes("src/server/db/task-retention-group.ts")),
          ).toBe(true);
          const ref = { table: "test", column: "secret", rowId: "1" },
            secret = "plaintext-must-not-appear";
          const envelope = encryptAppSecret(ref, secret);
          expect(decryptAppSecret(ref, envelope)).toBe(secret);
          expect(collector.data.buckets.find((b) => b.id === "product")?.decrypts).toBe(1);
          expect(JSON.stringify(collector.data)).not.toContain(envelope);
        } finally {
          await destroyTestDatabase(pglite);
        }
        const again = await createTestDatabase();
        await destroyTestDatabase(again.pglite);
      },
    );
    expect(collector.data.fixedCost.firstDbMs).toBeGreaterThan(0);
    expect(collector.data.fixedCost.resetMs.count).toBe(1);
    expect(collector.data.fixedCost.resetMs.totalMs).toBeGreaterThan(0);
    expect(collector.data.fixedCost.setupSqlMs).toBeGreaterThan(0);
  } finally {
    closeProfileFile(collector);
    restoreProfileWorker();
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.UNC_SQL_PROFILE_DIR;
    else process.env.UNC_SQL_PROFILE_DIR = previous;
  }
});

profilerIt(
  "routes immutable late/closed origins across two file collectors and merges every section",
  async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sql-profile-lifecycle-"));
    const previous = process.env.UNC_SQL_PROFILE_DIR;
    process.env.UNC_SQL_PROFILE_DIR = dir;
    const original = ProfilePGlite.prototype.execProtocolRawSync,
      listeners = process.listenerCount("exit");
    const pg = new ProfilePGlite();
    await pg.waitReady;
    const first = openProfileFile("one.test.ts"),
      runtime = requireProfileValue(profileRuntime()),
      token = profileToken(first, "test-one", "first", "test");
    try {
      let release!: () => void;
      const late = runtime.als.run({ token }, () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }).then(() => pg.exec("select 1 as late")),
      );
      token.ended.value = true;
      await runtime.als.run(
        { token: profileToken(first, "test-two", "second", "test") },
        async () => {
          release();
          await late;
        },
      );
      expect(first.data.buckets.find((b) => b.kind === "late")?.statements[0]?.statements).toBe(1);
      const after = runtime.als.run({ token }, () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }).then(() =>
          withSqlProfileSetup("delayed fixture", () => pg.exec("select 2 as after_file")),
        ),
      );
      closeProfileFile(first);
      const patched = ProfilePGlite.prototype.execProtocolRawSync,
        second = openProfileFile("two.test.ts");
      expect(ProfilePGlite.prototype.execProtocolRawSync).toBe(patched);
      release();
      await after;
      expect(second.data.buckets).toEqual([]);
      await runtime.als.run({ token: profileToken(second, "two", "second", "test") }, () =>
        pg.exec(
          "select relname as token_retry_count from pg_class limit 1; select * from pg_class",
        ),
      );
      const b = requireProfileValue(second.data.buckets.find((b) => b.id === "two"));
      for (let i = 0; i < 6; i++)
        second.record(b, [{ sql: "select $n", hash: String(i % 5), failed: false }], 1, []);
      b.decrypts = 2;
      second.data.fixedCost = { firstDbMs: 12, resetMs: { count: 2, totalMs: 4 }, setupSqlMs: 3 };
      closeProfileFile(second);
      restoreProfileWorker();
      expect(ProfilePGlite.prototype.execProtocolRawSync).toBe(original);
      expect(process.listenerCount("exit")).toBe(listeners);
      const result = mergeProfiles(dir);
      expect(result.files).toBe(3);
      const summary = JSON.parse(readFileSync(path.join(dir, "summary.json"), "utf8")) as Record<
        string,
        { file: string; kind: string; originFile: string }[]
      >;
      for (const section of [
        "topStatementsPerTest",
        "nPlusOneSuspects",
        "sameTupleRepeats",
        "wideReads",
        "decryptCounts",
        "perFileFixedCost",
        "heaviestFiles",
        "heaviestTests",
        "excludedBuckets",
      ])
        expect((summary[section] ?? []).length, section).toBeGreaterThan(0);
      expect(summary.wideReads ?? []).toHaveLength(2);
      expect(
        (summary.perFileFixedCost ?? []).find((r: { file: string }) => r.file === "two.test.ts"),
      ).toMatchObject({ firstDbMs: 12, resetMs: { count: 2, totalMs: 4 }, setupSqlMs: 3 });
      expect(
        (summary.excludedBuckets ?? []).some(
          (b: { kind: string; originFile: string }) =>
            b.kind === "after-file" && b.originFile === "one.test.ts",
        ),
      ).toBe(true);
      expect(mergeProfiles(dir)).toEqual(result);
      // Sequential merge scale fixture: each input has independent canonical attempt identity.
      const scale = path.join(dir, "scale");
      (await import("node:fs")).mkdirSync(scale);
      for (let i = 0; i < 1000; i++) {
        const c = new ProfileCollector({
          runId: "scale",
          workerId: "w",
          attemptId: String(i),
          file: `${i}.test.ts`,
          lane: "pglite",
        });
        c.record(
          c.bucket("t", "test", "test"),
          [{ sql: "select $n", hash: "h", failed: false }],
          1,
          [],
        );
        c.close();
        writeFileSync(path.join(scale, `${i}.json`), JSON.stringify(c.data));
      }
      const start = performance.now();
      expect(mergeProfiles(scale).files).toBe(1000);
      console.log(
        "SQL_PROFILE_MERGE_SCALE",
        JSON.stringify({
          durationMs: performance.now() - start,
          peakRssKiB: process.resourceUsage().maxRSS,
        }),
      );
    } finally {
      restoreProfileWorker();
      await pg.close();
      rmSync(dir, { recursive: true, force: true });
      if (previous === undefined) delete process.env.UNC_SQL_PROFILE_DIR;
      else process.env.UNC_SQL_PROFILE_DIR = previous;
    }
  },
);

import { spawnSync } from "node:child_process";
profilerIt(
  "flushes failing files and attributes actual async hooks/body/late work across files in one worker",
  () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "sql-profile-vitest-"));
    const scratch = process.env.UNC_AGENT_DIR
      ? path.join(process.env.UNC_AGENT_DIR, "scratch")
      : dir;
    const config = path.join(scratch, `profile-proof-${crypto.randomUUID()}.mts`);
    // The child keeps only the profiler's global setup. It reads this run's
    // PGlite template through the inherited UNC_TEST_RUN_DIR instead of
    // rebuilding it and re-warming the embedding model, which on a contended
    // CI runner outlasts the spawn timeout.
    writeFileSync(
      config,
      `import base from ${JSON.stringify(path.resolve("vitest.config.mts"))}; export default {...base, test:{...base.test, include:["tests/fixtures/sql-profile/*.fixture.ts"], globalSetup:[base.test.globalSetup].flat().filter((entry) => String(entry).includes("sql-profile")), maxWorkers:1, fileParallelism:false, isolate:false}};`,
    );
    try {
      const result = spawnSync("pnpm", ["exec", "vitest", "run", "--config", config], {
        cwd: process.cwd(),
        env: { ...process.env, UNC_SQL_PROFILE: "1", UNC_SQL_PROFILE_DIR: dir },
        encoding: "utf8",
        // A contended CI runner stretches this ~10s child several-fold; the
        // shard runs it beside every other worker of the parent pool.
        timeout: 240_000,
      });
      expect(
        result.status,
        `signal=${String(result.signal)}\n${result.stdout}${result.stderr}`,
      ).toBe(1);
      expect(result.stdout + result.stderr).toContain("were never passed to destroyTestDatabase");
      expect(result.stdout + result.stderr).not.toContain("[pglite-template-setup]");
      const reports = readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => snapshotSchema.parse(JSON.parse(readFileSync(path.join(dir, f), "utf8"))));
      expect(reports).toHaveLength(3);
      expect(new Set(reports.map((r) => r.workerId)).size).toBe(1);
      expect(reports.every((r) => r.complete)).toBe(true);
      const hook = requireProfileValue(reports.find((r) => r.file.endsWith("hooks.fixture.ts")));
      const first = requireProfileValue(hook.buckets.find((b) => b.name === "originating body")),
        second = requireProfileValue(hook.buckets.find((b) => b.name === "next body"));
      for (const b of [first, second]) {
        expect(b.kind).toBe("test");
        for (const alias of ["async_before_hook", "async_after_hook"])
          expect(b.statements.some((s) => s.sql.includes(alias))).toBe(true);
      }
      expect(first.statements.some((s) => s.sql.includes("body_one"))).toBe(true);
      expect(second.statements.some((s) => s.sql.includes("body_two"))).toBe(true);
      expect(second.statements.some((s) => s.sql.includes("overlapping_late"))).toBe(false);
      expect(
        hook.buckets
          .find((b) => b.kind === "late")
          ?.statements.some((s) => s.sql.includes("overlapping_late")),
      ).toBe(true);
      expect(
        reports
          .find((r) => r.file.endsWith("failing.fixture.ts"))
          ?.buckets.some((b) => b.statements.some((s) => s.sql.includes("failing_body"))),
      ).toBe(true);
    } finally {
      rmSync(config, { force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  },
  300_000,
);

import { installPgliteProfiler } from "./sql-profile/pglite";
import { newProfileRuntime, setProfileRuntime } from "./sql-profile/context";
profilerIt(
  "reconciles all real Parse-through-Sync engine spans, excludes tap time and separates cleanup Sync",
  async () => {
    const pg = new ProfilePGlite();
    await pg.waitReady;
    const collector = new ProfileCollector({
      runId: "timing",
      workerId: "w",
      attemptId: "a",
      file: "timing",
      lane: "pglite",
    });
    const bucket = collector.bucket("t", "timing", "test");
    setProfileRuntime(newProfileRuntime(() => ({ collector, bucket })));
    const spans: { message: string; rawMs: number; tapMs: number; engineMs: number }[] = [];
    const restore = installPgliteProfiler((span) => spans.push(span));
    try {
      await inSqlPhase("profiler-regression", async () => {
        await pg.query("select $1::int", [1]);
        expect(sqlPhaseLabel()).toBe("profiler-regression");
      });
      expect(spans.map((s) => s.message)).toEqual(["P", "D", "B", "D", "E", "S"]);
      await expect(pg.query("select $1::int", ["bind-error"])).rejects.toHaveProperty(
        "code",
        "22P02",
      );
      expect(spans.slice(6).map((s) => s.message)).toEqual(["P", "D", "B", "S"]);
      await pg.exec("select 1; select 2");
      expect(spans.slice(-2).map((s) => s.message)).toEqual(["Q", "S"]);
      expect(bucket.logicalCalls).toBe(3);
      expect(bucket.failures).toBe(1);
      expect(spans.reduce((n, s) => n + s.rawMs - s.tapMs, 0)).toBeCloseTo(
        bucket.totalMs + bucket.protocolOverheadMs,
        8,
      );
      expect(spans.reduce((n, s) => n + s.tapMs, 0)).toBeGreaterThan(0);
      expect(
        bucket.statements.reduce((n, s) => n + s.totalMs, 0) +
          bucket.batches.reduce((n, b) => n + b.totalMs, 0),
      ).toBeCloseTo(bucket.totalMs, 8);
    } finally {
      restore();
      setProfileRuntime(undefined);
      await pg.close();
    }
  },
);

profilerIt("rejects disposable output directories including symlink targets", () => {
  const previous = process.env.UNC_SQL_PROFILE_DIR;
  const dir = mkdtempSync(path.join(os.tmpdir(), "sql-profile-dir-"));
  const run = requireProfileValue(process.env.UNC_TEST_RUN_DIR);
  try {
    process.env.UNC_SQL_PROFILE_DIR = path.join(run, "profile");
    expect(profileOutputDir).toThrow("must not be inside");
    const link = path.join(dir, "link");
    symlinkSync(run, link, "dir");
    process.env.UNC_SQL_PROFILE_DIR = link;
    expect(profileOutputDir).toThrow("must not be inside");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (previous === undefined) delete process.env.UNC_SQL_PROFILE_DIR;
    else process.env.UNC_SQL_PROFILE_DIR = previous;
  }
});

describe("SQL statement counter", () => {
  it("counts wire controls, nested savepoints and zero-row writes once with attempt tags", async () => {
    const fixture = await createTestDatabase();
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(fixture.pglite, counter);
    const tag = { key: "full-key:first", lease: "lease:1" };
    try {
      await counter.run(tag, () =>
        fixture.db.transaction(async (tx) => {
          await tx.execute(sql`SELECT 1`);
          await tx.transaction(async (nested) => {
            await nested.execute(sql`UPDATE accounts SET slug = slug WHERE false`);
            await nested.execute(sql`DELETE FROM accounts WHERE false`);
          });
        }),
      );
      expect(counter.counts(tag)).toEqual({
        statements: 7,
        transactions: 1,
        commits: 1,
        rollbacks: 0,
        savepoints: 1,
        releases: 1,
        reads: 1,
        writes: 2,
        locks: 0,
      });
      expect(counter.counts({ ...tag, lease: "lease:2" }).statements).toBe(0);
      counter.reset();
      await fixture.pglite.exec("SELECT ';' AS literal; SELECT 2");
      expect(counter.counts().statements).toBe(2);
      expect(counter.counts(tag).statements).toBe(0);
      counter.reset();
      await fixture.db.execute(sql`WITH projected AS (SELECT 1 AS n) SELECT n FROM projected`);
      expect(counter.counts()).toMatchObject({ statements: 1, reads: 1, writes: 0, locks: 0 });
      counter.reset();
      await fixture.db.execute(sql`
        WITH changed AS (UPDATE accounts SET slug = slug WHERE false RETURNING id)
        SELECT id FROM changed`);
      expect(counter.counts()).toMatchObject({ statements: 1, reads: 0, writes: 1, locks: 0 });
      counter.reset();
      await fixture.db.execute(sql`SELECT id FROM accounts FOR UPDATE SKIP LOCKED`);
      expect(counter.counts()).toMatchObject({ statements: 1, reads: 1, writes: 0, locks: 1 });
      counter.reset();
      await expect(
        fixture.db.transaction(() => Promise.reject(new Error("rollback witness"))),
      ).rejects.toThrow("rollback witness");
      expect(counter.counts()).toMatchObject({ statements: 2, transactions: 1, rollbacks: 1 });
    } finally {
      restore();
      await destroyTestDatabase(fixture.pglite);
    }
  });
});
