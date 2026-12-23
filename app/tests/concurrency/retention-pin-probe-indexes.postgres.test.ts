import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { proveTaskRetentionComponent } from "@/server/db/task-retention-components";
import { taskRetentionNeighborsSql } from "@/server/db/task-retention-group";
import { wave1TaskRetentionUnpinnedSql } from "@/server/db/wave1-deletion";
import {
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { scaffoldTask } from "../helpers/fixtures";
import { nodes, planRoot, type ExplainRow as JsonExplainRow } from "../helpers/postgres-plan";
import { seedSlackIntegration } from "../helpers/slack";

const unrelatedRows = 20_000;
interface ExplainRow {
  "QUERY PLAN": string;
  [key: string]: string;
}

describePostgres("retention exact-task pin probe indexes", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let targetTaskId: string;
  let targetProjectId: string;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "retention-pin-indexes", schema: { kind: "app" } });
    session = await env.session("retention pin probe seeder");
    const target = await scaffoldTask(session.db, { withWorker: false });
    targetTaskId = target.taskId;
    targetProjectId = target.projectId;
    const unrelated = await scaffoldTask(session.db, { withWorker: false });
    const slack = await seedSlackIntegration(session.db, unrelated);
    await session.query(
      `
      INSERT INTO integration_action_receipts
        (id, account_id, project_id, account_integration_id, project_integration_id,
         idempotency_key, actor_kind, authorizing_user_id, acting_task_project_id, task_id,
         provider_operation, target, target_kind, prepared_payload_hash, state)
      SELECT 'unrelated-receipt-' || n, $1, $2, $3, $4, 'unrelated-' || n, 'user', $5,
        $2, $6, 'test', 'external-target', 'external', repeat('a', 64), 'ambiguous'
      FROM generate_series(1, $7::integer) n`,
      [
        unrelated.accountId,
        unrelated.projectId,
        slack.integration.id,
        slack.binding.id,
        unrelated.userId,
        unrelated.taskId,
        unrelatedRows,
      ],
    );
    await session.query(
      `
      INSERT INTO task_results (id, project_id, task_id, cycle, number)
      VALUES ('unrelated-result', $1, $2, 1, 1)`,
      [unrelated.projectId, unrelated.taskId],
    );
    await session.query(
      `
      INSERT INTO result_attempts (id, project_id, task_id, result_id, cycle, attempt_number,
        command_id, summary, request_hash, validation_required)
      VALUES ('unrelated-attempt', $1, $2, 'unrelated-result', 1, 1,
        'unrelated-command', 'Unrelated retained result', repeat('b', 64), false)`,
      [unrelated.projectId, unrelated.taskId],
    );
    await session.query(
      `
      INSERT INTO artifacts (id, task_id, seq, type, ref_data)
      VALUES ('unrelated-artifact', $1, 1, 'commit', '{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'::jsonb)`,
      [unrelated.taskId],
    );
    await session.query(
      `
      INSERT INTO result_items (id, project_id, attempt_id, position, registered_type, role,
        title, display_metadata, snapshot_source_task_id, snapshot_branch, snapshot_head_sha,
        artifact_task_id, artifact_id, direct_task_id)
      SELECT 'unrelated-item-' || n, $1, 'unrelated-attempt', n,
        CASE n % 3 WHEN 0 THEN 'repository_snapshot' WHEN 1 THEN 'artifact' ELSE 'task' END,
        'supporting', 'Unrelated item', '{}'::jsonb,
        CASE WHEN n % 3 = 0 THEN $2 END,
        CASE WHEN n % 3 = 0 THEN 'main' END,
        CASE WHEN n % 3 = 0 THEN repeat('c', 40) END,
        CASE WHEN n % 3 = 1 THEN $2 END,
        CASE WHEN n % 3 = 1 THEN 'unrelated-artifact' END,
        CASE WHEN n % 3 = 2 THEN $2 END
      FROM generate_series(1, $3::integer) n`,
      [unrelated.projectId, unrelated.taskId, unrelatedRows],
    );
    await session.query("ANALYZE integration_action_receipts");
    await session.query("ANALYZE result_items");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  it("uses the receipt task index for live pins and task-reference indexes for group traversal", async () => {
    const query = sql`SELECT (${wave1TaskRetentionUnpinnedSql(sql`${targetTaskId}`)}) AS unpinned`;
    expect((await session.db.execute<{ unpinned: boolean }>(query)).rows).toEqual([
      { unpinned: true },
    ]);
    // An absent target executes every NOT EXISTS probe under the normal planner settings.
    const result = await session.db.execute<ExplainRow>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${query}`,
    );
    const plan = result.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toMatch(/Index(?: Only)? Scan using integration_action_receipts_task_id_idx/);
    expect(plan).not.toMatch(/Seq Scan on integration_action_receipts\b/);
    const graph = await session.db.execute<ExplainRow>(
      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${taskRetentionNeighborsSql(targetProjectId, [targetTaskId])}`,
    );
    const graphPlan = graph.rows.map((row) => row["QUERY PLAN"]).join("\n");
    for (const index of [
      "result_items_snapshot_source_task_id_idx",
      "result_items_artifact_task_id_idx",
      "result_items_direct_task_id_idx",
    ]) {
      expect(graphPlan, index).toMatch(
        new RegExp(`(?:Index(?: Only)? Scan using|Bitmap Index Scan on) ${index}\\b`),
      );
    }
  });

  it("looks up the exact inbound attachment with stale empty-table statistics", async () => {
    const { taskId, projectId, accountId } = await scaffoldTask(session.db, { withWorker: false });
    const volume = 2_000;
    await session.query(
      `INSERT INTO tasks (id, slug, project_id, number, workflow_id, title, content,
         execution_policy, created_by)
       SELECT 'attachment-holder-' || n, 'attachment-holder-' || n, project_id, n + 1,
         workflow_id, title, content, execution_policy, created_by
       FROM tasks CROSS JOIN generate_series(1, $2::integer) n WHERE id = $1`,
      [taskId, volume],
    );
    // Keep the empty-table statistics through the bulk insert in this disposable database.
    await session.query("ALTER TABLE task_attachments SET (autovacuum_enabled = false)");
    await session.query("ANALYZE task_attachments");
    await session.query(
      `INSERT INTO task_attachments (id, account_id, task_project_id, task_id,
         source_project_id, kind, independent, retention_source_task_id)
       SELECT 'retention-attachment-' || n, $1, $2, 'attachment-holder-' || n, $2, 'task', true,
         CASE WHEN n = $4 THEN $3 ELSE 'attachment-holder-' || (n + 1) END
       FROM generate_series(1, $4::integer) n`,
      [accountId, projectId, taskId, volume],
    );
    expect(
      await session.query(
        "SELECT reltuples FROM pg_class WHERE oid = 'task_attachments'::regclass",
      ),
    ).toEqual([{ reltuples: 0 }]);

    const isProof = (statement: string) => statement.includes("WITH members AS MATERIALIZED");
    const recorder = instrumentPostgresPool(session.db.$client, { captureParameters: isProof });
    recorder.start();
    try {
      expect(
        await session.db.transaction((tx) =>
          proveTaskRetentionComponent(tx, { accountId, taskIds: [taskId] }),
        ),
      ).toBe("pinned");
    } finally {
      recorder.restore();
    }

    const [proof] = recorder.queries.filter((entry) => isProof(entry.sql));
    if (!proof?.parameters) throw new Error("Missing recorded retention proof");
    const plan = planRoot(
      await session.query<JsonExplainRow>(
        `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${proof.sql}`,
        proof.parameters,
      ),
    );
    const scans = nodes(plan).filter((node) => node["Relation Name"] === "task_attachments");
    expect(scans).toMatchObject([{ "Actual Rows": 1, "Actual Loops": 1 }]);
    expect(scans[0]?.["Index Cond"]).toMatch(
      /\bretention_source_task_id = retention_member(?:_\d+)?\.id\b/,
    );
    for (const scan of scans)
      expect(scan["Shared Hit Blocks"] + scan["Shared Read Blocks"]).toBeLessThanOrEqual(16);
  });
});
