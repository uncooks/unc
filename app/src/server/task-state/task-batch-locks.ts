import { markTaskOwnerAcquisition } from "./entry-lock-order";
import { and, asc, inArray, sql } from "drizzle-orm";
import { acquireRowLocks } from "@/server/db/row-lock-busy";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { tasks } from "@/server/db/schema";
import type { Tx } from "./tx";

/** A related-only collab is still a root for task row locking. */
export function isRootCollabTask(
  task: Pick<typeof tasks.$inferSelect, "kind" | "parentTaskId" | "goalTaskId">,
): boolean {
  return task.kind === "collab" && task.parentTaskId === null && task.goalTaskId === null;
}

export function rootCollabTaskSql() {
  return sql`${tasks.kind} = 'collab' AND ${tasks.parentTaskId} IS NULL AND ${tasks.goalTaskId} IS NULL`;
}

/**
 * Root collabs precede goals. Structurally owned collabs lock with the other
 * children, after their goal. Each rank uses ascending id so all batches
 * agree irrespective of the parent or child's ID format.
 */
export const parentFirstTaskOrder = [
  sql`CASE WHEN ${rootCollabTaskSql()} THEN 0 WHEN ${tasks.kind} = 'goal' THEN 1 ELSE 2 END`,
  asc(tasks.id),
] as const;

/** Prelock only root collabs before a goal prefix; children belong in the final batch. */
export async function lockRootCollabTaskRows(
  tx: Tx,
  collabTaskIds: Iterable<string>,
  options: { noWait?: boolean } = {},
) {
  const ids = [...new Set(collabTaskIds)];
  if (ids.length === 0) return;
  const predicate = (ids: string[]) => and(inArray(tasks.id, ids), rootCollabTaskSql());
  const query = tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(predicate(ids))
    .orderBy(...parentFirstTaskOrder);
  if (options.noWait) {
    await acquireRowLocks(tx, {
      site: "root collab task rows",
      ids,
      lock: () => query.for(TASK_ROW_LOCK, { skipLocked: true }),
      idOf: (row) => row.id,
      existing: async (missing, db) =>
        (await db.select({ id: tasks.id }).from(tasks).where(predicate(missing))).map(
          (row) => row.id,
        ),
      onLocked: ({ id }) => {
        markTaskOwnerAcquisition(tx, id);
      },
    });
  } else {
    for (const { id } of await query.for(TASK_ROW_LOCK)) markTaskOwnerAcquisition(tx, id);
  }
}

/** Exclude only committed closure. An in-flight transition still needs the task lock. */
export function taskNotClosedSql() {
  return sql`NOT EXISTS (SELECT 1 FROM task_states s WHERE s.task_id=${tasks.id} AND s.phase='closed')`;
}

/** Lock the entire publication set before deriving images or taking shared counters. */
export async function lockTaskBatch(
  tx: Tx,
  taskIds: Iterable<string>,
  options:
    | { noWait?: boolean; skipLocked?: never; excludeClosed?: never }
    | { noWait: true; skipLocked?: never; excludeClosed: true }
    | { skipLocked: true } = {},
) {
  const ids = [...new Set(taskIds)];
  if (ids.length === 0) return [];
  if (!options.skipLocked && !options.noWait) {
    for (const id of ids) markTaskOwnerAcquisition(tx, id);
  }
  const stillEligible =
    !options.skipLocked && options.excludeClosed ? taskNotClosedSql() : undefined;
  const eligible = (batch: string[]) => and(inArray(tasks.id, batch), stillEligible);
  // Callers with earlier task locks must enter through this same order.
  const query = tx
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      cardChangeSeq: tasks.cardChangeSeq,
      redNotifiedAt: tasks.redNotifiedAt,
    })
    .from(tasks)
    .where(eligible(ids))
    .orderBy(...parentFirstTaskOrder);
  if (!options.skipLocked && options.noWait) {
    return acquireRowLocks(tx, {
      site: "task batch",
      ids,
      lock: () => query.for(TASK_ROW_LOCK, { skipLocked: true }),
      idOf: (row) => row.id,
      existing: async (missing, db) =>
        (await db.select({ id: tasks.id }).from(tasks).where(eligible(missing))).map(
          (row) => row.id,
        ),
      onLocked: ({ id }) => {
        markTaskOwnerAcquisition(tx, id);
      },
    });
  }
  const locked = await query.for(
    TASK_ROW_LOCK,
    options.skipLocked ? { skipLocked: true } : undefined,
  );
  if (options.skipLocked) for (const { id } of locked) markTaskOwnerAcquisition(tx, id);
  return locked;
}
