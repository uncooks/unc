import type { TaskItem } from "@/lib/task-status";

/** Deepest ancestor walked, the same cap `task.relatedChain` uses. */
export const RELATED_CHAIN_MAX_DEPTH = 64;

/**
 * The `relatedTaskId` ancestors of `task` held in `pool`, nearest first.
 *
 * The walk stops at a cycle or at the depth cap. It also stops at an id the
 * pool does not hold, and then `complete` is false: the pool is whatever one
 * pane loaded, which can miss an archived ancestor, so the caller asks the
 * server (`task.relatedChain`) for the rest.
 */
export function relatedTaskChain(
  task: Pick<TaskItem, "id" | "relatedTaskId">,
  pool: ReadonlyMap<string, TaskItem>,
): { rows: TaskItem[]; complete: boolean } {
  const rows: TaskItem[] = [];
  const seen = new Set<string>([task.id]);
  let relatedId = task.relatedTaskId;
  while (relatedId != null && rows.length < RELATED_CHAIN_MAX_DEPTH) {
    if (seen.has(relatedId)) break;
    const related = pool.get(relatedId);
    if (!related) return { rows, complete: false };
    seen.add(relatedId);
    rows.push(related);
    relatedId = related.relatedTaskId;
  }
  return { rows, complete: true };
}
