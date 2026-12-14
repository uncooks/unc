import { and, asc, eq, inArray } from "drizzle-orm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { resultAttempts, taskEffects, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { resolveChildRouting } from "./child-routing";
import { loadParentContext } from "./task-parent";

/** Content notices retain their child authority even after terminal replacement-link release. */
export async function goalReplacementInputIsCurrent(
  db: AppDbOrTx,
  input: { taskId: string; refId?: string | null; notificationId?: string | null },
  options: { lockChild?: boolean } = {},
): Promise<boolean> {
  const identity = input.refId ?? input.notificationId ?? "";
  let childIds: string[];
  if (identity.startsWith("replacement-start-failure:")) {
    childIds = [identity.slice("replacement-start-failure:".length)];
  } else if (identity.startsWith("replacement-retirement-unrecoverable:")) {
    const effectId = identity.slice("replacement-retirement-unrecoverable:".length);
    const [owner] = await db
      .select({ replacementId: taskEffects.taskId, sourceId: resultAttempts.taskId })
      .from(taskEffects)
      .innerJoin(resultAttempts, eq(resultAttempts.id, taskEffects.target))
      .where(
        and(
          eq(taskEffects.id, effectId),
          eq(taskEffects.effectKind, "goal_child_replacement_retire"),
        ),
      )
      .limit(1);
    if (!owner) return false;
    childIds = [...new Set([owner.replacementId, owner.sourceId])];
  } else {
    // This kind also carries ordinary task-local input with no replacement identity.
    return true;
  }
  if (childIds.some((id) => id.length === 0)) return false;
  // Admission/send callers already own the recipient parent and coordinator.
  const query = db.select().from(tasks).where(inArray(tasks.id, childIds)).orderBy(asc(tasks.id));
  const children = await (options.lockChild ? query.for(TASK_ROW_LOCK) : query);
  if (children.length !== childIds.length) return false;
  for (const child of children) {
    const parent = await loadParentContext(db, child);
    if (
      !parent ||
      parent.parentTaskId !== input.taskId ||
      parent.parentProjectId !== child.projectId ||
      resolveChildRouting(parent).contentRecipient !== "parent"
    )
      return false;
  }
  return true;
}
