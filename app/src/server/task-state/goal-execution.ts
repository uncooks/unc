import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import { agents, taskStates, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Parent-first prefix shared by queued child starts, releases, and goalie validations. */
export async function lockExecutingGoal(
  tx: Tx,
  goalTaskId: string,
  projectId: string,
): Promise<boolean> {
  const [goal] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, goalTaskId), eq(tasks.projectId, projectId), eq(tasks.kind, "goal")))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!goal) return false;
  const [state] = await tx
    .select({ phase: taskStates.phase, pausedAt: taskStates.pausedAt })
    .from(taskStates)
    .where(eq(taskStates.taskId, goalTaskId))
    .for("update")
    .limit(1);
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, goalTaskId), eq(agents.wireName, "coordinator")))
    .for("update")
    .limit(1);
  return state?.phase === "execute" && state.pausedAt === null;
}
