import { inArray, sql, type SQL } from "drizzle-orm";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { tasks } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";

/** Promotion releases a task and its related subtree from goal ownership. */
function goalOwnsTaskSql(): SQL {
  return sql`t.promoted_to_backlog_at IS NULL`;
}

/**
 * A draft: a parentless task an agent created with `create_task` from the task
 * it is related to. The command identity alone is caller-influenced on other
 * ingresses (`task.duplicate` accepts a command id), so the server-derived
 * `TaskCreated` event source (`mcp_agent` → `agent`) must agree.
 */
export function draftProvenanceSql(t: SQL): SQL {
  return sql`(${t}.parent_task_id IS NULL
    AND ${t}.creation_command_scope = 'task'
    AND ${t}.creation_command_scope_id = ${t}.related_task_id
    AND ${t}.creation_command_id LIKE 'mcp:create_task:%'
    AND EXISTS (
      SELECT 1 FROM events created_event
      WHERE created_event.task_id = ${t}.id
        AND created_event.event_type = 'TaskCreated'
        AND created_event.source = 'agent'
    ))`;
}

/**
 * Shared traversal for completion gates, cascade selection and locked terminal authority.
 *
 * A goal root follows parent edges and same-project related edges and stops at
 * nested goals. A collab root follows parent edges (admitted across projects)
 * and the related edges of `create_task` drafts its descendants spun off, and
 * stops at nested goals and collabs: a nested orchestration owns its own work.
 */
export function goalOwnedDescendantsSql(projectId: string, goalTaskId: string): SQL {
  return ownedDescendantsWalkSql(sql`root.id = ${goalTaskId} AND root.project_id = ${projectId}`);
}

/**
 * The same walk from every root `rootFilter` (a predicate on `root`) admits, in
 * one statement. `descendants.root_id` names the root a row was reached from;
 * a task under several roots appears once per root.
 */
export function ownedDescendantsWalkSql(rootFilter: SQL): SQL {
  const owned = goalOwnsTaskSql();
  return sql`
    WITH RECURSIVE descendants AS (
      SELECT t.id, 1 AS depth, (t.project_id <> root.project_id) AS linked, root.kind AS root_kind, root.id AS root_id
      FROM tasks t JOIN tasks root ON ${rootFilter}
      JOIN projects target_project ON target_project.id = t.project_id
      JOIN projects root_project ON root_project.id = root.project_id AND root_project.account_id = target_project.account_id
      WHERE (
        (t.parent_task_id = root.id AND (t.project_id = root.project_id OR (root.kind = 'collab' AND EXISTS (
          SELECT 1 FROM task_child_admissions a WHERE a.parent_task_identity = root.id
            AND a.child_task_identity = t.id AND a.source_project_identity = root.project_id
            AND a.target_project_identity = t.project_id AND a.tombstone_state IS NULL
        ))))
        OR (root.kind = 'goal' AND t.project_id = root.project_id AND t.parent_task_id IS NULL AND t.related_task_id = root.id)
      ) AND ${owned}
      UNION
      SELECT t.id, d.depth + 1, (d.linked OR t.project_id <> owner.project_id) AS linked, root.kind AS root_kind, root.id AS root_id
      FROM tasks t
      JOIN descendants d ON t.parent_task_id = d.id OR (t.parent_task_id IS NULL AND t.related_task_id = d.id)
      JOIN tasks owner ON owner.id = d.id AND owner.kind <> 'goal'
        AND (d.root_kind = 'goal' OR owner.kind <> 'collab')
      JOIN tasks root ON root.id = d.root_id
      JOIN projects target_project ON target_project.id = t.project_id
      JOIN projects root_project ON root_project.id = root.project_id AND root_project.account_id = target_project.account_id
      WHERE d.depth < 64 AND ${owned} AND (
        (t.parent_task_id = owner.id AND (t.project_id = owner.project_id OR (root.kind = 'collab' AND EXISTS (
          SELECT 1 FROM task_child_admissions a WHERE a.parent_task_identity = owner.id
            AND a.child_task_identity = t.id AND a.source_project_identity = owner.project_id
            AND a.target_project_identity = t.project_id AND a.tombstone_state IS NULL
        ))))
        OR (root.kind = 'goal' AND NOT d.linked AND t.project_id = root.project_id
          AND t.parent_task_id IS NULL AND t.related_task_id = owner.id)
        OR (root.kind = 'collab' AND t.project_id = owner.project_id
          AND t.parent_task_id IS NULL AND t.related_task_id = owner.id
          AND ${draftProvenanceSql(sql`t`)})
      )
    )
  `;
}

/** Call under the target task lock so promotion cannot race terminal admission. */
export async function isGoalOwnedDescendant(
  db: AppDb | Tx,
  projectId: string,
  goalTaskId: string,
  taskId: string,
): Promise<boolean> {
  const result = await db.execute(sql`
    ${goalOwnedDescendantsSql(projectId, goalTaskId)}
    SELECT 1 FROM descendants WHERE id = ${taskId} LIMIT 1
  `);
  return result.rows.length > 0;
}

/** An orchestration root that may own (or owns) a task. */
export interface TaskOwnerCandidate {
  id: string;
  kind: "goal" | "collab";
  projectId: string;
}

/**
 * Every goal/collab at or above `taskId` (itself included), outermost first.
 * The step is `parent_task_id`, else `related_task_id` — the edges the
 * ownership walk follows — so this is the superset of roots that can own a
 * task created under `taskId`. Cycle-safe and depth-capped like the walk.
 */
export async function candidateOwnerAncestors(
  db: AppDb | Tx,
  taskId: string,
): Promise<TaskOwnerCandidate[]> {
  const result = await db.execute<{ id: string; kind: string; projectId: string }>(sql`
    WITH RECURSIVE chain(id, depth, seen) AS (
      SELECT ${taskId}::text, 1, ARRAY[${taskId}::text]
      UNION ALL
      SELECT COALESCE(t.parent_task_id, t.related_task_id), c.depth + 1,
        c.seen || COALESCE(t.parent_task_id, t.related_task_id)
      FROM chain c JOIN tasks t ON t.id = c.id
      WHERE c.depth < 64 AND COALESCE(t.parent_task_id, t.related_task_id) IS NOT NULL
        AND NOT COALESCE(t.parent_task_id, t.related_task_id) = ANY(c.seen)
    )
    SELECT t.id, t.kind, t.project_id AS "projectId"
    FROM chain c JOIN tasks t ON t.id = c.id
    WHERE t.kind IN ('goal', 'collab')
    ORDER BY c.depth DESC
  `);
  return result.rows.map((row) => ({
    id: row.id,
    kind: row.kind === "goal" ? "goal" : "collab",
    projectId: row.projectId,
  }));
}

/**
 * `create_task` prelock: lock every candidate owner of a draft created under
 * `creatorTaskId`, after the project prefix and before the fence's own task
 * locks. A closing owner then either commits before the draft insert or waits
 * for it. A goal or collab creator is in the batch too: `parentFirstTaskOrder`
 * puts a root collab before a goal that owns it as a draft, so locking the
 * creator later, after its owners, would reverse the order a creator below it
 * takes. The pause fence takes these same rows with `TASK_ROW_LOCK` right
 * after, so a weaker share lock here would deadlock two creators on the upgrade.
 */
export async function lockDraftOwnerCandidates(tx: Tx, creatorTaskId: string): Promise<void> {
  const ids = (await candidateOwnerAncestors(tx, creatorTaskId)).map((candidate) => candidate.id);
  if (ids.length === 0) return;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, ids))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
}

/** Every goal/collab whose ownership walk holds `taskId`, outermost first. */
export async function findDescendantTaskOwners(
  db: AppDb | Tx,
  taskId: string,
): Promise<TaskOwnerCandidate[]> {
  const [row] = await db
    .execute<{ start: string | null }>(sql`
    SELECT COALESCE(parent_task_id, related_task_id) AS start FROM tasks WHERE id = ${taskId}
  `)
    .then((r) => r.rows);
  if (!row?.start) return [];
  const owners: TaskOwnerCandidate[] = [];
  for (const candidate of await candidateOwnerAncestors(db, row.start)) {
    if (await isGoalOwnedDescendant(db, candidate.projectId, candidate.id, taskId))
      owners.push(candidate);
  }
  return owners;
}

/** A selected descendant can leave goal ownership before its terminal command locks it. */
export class GoalCascadeOwnershipChangedError extends Error {
  constructor() {
    super("effect terminal command does not match the exact leased goal-cascade owner");
    this.name = "GoalCascadeOwnershipChangedError";
  }
}
