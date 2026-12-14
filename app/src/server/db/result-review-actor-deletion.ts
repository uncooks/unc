import { and, eq, inArray, notInArray } from "drizzle-orm";
import { agents, resultReviews, tasks } from "./schema";
import type { Tx } from "@/server/task-state/tx";

export type ResultReviewActorDeletionScope =
  | { projectIds: readonly string[] }
  | { taskIds: readonly string[] };

/** Reviews outside the cascade whose live actor would be deleted inside it. */
export function survivingResultReviewActorWhere(tx: Tx, scope: ResultReviewActorDeletionScope) {
  const projects = "projectIds" in scope;
  const ids = [...(projects ? scope.projectIds : scope.taskIds)];
  const actorIds = tx.select({ id: agents.id }).from(agents);
  const doomedAgents = projects
    ? actorIds.innerJoin(tasks, eq(tasks.id, agents.taskId)).where(inArray(tasks.projectId, ids))
    : actorIds.where(inArray(agents.taskId, ids));
  return and(
    notInArray(projects ? resultReviews.projectId : resultReviews.taskId, ids),
    inArray(resultReviews.goalieAgentId, doomedAgents),
  );
}
