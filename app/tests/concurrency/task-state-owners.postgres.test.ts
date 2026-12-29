import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { runMigrations } from "../../scripts/db-migrate";
import { AGENT_EXECUTION_STATUS_SQL } from "../helpers/db-bootstrap-sql";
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
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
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
async function planningMemoryKB(session: PostgresSession, query: string): Promise<number> {
  const [row] = await session.query<{ "QUERY PLAN": [{ Planning: { "Memory Used": number } }] }>(
    `EXPLAIN (GENERIC_PLAN, MEMORY, FORMAT JSON) ${query}`,
  );
  const memory = row?.["QUERY PLAN"][0]?.Planning["Memory Used"];
  if (typeof memory !== "number" || !Number.isFinite(memory) || memory <= 0)
    throw new Error("EXPLAIN must report positive finite planning memory");
  return memory;
}

describePostgres("task-state owner agent query plans", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "owner-plan", schema: { kind: "app" } });
    seeder = await env.session("seeder");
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
});
