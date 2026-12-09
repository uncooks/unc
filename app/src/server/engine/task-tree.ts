import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";

/**
 * Task-relationship tree helpers.
 *
 * Tasks form a forest via the self-referential `tasks.related_task_id` column: a
 * coordinator's `create_task` (and the goalie's `create_child`) sets the new
 * task's `related_task_id` to the creating task. "Related-of-related is related":
 * these helpers walk that chain transitively so a coordinator (or goalie) sees —
 * and can act on — not just its direct children but every descendant a child
 * created, and so a freshly-created task can find the goal it ultimately belongs
 * to.
 *
 * All walks use recursive CTEs with `UNION` (not `UNION ALL`), which dedups on the
 * recursive column and therefore terminates even if a `related_task_id` cycle ever
 * existed. A `depth` cap is layered on as a belt-and-braces bound.
 */

// Belt-and-braces recursion bound. Real task trees are shallow (goal → child →
// backlog task); this only guards against a pathological/corrupt chain.
const MAX_TASK_TREE_DEPTH = 64;

/**
 * All tasks whose `related_task_id` chain reaches `rootTaskId` — i.e. the root's
 * direct children plus every transitive descendant. Excludes `rootTaskId` itself.
 * Scoped to `projectId` so a walk can never cross project boundaries.
 */
export async function descendantTaskIds(
  db: AppDb | Tx,
  projectId: string,
  rootTaskId: string,
): Promise<string[]> {
  const result = await db.execute(sql`
    WITH RECURSIVE descendants AS (
      SELECT t.id, 1 AS depth
      FROM tasks t
      WHERE t.project_id = ${projectId}
        AND t.related_task_id = ${rootTaskId}
      UNION
      SELECT t.id, d.depth + 1
      FROM tasks t
      JOIN descendants d ON t.related_task_id = d.id
      WHERE t.project_id = ${projectId}
        AND d.depth < ${MAX_TASK_TREE_DEPTH}
    )
    SELECT id FROM descendants
  `);
  return (result.rows as { id: string }[]).map((r) => r.id);
}

/**
 * True when `taskId` is a transitive descendant of `ancestorTaskId` (i.e.
 * `ancestorTaskId` appears when walking up `taskId`'s `related_task_id` chain).
 * Both are scoped to `projectId`. Returns false when they are equal — a task is
 * not its own descendant.
 */
export async function isDescendantTask(
  db: AppDb,
  projectId: string,
  ancestorTaskId: string,
  taskId: string,
): Promise<boolean> {
  if (ancestorTaskId === taskId) return false;
  const result = await db.execute(sql`
    WITH RECURSIVE ancestors AS (
      SELECT t.id, t.related_task_id, 1 AS depth
      FROM tasks t
      WHERE t.id = ${taskId}
        AND t.project_id = ${projectId}
      UNION
      SELECT t.id, t.related_task_id, a.depth + 1
      FROM tasks t
      JOIN ancestors a ON t.id = a.related_task_id
      WHERE t.project_id = ${projectId}
        AND a.depth < ${MAX_TASK_TREE_DEPTH}
    )
    SELECT 1 FROM ancestors WHERE related_task_id = ${ancestorTaskId} LIMIT 1
  `);
  return result.rows.length > 0;
}

/**
 * Walk UP the `related_task_id` chain from `taskId` (including `taskId` itself)
 * and return the goal task it ultimately belongs to, or null if none.
 *
 * A task "belongs to" a goal when some ancestor carries a `goal_task_id` (every
 * direct goal child does — `create_child` sets it) or is itself a goal
 * (`kind='goal'`). The NEAREST such ancestor wins (smallest depth), so a
 * grandchild resolves through its direct-child parent's `goal_task_id`.
 */
export async function findOwningGoalTaskId(
  db: AppDb | Tx,
  projectId: string,
  taskId: string,
): Promise<string | null> {
  const result = await db.execute(sql`
    WITH RECURSIVE chain AS (
      SELECT t.id, t.related_task_id, t.goal_task_id, t.kind, 1 AS depth
      FROM tasks t
      WHERE t.id = ${taskId}
        AND t.project_id = ${projectId}
      UNION
      SELECT t.id, t.related_task_id, t.goal_task_id, t.kind, c.depth + 1
      FROM tasks t
      JOIN chain c ON t.id = c.related_task_id
      WHERE t.project_id = ${projectId}
        AND c.depth < ${MAX_TASK_TREE_DEPTH}
    )
    SELECT
      COALESCE(g.id, CASE WHEN c.kind = 'goal' THEN c.id END) AS goal_id
    FROM chain c
    LEFT JOIN tasks g
      ON g.id = c.goal_task_id
     AND g.project_id = ${projectId}
     AND g.kind = 'goal'
    WHERE g.id IS NOT NULL OR c.kind = 'goal'
    ORDER BY c.depth ASC
    LIMIT 1
  `);
  const row = (result.rows as { goal_id: string | null }[])[0];
  return row?.goal_id ?? null;
}
