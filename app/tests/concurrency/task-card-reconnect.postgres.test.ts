import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { taskRouter } from "@/server/trpc/routers/task";
import { PERSIST_MAX_AGE } from "@/lib/client-cache/policy";
import { pruneTaskCardDeleteMarkers } from "@/server/task-state/card-cursor";
import {
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  insertTaskWithBaselineState,
  seedProjectFixture,
  type ProjectFixture,
} from "../helpers/postgres-task-state";

const HISTORY_SIZE = 100_000;
/**
 * The seed writes about 300k rows into heavily indexed tables, so its wall time
 * scales with how loaded the lane's shared server is: about 20s alone, past
 * 150s next to three other workers on a CI runner. The budget bounds a hung
 * seed, not its speed; `TASK_CARD_RECONNECT_SETUP` logs the actual cost.
 */
const SEED_TIMEOUT_MS = 600_000;

function ctxFor(session: PostgresSession, fixture: ProjectFixture) {
  return {
    db: session.db,
    session: {
      session: {
        id: "sess-card-reconnect",
        userId: fixture.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: fixture.userId,
        email: `${fixture.userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describePostgres("bounded task-card reconnect feed", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ProjectFixture;

  beforeAll(async () => {
    const setupStartedAt = performance.now();
    env = await createPostgresTestEnv({ label: "card-reconnect", schema: { kind: "app" } });
    const schemaReadyAt = performance.now();
    seeder = await env.session("card reconnect seeder");
    fixture = await seedProjectFixture(seeder);
    const stateLoopTaskId = await insertTaskWithBaselineState(seeder, fixture, {
      number: HISTORY_SIZE + 1,
      slug: "card-history-state-loop",
    });
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'owner', now())`,
      [`member-${crypto.randomUUID()}`, fixture.accountId, fixture.userId],
    );
    await seeder.query(
      `INSERT INTO tasks
         (id, project_id, number, workflow_id, slug, title, content, execution_policy, created_by, card_change_seq)
       SELECT 'card-history-' || n, $1, n, $2, 'card-history-' || n,
              'card history ' || n, '', '${JSON.stringify(withTaskExecutionPolicy({}).executionPolicy)}'::jsonb, $3, n
         FROM generate_series(1, $4) AS n`,
      [fixture.projectId, fixture.workflowId, fixture.userId, HISTORY_SIZE],
    );
    await seeder.query(
      `INSERT INTO events
         (id, task_id, event_type, source, payload, dedupe_key,
          lifecycle_subject_kind, lifecycle_task_id, previous_lifecycle_event_id, created_at)
       SELECT '1000000000' || lpad(n::text, 16, '0'), 'card-history-' || n,
              'TaskCreated', 'system',
              jsonb_build_object('type', 'TaskCreated', 'cycle', 1),
              'card-fixture-created', 'task', 'card-history-' || n, NULL, now()
         FROM generate_series(1, $1) AS n`,
      [HISTORY_SIZE],
    );
    await seeder.query(
      `INSERT INTO events
         (id, task_id, event_type, source, payload, dedupe_key,
          lifecycle_subject_kind, lifecycle_task_id, previous_lifecycle_event_id, created_at)
       SELECT '2000000000' || lpad(n::text, 16, '0'), 'card-history-' || n,
              'TaskExecutionStarted', 'system',
              jsonb_build_object('type', 'TaskExecutionStarted', 'cycle', 1, 'planId', NULL),
              'card-fixture-execution', 'task', 'card-history-' || n,
              '1000000000' || lpad(n::text, 16, '0'), now()
         FROM generate_series(101, $1) AS n`,
      [HISTORY_SIZE],
    );
    const stateSeedStartedAt = performance.now();
    // A lateral function scan converts each record once, independently of column count.
    await seeder.query(
      `INSERT INTO task_states
       SELECT history_state.*
         FROM generate_series(1, $1) AS n
         CROSS JOIN task_states AS seed_state
         CROSS JOIN LATERAL jsonb_populate_record(
           NULL::task_states,
           to_jsonb(seed_state) || jsonb_build_object(
             'task_id', 'card-history-' || n,
             'lifecycle_version', 1,
             'cycle', 1,
             'phase', CASE WHEN n <= 100 THEN 'setup' ELSE 'execute' END,
             'outcome', NULL,
             'closure_cause', NULL,
             'plan_gate', 'none',
             'assess_mode', 'none',
             'phase_changed_at', now(),
             'finished_at', NULL,
             'last_lifecycle_event_id', CASE WHEN n <= 100
               THEN '1000000000' || lpad(n::text, 16, '0')
               ELSE '2000000000' || lpad(n::text, 16, '0') END,
             'last_lifecycle_subject_kind', 'task',
             'projection_updated_at', now()
           )
         ) AS history_state
        WHERE seed_state.task_id = $2`,
      [HISTORY_SIZE, stateLoopTaskId],
    );
    const stateSeedFinishedAt = performance.now();
    await seeder.query("DELETE FROM tasks WHERE id = $1", [stateLoopTaskId]);
    await seeder.query(
      `INSERT INTO project_task_card_counters (project_id, seq) VALUES ($1, $2)
       ON CONFLICT (project_id) DO UPDATE SET seq = EXCLUDED.seq`,
      [fixture.projectId, HISTORY_SIZE],
    );
    await seeder.query("ANALYZE tasks");
    await seeder.query("ANALYZE task_states");
    console.info("TASK_CARD_RECONNECT_SETUP", {
      schemaMs: Math.round(schemaReadyAt - setupStartedAt),
      stateSeedMs: Math.round(stateSeedFinishedAt - stateSeedStartedAt),
      totalMs: Math.round(performance.now() - setupStartedAt),
    });
  }, SEED_TIMEOUT_MS);

  afterAll(async () => {
    await env.destroy();
  });

  it("uses the cursor index, caps projection work, and freezes its high-water", async () => {
    const seededStates = await seeder.query<{
      phase: string;
      event_type: string;
      count: number;
    }>(
      `SELECT task_states.phase, events.event_type, count(*)::int AS count
         FROM tasks
         JOIN task_states ON task_states.task_id = tasks.id
         JOIN events ON events.lifecycle_subject_kind = task_states.last_lifecycle_subject_kind
                    AND events.lifecycle_task_id = task_states.task_id
                    AND events.id = task_states.last_lifecycle_event_id
        WHERE tasks.project_id = $1
        GROUP BY task_states.phase, events.event_type
        ORDER BY task_states.phase`,
      [fixture.projectId],
    );
    expect(seededStates).toEqual([
      { phase: "execute", event_type: "TaskExecutionStarted", count: HISTORY_SIZE - 100 },
      { phase: "setup", event_type: "TaskCreated", count: 100 },
    ]);

    const explain = await seeder.db.execute<{ "QUERY PLAN": string }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
      SELECT tasks.id, tasks.card_change_seq, task_states.phase
        FROM tasks
        JOIN task_states ON task_states.task_id = tasks.id
       WHERE tasks.project_id = ${fixture.projectId}
         AND tasks.card_change_seq > 50000
         AND tasks.card_change_seq <= ${HISTORY_SIZE}
       ORDER BY tasks.card_change_seq ASC
       LIMIT 129
    `);
    const plan = explain.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(plan).toContain("tasks_project_card_change_seq_idx");
    expect(plan).not.toContain("Seq Scan on tasks");
    expect(plan).not.toContain("Sort");
    expect(plan).not.toContain("SubPlan");
    expect(plan).toMatch(/rows=129/);

    const filterExplain = await seeder.db.execute<{ "QUERY PLAN": string }>(sql`
      EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
      SELECT tasks.id
        FROM task_states
        JOIN tasks ON tasks.id = task_states.task_id
       WHERE task_states.phase = 'setup'
         AND tasks.project_id = ${fixture.projectId}
       LIMIT 101
    `);
    const filterPlan = filterExplain.rows.map((row) => row["QUERY PLAN"]).join("\n");
    expect(filterPlan).toContain("task_states_phase_idx");
    expect(filterPlan).not.toContain("Seq Scan on task_states");
    expect(filterPlan).not.toContain("SubPlan");

    const caller = taskRouter.createCaller(ctxFor(seeder, fixture));
    const first = await caller.listCardChanges({
      projectId: fixture.projectId,
      afterCursor: 50_000,
    });
    expect(first.items).toHaveLength(128);
    expect(first.items[0]?.version).toBe(50_001);
    expect(first.items.at(-1)?.version).toBe(50_128);
    expect(first).toMatchObject({ nextCursor: 50_128, throughCursor: HISTORY_SIZE, hasMore: true });

    await seeder.query(`UPDATE tasks SET card_change_seq = $1 WHERE id = 'card-history-1'`, [
      HISTORY_SIZE + 1,
    ]);
    await seeder.query(`UPDATE project_task_card_counters SET seq = $1 WHERE project_id = $2`, [
      HISTORY_SIZE + 1,
      fixture.projectId,
    ]);
    const second = await caller.listCardChanges({
      projectId: fixture.projectId,
      afterCursor: first.nextCursor,
      throughCursor: first.throughCursor,
    });
    expect(second.throughCursor).toBe(HISTORY_SIZE);
    expect(second.items.every((item) => (item.version ?? 0) <= HISTORY_SIZE)).toBe(true);
  }, 180_000);

  it("never lets a page silently pass a delete marker that a concurrent prune removes", async () => {
    const pruned = await seedProjectFixture(seeder);
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'owner', now())`,
      [`member-${crypto.randomUUID()}`, pruned.accountId, pruned.userId],
    );
    const now = new Date();
    await seeder.query(`INSERT INTO project_task_card_counters (project_id, seq) VALUES ($1, 10)`, [
      pruned.projectId,
    ]);
    await seeder.query(
      `INSERT INTO task_card_changes (project_id, card_change_seq, task_id, kind, created_at)
       VALUES ($1, 5, 'pruned-task', 'delete', $2)`,
      [pruned.projectId, new Date(now.getTime() - PERSIST_MAX_AGE - 60_000)],
    );
    const reader = await env.session("card reconnect reader");
    const writer = await env.session("card reconnect writer");
    const pruner = await env.session("card marker pruner");
    const control = await env.session("card floor gate control");
    await control.query("BEGIN");
    await control.query("SELECT pg_advisory_xact_lock(1791049)");
    await seeder.query(`CREATE FUNCTION test_card_floor_gate() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(1791049); RETURN NEW; END $$`);
    await seeder.query(`CREATE TRIGGER test_card_floor_gate BEFORE UPDATE OF journal_floor_seq
      ON project_task_card_counters FOR EACH ROW EXECUTE FUNCTION test_card_floor_gate()`);
    let pruning: Promise<number> | undefined;
    let allocating: ReturnType<PostgresSession["query"]> | undefined;
    try {
      const caller = taskRouter.createCaller(ctxFor(reader, pruned));
      const capable = () =>
        caller.listCardChanges({
          projectId: pruned.projectId,
          afterCursor: 3,
          resyncCapable: true,
        });
      const legacy = () => caller.listCardChanges({ projectId: pruned.projectId, afterCursor: 3 });
      const tombstone = [{ taskId: "pruned-task", cardChangeSeq: 5 }];

      await expect(capable()).resolves.toMatchObject({ deletedItems: tombstone, resync: false });

      pruning = pruneTaskCardDeleteMarkers(pruner.db, { now, limit: 10 });
      void Promise.allSettled([pruning]);
      // Park inside the final counter UPDATE, after its row lock is acquired.
      expect(await env.waitUntilBlocked(pruner, { operation: pruning })).toContain(control.pid);
      // Uncommitted prune: both the marker and the old floor stay visible.
      await expect(capable()).resolves.toMatchObject({ deletedItems: tombstone, resync: false });
      await expect(legacy()).resolves.toMatchObject({ deletedItems: tombstone, resync: false });
      // A card writer waits on the counter the prune holds; the prune never waits on it.
      allocating = writer.query(
        `UPDATE project_task_card_counters SET seq = seq + 1 WHERE project_id = $1`,
        [pruned.projectId],
      );
      void Promise.allSettled([allocating]);
      await env.waitUntilBlocked(writer, { operation: allocating });
      await control.query("COMMIT");
      await expect(pruning).resolves.toBe(1);
      await allocating;
      expect(await settleState(allocating)).toBe("fulfilled");

      await expect(capable()).resolves.toMatchObject({ deletedItems: [], resync: true });
      await expect(legacy()).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
        message: "card cursor below journal floor",
      });
      await expect(
        caller.listCardChanges({ projectId: pruned.projectId, afterCursor: 5 }),
      ).resolves.toMatchObject({ deletedItems: [], resync: false, throughCursor: 11 });
    } finally {
      await control.query("ROLLBACK");
      await Promise.allSettled([pruning, allocating]);
      await control.end();
      await reader.end();
      await writer.end();
      await pruner.end();
    }
  }, 60_000);
});
