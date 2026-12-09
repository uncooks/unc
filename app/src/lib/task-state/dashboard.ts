import type { TaskEntity } from "@/lib/task-state/entity";
import type { TaskStatePresentationInput } from "@/lib/task-state/presentation";

/** Compact status vocabulary: `read` prints it and MCP `list_tasks` filters and returns it. */
export const taskStatusEnum = [
  "created",
  "planning",
  "running",
  "review",
  "completed",
  "cancelled",
  "failed",
] as const;
export type TaskStatus = (typeof taskStatusEnum)[number];

export type DashboardTaskStateBucket = "attention" | "review" | "running";

export class InvalidTaskStateProjectionError extends Error {
  constructor(readonly taskId: string) {
    super(`task ${taskId} has missing authoritative task state`);
    this.name = "InvalidTaskStateProjectionError";
  }
}

/** Compact status label for text and notification clients that predate the axis model. */
export function taskStateStatusLabel(
  state: Pick<TaskStatePresentationInput, "phase" | "outcome">,
): TaskStatus {
  switch (state.phase) {
    case "setup":
      return "created";
    case "plan":
      return "planning";
    case "execute":
      return "running";
    case "assess":
      return "review";
    case "closed":
      if (state.outcome === "success") return "completed";
      if (state.outcome === "abandoned") return "cancelled";
      return "failed";
  }
}

/** The single exhaustive dashboard bucket contract shared by SQL and product code. */
export function dashboardTaskStateBucket(
  input:
    | TaskEntity
    | {
        state: TaskStatePresentationInput;
        errorArchived?: boolean;
      },
): DashboardTaskStateBucket | null {
  const state = "state" in input ? input.state : input;
  const errorArchived = input.errorArchived ?? false;
  if (state.phase === "setup") return null;
  if (state.phase === "closed" && (state.outcome !== "error" || errorArchived)) return null;
  const ownerAttention =
    "state" in input
      ? input.state.attention.some(
          (member) =>
            member === "user_question" || member === "finding_decision" || member === "recovery",
        )
      : input.openUserQuestion ||
        input.findingDecisionNeeded ||
        input.degraded ||
        input.hasAmbiguousRuntimeInputEffect ||
        input.codeTargetPushRefused;
  if (
    state.phase === "closed" ||
    (state.phase === "plan" && state.planGate === "awaiting_user") ||
    ownerAttention
  ) {
    return "attention";
  }
  if (state.phase === "assess") {
    return state.assessMode === "deliverable" ? "review" : null;
  }
  return "running";
}
