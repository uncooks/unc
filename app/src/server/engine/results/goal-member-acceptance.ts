import type { AppDb } from "@/server/db/client";
import type { tasks } from "@/server/db/schema";
import { loadGoalCompletionBlockers } from "@/server/engine/goal-blockers";
import { formatGoalMemberCompletionBlocked } from "@/server/engine/messages";
import type { Tx } from "@/server/task-state/tx";
import { ResultAcceptanceRefusedError } from "./acceptance-refusal-error";

/** Call while holding the goal's task authority lock. */
export async function assertGoalMemberCompletionAllowed(
  db: AppDb | Tx,
  task: Pick<typeof tasks.$inferSelect, "id" | "kind" | "projectId">,
  /** The goal Result attempt being accepted. */
  attemptId: string,
): Promise<void> {
  if (task.kind !== "goal") return;
  const blockers = await loadGoalCompletionBlockers(db, task.projectId, task.id);
  if (blockers.length > 0) {
    throw new ResultAcceptanceRefusedError(
      formatGoalMemberCompletionBlocked(blockers.map((blocker) => blocker.number)),
      { cause: "goal_children_open", taskId: task.id, attemptId },
    );
  }
}
