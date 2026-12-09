import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { agents, taskStates, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

export const goalStartWitnessSchema = z.union([
  z.object({ goalTaskId: z.null() }).strict(),
  z
    .object({
      goalTaskId: z.string().min(1),
      projectId: z.string().min(1),
      coordinatorAgentId: z.number().int().positive(),
      coordinatorExecutionGeneration: z.number().int().min(0),
      coordinatorRuntimeId: z.string().min(1),
      coordinatorBranchName: z.string().min(1),
    })
    .strict(),
]);

export type GoalStartWitness = z.infer<typeof goalStartWitnessSchema>;

export async function resolveGoalStartWitness(
  db: AppDb,
  task: Pick<typeof tasks.$inferSelect, "goalTaskId" | "projectId">,
): Promise<GoalStartWitness> {
  if (task.goalTaskId === null) return { goalTaskId: null };
  const [goal] = await db
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, task.goalTaskId),
        eq(tasks.projectId, task.projectId),
        eq(tasks.kind, "goal"),
      ),
    )
    .limit(1);
  if (goal === undefined) {
    throw new Error("Goal child owner is missing, foreign, or not a goal");
  }
  const [owner] = await db
    .select({
      coordinatorAgentId: agents.id,
      coordinatorExecutionGeneration: agents.executionGeneration,
      coordinatorRuntimeId: agents.runtimeId,
      coordinatorBranchName: agents.branchName,
    })
    .from(agents)
    .where(and(eq(agents.taskId, goal.id), eq(agents.wireName, "coordinator")))
    .limit(1);
  if (!owner?.coordinatorRuntimeId || owner.coordinatorBranchName.length === 0) {
    throw new Error(`Goal ${goal.id} has no coordinator branch`);
  }
  return {
    goalTaskId: goal.id,
    projectId: goal.projectId,
    coordinatorAgentId: owner.coordinatorAgentId,
    coordinatorExecutionGeneration: owner.coordinatorExecutionGeneration,
    coordinatorRuntimeId: owner.coordinatorRuntimeId,
    coordinatorBranchName: owner.coordinatorBranchName,
  };
}

export async function assertLockedGoalStartWitness(
  tx: Tx,
  task: Pick<typeof tasks.$inferSelect, "goalTaskId" | "projectId">,
  witness: GoalStartWitness,
): Promise<void> {
  if (task.goalTaskId === null) {
    if (witness.goalTaskId !== null) throw new Error("Goal child owner changed before first start");
    return;
  }
  if (witness.goalTaskId === null || witness.goalTaskId !== task.goalTaskId) {
    throw new Error("Goal child owner changed before first start");
  }
  const [goal] = await tx
    .select({ id: tasks.id, projectId: tasks.projectId, kind: tasks.kind })
    .from(tasks)
    .where(eq(tasks.id, task.goalTaskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (goal?.projectId !== task.projectId || goal.kind !== "goal") {
    throw new Error("Goal child owner is missing, foreign, or not a goal");
  }
  const [goalState] = await tx
    .select({ taskId: taskStates.taskId, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, goal.id))
    .for("update")
    .limit(1);
  if (goalState?.phase !== "execute") {
    throw new Error("Goal child owner is missing, foreign, or not a goal");
  }
  const [coordinator] = await tx
    .select({
      id: agents.id,
      executionGeneration: agents.executionGeneration,
      runtimeId: agents.runtimeId,
      branchName: agents.branchName,
    })
    .from(agents)
    .where(and(eq(agents.id, witness.coordinatorAgentId), eq(agents.taskId, goal.id)))
    .for("update")
    .limit(1);
  if (
    witness.projectId !== task.projectId ||
    coordinator?.executionGeneration !== witness.coordinatorExecutionGeneration ||
    coordinator.runtimeId !== witness.coordinatorRuntimeId ||
    coordinator.branchName !== witness.coordinatorBranchName
  ) {
    throw new Error("Goal child coordinator owner changed before first start");
  }
}
