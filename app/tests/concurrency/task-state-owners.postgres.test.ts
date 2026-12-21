import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { runMigrations } from "../../scripts/db-migrate";
import { AGENT_EXECUTION_STATUS_SQL } from "@/server/db/agent-execution-status";
import {
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
} from "@/server/task-state/entity-dependencies";
import {
  taskEntityReaderQuery,
  taskEntityRowsQuery,
  taskEntityRecomputeSelect,
} from "@/server/task-state/entity-recompute";
import { taskStates, tasks } from "@/server/db/schema";
import { eq, sql, type SQLWrapper } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  buildTaskStateOwnerAgentLockQueries,
  buildTaskStateOwnerAgentReadByIdQuery,
  buildTaskStateOwnerAgentReadQueries,
  completedResultValidationOwnersQuery,
  latestDeliverableArtifactOwnersQuery,
} from "@/server/task-state/owners";
import {
  createPostgresTestEnv,
  describePostgres,
  postgresTestUrl,
  runPostgresCleanup,
  scratchDatabasePrefix,
  withDatabase,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

const STOPPED_HISTORY_SIZE = 100_000;

async function planningMemoryKB(session: PostgresSession, query: string): Promise<number> {
  const [row] = await session.query<{ "QUERY PLAN": [{ Planning: { "Memory Used": number } }] }>(
    `EXPLAIN (GENERIC_PLAN, MEMORY, FORMAT JSON) ${query}`,
  );
  const memory = row?.["QUERY PLAN"][0]?.Planning["Memory Used"];
  if (typeof memory !== "number" || !Number.isFinite(memory) || memory <= 0)
    throw new Error("EXPLAIN must report positive finite planning memory");
  return memory;
}

interface ExplainRow {
  "QUERY PLAN": string;
  [key: string]: string;
}

function planText(rows: readonly ExplainRow[]): string {
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

function expectBoundedPlan(plan: string, indexName: string, maxRows = 1): void {
  expect(plan).toContain(indexName);
  expect(plan).not.toContain("Seq Scan on agents");
  expect(plan).not.toContain("SubPlan");
  expect(plan).not.toContain("Sort");
  expect(plan).toContain("Buffers:");

  const indexLine = plan
    .split("\n")
    .find(
      (line) =>
        (line.includes("Index Scan") || line.includes("Index Only Scan")) &&
        line.includes(indexName),
    );
  if (indexLine === undefined) throw new Error(`missing ${indexName} index-scan node:\n${plan}`);
  const actual = /actual time=[^)]* rows=([\d.]+) loops=([\d.]+)/.exec(indexLine);
  const rows = actual?.[1];
  const loops = actual?.[2];
  if (rows === undefined || loops === undefined) {
    throw new Error(`missing actual row/loop evidence for ${indexName}:\n${plan}`);
  }
  expect(Number(rows) * Number(loops)).toBeLessThanOrEqual(maxRows);

  const removedRows = [...plan.matchAll(/Rows Removed by Filter: ([\d.]+)/g)].reduce(
    (total, match) => total + Number(match[1] ?? STOPPED_HISTORY_SIZE),
    0,
  );
  expect(removedRows).toBe(0);
  for (const match of plan.matchAll(/loops=([\d.]+)/g)) {
    expect(Number(match[1] ?? STOPPED_HISTORY_SIZE)).toBeLessThanOrEqual(1);
  }
}

describePostgres("task-state owner agent query plans", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "owner-plan", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    fixture = await seedProjectFixture(seeder);
    // The assignment deliberately leaves migration generation to one later
    // owner. Install the exact schema-declared indexes in this throwaway DB so
    // EXPLAIN can validate their production predicates and order now.
    await seeder.query(`CREATE INDEX IF NOT EXISTS artifacts_task_code_latest_idx
      ON artifacts (task_id, created_at DESC NULLS LAST, id DESC NULLS LAST)
      WHERE type IN ('commit', 'branch-pushed')`);
    await seeder.query(`CREATE INDEX IF NOT EXISTS artifacts_task_pr_latest_idx
      ON artifacts (task_id, created_at DESC NULLS LAST, id DESC NULLS LAST)
      WHERE type = 'pr'`);
    await seeder.query(`CREATE INDEX IF NOT EXISTS validations_task_completed_result_latest_idx
      ON validations (task_id, completed_at DESC NULLS LAST, id DESC NULLS LAST)
      WHERE kind = 'result' AND status = 'completed' AND completed_at IS NOT NULL`);
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("bounds CI request planning in full task projections and the adopted reader pass", async () => {
    const selection = {
      entityFields: TASK_ENTITY_FIELDS,
      internalFields: TASK_ENTITY_INTERNAL_FIELDS,
    };
    const id = "planning-control";
    const statements = await seeder.db.transaction((tx) =>
      Promise.resolve({
        mutation: taskEntityRowsQuery(tx, [id], selection).toSQL().sql,
        adoption: taskEntityReaderQuery(tx, [id], selection.entityFields).toSQL().sql,
        running: taskEntityReaderQuery(tx, [id], ["ciRunning"]).toSQL().sql,
        review: taskEntityReaderQuery(tx, [id], ["ciReportDueBy"]).toSQL().sql,
        handoff: taskEntityReaderQuery(tx, [id], ["ciOutcomeHandoff"]).toSQL().sql,
        full: tx
          .select(taskEntityRecomputeSelect(selection))
          .from(tasks)
          .innerJoin(taskStates, eq(tasks.id, taskStates.taskId))
          .where(eq(tasks.id, id))
          .toSQL().sql,
      }),
    );
    // PG18 KiB. Include the correlated CI owners even for a missing task:
    // unnamed reads pay for planning every branch before any row is returned.
    for (const [shape, limit] of [
      ["mutation", 16000],
      ["adoption", 17500],
      ["full", 21500],
      ["running", 5000],
      ["review", 11000],
      ["handoff", 9000],
    ] as const) {
      const statement = statements[shape];
      expect(statement.match(/\baccount_keys\b/g) ?? [], shape).toHaveLength(
        shape === "mutation" ? 0 : 1,
      );
      await planningMemoryKB(seeder, statement);
      expect(await planningMemoryKB(seeder, statement), shape).toBeLessThanOrEqual(limit);
    }
  });

  it("bounds activity and pause/slot projection planning against independent main SQL", async () => {
    // Frozen state-only expressions from main; no current predicate builder in the control.
    for (const [name, entityFields] of [
      ["activity", ["agentWorking", "agentDreaming"]],
      ["status", ["agentWorking", "agentDreaming", "agentSlotWaiting", "agentInputPending"]],
    ] as const) {
      const reference = readFileSync(
        new URL(`../fixtures/task-card-main-${name}.sql`, import.meta.url),
        "utf8",
      );
      const statement = seeder.db
        .select(
          taskEntityRecomputeSelect({
            entityFields,
            internalFields: [],
            includeAgentParts: false,
          }),
        )
        .from(tasks)
        .innerJoin(taskStates, eq(tasks.id, taskStates.taskId))
        .where(eq(tasks.id, "planning-control"))
        .toSQL().sql;
      await planningMemoryKB(seeder, statement);
      await planningMemoryKB(seeder, reference);
      const currentKB = await planningMemoryKB(seeder, statement);
      const mainKB = await planningMemoryKB(seeder, reference);
      console.info("TASK_CARD_PLANNING_KB", { name, currentKB, mainKB });
      expect(
        currentKB,
        `${name} projection must remain within twice same-server main`,
      ).toBeLessThanOrEqual(mainKB * 2);
    }
  });

  it("bounds cached execution-status body planning against an independent SQL control", async () => {
    const [definition] = await seeder.query<{ prosrc: string }>(
      `SELECT prosrc FROM pg_proc WHERE oid='public.unc_agent_execution_status(integer)'::regprocedure`,
    );
    if (!definition) throw new Error("missing execution-status function");
    const current = definition.prosrc.replaceAll("agent_id_arg", () => "$1");
    const reference = readFileSync(
      new URL("../fixtures/task-card-status-body.sql", import.meta.url),
      "utf8",
    );
    await planningMemoryKB(seeder, current);
    await planningMemoryKB(seeder, reference);
    const currentKB = await planningMemoryKB(seeder, current);
    const referenceKB = await planningMemoryKB(seeder, reference);
    console.info("TASK_CARD_CACHED_BODY_KB", { currentKB, referenceKB });
    expect(
      currentKB,
      "cached body planning must not grow behind an opaque outer call",
    ).toBeLessThanOrEqual(referenceKB);
  });

  it("keeps migration and template execution-status functions identical and non-inlined", async () => {
    interface FunctionDefinition {
      provolatile: string;
      proconfig: string[];
      prosrc: string;
    }
    const query = `SELECT provolatile, proconfig, btrim(prosrc, E'\\n \\t') AS prosrc
      FROM pg_proc WHERE oid='public.unc_agent_execution_status(integer)'::regprocedure`;
    const expected = {
      provolatile: "s",
      proconfig: ["search_path=pg_catalog, public"],
      prosrc: AGENT_EXECUTION_STATUS_SQL.split("$status$")[1]?.trim(),
    };
    const [template] = await seeder.query<FunctionDefinition>(query);
    expect(template).toEqual(expected);

    // Read the final migrated catalog, independent of the test template which
    // installs the TypeScript body directly.
    const base = postgresTestUrl();
    if (!base) throw new Error("PostgreSQL test URL is required");
    const database = `${scratchDatabasePrefix()}owner_migrate_${randomBytes(8).toString("hex")}`;
    const connectionString = withDatabase(base, database);
    const admin = new Client({ connectionString: base });
    const migrated = new Client({ connectionString });
    let created = false;
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${database}"`);
      created = true;
      await runMigrations({ databaseUrl: connectionString });
      await migrated.connect();
      const { rows } = await migrated.query<FunctionDefinition>(query);
      expect(rows).toEqual([expected]);
    } finally {
      await runPostgresCleanup([
        () => migrated.end(),
        async () => {
          if (created) await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
        },
        () => admin.end(),
      ]);
    }
  }, 120_000);

  it("bounds resolver and transition-lock scans independently of stopped history", async () => {
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 1 });
    await seeder.query(
      `INSERT INTO agents
         (task_id, role_id, state, agent_config, worktree_path, branch_name, wire_name)
       VALUES ($1, $2, 'idle', '{"type":"claude","model":"sonnet"}'::jsonb,
               '/tmp/live', 'live', 'live')`,
      [taskId, fixture.roleId],
    );
    await seeder.query(
      `INSERT INTO agents
         (task_id, role_id, state, agent_config, worktree_path, branch_name, wire_name)
       SELECT $1, $2, 'unknown', '{"type":"claude","model":"sonnet"}'::jsonb,
              '', '', 'history-' || n
       FROM generate_series(1, $3) AS n`,
      [taskId, fixture.roleId, STOPPED_HISTORY_SIZE],
    );
    const distractorTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 2 });
    await seeder.query(
      `INSERT INTO agents
         (task_id, role_id, state, agent_config, worktree_path, branch_name, wire_name)
       SELECT $1, $2, 'unknown', '{"type":"claude","model":"sonnet"}'::jsonb,
              '', '', 'distractor-' || n
       FROM generate_series(1, $3) AS n`,
      [distractorTaskId, fixture.roleId, STOPPED_HISTORY_SIZE],
    );
    await seeder.query("ANALYZE agents");
    const ownerRows = await seeder.query<{ live_id: number; anchor_id: number }>(
      `SELECT min(id) FILTER (WHERE state = 'idle')::integer AS live_id,
              max(id)::integer AS anchor_id
         FROM agents WHERE task_id = $1`,
      [taskId],
    );
    const liveId = ownerRows[0]?.live_id;
    const anchorId = ownerRows[0]?.anchor_id;
    if (liveId === undefined || anchorId === undefined) throw new Error("seeded owners missing");

    const plans = await seeder.db.transaction(async (tx) => {
      const read = buildTaskStateOwnerAgentReadQueries(tx, taskId, []);
      const lock = buildTaskStateOwnerAgentLockQueries(tx, taskId, []);
      const exactRead = buildTaskStateOwnerAgentReadQueries(tx, taskId, [anchorId]).exact;
      if (read.newest === null || lock.newest === null) {
        throw new Error("empty exact-owner set must include the newest-agent anchor");
      }
      if (exactRead === null) {
        throw new Error("non-empty exact-owner set must include an exact read query");
      }
      const explain = async (query: SQLWrapper): Promise<string> => {
        const result = await tx.execute<ExplainRow>(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) `.append(query.getSQL()),
        );
        return planText(result.rows);
      };
      return {
        resolverLive: await explain(read.live),
        resolverAnchor: await explain(read.newest),
        resolverAnchorRow: await explain(
          buildTaskStateOwnerAgentReadByIdQuery(tx, taskId, anchorId),
        ),
        lockLiveDiscovery: await explain(lock.current),
        lockAnchor: await explain(lock.newest),
        resolverExact: await explain(exactRead),
        lockExact: await explain(lock.lockByIds([anchorId])),
        lockFinal: await explain(lock.lockByIds([liveId, anchorId])),
      };
    });

    const resolverLivePlan = plans.resolverLive;
    const resolverAnchorPlan = plans.resolverAnchor;
    const resolverAnchorRowPlan = plans.resolverAnchorRow;
    const lockLivePlan = plans.lockLiveDiscovery;
    const lockAnchorPlan = plans.lockAnchor;

    expectBoundedPlan(resolverLivePlan, "agents_task_live_idx");
    expectBoundedPlan(resolverAnchorPlan, "agents_task_id_order_idx");
    const resolverAnchorRowIndex = [
      "agents_pkey",
      "agents_task_id_order_idx",
      "agents_task_id_uidx",
    ].find((indexName) => resolverAnchorRowPlan.includes(indexName));
    if (resolverAnchorRowIndex === undefined) {
      throw new Error(
        `resolver anchor-row lookup did not use an agent index:\n${resolverAnchorRowPlan}`,
      );
    }
    expectBoundedPlan(resolverAnchorRowPlan, resolverAnchorRowIndex);
    expectBoundedPlan(lockLivePlan, "agents_task_live_idx");
    expectBoundedPlan(lockAnchorPlan, "agents_task_id_order_idx");
    for (const exactPlan of [plans.resolverExact, plans.lockExact, plans.lockFinal]) {
      const exactIndex = ["agents_pkey", "agents_task_id_order_idx", "agents_task_id_uidx"].find(
        (indexName) => exactPlan.includes(indexName),
      );
      if (exactIndex === undefined)
        throw new Error(`exact lookup missed an agent index:\n${exactPlan}`);
      expectBoundedPlan(exactPlan, exactIndex, 2);
    }
    for (const anchorPlan of [resolverAnchorPlan, lockAnchorPlan]) {
      expect(anchorPlan).toMatch(/Index (?:Only )?Scan Backward using agents_task_id_order_idx/);
    }
  }, 180_000);

  it("bounds newest deliverable and completed-code validation owners by ordered partial indexes", async () => {
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 3 });
    await seeder.query(
      `INSERT INTO artifacts (id, task_id, seq, type, title, ref_data, created_at)
       SELECT 'history-artifact-' || n, $1, n,
              CASE WHEN n % 2 = 0 THEN 'commit' ELSE 'pr' END, '', '{}'::jsonb,
              now() - (n * interval '1 second')
         FROM generate_series(1, $2) AS n`,
      [taskId, STOPPED_HISTORY_SIZE],
    );
    await seeder.query(
      `INSERT INTO artifacts (id, task_id, seq, type, title, ref_data, created_at) VALUES
       ('latest-code', $1, 1, 'commit', '', '{}'::jsonb, now()),
       ('latest-pr', $1, 2, 'pr', '', '{}'::jsonb, now())`,
      [taskId],
    );
    await seeder.query(
      `INSERT INTO validations (id, project_id, number, task_id, kind, status, completed_at)
       SELECT 'history-validation-' || n, $2, 100000 + n, $1, 'result', 'completed',
              now() - (n * interval '1 second')
         FROM generate_series(1, $3) AS n`,
      [taskId, fixture.projectId, STOPPED_HISTORY_SIZE],
    );
    await seeder.query(
      `INSERT INTO validations (id, project_id, number, task_id, kind, status, completed_at) VALUES
       ('completed-result-1', $2, 200001, $1, 'result', 'completed', now()),
       ('completed-result-2', $2, 200002, $1, 'result', 'completed', now() - interval '1 second')`,
      [taskId, fixture.projectId],
    );
    await seeder.query("ANALYZE artifacts");
    await seeder.query("ANALYZE validations");

    const plans = await seeder.db.transaction(async (tx) => {
      const explain = async (query: SQLWrapper): Promise<string> => {
        const result = await tx.execute<ExplainRow>(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) `.append(query.getSQL()),
        );
        return planText(result.rows);
      };
      return {
        artifacts: await explain(latestDeliverableArtifactOwnersQuery(tx, taskId)),
        validations: await explain(completedResultValidationOwnersQuery(tx, taskId)),
      };
    });
    expectBoundedPlan(plans.artifacts, "artifacts_task_code_latest_idx");
    expectBoundedPlan(plans.artifacts, "artifacts_task_pr_latest_idx");
    expectBoundedPlan(plans.validations, "validations_task_completed_result_latest_idx", 4);
    expect(plans.artifacts).not.toContain("Seq Scan on artifacts");
    expect(plans.validations).not.toContain("Seq Scan on validations");
  }, 180_000);
});
