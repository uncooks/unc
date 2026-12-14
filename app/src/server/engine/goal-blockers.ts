import { sql } from "drizzle-orm";
import { formatTaskRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { goalOwnedDescendantsSql, ownedDescendantsWalkSql } from "@/server/engine/goal-ownership";
import type { Tx } from "@/server/task-state/tx";

/** One task standing between a goal and `set_task_progress(100)`. */
export interface GoalBlocker {
  id: string;
  number: number;
  phase: string;
  /** Present on collab blockers, whose task numbers are scoped to different projects. */
  projectSlug?: string;
  /** True for a direct child (`parentTaskId = goal`), false for a backlog task a
   *  child spun off. Only the latter is triageable with `promote_task_to_backlog`. */
  isChild: boolean;
}

/**
 * The tasks that block a goal from being marked reached — the goal's OWN work,
 * nothing else.
 *
 * Two populations, and the boundary between them is the whole point:
 *
 *  1. **Direct children** (`parentTaskId = goal`) in any non-terminal status. This
 *     is the original gate: the goalie created them, so it can finish, return or
 *     cancel every one of them.
 *  2. **`created` backlog leftovers** anywhere in the goal's transitive
 *     `relatedTaskId` subtree — the tasks a child spun off with `create_task`.
 *     They are the goal's residue and the goalie CAN resolve them
 *     (`cancel_task`, or `promote_task_to_backlog` to hand them to the user),
 *     so letting a goal complete over them is how they rot in the backlog.
 *
 * The shared ownership walk follows parentTaskId and relatedTaskId. Promoted
 * tasks belong to the user's backlog and release their entire subtree from
 * goal completion and cancellation. Direct children remain owned until promoted.
 *
 * The walk PRUNES at a promoted node, so promoting one task also releases
 * everything beneath it — including tasks created under it later, which no
 * one-off flag copy could have covered.
 */
export async function loadGoalCompletionBlockers(
  db: AppDb | Tx,
  projectId: string,
  goalTaskId: string,
): Promise<GoalBlocker[]> {
  const result = await db.execute(sql`
    ${goalOwnedDescendantsSql(projectId, goalTaskId)}
    SELECT DISTINCT t.id, t.number, s.phase, p.slug AS "projectSlug", d.root_kind AS "rootKind", (t.parent_task_id = ${goalTaskId}) IS TRUE AS "isChild"
    FROM descendants d
    JOIN tasks t ON t.id = d.id
    JOIN task_states s ON s.task_id = t.id
    JOIN projects p ON p.id = t.project_id
    WHERE CASE WHEN t.parent_task_id IS NOT NULL
        AND (d.root_kind = 'collab' OR t.parent_task_id = ${goalTaskId})
      THEN s.outcome IS NULL
      ELSE s.phase = 'setup'
    END
    ORDER BY t.number ASC
  `);
  return result.rows.map((row) => ({
    id: String(row.id),
    number: Number(row.number),
    phase: String(row.phase),
    isChild: row.isChild === true,
    ...(row.rootKind === "collab" ? { projectSlug: String(row.projectSlug) } : {}),
  }));
}

/** One untriaged backlog task of a goal or collab: see {@link loadGoalBacklog}. */
export interface GoalBacklogItem {
  taskId: string;
  /** The goal or collab whose ownership walk holds the task. */
  ownerTaskId: string;
  /** The task's walk depth from `ownerTaskId`: smaller is the nearer owner. */
  ownerDepth: number;
  /** The task's `relatedTaskId` (its creator), which the UI nests it under. */
  parentTaskId: string | null;
}

/**
 * Every untriaged draft in the project owned by a goal or collab that is not
 * closed: the `setup` tasks a goal's or collab's work spun off that its
 * coordinator has not promoted, cancelled or folded into a child. The left
 * sidebar nests them under their creator and keeps them out of the Tasks pane
 * roots; the goal page lists them under their parent.
 *
 * Goals are the project's own. Collabs are the project's own plus every collab
 * with a live admission into it (only a root collab admits cross-project
 * children); their drafts are filtered to this project. The walk is the shared
 * ownership traversal, so archived intermediate tasks are crossed and
 * promotion releases the subtree. A task under two owners is listed once per
 * owner.
 */
export async function loadGoalBacklog(
  db: AppDb | Tx,
  projectId: string,
): Promise<GoalBacklogItem[]> {
  // One walk from every qualifying owner: the owner set alone is unbounded by
  // retained conversations, so a per-owner statement would scale with them.
  const rootFilter = sql`root.id IN (
    SELECT o.id
    FROM tasks o
    JOIN task_states os ON os.task_id = o.id
    WHERE os.phase <> 'closed' AND (
      (o.project_id = ${projectId} AND o.kind IN ('goal', 'collab'))
      OR (o.kind = 'collab' AND EXISTS (
        SELECT 1 FROM task_child_admissions a
        WHERE a.parent_task_identity = o.id AND a.source_project_identity = o.project_id
          AND a.target_project_identity = ${projectId} AND a.tombstone_state IS NULL
      ))
    )
  )`;
  const result = await db.execute<{
    id: string;
    ownerId: string;
    depth: number;
    parentTaskId: string | null;
  }>(sql`
    ${ownedDescendantsWalkSql(rootFilter)}
    SELECT t.id, d.root_id AS "ownerId", MIN(d.depth) AS depth, t.related_task_id AS "parentTaskId", t.number
    FROM descendants d
    JOIN tasks root ON root.id = d.root_id
    JOIN tasks t ON t.id = d.id
    JOIN task_states s ON s.task_id = t.id
    WHERE t.parent_task_id IS DISTINCT FROM root.id
      AND (root.kind = 'goal' OR t.parent_task_id IS NULL)
      AND t.project_id = ${projectId}
      AND t.kind IN ('regular', 'collab')
      AND s.phase = 'setup'
    GROUP BY d.root_id, t.id, t.related_task_id, t.number
    ORDER BY d.root_id, t.number ASC
  `);
  const items: GoalBacklogItem[] = result.rows.map((row) => ({
    taskId: row.id,
    ownerTaskId: row.ownerId,
    ownerDepth: row.depth,
    parentTaskId: typeof row.parentTaskId === "string" ? row.parentTaskId : null,
  }));
  return items;
}

/** Names every open child and untriaged draft, and the coordinator tools that clear them. */
export function collabCloseBlockedMessage(blockers: GoalBlocker[]): string {
  const refs = (children: boolean) =>
    blockers
      .filter((blocker) => blocker.isChild === children)
      .map((blocker) => formatTaskRef(blocker.projectSlug ?? "", blocker.number))
      .join(", ");
  const children = refs(true);
  const drafts = refs(false);
  return [
    "Complete the open children and triage the created tasks before closing this collaboration.",
    ...(children ? [`Open children: ${children}.`] : []),
    ...(drafts
      ? [
          `Untriaged created tasks: ${drafts}. The collab coordinator folds each into a child (create_child, then cancel_task), cancels it (cancel_task), or hands it to the backlog (promote_task_to_backlog).`,
        ]
      : []),
  ].join(" ");
}
