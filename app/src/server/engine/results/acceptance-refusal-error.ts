import { McpToolError } from "@/server/engine/mcp-tool-error";
import type { ResultAcceptanceRefusalCause } from "@/lib/result-acceptance-refusal";
import { resultAssessmentSafetyMessage } from "@/server/engine/messages";
import type { ResultAssessmentSafetyBlocker } from "./assessment-safety";

/** The causes a Result decision gate can raise; `workers_exiting` is derived later. */
export type ResultAcceptanceGateCause = Exclude<ResultAcceptanceRefusalCause, "workers_exiting">;

/**
 * A Result acceptance refused for a reason the coordinator (or time) can fix.
 * Agent tools receive its message, the agent-facing refusal; a member surface
 * turns it into a coordinator nudge plus a warning after the accept
 * transaction rolled back (`handleResultAcceptanceRefusal`).
 */
export class ResultAcceptanceRefusedError extends McpToolError {
  readonly refusalCause: ResultAcceptanceGateCause;
  readonly taskId: string;
  readonly attemptId: string;
  constructor(
    message: string,
    input: { cause: ResultAcceptanceGateCause; taskId: string; attemptId: string },
  ) {
    super(message);
    this.name = "ResultAcceptanceRefusedError";
    this.refusalCause = input.cause;
    this.taskId = input.taskId;
    this.attemptId = input.attemptId;
  }
}

const SAFETY_CAUSE: Partial<Record<ResultAssessmentSafetyBlocker, ResultAcceptanceGateCause>> = {
  result_snapshot_stale: "snapshot_stale",
  worker_work_unintegrated: "work_unintegrated",
  worker_dream_pending: "worker_review_running",
  worker_not_stopped: "workers_unstopped",
};

/** The refusal for a Result safety blocker, typed when a member can act on it. */
export function resultAcceptanceSafetyRefusal(
  blocker: ResultAssessmentSafetyBlocker,
  owner: { taskId: string; attemptId: string },
): McpToolError {
  const message = resultAssessmentSafetyMessage(blocker);
  const cause = SAFETY_CAUSE[blocker];
  return cause
    ? new ResultAcceptanceRefusedError(message, { cause, ...owner })
    : new McpToolError(message);
}
