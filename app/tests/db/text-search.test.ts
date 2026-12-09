import { LOOP_SEED_INVALIDATION_SQL } from "@/server/db/loop-seed-invalidation";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/* oxlint-disable unc/no-unrestored-test-ddl -- the migration mirror test owns and closes dedicated PGlites */
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HL_START, HL_STOP } from "@/lib/search-highlight";
import {
  TEXT_SEARCH_BOOTSTRAP_SQL,
  buildSearchTsQueries,
  headlineSql,
  parseWebsearch,
  type SearchTsQueries,
} from "@/server/db/text-search";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import type { PGlite as PGliteType } from "@electric-sql/pglite";

let db: TestDb;
let pglite: PGliteType;

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
});

afterAll(async () => {
  await destroyTestDatabase(pglite);
});

async function scalar<T>(query: SQL): Promise<T> {
  const result = await db.execute(sql`SELECT ${query} AS v`);
  return (result.rows[0] as { v: T }).v;
}

function matches(doc: string, raw: string, which: keyof SearchTsQueries = "match") {
  const query = buildSearchTsQueries(raw)[which];
  if (query === null) throw new Error(`no ${which} query for ${raw}`);
  return scalar<boolean>(sql`unc_search_vec(${doc}::text) @@ ${query}`);
}

const PATH_DOC = "see src/features/notifications/service.ts and setupResponseHandler";

describe("parseWebsearch", () => {
  it("reads websearch grammar: AND binds tighter than OR, quotes, negation", () => {
    expect(parseWebsearch("red or blue green")).toEqual([
      [{ kind: "word", text: "red", negated: false }],
      [
        { kind: "word", text: "blue", negated: false },
        { kind: "word", text: "green", negated: false },
      ],
    ]);
    expect(parseWebsearch('OR "a b" -c OR or -"d e')).toEqual([
      [
        { kind: "phrase", text: "a b", negated: false },
        { kind: "word", text: "c", negated: true },
      ],
      [{ kind: "phrase", text: "d e", negated: true }],
    ]);
    expect(parseWebsearch("fooOR bar")).toEqual([
      [
        { kind: "word", text: "fooOR", negated: false },
        { kind: "word", text: "bar", negated: false },
      ],
    ]);
  });
});

describe("unc_search_vec + buildSearchTsQueries", () => {
  it("finds words inside paths, URLs and camelCase identifiers", async () => {
    expect(await matches("/.well-known/apple-app-site-association", "well-known")).toBe(true);
    expect(await matches("open https://example.com/docs/setup-guide", "setup-guide")).toBe(true);
    for (const query of [
      "ResponseHandler",
      "service.ts",
      "notifications",
      "src/features/notifications/service.ts",
    ]) {
      expect(await matches(PATH_DOC, query), query).toBe(true);
    }
    expect(await matches(PATH_DOC, "unrelated")).toBe(false);
  });

  it("matches the last token as a prefix from three characters", async () => {
    const cases: [string, string][] = [
      ["notifications", "notificat"],
      ["setupResponseHandler", "ResponseHa"],
      ["notifications", "not"],
      ["format", "for"],
      ["canvas", "can"],
      ["onClick", "onCl"],
      ["isValid", "isVa"],
      ["src/service.ts", "service.t"],
      ["update the canvas", "update can"],
    ];
    for (const [doc, query] of cases) {
      expect(await matches(doc, query), `${query} -> ${doc}`).toBe(true);
    }
    expect(buildSearchTsQueries("re").prefix).toBeNull();
    expect(await matches("setupResponseHandler", "re")).toBe(false);
    // Only the last token is a prefix.
    expect(await matches("canvas", "can update")).toBe(false);
  });

  it("keeps exclusion scope for paths and identifiers", async () => {
    expect(await matches("deployment completed", "deployment -service.ts")).toBe(true);
    expect(await matches("deployment in src/service.ts", "deployment -service.ts")).toBe(false);
    expect(await matches("deployment completed", "deployment -setupResponseHandler")).toBe(true);
    expect(
      await matches("deployment calls setupResponseHandler", "deployment -setupResponseHandler"),
    ).toBe(false);
    expect(
      await matches("deployment calls setupResponseHandler", "deployment -ResponseHandler"),
    ).toBe(false);
  });

  it("matches quoted phrases across prose and identifiers", async () => {
    expect(await matches("use setupResponseHandler for chat", '"use setupResponseHandler"')).toBe(
      true,
    );
    expect(
      await matches("see src/features/notifications/service.ts handler", '"service.ts handler"'),
    ).toBe(true);
    expect(await matches("use setupResponseHandler for chat", '"chat use"')).toBe(false);
  });

  it("does not invent phrases across vector halves", async () => {
    expect(await matches("fix permissions", '"permissions fix"')).toBe(false);
    expect(await matches("fooBar ends", '"ends foo"')).toBe(false);
    expect(await matches("fooBar ends", '"foo bar ends"')).toBe(true);
    expect(await matches("fix permissions", "permissions fix", "phrase")).toBe(false);
    expect(await matches("fix permissions", "fix permissions", "phrase")).toBe(true);
  });

  it("reads fooOR as a word, never as an operator", async () => {
    expect(await matches("bar", "fooOR bar")).toBe(true);
    expect(await matches("bar", "fooOR bar", "strict")).toBe(false);
    expect(await matches("fooOR bar", "fooOR bar", "strict")).toBe(true);
  });

  it("agrees with websearch_to_tsquery on prose-only operator queries", async () => {
    const corpus = [
      "red",
      "blue",
      "green",
      "red blue",
      "blue green",
      "red green",
      "red blue green",
      "the cat sat",
      "blue cats sat green",
      "Run deploy --force now",
      "deploy without flags",
      "docker build --no-cache .",
      "use the cache",
    ];
    const queries = [
      "red OR blue green",
      "red blue OR green",
      "red OR -blue green",
      "the red OR green",
      "OR red OR",
      '"blue green" OR red',
      "-red blue OR cat",
      "red or blue AND green",
      '"cat sat" -blue',
      "-the blue OR",
      "--force",
      "deploy --force",
      "---force",
      "- -force",
      "-- force",
      "deploy -- -force",
      "--no-cache",
      "build --no-cache",
      "-no-cache",
      "red --or blue",
    ];
    for (const raw of queries) {
      const { match } = buildSearchTsQueries(raw);
      for (const doc of corpus) {
        const expected = await scalar<boolean>(
          sql`to_tsvector('english', ${doc}::text) @@ websearch_to_tsquery('english', ${raw}::text)`,
        );
        const actual = await scalar<boolean>(sql`unc_search_vec(${doc}::text) @@ ${match}`);
        expect(actual, `${raw} on ${doc}`).toBe(expected);
      }
    }
  });

  it("reads pasted CLI flags as websearch does: an even dash count is no negation", async () => {
    expect(parseWebsearch("deploy --force")).toEqual([
      [
        { kind: "word", text: "deploy", negated: false },
        { kind: "word", text: "force", negated: false },
      ],
    ]);
    expect(parseWebsearch("- -x ---y")).toEqual([
      [
        { kind: "word", text: "x", negated: false },
        { kind: "word", text: "y", negated: true },
      ],
    ]);
    expect(await matches("Run deploy --force now", "--force")).toBe(true);
    expect(await matches("deploy without flags", "--force")).toBe(false);
    expect(await matches("docker build --no-cache .", "--no-cache")).toBe(true);
    expect(await matches("use the cache", "--no-cache")).toBe(false);
  });

  it("does not throw on hostile or empty input", async () => {
    for (const raw of [
      "it's",
      "back\\slash",
      "a:*",
      "&|!",
      '"unterminated',
      "the",
      "the or and",
      "...",
      "''':*",
      "- -",
      "x <-> y",
    ]) {
      const queries = buildSearchTsQueries(raw);
      for (const query of [queries.match, queries.strict, queries.phrase, queries.prefix]) {
        if (query === null) continue;
        await expect(
          scalar(sql`unc_search_vec('some text it''s')  @@ ${query}`),
        ).resolves.toBeTypeOf("boolean");
      }
      await expect(
        scalar(headlineSql(sql`'some text'`, queries, "MaxFragments=1", HL_START)),
      ).resolves.toBeTypeOf("string");
    }
  });
});

describe("headlineSql", () => {
  const opts = `StartSel=${HL_START}, StopSel=${HL_STOP}, MaxWords=18, MinWords=6, MaxFragments=1`;
  const headline = (text: string, raw: string) =>
    scalar<string>(headlineSql(sql`${text}::text`, buildSearchTsQueries(raw), opts, HL_START));

  it("marks raw, split-only and prefix-only hits", async () => {
    expect(await headline("the grommitron is fine", "grommitron")).toContain(
      `${HL_START}grommitron${HL_STOP}`,
    );
    expect(await headline("see src/features/notifications/service.ts", "service.ts")).toContain(
      `${HL_START}service${HL_STOP}`,
    );
    expect(await headline("all notifications are queued", "notificat")).toContain(
      `${HL_START}notifications${HL_STOP}`,
    );
    expect(await headline("call onClick here", "onCl")).toContain(`${HL_START}onClick${HL_STOP}`);
    const unmarked = await headline("nothing relevant", "zebra");
    expect(unmarked).not.toContain(HL_START);
    expect(unmarked).toContain("nothing relevant");
  });

  it("scans long text for its window once, shared by every attempt", async () => {
    const text = `${"lorem ipsum dolor ".repeat(10000)} removing notifications`;
    const query = headlineSql(
      sql`${text}::text`,
      buildSearchTsQueries("notificat"),
      opts,
      HL_START,
    );
    expect(await scalar<string>(query)).toContain(`${HL_START}notifications${HL_STOP}`);
    const plan = await db.execute(sql`EXPLAIN (ANALYZE, COSTS OFF) SELECT ${query} AS v`);
    const lines = plan.rows.map((row) => String(Object.values(row)[0]));
    const scans = lines.filter((line) => line.includes("Function Scan on generate_series"));
    expect(scans, lines.join("\n")).toHaveLength(1);
    expect(scans[0]).toMatch(/loops=1\)/);
  });
});

describe("text search migration", () => {
  const migrationsFolder = path.resolve(process.cwd(), "drizzle/migrations");

  it("extends the published main prefix with one linear snapshot tail", () => {
    const snapshots = fs
      .readdirSync(migrationsFolder)
      .sort()
      .flatMap((name) => {
        const file = path.join(migrationsFolder, name, "snapshot.json");
        return fs.existsSync(file)
          ? [
              {
                name,
                ...(JSON.parse(fs.readFileSync(file, "utf8")) as { id: string; prevIds: string[] }),
              },
            ]
          : [];
      });
    let previous: { id: string } | undefined;
    for (const snapshot of snapshots) {
      if (snapshot.name.startsWith("20261027")) {
        expect(previous).toBeDefined();
        expect(snapshot.prevIds).toEqual([previous?.id]);
      }
      previous = snapshot;
    }
    // Later published branches may merge multiple parents, but the history must
    // have one integrated tip; an unmerged snapshot can silently omit DDL.
    const parentIds = new Set(snapshots.flatMap((snapshot) => snapshot.prevIds));
    expect(snapshots.filter((snapshot) => !parentIds.has(snapshot.id))).toEqual([snapshots.at(-1)]);
  });

  async function definitions(database: PGlite) {
    const functions = await database.query<{ name: string; def: string }>(`
      SELECT p.proname AS name, pg_get_functiondef(p.oid) AS def
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('unc_join_text', 'unc_split_identifiers', 'unc_tsvector_join', 'unc_search_vec')
      ORDER BY p.proname
    `);
    const mapping = await database.query<{ v: string }>(
      `SELECT to_tsvector('public.unc_simple', 'The notifications ARE where setupHandler-x 42')::text AS v`,
    );
    return { functions: functions.rows, mapping: mapping.rows };
  }

  it("replays every migration and creates what the pushSchema bootstrap creates", async () => {
    const migrated = new PGlite({ extensions: { vector } });
    const bootstrapped = new PGlite();
    try {
      const folders = fs
        .readdirSync(migrationsFolder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      for (const folder of folders) {
        await migrated.exec(
          fs.readFileSync(path.join(migrationsFolder, folder, "migration.sql"), "utf8"),
        );
      }
      const seedDefinitions = async (database: PGlite) => {
        const functions =
          await database.query(`SELECT proname, pg_get_functiondef(oid) AS definition
          FROM pg_proc WHERE proname IN ('unc_dirty_loop_seeds', 'unc_loop_seed_input_changed', 'unc_loop_seed_installation_semantics', 'unc_dirty_loop_seed_installation') ORDER BY proname`);
        const triggers =
          await database.query(`SELECT tgrelid::regclass::text AS table_name, pg_get_triggerdef(oid) AS definition
          FROM pg_trigger WHERE tgname = 'unc_loop_seed_input_changed' ORDER BY tgrelid::regclass::text`);
        return { functions: functions.rows, triggers: triggers.rows };
      };
      expect(await seedDefinitions(migrated)).toEqual(await seedDefinitions(pglite));
      await bootstrapped.exec(TEXT_SEARCH_BOOTSTRAP_SQL);
      const fromMigrations = await definitions(migrated);
      expect(fromMigrations.functions.map((row) => row.name)).toEqual([
        "unc_search_vec",
        "unc_split_identifiers",
        "unc_tsvector_join",
      ]);
      expect(fromMigrations).toEqual(await definitions(bootstrapped));
      const columns = await migrated.query<{
        column_name: string;
        generation_expression: string | null;
      }>(`
        SELECT column_name, generation_expression FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'memories'
          AND column_name IN ('terms', 'description_vec')
      `);
      expect(columns.rows).toHaveLength(1);
      expect(columns.rows[0]?.column_name).toBe("description_vec");
      expect(columns.rows[0]?.generation_expression).toContain("description");
      expect(columns.rows[0]?.generation_expression).not.toContain("terms");
      const indexes = await migrated.query<{ indexname: string }>(`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'memories'
          AND indexname = 'memories_description_vec_idx'
      `);
      expect(indexes.rows).toEqual([{ indexname: "memories_description_vec_idx" }]);

      // The migration and the table-only bootstrap must both omit retired
      // storage while retaining the current routing and artifact entities.
      for (const database of [migrated, pglite]) {
        const {
          rows: [objects],
        } = await database.query(`
          SELECT
            to_regclass('public.slack_question_card_projections') IS NULL AS projections_removed,
            to_regclass('public.slack_question_card_renders') IS NULL AS renders_removed,
            to_regclass('public.accounts_slug_idx') IS NULL AS duplicate_slug_index_removed,
            to_regclass('public.artifacts_task_legacy_seq_uidx') IS NULL AS legacy_seq_index_removed,
            to_regclass('public.integration_receipts_idempotency_uidx') IS NULL AS old_idempotency_index_removed,
            to_regclass('public.todos_question_channel_id_idx') IS NULL AS old_question_index_removed,
            to_regtype('public.webhook_auth_mode') IS NULL AS unused_type_removed,
            to_regclass('public.artifacts_project_seq_uidx') IS NOT NULL AS artifact_seq_index_retained,
            to_regclass('public.integration_receipts_action_uidx') IS NOT NULL AS receipt_action_index_retained,
            to_regclass('public.integration_inbox_deliveries') IS NOT NULL AS deliveries_retained,
            to_regclass('public.todos') IS NOT NULL AS todos_retained,
            NOT EXISTS (
              SELECT 1 FROM pg_constraint
              WHERE conrelid = 'public.integration_receipts'::regclass
                AND conname = 'integration_receipts_idempotency_pair_check'
            ) AS old_idempotency_check_removed
        `);
        expect(objects).toEqual({
          projections_removed: true,
          renders_removed: true,
          duplicate_slug_index_removed: true,
          legacy_seq_index_removed: true,
          old_idempotency_index_removed: true,
          old_question_index_removed: true,
          unused_type_removed: true,
          artifact_seq_index_retained: true,
          receipt_action_index_retained: true,
          deliveries_retained: true,
          todos_retained: true,
          old_idempotency_check_removed: true,
        });
        const retiredColumns = await database.query(`
          SELECT table_name, column_name
          FROM information_schema.columns
          WHERE table_schema = 'public' AND (table_name, column_name) IN (
            ('artifacts', 'ci_retry_head_sha'),
            ('artifacts', 'legacy_task_seq'),
            ('integration_inbox_deliveries', 'decision_posted_at'),
            ('integration_receipts', 'idempotency_scope'),
            ('integration_receipts', 'idempotency_key'),
            ('todos', 'question_channel_id')
          )
        `);
        expect(retiredColumns.rows).toEqual([]);
      }
    } finally {
      await migrated.close();
      await bootstrapped.close();
    }
  }, 120_000);
});

describe("memory scope data migration", () => {
  it("promotes transitive retained knowledge, deletes abandoned/error-archived rows, and converts open/error knowledge with chunks and identities", async () => {
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { createTaskWithLifecycle } = await import("@/server/task-state/create");
    const { installLegacyTaskStatusPreset } = await import("../helpers/task-state-preset");
    const {
      memories,
      memoryKinds,
      memoryConnections,
      memoryChunks,
      memoryStages,
      memoryStageChunks,
      memorySeqCounters,
      memoryChangelog,
      tasks,
      artifacts,
      resultItems,
      resultReviews,
      resultAttemptPublications,
      taskEffects,
      pendingAgentInputs,
      events,
    } = await import("@/server/db/schema");
    const { seedSubmittedResult } = await import("../helpers/result-fixtures");
    const { hasWave1TaskRetentionPin } = await import("@/server/db/wave1-deletion");
    const { ulid } = await import("ulid");
    const fixture = await createTestDatabase();
    try {
      const s = await scaffoldTask(fixture.db, { taskStatus: "running" });
      const owners = {
        open: s.taskId,
        completed: ulid(),
        cancelled: ulid(),
        failed: ulid(),
        archivedFailed: ulid(),
      };
      for (const [index, status] of (
        ["completed", "cancelled", "failed", "archivedFailed"] as const
      ).entries()) {
        await createTaskWithLifecycle(fixture.db, {
          task: withTaskExecutionPolicy({
            id: owners[status],
            projectId: s.projectId,
            number: index + 2,
            slug: status,
            title: status,
            content: status,
            kind: "goal",
            createdBy: s.userId,
            workflowId: s.workflowId,
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `migration-${status}`,
          ingress: "scheduler",
          receipt: { scope: "project", scopeId: s.projectId },
        });
        await installLegacyTaskStatusPreset(
          fixture.db,
          owners[status],
          status === "archivedFailed" ? "failed" : status,
        );
      }
      await fixture.db
        .update(tasks)
        .set({ errorArchivedAt: new Date() })
        .where(eq(tasks.id, owners.archivedFailed));
      const kindId = ulid();
      await fixture.db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
      const ids = Array.from({ length: 13 }, () => ulid());
      await fixture.pglite.exec(
        "ALTER TABLE memories ADD COLUMN task_id text REFERENCES tasks(id); ALTER TABLE tasks ADD COLUMN goal_drop_pending_at timestamptz",
      );
      const scopes = [
        null,
        owners.cancelled,
        owners.cancelled,
        owners.open,
        owners.failed,
        owners.completed,
        owners.open,
        owners.cancelled,
        owners.open,
        owners.open,
        owners.archivedFailed,
        owners.archivedFailed,
        owners.archivedFailed,
      ];
      for (const [index, id] of ids.entries()) {
        await fixture.db.insert(memories).values({
          id,
          projectId: s.projectId,
          seq: index + 1,
          kindId,
          description: `Knowledge ${String(index + 1)}`,
          content: `Reusable knowledge ${String(index + 1)}`,
          readOnly: index === 6 || index === 12,
        });
        await fixture.db.execute(
          sql`UPDATE memories SET task_id = ${scopes[index]} WHERE id = ${id}`,
        );
      }
      const edges = [
        [0, 1],
        [5, 7],
        [7, 8],
        [9, 3],
        [0, 11],
      ];
      for (const [from, to] of edges)
        await fixture.db.insert(memoryConnections).values({
          id: ulid(),
          fromMemory: ids[from ?? 0] ?? "",
          toMemory: ids[to ?? 0] ?? "",
          label: "background",
          position: 3,
        });
      const vector = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
      await fixture.db.insert(memoryChunks).values({
        id: ulid(),
        memoryId: ids[3] ?? "",
        chunkIndex: 0,
        kind: "entity",
        text: "Reusable knowledge",
        charStart: 2,
        charEnd: 20,
        vector,
      });
      const historyId = ulid();
      await fixture.db
        .insert(memoryChangelog)
        .values({ id: historyId, memoryId: ids[3], action: "memory-created", rationale: "legacy" });
      await fixture.db.insert(memorySeqCounters).values({ projectId: s.projectId, nextSeq: 14 });
      const { attemptId, resultId } = await seedSubmittedResult(
        fixture.db,
        s.taskId,
        "Frozen result",
      );
      const retainedItems = new Map<number, string>();
      for (const [position, type] of [
        [2, "memory-created"],
        [4, "memory-updated"],
        [6, "memory-deleted"],
        [9, "task"],
      ] as const) {
        const artifactId = ulid();
        await fixture.db.insert(artifacts).values({
          id: artifactId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type,
          title: type,
          refData: {},
        });
        const itemId = ulid();
        retainedItems.set(position, itemId);
        await fixture.db.insert(resultItems).values({
          id: itemId,
          projectId: s.projectId,
          attemptId,
          position,
          registeredType: "artifact",
          role: "supporting",
          title: type,
          displayMetadata: {},
          artifactTaskId: s.taskId,
          artifactId,
        });
      }
      await fixture.db.insert(resultReviews).values({
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        resultId,
        attemptId,
        itemId: retainedItems.get(4),
        decision: "accept",
        ingress: "mcp_agent",
        commandId: "legacy-memory-item-review",
        requestHash: "d".repeat(64),
        actionRevision: 1,
      });
      await fixture.db.insert(resultAttemptPublications).values({
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        resultId,
        attemptId,
        primaryItemId: retainedItems.get(6) ?? "",
        provider: "github",
        providerPullRequestId: "legacy-pr",
        providerPullRequestNumber: 1,
        providerPullRequestUrl: "https://example.com/pull/1",
        baseBranch: "main",
        headBranch: "legacy",
        submittedHeadSha: "a".repeat(40),
        publicationCommandId: "legacy-memory-item-publication",
      });
      await fixture.db.execute(
        sql`UPDATE tasks SET goal_drop_pending_at = date_trunc('milliseconds', now()) WHERE id = ${s.taskId}`,
      );
      const effectId = ulid(),
        queuedId = ulid(),
        deliveredId = ulid(),
        eventId = ulid();
      await fixture.db
        .execute(sql`INSERT INTO task_effects(id, task_id, effect_kind, target, origin_cycle, state, lease_token, lease_expires_at)
        VALUES (${effectId}, ${s.taskId}, 'webhook_goal_memory_cleanup', ${s.taskId}, 1, 'leased', 'legacy-lease', date_trunc('milliseconds', now()) + interval '1 minute')`);
      await fixture.db.insert(pendingAgentInputs).values([
        {
          id: queuedId,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "Repair memory",
          kind: "review_notice",
          notificationId: `goal-cleanup:${s.taskId}:queued`,
        },
        {
          id: deliveredId,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "Repair memory",
          kind: "review_notice",
          notificationId: `goal-cleanup:${s.taskId}:delivered`,
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: "delivered-attempt",
          sentSpawnIncarnationId: "delivered-spawn",
        },
      ]);
      await fixture.db.execute(sql`INSERT INTO events(id, task_id, event_type, source, payload)
        VALUES (${eventId}, ${s.taskId}, 'SystemInput', 'system', '{"type":"SystemInput","kind":"goal_memory_cleanup","text":"Historical delivery"}'::jsonb)`);
      const migration = fs.readFileSync(
        path.resolve(
          process.cwd(),
          "drizzle/migrations/20261023183946_migrate-memory-task-scopes/migration.sql",
        ),
        "utf8",
      );
      await fixture.pglite.exec(migration);
      expect(
        (await fixture.db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
      ).toMatchObject({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: "obsolete goal memory cleanup",
      });
      expect(
        await fixture.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, queuedId)),
      ).toEqual([]);
      expect(
        await fixture.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, deliveredId)),
      ).toHaveLength(1);
      expect(await fixture.db.select().from(events).where(eq(events.id, eventId))).toHaveLength(1);
      const cleared = await fixture.db.execute<{ pending: Date | null }>(
        sql`SELECT goal_drop_pending_at AS pending FROM tasks WHERE id = ${s.taskId}`,
      );
      expect(cleared.rows[0]?.pending).toBeNull();

      expect(
        (await fixture.db.select().from(memories)).map((m) => m.seq).sort((a, b) => a - b),
      ).toEqual([1, 2, 6, 7, 8, 9, 12, 13]);
      const heads = await fixture.db.select().from(memoryStages);
      expect(heads.map((h) => h.seq).sort((a, b) => a - b)).toEqual([4, 5, 10]);
      expect(
        heads.every(
          (h) =>
            h.op === "create" &&
            h.status === "pending" &&
            h.baseKind === "none" &&
            h.memoryId === null,
        ),
      ).toBe(true);
      expect(heads.find((h) => h.seq === 5)?.ownerTaskId).toBe(owners.failed);
      expect(heads.filter((h) => h.ownerTaskId === owners.archivedFailed)).toEqual([]);
      expect(await hasWave1TaskRetentionPin(fixture.db, owners.archivedFailed)).toBe(false);
      expect(heads.find((h) => h.seq === 10)?.references).toEqual([
        { seq: 4, label: "background", position: 3 },
      ]);
      expect((await fixture.db.select().from(memoryStageChunks))[0]).toMatchObject({
        charStart: 2,
        charEnd: 20,
        vector,
      });
      expect(
        (
          await fixture.db.select().from(memoryChangelog).where(eq(memoryChangelog.id, historyId))
        )[0],
      ).toMatchObject({ projectId: s.projectId, seq: 4, memoryId: null });
      expect(
        (await fixture.db.select().from(memoryChangelog)).filter((c) => c.status === "pending"),
      ).toHaveLength(3);
      expect((await fixture.db.select().from(memorySeqCounters))[0]?.nextSeq).toBe(14);
      expect(
        (await fixture.db.select().from(resultItems)).map((i) => i.position).sort((a, b) => a - b),
      ).toEqual([4, 6, 9]);
      await fixture.pglite.exec(migration);
      expect(await fixture.db.select().from(memoryStages)).toHaveLength(3);
      expect((await fixture.db.select().from(memorySeqCounters))[0]?.nextSeq).toBe(14);
      expect(await fixture.db.select().from(tasks)).toHaveLength(5);
    } finally {
      await destroyTestDatabase(fixture.pglite);
    }
  });
});

describe("queue-free schema bootstrap", () => {
  it("installs loop invalidation on the schema-only PGlite without queue tables or migration history", async () => {
    const absence = await pglite.query(
      "SELECT to_regclass('queues') AS queues, to_regclass('task_scheduler_claims') AS claims, to_regclass('drizzle.__drizzle_migrations') AS journal",
    );
    expect(absence.rows).toEqual([{ queues: null, claims: null, journal: null }]);
    await pglite.exec(LOOP_SEED_INVALIDATION_SQL);
    await pglite.exec(LOOP_SEED_INVALIDATION_SQL);
  });
});
