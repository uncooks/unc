import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { TASK_ROW_LOCK } from "./row-locks";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { resultAttempts, resultItems, resultReviews, taskResults, tasks } from "./schema";

/** Indexed outgoing and incoming edges for one frontier of a retention component. */
export function taskRetentionNeighborsSql(
  projectId: string | SQLWrapper,
  taskIds: string[] | SQLWrapper,
) {
  const ids = Array.isArray(taskIds)
    ? sql.join(
        taskIds.map((id) => sql`${id}`),
        sql`, `,
      )
    : taskIds;
  return sql`
    SELECT i.direct_task_id AS id FROM result_attempts a JOIN result_items i ON i.attempt_id = a.id
      WHERE a.project_id = ${projectId} AND a.task_id IN (${ids}) AND i.direct_task_id IS NOT NULL
    UNION
    SELECT i.snapshot_source_task_id FROM result_attempts a JOIN result_items i ON i.attempt_id = a.id
      WHERE a.project_id = ${projectId} AND a.task_id IN (${ids}) AND i.snapshot_source_task_id IS NOT NULL
    UNION
    SELECT i.artifact_task_id FROM result_attempts a JOIN result_items i ON i.attempt_id = a.id
      WHERE a.project_id = ${projectId} AND a.task_id IN (${ids}) AND i.artifact_task_id IS NOT NULL
    UNION
    SELECT r.task_id FROM result_attempts a JOIN result_items i ON i.attempt_id = a.id
      JOIN task_results r ON r.id = i.accepted_result_id
      WHERE a.project_id = ${projectId} AND a.task_id IN (${ids})
    UNION
    SELECT a.task_id FROM result_items i JOIN result_attempts a ON a.id = i.attempt_id
      WHERE i.project_id = ${projectId} AND i.direct_task_id IN (${ids})
    UNION
    SELECT a.task_id FROM result_items i JOIN result_attempts a ON a.id = i.attempt_id
      WHERE i.project_id = ${projectId} AND i.snapshot_source_task_id IN (${ids})
    UNION
    SELECT a.task_id FROM result_items i JOIN result_attempts a ON a.id = i.attempt_id
      WHERE i.project_id = ${projectId} AND i.artifact_task_id IN (${ids})
    UNION
    SELECT a.task_id FROM task_results r JOIN result_items i ON i.accepted_result_id = r.id
      JOIN result_attempts a ON a.id = i.attempt_id
      WHERE r.project_id = ${projectId} AND r.task_id IN (${ids})
    UNION
    SELECT owning_goal_task_id FROM result_reviews
      WHERE project_id = ${projectId} AND task_id IN (${ids}) AND owning_goal_task_id IS NOT NULL
    UNION
    SELECT task_id FROM result_reviews
      WHERE project_id = ${projectId} AND owning_goal_task_id IN (${ids})
    UNION
    SELECT a.task_id FROM tasks t
      CROSS JOIN LATERAL (
        SELECT task_id FROM result_attempts WHERE id = t.replacement_source_attempt_id LIMIT 1
      ) a
      WHERE t.project_id = ${projectId} AND t.id IN (${ids})
    UNION
    SELECT t.id FROM result_attempts a JOIN tasks t ON t.replacement_source_attempt_id = a.id
      AND t.project_id = a.project_id
      WHERE a.project_id = ${projectId} AND a.task_id IN (${ids})
    UNION
    SELECT goal_task_id FROM tasks
      WHERE project_id = ${projectId} AND id IN (${ids}) AND goal_task_id IS NOT NULL
    UNION
    SELECT id FROM tasks
      WHERE project_id = ${projectId} AND goal_task_id IN (${ids})
  `;
}

export async function discoverTaskRetentionGroup(db: AppDbOrTx, projectId: string, taskId: string) {
  const visited = new Set([taskId]);
  let frontier = [taskId];
  while (frontier.length > 0) {
    const neighbors = await db.execute<{ id: string }>(
      taskRetentionNeighborsSql(projectId, frontier),
    );
    frontier = [];
    for (const { id } of neighbors.rows) {
      if (visited.has(id)) continue;
      visited.add(id);
      frontier.push(id);
    }
  }
  return [...visited].sort();
}

export class RetentionGroupChanged extends Error {
  constructor() {
    super("retention_group_changed");
  }
}

/**
 * Project and any Canvas locks precede this fence. Recheck with a fresh READ COMMITTED snapshot.
 *
 * Members lock in every task writer's mode and order first, so an in-flight
 * writer that already holds a member can finish its foreign-key rechecks
 * (KEY SHARE on the goal). `fenceReferences` then upgrades the held set to
 * FOR UPDATE, which only waits out KEY SHARE holders: inserts that reference a
 * member. Callers that delete members or their files pass it.
 */
export async function lockTaskRetentionGroup(
  tx: Tx,
  projectId: string,
  taskIds: string[],
  options: { fenceReferences?: boolean } = {},
) {
  const scope = and(eq(tasks.projectId, projectId), inArray(tasks.id, taskIds));
  const members = await tx
    .select()
    .from(tasks)
    .where(scope)
    // A goal MCP fence holds the goal and then reads a child; id order would
    // put a UUID goal after its ULID children and close that cycle.
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
  if (members.length !== taskIds.length) throw new RetentionGroupChanged();
  if (options.fenceReferences)
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(scope)
      .orderBy(...parentFirstTaskOrder)
      // oxlint-disable-next-line unc/no-task-row-for-update -- Deletion fences new references to held component members.
      .for("update");
  // Related-Result edges take KEY SHARE on Results; outgoing items take it on attempts.
  await tx
    .select({ id: taskResults.id })
    .from(taskResults)
    .where(inArray(taskResults.taskId, taskIds))
    .orderBy(taskResults.id)
    .for("update");
  const attempts = await tx
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .where(inArray(resultAttempts.taskId, taskIds))
    .orderBy(resultAttempts.id)
    .for("update");
  if (attempts.length > 0) {
    await tx
      .select({ id: resultItems.id })
      .from(resultItems)
      .where(
        inArray(
          resultItems.attemptId,
          attempts.map((a) => a.id),
        ),
      )
      .orderBy(resultItems.id)
      .for("update");
  }
  await tx
    .select({ id: resultReviews.id })
    .from(resultReviews)
    .where(inArray(resultReviews.taskId, taskIds))
    .orderBy(resultReviews.id)
    .for("update");
  // Callers may pass members in lock order; discovery is id-sorted.
  const canonical = [...taskIds].sort();
  const first = canonical[0];
  if (
    !first ||
    (await discoverTaskRetentionGroup(tx, projectId, first)).join() !== canonical.join()
  )
    throw new RetentionGroupChanged();
  return members;
}
