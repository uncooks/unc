import { sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";

interface EnrollmentEndpoints {
  taskIds: readonly string[];
  projectIds: readonly string[];
}

interface CleanupWitnessKey {
  ownerId: string;
  token: string;
}

type RetentionGuardKind = "project" | "task";

/**
 * Last lock tier: first acquire the normal project, task and dependency
 * fences, then call this in a READ COMMITTED root transaction. Re-read all
 * enrollment predicates in separate statements after it returns. A NOWAIT
 * failure must roll back the root, not be caught and bypassed within it.
 */
export async function acquireTaskRetentionEnrollmentGuards(
  tx: Tx,
  endpoints: EnrollmentEndpoints,
): Promise<boolean> {
  const taskIds = [...new Set(endpoints.taskIds)];
  const projectIds = [...new Set(endpoints.projectIds)];
  if (taskIds.length === 0 || projectIds.length === 0) return false;
  const result = await tx.execute<{ complete: boolean }>(sql`
    WITH wanted AS (
      SELECT 'project' AS kind, unnest(${sql.param(projectIds)}::text[]) AS owner_id
      UNION ALL
      SELECT 'task' AS kind, unnest(${sql.param(taskIds)}::text[]) AS owner_id
    )
    SELECT current_setting('transaction_isolation') = 'read committed'
      AND count(*) = ${taskIds.length + projectIds.length} AS complete
    FROM (
      SELECT g.kind, g.owner_id
      FROM wanted JOIN task_retention_guards g USING (kind, owner_id)
      ORDER BY g.kind, g.owner_id
      FOR UPDATE OF g NOWAIT
    ) AS locked
  `);
  return result.rows[0]?.complete === true;
}

/** Insert only after the fully fenced proof and successful member claim acquisition. */
export async function insertTaskRetentionCleanupWitness(
  tx: Tx,
  { ownerId, token, expiresAt }: CleanupWitnessKey & { expiresAt: Date },
): Promise<boolean> {
  const inserted = await tx.execute<{ owner_id: string }>(sql`
    INSERT INTO task_retention_cleanup_witnesses (owner_id, token, expires_at)
    VALUES (${ownerId}, ${token}, ${expiresAt}::timestamptz)
    ON CONFLICT (owner_id, token) DO NOTHING
    RETURNING owner_id
  `);
  return inserted.rows.length === 1;
}

/** Call after releasing the token's member claims, in the same transaction. */
export async function removeTaskRetentionCleanupWitness(
  tx: Tx,
  { ownerId, token }: CleanupWitnessKey,
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM task_retention_cleanup_witnesses WHERE owner_id = ${ownerId} AND token = ${token}
  `);
}

export function retiredTaskRetentionGuardsSql(limit: number) {
  return sql`
    SELECT r.kind, r.owner_id, g.guard_tid
    FROM (
      SELECT kind, owner_id
      FROM task_retention_retired_guards
      ORDER BY kind, owner_id
      LIMIT ${limit}
    ) r
    CROSS JOIN LATERAL (
      SELECT g.ctid::text AS guard_tid
      FROM task_retention_guards g
      WHERE (g.kind, g.owner_id) = (r.kind, r.owner_id)
      FOR UPDATE SKIP LOCKED
    ) g
  `;
}

export function expiredTaskRetentionCleanupWitnessesSql(limit: number, at?: Date) {
  return sql`
    DELETE FROM task_retention_cleanup_witnesses
    WHERE ctid = ANY(ARRAY(
      SELECT ctid FROM task_retention_cleanup_witnesses
      WHERE expires_at <= ${at ? sql`${at}::timestamptz` : sql`statement_timestamp()`}
      ORDER BY expires_at, owner_id, token
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    ))
  `;
}

/** Separate maintenance transaction; never scan live owners or wait on a gate/enrollment. */
export async function reapTaskRetentionProofRows(
  tx: Tx,
  { at, limit }: { at?: Date; limit: number },
): Promise<void> {
  const retired = await tx.execute<{
    kind: RetentionGuardKind;
    owner_id: string;
    guard_tid: string;
  }>(retiredTaskRetentionGuardsSql(limit));
  if (retired.rows.length > 0) {
    // The guard lock serializes with seeding and new retirements. Recheck
    // absence and resolve the retirement tuple in a fresh snapshot in case
    // the owner was recreated and retired again before we locked its guard.
    await tx.execute(sql`
      WITH locked AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(retired.rows)}::jsonb)
          AS r(kind text, owner_id text, guard_tid tid)
        LIMIT ${limit}
      ), removed AS (
        DELETE FROM task_retention_guards
        WHERE ctid = ANY(ARRAY(
          SELECT r.guard_tid FROM locked r
          WHERE (r.kind = 'task' AND (SELECT 1 FROM tasks t WHERE t.id = r.owner_id LIMIT 1) IS NULL)
             OR (r.kind = 'project' AND (SELECT 1 FROM projects p WHERE p.id = r.owner_id LIMIT 1) IS NULL)
        ))
      )
      DELETE FROM task_retention_retired_guards
      WHERE ctid = ANY(ARRAY(
        SELECT r.ctid FROM locked l
        CROSS JOIN LATERAL (
          SELECT q.ctid FROM task_retention_retired_guards q
          WHERE (q.kind, q.owner_id) = (l.kind, l.owner_id)
          LIMIT 1
        ) r
      ))
    `);
  }
  await tx.execute(expiredTaskRetentionCleanupWitnessesSql(limit, at));
}
