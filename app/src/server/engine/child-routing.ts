import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { loadParentContext } from "./task-parent";
import type { TaskParentContext } from "./task-parent";

export interface ChildRoutingPolicy {
  contentRecipient: "parent" | "members";
  planApprovalOwner: "parent" | "user" | "automatic";
  parentStatusNotices: boolean;
  approvalRequiredBeforeParentAccept: boolean;
}

/** Pure routing policy; callers retain goal-specific runtime/integration authority. */
export function resolveChildRouting(
  child:
    | (Pick<TaskParentContext, "parentTaskId" | "goalIntegrationTaskId" | "userManaged"> & {
        requirePlanApproval?: boolean;
      })
    | null,
): ChildRoutingPolicy {
  const parentOwnsContent = child !== null && !child.userManaged;
  return {
    contentRecipient: parentOwnsContent ? "parent" : "members",
    planApprovalOwner:
      child?.requirePlanApproval === false ? "automatic" : parentOwnsContent ? "parent" : "user",
    parentStatusNotices: child?.userManaged === true,
    approvalRequiredBeforeParentAccept:
      child?.userManaged === true && child.goalIntegrationTaskId !== null,
  };
}

/** Goal integration policy for synchronous task/Result projections. */
export function requiresGoalChildMemberApproval(task: {
  parentTaskId?: string | null;
  goalTaskId: string | null;
  userManaged?: boolean;
}): boolean {
  return resolveChildRouting(
    task.parentTaskId == null
      ? null
      : {
          parentTaskId: task.parentTaskId,
          goalIntegrationTaskId: task.goalTaskId,
          userManaged: task.userManaged ?? false,
        },
  ).approvalRequiredBeforeParentAccept;
}

/** Pure adapter for task rows already held by an owner boundary. */
export function taskChildRouting(
  task: Pick<
    typeof tasks.$inferSelect,
    "parentTaskId" | "goalTaskId" | "userManaged" | "requirePlanApproval"
  >,
): ChildRoutingPolicy {
  return resolveChildRouting(
    task.parentTaskId === null
      ? null
      : {
          parentTaskId: task.parentTaskId,
          goalIntegrationTaskId: task.goalTaskId,
          userManaged: task.userManaged,
          requirePlanApproval: task.requirePlanApproval,
        },
  );
}

/** Fresh routing for seams whose existing projection carries only task identity. */
export async function loadChildRouting(
  db: AppDb | Tx,
  taskId: string,
): Promise<ChildRoutingPolicy> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return task ? childRoutingOf(db, task) : resolveChildRouting(null);
}

/** `loadChildRouting` for a caller that already holds the task row. */
export async function childRoutingOf(
  db: AppDb | Tx,
  task: ChildRoutingTask,
): Promise<ChildRoutingPolicy> {
  const parent = await loadParentContext(db, task);
  return resolveChildRouting(
    parent ? { ...parent, requirePlanApproval: task.requirePlanApproval } : null,
  );
}

type ChildRoutingTask = Pick<
  typeof tasks.$inferSelect,
  "parentTaskId" | "goalTaskId" | "userManaged" | "projectId" | "requirePlanApproval"
>;

type DescendantRoutingTask = Pick<
  typeof tasks.$inferSelect,
  "id" | "parentTaskId" | "goalTaskId" | "userManaged" | "requirePlanApproval" | "relatedTaskId"
>;

/** Preserve provenance-based escalation routing without inferring orchestration ownership. */
export async function descendantContentRoutesToParent(
  db: AppDb | Tx,
  /** The creator's id, or its row when the caller already holds it. */
  creator: string | DescendantRoutingTask,
  goalTaskId: string,
): Promise<boolean> {
  const seen = new Set<string>();
  let held: DescendantRoutingTask | null = typeof creator === "string" ? null : creator;
  let taskId: string | null = typeof creator === "string" ? creator : creator.id;
  while (taskId !== null && taskId !== goalTaskId && seen.size < 64 && !seen.has(taskId)) {
    seen.add(taskId);
    const task: DescendantRoutingTask | undefined =
      held ?? (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1)).at(0);
    held = null;
    if (!task) return false;
    if (task.parentTaskId !== null && taskChildRouting(task).contentRecipient !== "parent")
      return false;
    taskId = task.relatedTaskId;
  }
  return taskId === goalTaskId;
}
