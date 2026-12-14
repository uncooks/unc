import type { TaskEntity } from "@/lib/task-state/entity";
import type { TaskPresentationInput } from "@/lib/task-state/presentation";

export type TaskItem = TaskEntity;

interface LegacyTaskAttentionInput {
  state: Exclude<TaskPresentationInput, TaskEntity>;
  errorArchived?: boolean;
}

export type TaskAttentionInput =
  | Pick<
      TaskEntity,
      | "phase"
      | "planGate"
      | "openUserQuestion"
      | "findingDecisionNeeded"
      | "degraded"
      | "hasAmbiguousRuntimeInputEffect"
      | "codeTargetPushRefused"
    >
  | LegacyTaskAttentionInput;
export type TaskArchivalInput =
  | Pick<TaskEntity, "phase" | "outcome" | "errorArchived">
  | { state: Pick<TaskPresentationInput, "phase" | "outcome">; errorArchived?: boolean };

function presentation(task: TaskAttentionInput): TaskPresentationInput | Pick<TaskEntity, "phase"> {
  return "state" in task ? task.state : task;
}

export function isTerminalTask(task: TaskAttentionInput): boolean {
  return presentation(task).phase === "closed";
}

/** Done-list order: most recently finished first (`finishedAt` is when the task
 *  completed, was cancelled or failed), then newest number. A null `finishedAt`
 *  is a still-open row and sorts first, the same as Postgres `DESC`. */
export function compareDoneTasks(
  a: Pick<TaskEntity, "finishedAt" | "number">,
  b: Pick<TaskEntity, "finishedAt" | "number">,
): number {
  const at = a.finishedAt?.getTime();
  const bt = b.finishedAt?.getTime();
  if (at !== bt) {
    if (at === undefined) return -1;
    if (bt === undefined) return 1;
    return bt - at;
  }
  return b.number - a.number;
}

/** Successful and abandoned tasks fold into Done. A failure stays visible until
 *  the user archives it, which is the point of that button. */
export function isArchivedSidebarTask(task: TaskArchivalInput): boolean {
  const state = "state" in task ? task.state : task;
  if (state.phase !== "closed") return false;
  const errorArchived = task.errorArchived ?? false;
  return state.outcome !== "error" || errorArchived;
}

/** Open tasks and unarchived failures can occupy an active sidebar row. */
export function isSidebarActiveTask(task: TaskArchivalInput): boolean {
  return !isArchivedSidebarTask(task);
}

/** Live composite attention that requires the user to unblock the task. */
export function hasPendingUserAttention(task: TaskAttentionInput): boolean {
  if (isTerminalTask(task)) return false;
  if ("state" in task) {
    return (
      task.state.attention.some(
        (member) =>
          member === "user_question" || member === "finding_decision" || member === "recovery",
      ) ||
      (task.state.phase === "plan" && task.state.planGate === "awaiting_user")
    );
  }
  return (
    task.openUserQuestion ||
    task.findingDecisionNeeded ||
    task.degraded ||
    task.hasAmbiguousRuntimeInputEffect ||
    task.codeTargetPushRefused ||
    (task.phase === "plan" && task.planGate === "awaiting_user")
  );
}

export function needsAttention(task: TaskArchivalInput & TaskAttentionInput): boolean {
  const state = "state" in task ? task.state : task;
  return (
    hasPendingUserAttention(task) ||
    (state.phase === "closed" && state.outcome === "error" && !task.errorArchived)
  );
}
