import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks, type TaskKind } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export interface TaskParentContext {
  parentTaskId: string;
  parentKind: TaskKind;
  parentProjectId: string;
  goalIntegrationTaskId: string | null;
  userManaged: boolean;
}

/** Read orchestration identity without treating provenance as ownership. */
export async function loadParentContext(
  db: AppDb | Tx,
  child: Pick<
    typeof tasks.$inferSelect,
    "parentTaskId" | "goalTaskId" | "userManaged" | "projectId"
  >,
): Promise<TaskParentContext | null> {
  if (child.parentTaskId === null) return null;
  const [parent] = await db
    .select({ id: tasks.id, kind: tasks.kind, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, child.parentTaskId))
    .limit(1);
  if (!parent || (parent.kind === "goal" && parent.projectId !== child.projectId)) return null;
  return {
    parentTaskId: parent.id,
    parentKind: parent.kind,
    parentProjectId: parent.projectId,
    goalIntegrationTaskId: child.goalTaskId,
    userManaged: child.userManaged,
  };
}
