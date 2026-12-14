import { patHostSql } from "@/lib/manager-task";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  analyticsArchivedAgents,
  analyticsArchivedDreams,
  analyticsArchivedTasks,
  events,
  memoryCalls,
  projects,
  roles,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { inArray, sql, type SQL } from "drizzle-orm";

/**
 * Analytics survive task data retention.
 *
 * Retention hard-deletes an archived task group, cascading its `agents` and
 * `events` — the only sources of the project and account analytics and of the
 * dream prune rotation index. `archiveTaskAnalytics` copies the facts those
 * surfaces aggregate into the `analytics_archived_*` tables inside the
 * deleting transaction, and every reader goes through `live UNION ALL
 * archived`. Archived rows exist only for deleted tasks, so the two legs never
 * double count.
 *
 * Memory calls live in `memory_calls` from the moment they are journaled and
 * have no task FK, so retention leaves them in place. They expire after
 * `MEMORY_CALL_RETENTION_FACTOR` × their project's `task_data_retention_days`
 * (never when retention is disabled). `memoryCallSource` hides expired rows,
 * so readers never depend on pruning; every `archiveTaskAnalytics` run deletes
 * a bounded batch of them across projects as storage cleanup, so a project
 * that stops retaining tasks keeps its last expired rows hidden on disk.
 */

/** Memory calls are kept for this many task-retention windows. */
export const MEMORY_CALL_RETENTION_FACTOR = 5;
/** Most expired memory calls one retention run deletes. */
export const MEMORY_CALL_PRUNE_BATCH = 10_000;
const DAY_MS = 86_400_000;

/** Start of the memory-call window at `now`, or undefined when retention is disabled. */
export function memoryCallWindowStart(
  taskDataRetentionDays: number | null,
  now: Date,
): Date | undefined {
  if (taskDataRetentionDays === null) return undefined;
  return new Date(now.getTime() - MEMORY_CALL_RETENTION_FACTOR * taskDataRetentionDays * DAY_MS);
}

/** Expiry cutoff of a project's memory calls at `now`, in elapsed 86,400-second days. */
function memoryCallCutoffSql(retentionDays: SQL, now: Date): SQL {
  return sql`(${now.toISOString()}::timestamptz
    - make_interval(secs => ${MEMORY_CALL_RETENTION_FACTOR} * ${retentionDays} * 86400))`;
}

/** The single expiry rule for memory calls. */
export function memoryCallExpiredSql(createdAt: SQL, retentionDays: SQL, now: Date): SQL {
  return sql`(${retentionDays} IS NOT NULL AND ${createdAt} < ${memoryCallCutoffSql(retentionDays, now)})`;
}

/** Event families that establish the start of user-visible analytics activity. */
export const ANALYTICS_ACTIVITY_EVENT_TYPES = [
  "TaskStateTransition",
  // Historical tasks used this event as their creation marker. Keep it in the
  // analytics membership even though new creation paths emit only the
  // canonical transition above.
  "UserCreateTask",
  "UserChat",
  "AgentMessage",
  "SystemInput",
  "McpToolCall",
  "TokenUsage",
  "ArtifactCreated",
  "WebhookPrMerged",
  "WebhookPrClosed",
  "WebhookCheckCompleted",
  "WebhookMergeConflict",
] as const;

const textList = (values: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )}]::text[]`;

/**
 * Snapshot the analytics facts of `taskIds` before their rows are deleted, then
 * prune expired memory calls of every project as of `now`.
 * Must run in the transaction that deletes the tasks. Idempotent.
 */
export async function archiveTaskAnalytics(
  tx: Tx,
  taskIds: readonly string[],
  { validatedTaskIds, now }: { validatedTaskIds: ReadonlySet<string>; now: Date },
): Promise<void> {
  if (taskIds.length === 0) return;
  const ids = [...taskIds];
  const patHost = patHostSql({ kind: sql`t.kind`, workflowId: sql`t.workflow_id` });
  const launched = sql`a.source = 'runtime' AND a.last_spawn_at IS NOT NULL`;
  await tx.execute(sql`
    INSERT INTO ${analyticsArchivedTasks}
      (task_id, project_id, created_by, first_activity_at, created_at, kind, source, validated)
    SELECT t.id, t.project_id, t.created_by,
           (SELECT min(e.created_at) FROM ${events} e
             WHERE e.task_id = t.id
               AND e.event_type = ANY(${textList(ANALYTICS_ACTIVITY_EVENT_TYPES)})),
           CASE WHEN NOT ${patHost} THEN t.created_at END,
           CASE WHEN NOT ${patHost} THEN t.kind END,
           CASE WHEN NOT ${patHost} THEN t.source END,
           t.id = ANY(${textList([...validatedTaskIds])})
    FROM ${tasks} t
    WHERE ${inArray(sql`t.id`, ids)}
    ON CONFLICT (task_id) DO NOTHING
  `);
  await tx.execute(sql`
    INSERT INTO ${analyticsArchivedAgents}
      (agent_id, task_id, created_at, token_usage, running_ms, last_spawn_at, adapter_type,
       role_is_validator, role_is_coordinator)
    SELECT a.id, a.task_id, a.created_at, a.token_usage, a.running_ms,
           CASE WHEN a.source = 'runtime' THEN a.last_spawn_at END,
           a.agent_config->>'type', r.is_validator,
           (t.workflow_id IS NOT NULL AND a.wire_name = 'coordinator')
    FROM ${agents} a
    INNER JOIN ${tasks} t ON t.id = a.task_id
    INNER JOIN ${roles} r ON r.id = a.role_id
    WHERE ${inArray(sql`a.task_id`, ids)}
      AND (a.token_usage IS NOT NULL OR (${launched}))
    ON CONFLICT (agent_id) DO NOTHING
  `);
  await tx.execute(sql`
    INSERT INTO ${analyticsArchivedDreams} (event_id, task_id, created_at)
    SELECT e.id, e.task_id, e.created_at
    FROM ${events} e
    WHERE ${inArray(sql`e.task_id`, ids)}
      AND e.event_type = 'AgentDreamingStarted'
    ON CONFLICT (event_id) DO NOTHING
  `);
  await pruneMemoryCalls(tx, now);
}

/**
 * Delete up to `MEMORY_CALL_PRUNE_BATCH` expired memory calls across
 * retention-enabled projects. Candidates come from each project's
 * `(project_id, created_at)` index range, so a run with nothing expired costs
 * one index descent per such project however large the store is, and the
 * delete reaches exactly the rows it locked by ctid (stable while locked).
 * Rows another transaction holds are skipped, so concurrent retention runs
 * never wait on each other; readers already hide whatever remains.
 */
export async function pruneMemoryCalls(tx: Tx, now: Date): Promise<void> {
  await tx.execute(memoryCallPruneSql(now));
}

/** The `pruneMemoryCalls` statement at `now`. */
export function memoryCallPruneSql(now: Date): SQL {
  return sql`
    DELETE FROM ${memoryCalls} WHERE ctid = ANY(ARRAY(
      SELECT c.ctid
      FROM ${projects} p
      CROSS JOIN LATERAL (
        SELECT m.ctid FROM ${memoryCalls} m
        WHERE m.project_id = p.id
          AND m.created_at < ${memoryCallCutoffSql(sql`p.task_data_retention_days`, now)}
        LIMIT ${MEMORY_CALL_PRUNE_BATCH}
        FOR UPDATE OF m SKIP LOCKED
      ) c
      WHERE p.task_data_retention_days IS NOT NULL
      LIMIT ${MEMORY_CALL_PRUNE_BATCH}
    ))
  `;
}

/** Which tasks an analytics surface covers: one project, or every task a user created. */
export type AnalyticsScope = { projectId: string } | { userId: string };

export interface AnalyticsRange {
  from?: Date;
  to?: Date;
}

function scopePredicate(scope: AnalyticsScope, alias: "t" | "ar"): SQL {
  const tbl = sql.raw(alias);
  if ("projectId" in scope) return sql`${tbl}.project_id = ${scope.projectId}`;
  return sql`${tbl}.created_by = ${scope.userId}`;
}

function rangePredicate(column: SQL, range: AnalyticsRange): SQL {
  return sql`${range.from ? sql`AND ${column} >= ${range.from}` : sql``} ${
    range.to ? sql`AND ${column} <= ${range.to}` : sql``
  }`;
}

/**
 * Derived table `(task_id, created_at, token_usage, running_ms)` of every
 * token-bearing agent in scope — live agents plus retained ones — windowed
 * inclusively on the agent's own `created_at`.
 */
export function agentUsageSource(scope: AnalyticsScope, range: AnalyticsRange): SQL {
  return sql`(
    SELECT a.task_id, a.created_at, a.token_usage, a.running_ms
    FROM ${agents} a
    INNER JOIN ${tasks} t ON t.id = a.task_id
    WHERE ${scopePredicate(scope, "t")}
      AND a.token_usage IS NOT NULL
      ${rangePredicate(sql`a.created_at`, range)}
    UNION ALL
    SELECT aa.task_id, aa.created_at, aa.token_usage, aa.running_ms
    FROM ${analyticsArchivedAgents} aa
    INNER JOIN ${analyticsArchivedTasks} ar ON ar.task_id = aa.task_id
    WHERE ${scopePredicate(scope, "ar")}
      AND aa.token_usage IS NOT NULL
      ${rangePredicate(sql`aa.created_at`, range)}
  )`;
}

/**
 * Derived table of a project's `memory_calls` rows (`task_id, agent_id, tool,
 * memory_seq, result_seqs, created_at`), windowed inclusively on `created_at`,
 * without the rows expired at `now`.
 */
export function memoryCallSource(projectId: string, range: AnalyticsRange, now: Date): SQL {
  return sql`(
    SELECT m.task_id, m.agent_id, m.tool, m.memory_seq, m.result_seqs, m.created_at
    FROM ${memoryCalls} m
    WHERE m.project_id = ${projectId}
      AND NOT ${memoryCallExpiredSql(
        sql`m.created_at`,
        sql`(SELECT p.task_data_retention_days FROM ${projects} p WHERE p.id = ${projectId})`,
        now,
      )}
      ${rangePredicate(sql`m.created_at`, range)}
  )`;
}

/** Earliest analytics activity in scope across live events and retained tasks. */
export async function firstAnalyticsActivityAt(
  db: AppDb,
  scope: AnalyticsScope,
): Promise<Date | null> {
  const result = await db.execute<{ first_at: Date | string | null }>(sql`
    SELECT min(x.first_at) AS first_at FROM (
      SELECT min(e.created_at) AS first_at
      FROM ${events} e
      INNER JOIN ${tasks} t ON t.id = e.task_id
      WHERE ${scopePredicate(scope, "t")}
        AND e.event_type = ANY(${textList(ANALYTICS_ACTIVITY_EVENT_TYPES)})
      UNION ALL
      SELECT min(ar.first_activity_at) AS first_at
      FROM ${analyticsArchivedTasks} ar
      WHERE ${scopePredicate(scope, "ar")}
    ) x
  `);
  const firstAt = result.rows[0]?.first_at ?? null;
  if (firstAt === null) return null;
  return firstAt instanceof Date ? firstAt : new Date(firstAt);
}
