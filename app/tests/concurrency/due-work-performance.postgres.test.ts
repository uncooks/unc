import { readFileSync } from "node:fs";
import { z } from "zod";
import { isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { events } from "@/server/db/schema";
import {
  registerDueWorkJob,
  idleDueWorkPollForTests,
  claimDueRows,
  claimDueRowsQuery,
  dueRowCandidateQuery,
} from "@/server/scheduler/due-work";
import { followupRepairColumns } from "@/server/scheduler/due-work-columns";
import {
  exhaustedRoutingDeliveryCandidates,
  createIntegrationDeliveryJob,
} from "@/server/integrations/routing/processor";
import { createProjectHookCleanupJob } from "@/server/git/github-app/project-cutover";
import { backendAnonymousKiB, measurePolling } from "../helpers/postgres-polling-benchmark";
import { seedSyntheticCorpus } from "../helpers/synthetic-corpus";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const migrationPath =
  "drizzle/migrations/20261010160749_scheduler_due_work_statistics/migration.sql";
const migration = readFileSync(migrationPath, "utf8");
const HISTORY_COUNT = 1_300_000;
const options = {
  ...followupRepairColumns,
  limit: 4,
  extraPredicate: isNull(events.followupInputEnqueuedAt),
};
interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Plan Rows": number;
  "Actual Rows": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  "Exact Heap Blocks"?: number;
  "Lossy Heap Blocks"?: number;
  "Total Cost": number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Plans?: PlanNode[];
}
interface Plan {
  Plan: PlanNode;
  "Planning Time": number;
  "Execution Time": number;
  JIT?: { Functions: number; Timing?: { Total: number } };
}
function nodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodes)];
}
async function explain(session: PostgresSession, disableJit = false): Promise<Plan> {
  await session.query("BEGIN");
  try {
    if (disableJit) await session.query("SET LOCAL jit = off");
    const result = await session.db.execute<{ "QUERY PLAN": Plan[] }>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${claimDueRowsQuery(options)}`,
    );
    const plan = result.rows[0]?.["QUERY PLAN"][0];
    if (!plan) throw new Error("missing full claim plan");
    return plan;
  } finally {
    await session.query("ROLLBACK");
  }
}

function expectCheap(plan: Plan, fixture: "empty" | "sparse" | "unanalyzed" = "empty"): void {
  expect(plan.JIT).toBeUndefined();
  expect(plan.Plan["Total Cost"]).toBeLessThan(1000);
  expect(plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"]).toBeLessThan(
    fixture === "sparse" ? 1000 : 32,
  );
  const scans = nodes(plan.Plan).filter(
    (node) => node["Relation Name"] === "events" && node["Node Type"].includes("Scan"),
  );
  expect(scans.length).toBeGreaterThan(0);
  for (const scan of scans) {
    expect(scan["Node Type"]).not.toBe("Seq Scan");
    // Without column statistics the estimates can be large even for an empty index seek.
    if (fixture !== "unanalyzed") expect(scan["Plan Rows"]).toBeLessThan(100);
    expect(
      scan["Actual Rows"] +
        (scan["Rows Removed by Filter"] ?? 0) +
        (scan["Rows Removed by Index Recheck"] ?? 0),
    ).toBeLessThan(20);
    expect(scan["Lossy Heap Blocks"] ?? 0).toBe(0);
    expect(scan["Exact Heap Blocks"] ?? 0).toBeLessThan(20);
  }
  const indexes = nodes(plan.Plan).map((node) => node["Index Name"]);
  expect(indexes).toContain("events_followup_repair_at_idx");
  expect(indexes).toContain("events_followup_repair_claim_idx");
}

async function expectCheapEmptyProbe(
  session: PostgresSession,
  fixture: "empty" | "unanalyzed" = "empty",
): Promise<void> {
  const result = await session.db.execute<{ "QUERY PLAN": Plan[] }>(
    sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${dueRowCandidateQuery(options)}`,
  );
  const plan = result.rows[0]?.["QUERY PLAN"][0];
  if (!plan) throw new Error("missing candidate plan");
  expect(plan.Plan["Actual Rows"]).toBe(0);
  expectCheap(plan, fixture);
}

describePostgres("full followup claim with historical events", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let projectId: string;
  beforeAll(async () => {
    async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
      const started = performance.now();
      console.info(`[due-work fixture] starting ${name}`);
      try {
        const result = await run();
        console.info(
          `[due-work fixture] finished ${name} in ${Math.round(performance.now() - started)}ms`,
        );
        return result;
      } catch (cause) {
        throw new Error(`due-work fixture failed during ${name}`, { cause });
      }
    }
    env = await step("schema clone", () =>
      createPostgresTestEnv({ label: "due_work_perf", schema: { kind: "app" } }),
    );
    session = await env.session("due work performance");
    const fixture = await step("task scaffold", () =>
      scaffoldTask(session.db, { withWorker: false }),
    );
    projectId = fixture.projectId;
    if (process.env.UNC_PG_BENCH_CONTAINER) {
      await step("synthetic corpus", () =>
        seedSyntheticCorpus(session.db, { projectId, memories: 260, chunksPerMemory: 10 }),
      );
    }
    // Disable automatic statistics only in this disposable database. Add nullable
    // columns after ANALYZE to reproduce a deployed schema/backfill boundary.
    await step("historical schema", async () => {
      await session.query(`ALTER TABLE events SET (autovacuum_enabled = false)`);
      await session.query(`ALTER TABLE events DROP COLUMN followup_repair_at,
        DROP COLUMN followup_repair_claim_token, DROP COLUMN followup_repair_claim_until`);
    });
    await step("historical events", async () => {
      // Autocommit batches bound pending FK-trigger work without weakening
      // the full-schema fixture or reducing the planner's historical corpus.
      const batchSize = 10_000;
      for (let first = 1; first <= HISTORY_COUNT; first += batchSize) {
        const last = Math.min(first + batchSize - 1, HISTORY_COUNT);
        try {
          await session.query(
            `INSERT INTO events (id, task_id, event_type, source, payload)
            SELECT lpad(n::text, 26, '0'), $1, 'UserChat', 'user',
              jsonb_build_object('message', repeat('historical event ', 32))
            FROM generate_series($2::int, $3::int) n`,
            [fixture.taskId, first, last],
          );
        } catch (cause) {
          throw new Error(`historical event batch ${first}-${last} failed`, { cause });
        }
      }
      expect(
        (
          await session.query<{ n: number }>(
            "SELECT count(*)::int n FROM events WHERE task_id=$1 AND event_type='UserChat'",
            [fixture.taskId],
          )
        )[0]?.n,
      ).toBe(HISTORY_COUNT);
    });
    await step("statistics and repair indexes", async () => {
      await session.query(`ANALYZE events`);
      await session.query(`ALTER TABLE events ADD COLUMN followup_repair_at timestamptz,
        ADD COLUMN followup_repair_claim_token text, ADD COLUMN followup_repair_claim_until timestamptz`);
      await session.query(`CREATE INDEX events_followup_repair_at_idx ON events
        (greatest(followup_repair_at, coalesce(followup_retry_not_before, followup_repair_at)), id)
        WHERE followup_repair_at IS NOT NULL AND followup_repair_claim_token IS NULL
          AND followup_retry_gave_up_at IS NULL`);
      await session.query(`CREATE INDEX events_followup_repair_claim_idx ON events (followup_repair_claim_until)
        WHERE followup_repair_claim_until IS NOT NULL`);
    });
    await step("fresh measurement backend", async () => {
      await session.end();
      session = await env.session("fresh poll backend");
      await session.query(`SET jit = on; SET jit_above_cost = 100000`);
    });
  }, 300_000);
  afterAll(async () => env.destroy());

  it("reproduces compilation of the full empty claim without column statistics", async () => {
    expect(
      (await session.query<{ available: boolean }>(`SELECT pg_jit_available() AS available`))[0]
        ?.available,
    ).toBe(true);
    expect(
      await session.query(`SELECT attname FROM pg_stats WHERE tablename = 'events'
      AND attname LIKE 'followup_repair%'`),
    ).toEqual([]);
    await expectCheapEmptyProbe(session, "unanalyzed");
    const beforeKiB = backendAnonymousKiB(session);
    const plan = await explain(session);
    console.info("baseline backend memory KiB", {
      beforeKiB,
      afterKiB: backendAnonymousKiB(session),
    });
    console.info("full claim missing statistics", JSON.stringify(plan));
    expect(plan.Plan["Actual Rows"]).toBe(0);
    expect(plan.Plan["Total Cost"]).toBeGreaterThan(100_000);
    expect(plan.JIT?.Functions).toBeGreaterThan(0);
    expect(Math.max(...nodes(plan.Plan).map((node) => node["Plan Rows"]))).toBeGreaterThan(100_000);
  }, 30_000);

  it("suppresses JIT with missing statistics without pretending the scan is cheap", async () => {
    const plan = await explain(session, true);
    expect(plan.JIT).toBeUndefined();
    expect(plan.Plan["Total Cost"]).toBeGreaterThan(100_000);
    expect(plan.Plan["Actual Rows"]).toBe(0);
  });

  it.skipIf(!process.env.UNC_PG_BENCH_CONTAINER)(
    "measures missing-statistics polling with and without graph rebuilds",
    async () => {
      for (const phase of ["missing-stats-jit-on", "missing-stats-local-off"] as const) {
        await measurePolling(env, projectId, phase, false);
        await measurePolling(env, projectId, phase, true);
      }
    },
    180_000,
  );

  it("repairs statistics through the forward migration and makes the full empty claim cheap", async () => {
    // Replay against the named migration's owner shapes, including retired owners.
    // Only ANALYZE columns absent from the live disposable schema are restored.
    const snapshot = z
      .object({
        ddl: z.array(
          z.object({
            entityType: z.string(),
            table: z.string().optional(),
            name: z.string(),
            type: z.string().optional(),
          }),
        ),
      })
      .parse(
        JSON.parse(readFileSync(migrationPath.replace("migration.sql", "snapshot.json"), "utf8")),
      );
    for (const match of migration.matchAll(/ANALYZE "(\w+)" \(([^;]+)\);/g)) {
      const table = match[1];
      if (!table || !match[2]) throw new Error("invalid ANALYZE statement");
      const columns = [...match[2].matchAll(/"(\w+)"/g)].map((column) => column[1]);
      const existing = await session.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        [table],
      );
      const missing = columns.filter(
        (column) => !existing.some((entry) => entry.column_name === column),
      );
      const definitions = missing.map((name) => {
        const column = snapshot.ddl.find(
          (entry) => entry.entityType === "columns" && entry.table === table && entry.name === name,
        );
        if (!column?.type) throw new Error(`historical column missing: ${table}.${name}`);
        return `"${name}" ${column.type}`;
      });
      if (existing.length === 0)
        await session.query(`CREATE TABLE "${table}" (${definitions.join(", ")})`);
      else
        for (const definition of definitions)
          await session.query(`ALTER TABLE "${table}" ADD COLUMN ${definition}`);
    }
    for (const statement of migration.split("--> statement-breakpoint")) {
      await session.query(statement);
    }
    // Verify every listed column on populated owners. PostgreSQL does not create
    // pg_stats entries for empty tables.
    for (const match of migration.matchAll(/ANALYZE "(\w+)" \(([^;]+)\);/g)) {
      const table = match[1];
      if (!table || !match[2]) throw new Error("invalid ANALYZE statement");
      const columns = [...match[2].matchAll(/"(\w+)"/g)].map((column) => column[1]);
      const rows = await session.query<{ populated: boolean }>(
        `SELECT EXISTS (SELECT FROM "${table}") AS populated`,
      );
      if (!rows[0]?.populated) continue;
      const stats = await session.query<{ attname: string }>(
        "SELECT attname FROM pg_stats WHERE schemaname = 'public' AND tablename = $1",
        [table],
      );
      expect(stats.map((row) => row.attname)).toEqual(expect.arrayContaining(columns));
    }
    expect((await session.query<{ jit: string }>("SHOW jit"))[0]?.jit).toBe("on");
    const plan = await explain(session);
    console.info("full claim analyzed", JSON.stringify(plan));
    expect(plan.Plan["Actual Rows"]).toBe(0);
    expectCheap(plan);
    // Deliberately force the threshold below even this cheap plan. The local
    // policy must still suppress compilation, then restore the session setting.
    await session.query("SET jit_above_cost = 0");
    expect((await explain(session)).JIT?.Functions).toBeGreaterThan(0);
    expectCheap(await explain(session, true));
    expect((await session.query<{ jit: string }>("SHOW jit"))[0]?.jit).toBe("on");
    await session.query("SET jit_above_cost = 100000");
  }, 60_000);

  it.skipIf(!process.env.UNC_PG_BENCH_CONTAINER)(
    "measures analyzed polling with and without graph rebuilds",
    async () => {
      await measurePolling(env, projectId, "analyzed-local-off", false);
      await measurePolling(env, projectId, "analyzed-local-off", true);
    },
    120_000,
  );

  it("checks fresh and expired ranges without scanning retry-delayed history", async () => {
    await session.query(`UPDATE events SET followup_repair_at = now() - interval '1 day',
      followup_retry_not_before = now() + interval '1 day'
      WHERE id BETWEEN lpad('20',26,'0') AND lpad('2019',26,'0')`);
    await expectCheapEmptyProbe(session);
  });

  it("keeps sparse scans cheap and preserves ordering and SKIP LOCKED on events", async () => {
    await session.query(`UPDATE events SET
      followup_repair_at = CASE WHEN id = lpad('1',26,'0') THEN NULL
        WHEN id IN (lpad('6',26,'0'), lpad('8',26,'0')) THEN now() + interval '1 day'
        WHEN id = lpad('2',26,'0') THEN now() - interval '2 days'
        ELSE now() - interval '1 day' END,
      followup_repair_claim_token = CASE WHEN id IN (lpad('1',26,'0'), lpad('5',26,'0'), lpad('8',26,'0')) THEN 'old-token' END,
      followup_repair_claim_until = CASE WHEN id IN (lpad('1',26,'0'), lpad('8',26,'0')) THEN now() - interval '1 hour'
        WHEN id = lpad('5',26,'0') THEN now() + interval '1 day' END,
      followup_input_enqueued_at = CASE WHEN id = lpad('7',26,'0') THEN now() END
      WHERE id BETWEEN lpad('1',26,'0') AND lpad('8',26,'0')`);
    const plan = await explain(session);
    expectCheap(plan, "sparse");
    expect(plan.Plan["Actual Rows"]).toBe(4);
    const holder = await env.session("sparse event holder");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM events WHERE id = lpad('2',26,'0') FOR UPDATE");
    await session.query("SET statement_timeout = '3s'");
    try {
      const rows = await claimDueRows(session.db, options);
      expect(rows.map((row) => row.id)).toEqual([3, 4].map((id) => String(id).padStart(26, "0")));
      expect(rows.every((row) => row.followupRepairClaimToken !== "old-token")).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      await session.query("RESET statement_timeout");
    }
    const remaining = await claimDueRows(session.db, options);
    expect(remaining.map((row) => row.id)).toEqual(["2".padStart(26, "0")]);
  });

  it("applies the policy to actual claims and restores it after commit and rollback", async () => {
    // Rows 1-8 keep the backoffs and leases the previous test's claims left on them, which
    // fall due on the wall clock; clear them so only row 9 is claimable. Before the trigger,
    // which rejects claim-token writes made with JIT on.
    await session.query(`UPDATE events SET
      followup_repair_at = CASE WHEN id = lpad('9',26,'0') THEN now() - interval '1 second' END,
      followup_repair_claim_token = NULL, followup_repair_claim_until = NULL
      WHERE id BETWEEN lpad('1',26,'0') AND lpad('9',26,'0')`);
    await session.query(`CREATE FUNCTION check_claim_jit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('jit') <> 'off' THEN RAISE EXCEPTION 'claim JIT must be off'; END IF;
        IF current_setting('test.fail_claim', true) = 'yes' THEN RAISE EXCEPTION 'injected claim failure'; END IF;
        RETURN NEW;
      END $$`);
    await session.query(`CREATE TRIGGER check_claim_jit BEFORE UPDATE OF followup_repair_claim_token
      ON events FOR EACH ROW EXECUTE FUNCTION check_claim_jit()`);
    await session.query("SET jit_above_cost = 0");
    try {
      await session.query("SET test.fail_claim = 'yes'");
      await expect(claimDueRows(session.db, options)).rejects.toThrow();
      expect((await session.query<{ jit: string }>("SHOW jit"))[0]?.jit).toBe("on");
      await session.query("SET test.fail_claim = 'no'");
      const rows = await claimDueRows(session.db, options);
      expect(rows.map((row) => row.id)).toEqual(["9".padStart(26, "0")]);
      expect((await session.query<{ jit: string }>("SHOW jit"))[0]?.jit).toBe("on");
    } finally {
      await session.query(
        "DROP TRIGGER check_claim_jit ON events; DROP FUNCTION check_claim_jit(); RESET jit_above_cost",
      );
    }
  });
});

describePostgres("empty claims with producer-rearmed retry history", () => {
  let env: PostgresTestEnv, session: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "due_retry_perf", schema: { kind: "app" } });
    session = await env.session("retry history polling");
  }, 180_000);
  afterAll(async () => env.destroy());

  it("skips a tuple rewritten between due discovery and the claim lock, then claims it next tick", async () => {
    const fixture = await scaffoldTask(session.db, { withWorker: false });
    const id = "00000000000000000000000099";
    const now = new Date("2030-01-01T00:00:00Z");
    await session.query(
      `INSERT INTO events (id, task_id, event_type, source, payload, followup_repair_at)
       VALUES ($1, $2, 'UserChat', 'user', '{}', $3)`,
      [id, fixture.taskId, now],
    );
    const writer = await env.session("concurrent event writer");
    const gate = 2334001;
    await writer.query("BEGIN");
    await writer.query("SELECT pg_advisory_xact_lock($1)", [gate]);
    const optionsForRow = {
      ...options,
      now,
      limit: 1,
      extraPredicate: sql`${events.id} = ${id}`,
    };
    const pending = claimDueRows(session.db, {
      ...optionsForRow,
      // The correlated predicate runs on the fetched tuple before its row lock.
      extraPredicate: sql`${optionsForRow.extraPredicate}
        AND (SELECT ${events.id} IS NOT NULL FROM pg_advisory_xact_lock(${gate}::bigint))`,
    });
    try {
      expect(await env.waitUntilBlocked(session, { operation: pending })).toContain(writer.pid);
      await writer.query("UPDATE events SET payload = '{}'::jsonb WHERE id = $1", [id]);
    } finally {
      await writer.query("COMMIT");
      await pending;
    }
    expect(await pending).toEqual([]);
    expect((await claimDueRows(session.db, optionsForRow)).map((row) => row.id)).toEqual([id]);
    expect(await claimDueRows(session.db, optionsForRow)).toEqual([]);
  });

  it("keeps 10k exhausted and backing-off followups out of the eligible due range", async () => {
    const fixture = await scaffoldTask(session.db, { withWorker: false });
    await session.query(
      `INSERT INTO events (id, task_id, event_type, source, payload,
      followup_retry_attempts, followup_retry_first_failed_at, followup_retry_not_before,
      followup_retry_gave_up_at, followup_repair_at)
      SELECT lpad((10000000 + n)::text, 26, '0'), $1, 'UserChat', 'user',
        '{"followupIntent":{"kind":"closed_success_followup"}}'::jsonb,
        20, CASE WHEN n % 2 = 0 THEN now() - interval '1 hour' ELSE now() - interval '1 day' END,
        CASE WHEN n % 2 = 0 THEN now() + interval '5 minutes' END,
        CASE WHEN n % 2 = 1 THEN now() END,
        CASE WHEN n % 2 = 0 THEN now() + interval '5 minutes' END
      FROM generate_series(1, 10000) n`,
      [fixture.taskId],
    );
    const { armTaskDueWork } = await import("@/server/scheduler/due-work-producers");
    // Exercise the production producer repeatedly against both episode states.
    for (let n = 0; n < 3; n += 1)
      await session.db.transaction((tx) => armTaskDueWork(tx, fixture.taskId));
    expect(
      await session.query(
        `SELECT count(*)::int AS count FROM events WHERE task_id = $1
      AND (followup_repair_at <= now() OR (followup_retry_gave_up_at IS NOT NULL AND followup_repair_at IS NOT NULL))`,
        [fixture.taskId],
      ),
    ).toEqual([{ count: 0 }]);
    expect(
      await session.query(
        `SELECT count(*)::int AS count FROM events WHERE task_id = $1
      AND followup_retry_gave_up_at IS NOT NULL AND followup_repair_at IS NULL`,
        [fixture.taskId],
      ),
    ).toEqual([{ count: 5000 }]);
    await session.query("ANALYZE events; SET jit_above_cost = 100000");
    for (let tick = 0; tick < 3; tick += 1) {
      const plan = await explain(session);
      expect(plan.Plan["Actual Rows"]).toBe(0);
      expectCheap(plan);
      expect(await claimDueRows(session.db, options)).toEqual([]);
    }
  }, 60_000);
});

describePostgres("idle inbox settle sweep and hook-cleanup claim", () => {
  const SETTLED_COUNT = 25_000;
  const OPEN_COUNT = 2_000;
  const statisticsPath = "drizzle/migrations/20261109075928_due_work_idle_statistics/migration.sql";
  let env: PostgresTestEnv, session: PostgresSession;
  let fixture: Awaited<ReturnType<typeof scaffoldTask>>;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "due_idle_perf", schema: { kind: "app" } });
    session = await env.session("idle sweep polling");
    fixture = await scaffoldTask(session.db, { withWorker: false });
    // Settled history plus open, not-yet-exhausted deliveries. Row checks
    // run at statement end, so the CTE inserts satisfy each other's foreign keys.
    await session.query(
      `WITH n AS (SELECT generate_series(1, $2::int + $3::int) AS n),
      receipts AS (
        INSERT INTO integration_receipts (id, account_id, provider, connection_key, occurrence_id, payload_hash)
        SELECT md5('receipt' || n)::uuid, $1, 'fixture', 'perf', 'occ-' || n, repeat('a', 64) FROM n),
      inbox AS (
        INSERT INTO integration_inbox (id, account_id, provider, connection_key, occurrence_id,
          payload_hash, event_class, event_type, actor, envelope, payload, access_target, received_at)
        SELECT md5('inbox' || n)::uuid, $1, 'fixture', 'perf', 'occ-' || n, repeat('a', 64),
          'fresh', 'message', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, now() FROM n)
      INSERT INTO integration_inbox_deliveries (id, inbox_id, account_id, receipt_id, status, decision,
        settled_at)
      SELECT md5('delivery' || n)::uuid, md5('inbox' || n)::uuid, $1, md5('receipt' || n)::uuid,
        CASE WHEN n > $2 THEN 'pending' ELSE 'settled' END::integration_delivery_status,
        CASE WHEN n > $2 THEN NULL ELSE 'created' END::integration_decision,
        CASE WHEN n > $2 THEN NULL ELSE now() END
      FROM n`,
      [fixture.accountId, SETTLED_COUNT, OPEN_COUNT],
    );
    await session.query(
      `INSERT INTO project_hook_cleanups (id, account_id, project_id, provider,
      repo_url, hook_id, due_at) VALUES ('perf-cleanup', $1, $2, 'github',
      'https://github.com/acme/perf', 'hook-perf', now() - interval '1 second')`,
      [fixture.accountId, fixture.projectId],
    );
    for (const statement of readFileSync(statisticsPath, "utf8").split("--> statement-breakpoint"))
      await session.query(statement);
    await session.query("SET jit = on; SET jit_above_cost = 0");
  }, 180_000);
  afterAll(async () => env.destroy());

  async function installJitTrigger(table: string, column: string): Promise<() => Promise<void>> {
    const name = `check_${table}_jit`;
    await session.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('jit') <> 'off' THEN RAISE EXCEPTION '% JIT must be off', TG_TABLE_NAME; END IF;
        RETURN NEW;
      END $$`);
    await session.query(`CREATE TRIGGER ${name} BEFORE UPDATE OF ${column} ON ${table}
      FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    return async () => {
      await session.query(`DROP TRIGGER ${name} ON ${table}; DROP FUNCTION ${name}()`);
    };
  }

  it("repairs statistics on the idle due-work owners", async () => {
    for (const table of ["project_hook_cleanups", "integration_inbox_deliveries"]) {
      const stats = await session.query<{ attname: string }>(
        "SELECT attname FROM pg_stats WHERE schemaname = 'public' AND tablename = $1",
        [table],
      );
      expect(stats.length).toBeGreaterThan(0);
    }
    const never = await session.query<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relname IN ('project_hook_cleanups',
        'external_failure_causes', 'external_failure_blocked_work') AND reltuples < 0`,
    );
    expect(never).toEqual([]);
  });

  it("skips both settled history and unexhausted open deliveries on an idle sweep", async () => {
    await session.query("BEGIN");
    try {
      const result = await session.db.execute<{ "QUERY PLAN": Plan[] }>(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${exhaustedRoutingDeliveryCandidates(session.db)}`,
      );
      const plan = result.rows[0]?.["QUERY PLAN"][0];
      if (!plan) throw new Error("missing settle sweep plan");
      console.info("idle settle sweep", JSON.stringify(plan));
      expect(plan.Plan["Actual Rows"]).toBe(0);
      // Settled history must not be visited at all, by scan or by per-inbox lookups.
      expect(plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"]).toBeLessThan(32);
      const scans = nodes(plan.Plan).filter(
        (node) => node["Relation Name"] === "integration_inbox_deliveries",
      );
      expect(scans.length).toBeGreaterThan(0);
      for (const scan of scans) {
        expect(scan["Node Type"]).not.toBe("Seq Scan");
        expect(scan["Actual Rows"] + (scan["Rows Removed by Filter"] ?? 0)).toBeLessThan(10);
      }
      expect(nodes(plan.Plan).map((node) => node["Index Name"])).toContain(
        "integration_inbox_deliveries_exhausted_idx",
      );
    } finally {
      await session.query("ROLLBACK");
    }
  });

  it("settles an exhausted delivery with JIT off and restores the session policy", async () => {
    const [row] = await session.query<{ id: string }>("SELECT md5('delivery' || $1)::uuid AS id", [
      SETTLED_COUNT + 1,
    ]);
    if (!row) throw new Error("missing open delivery");
    const { id } = row;
    await session.query(
      `UPDATE integration_inbox_deliveries SET retry_gave_up_at = now(),
        retry_last_error = 'lease_expired' WHERE id = $1`,
      [id],
    );
    const drop = await installJitTrigger("integration_inbox_deliveries", "status");
    const job = createIntegrationDeliveryJob(session.db);
    const stop = registerDueWorkJob(job);
    try {
      expect(await idleDueWorkPollForTests(session.db, job.name, new Date())).toBe(false);
    } finally {
      stop();
      await drop();
    }
    expect(
      await session.query("SELECT status, reason FROM integration_inbox_deliveries WHERE id = $1", [
        id,
      ]),
    ).toEqual([{ status: "settled", reason: "dead_letter" }]);
    expect((await session.query<{ jit: string }>("SHOW jit"))[0]?.jit).toBe("on");
  });

  it("claims hook cleanup with JIT off and restores the session policy", async () => {
    const drop = await installJitTrigger("project_hook_cleanups", "claim_token");
    try {
      const items = await createProjectHookCleanupJob(session.db).claim(session.db, { limit: 1 });
      expect(items.map((item) => item.row.id)).toEqual(["perf-cleanup"]);
    } finally {
      await drop();
    }
    expect((await session.query<{ jit: string }>("SHOW jit"))[0]?.jit).toBe("on");
  });
});
