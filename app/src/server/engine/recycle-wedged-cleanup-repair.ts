import { and, asc, eq, sql } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agents, taskEffects, taskStates, tasks } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { rearmEffect } from "@/server/task-state/effects/rearm";

/**
 * A closure `worktree_cleanup` killed because a validator recycle confirmed
 * after the close advanced its agent's generation by one. The agent still holds
 * the recycle token for the cleanup's frozen generation, the same runtime and
 * spawn incarnation, and the frozen path (or the cleared path a sweeper left),
 * and the task is still closed at the cleanup's cycle. That shape is exactly
 * what `cleanupTaskWorktreeEffect` now accepts as the frozen owner.
 */
export const recycleWedgedCleanupSql = sql`
  ${taskEffects.effectKind} = 'worktree_cleanup'
  AND ${taskEffects.state} = 'dead'
  AND ${taskEffects.lastError} = 'source_cleanup_owner_changed'
  AND ${taskEffects.retryGaveUpAt} IS NULL
  AND jsonb_typeof(${taskEffects.payload}->'executionGeneration') = 'number'
  AND EXISTS (
    SELECT 1
    FROM ${agents} a
    JOIN ${taskStates} s ON s.task_id = a.task_id
    WHERE a.task_id = ${taskEffects.taskId}
      AND a.id::text = ${taskEffects.target}
      AND s.phase = 'closed'
      AND s.cycle = ${taskEffects.originCycle}
      AND a.runtime_id = ${taskEffects.payload}->>'runtimeId'
      AND a.turn_incarnation_id IS NOT DISTINCT FROM ${taskEffects.payload}->>'spawnIncarnationId'
      AND a.execution_generation = (${taskEffects.payload}->>'executionGeneration')::integer + 1
      AND a.validator_recycle_token =
        'validator:' || a.id::text || ':recycle:' || (${taskEffects.payload}->>'executionGeneration')
      AND a.validator_recycle_stop_confirmed_at IS NOT NULL
      AND (a.worktree_path = ${taskEffects.payload}->>'worktreePath' OR a.worktree_path = '')
  )`;

export function recycleWedgedCleanupCandidatesQuery(db: AppDb, limit: number) {
  return db
    .select({
      id: taskEffects.id,
      taskId: taskEffects.taskId,
      target: taskEffects.target,
      // Text keeps the microseconds a JS Date would drop from the CAS token.
      updatedAt: sql<string>`${taskEffects.updatedAt}::text`,
    })
    .from(taskEffects)
    .where(recycleWedgedCleanupSql)
    .orderBy(asc(taskEffects.id))
    .limit(limit);
}

/**
 * Re-arm closure cleanups wedged by a post-close validator recycle so the
 * follow-up disposition, which waits on every closure effect, can reopen the
 * task. One effect per transaction, revalidated under the task → task state →
 * agent → effect locks; the re-arm itself is a CAS on the scanned dead row, so
 * a contender that lost the race writes nothing.
 */
export async function repairRecycleWedgedCleanups(
  db: AppDb,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<number> {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit <= 0) throw new RangeError("invalid cleanup repair limit");
  options.signal?.throwIfAborted();
  const candidates = await recycleWedgedCleanupCandidatesQuery(db, limit);
  let rearmed = 0;
  for (const candidate of candidates) {
    options.signal?.throwIfAborted();
    const agentId = Number(candidate.target);
    if (!Number.isSafeInteger(agentId)) continue;
    const repaired = await db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, candidate.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, candidate.taskId))
        .for("update");
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.taskId, candidate.taskId)))
        .for("update");
      const [still] = await tx
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(and(eq(taskEffects.id, candidate.id), recycleWedgedCleanupSql))
        .for("update");
      if (still === undefined) return false;
      const rows = await rearmEffect(tx, candidate.id, {
        reset: true,
        clearRetryGate: true,
        predicate: sql`${taskEffects.state} = 'dead'
          AND ${taskEffects.effectKind} = 'worktree_cleanup'
          AND ${taskEffects.lastError} = 'source_cleanup_owner_changed'
          AND ${taskEffects.updatedAt}::text = ${candidate.updatedAt}`,
      });
      return rows.length === 1;
    });
    if (repaired) rearmed += 1;
  }
  return rearmed;
}
