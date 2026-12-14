import {
  resultAttemptApplyingDocuments,
  resultAttemptStatusLabel,
  resultAttemptValidationCancelledByMember,
} from "@/lib/result-status";
import type { StatusMark } from "@/lib/status-tone";
import type { PlanApprovalStatus } from "@/server/db/schema";
import type { ResultTaskAttemptView } from "@/server/engine/results/task-view";

/**
 * The TASK section's Plan and Result rows each end in one status dot, drawn
 * with the task dot's vocabulary (`taskStateMark`) so a mark means the same
 * thing on the row as on the task: a ping is blocked on you, solid amber is
 * parked with you, a green pulse is the machine checking, a grey pulse is
 * waiting to run, pale green is done. The words ride the tooltip and the
 * accessible name.
 */
export interface TargetMark {
  mark: StatusMark;
  label: string;
}

function decisionsLabel(count: number): string {
  return `${String(count)} ${count === 1 ? "finding" : "findings"} to decide`;
}

/**
 * The Result row: the attempt from submission to outcome, including the code
 * review that runs on it. Null when there is neither a Result nor a review
 * coming, and the row is not drawn.
 */
export function resultRowMark(input: {
  attempt: ResultTaskAttemptView | null;
  /** Open findings on the attempt waiting on a person. */
  decisions: number;
  /** A review pass ran or is budgeted, so the row stands before submission. */
  reviewExpected: boolean;
}): TargetMark | null {
  const { attempt } = input;
  if (attempt === null) {
    return input.reviewExpected ? { mark: "gray", label: "Not submitted yet" } : null;
  }
  // The accept is committed and its documents are still applying.
  if (resultAttemptApplyingDocuments(attempt)) {
    return { mark: "gray-pulse", label: resultAttemptStatusLabel(attempt) };
  }
  if (attempt.state === "accepted") return { mark: "green-pale", label: "Accepted" };
  if (attempt.state === "invalidated" || attempt.state === "cancelled") {
    return { mark: "none", label: "Retired" };
  }
  if (attempt.state === "changes_requested") {
    return { mark: "gray", label: resultAttemptStatusLabel(attempt) };
  }
  if (input.decisions > 0) return { mark: "amber-ping", label: decisionsLabel(input.decisions) };
  const label = resultAttemptStatusLabel(attempt);
  // A member-cancelled round leaves the Result waiting on its reviewer.
  if (resultAttemptValidationCancelledByMember(attempt)) return { mark: "amber", label };
  switch (attempt.validation.status) {
    case "unavailable":
    case "failed":
      return { mark: "red", label };
    case "running":
      return { mark: "green-pulse", label };
    case "pending":
      return { mark: "gray-pulse", label };
    default:
      // Deliberately solid: a deliverable handed over for review waits on you,
      // but nothing is burning — the task dot's `deliverable_review` rule.
      return { mark: "amber", label };
  }
}

/**
 * The Plan row: the current revision. Its passes pulse amber, as the task dot
 * draws a plan check; the row draws hollow, as the task dot rings a plan.
 */
export function planRowMark(input: {
  approvalStatus: PlanApprovalStatus;
  decisions: number;
  /** Pass states on the revision. */
  running: boolean;
  queued: boolean;
  /** The task's plan gate is waiting on a person's approval. */
  awaitingApproval: boolean;
}): TargetMark {
  if (input.approvalStatus === "approved") return { mark: "green-pale", label: "Approved" };
  if (input.approvalStatus === "rejected") return { mark: "gray", label: "Rejected" };
  if (input.decisions > 0) return { mark: "amber-ping", label: decisionsLabel(input.decisions) };
  if (input.running) return { mark: "amber-pulse", label: "Validating" };
  if (input.queued) return { mark: "gray-pulse", label: "Validation queued" };
  if (input.awaitingApproval) return { mark: "amber-ping", label: "Pending your approval" };
  return { mark: "gray", label: "Draft" };
}
