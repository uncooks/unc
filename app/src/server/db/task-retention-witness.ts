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

/** Separate maintenance transaction; never scan live owners or wait on a gate/enrollment. */
export async function reapTaskRetentionProofRows(
  tx: Tx,
  { at, limit }: { at: Date; limit: number },
): Promise<void> {
  const retired = await tx.execute<{ kind: RetentionGuardKind; owner_id: string }>(sql`
    SELECT g.kind, g.owner_id
    FROM task_retention_retired_guards r
    JOIN task_retention_guards g USING (kind, owner_id)
    ORDER BY r.kind, r.owner_id
    LIMIT ${limit}
    FOR UPDATE OF g SKIP LOCKED
  `);
  if (retired.rows.length > 0) {
    // The guard lock serializes with seeding and new retirements. Recheck
    // absence in a fresh snapshot in case an owner was recreated.
    await tx.execute(sql`
      WITH locked AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(retired.rows)}::jsonb)
          AS r(kind text, owner_id text)
      ), absent AS (
        SELECT r.kind, r.owner_id FROM locked r
        WHERE (r.kind = 'task' AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.owner_id))
           OR (r.kind = 'project' AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = r.owner_id))
      ), removed AS (
        DELETE FROM task_retention_guards g USING absent a
        WHERE (g.kind, g.owner_id) = (a.kind, a.owner_id)
      )
      DELETE FROM task_retention_retired_guards r USING locked l
      WHERE (r.kind, r.owner_id) = (l.kind, l.owner_id)
    `);
  }
  await tx.execute(sql`
    WITH expired AS (
      SELECT owner_id, token FROM task_retention_cleanup_witnesses
      WHERE expires_at <= ${at}::timestamptz
      ORDER BY expires_at, owner_id, token
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM task_retention_cleanup_witnesses w USING expired e
    WHERE (w.owner_id, w.token) = (e.owner_id, e.token)
  `);
}
