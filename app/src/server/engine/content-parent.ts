import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { loadParentContext } from "./task-parent";
import { resolveChildRouting } from "./child-routing";

/** Content routing is independent of goal integration and repository delivery. */
export async function loadContentParentTaskId(
  db: AppDb | Tx,
  taskId: string,
): Promise<string | null> {
  const [child] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return child ? contentParentTaskIdOf(db, child) : null;
}

/** `loadContentParentTaskId` for a caller that already holds the task row. */
export async function contentParentTaskIdOf(
  db: AppDb | Tx,
  child: Parameters<typeof loadParentContext>[1],
): Promise<string | null> {
  const parent = await loadParentContext(db, child);
  return parent &&
    (parent.parentKind === "goal" || parent.parentKind === "collab") &&
    resolveChildRouting(parent).contentRecipient === "parent"
    ? parent.parentTaskId
    : null;
}
