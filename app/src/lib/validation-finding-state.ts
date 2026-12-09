import type {
  ValidationFindingClosedReason,
  ValidationFindingDecision,
  ValidationFindingDecisionStatus,
} from "@/server/db/schema";

/**
 * A finding's live state as one word, derived the same way everywhere a chip
 * for it is painted — the chat row, the findings drawer, the decision panel
 * and the sidebar summary. The inputs are the snapshot's per-finding fields:
 * `decision` from the lineage root, `decisionStatus` from the shared view
 * (which checks repair-claim freshness), and `closedReason` from the row.
 */
export type ValidationFindingState =
  | "pending_decision"
  /** The validator suggests an owner decision; the coordinator triages it. */
  | "suggested"
  | "disputed"
  /** The coordinator repaired it and is asking for re-verification. */
  | "fixed"
  /** The owner answered the escalation: the answer is still to be acted on and re-verified. */
  | "answered"
  /**
   * The owner required the fix over a dispute: the finding stands and is still
   * to be made. No actor can record `fix` any more, but rows where a user or
   * goalie already did are still out there, and decoding them as plain `open`
   * would hide that a person asked for the repair.
   */
  | "fix_required"
  | "rejected"
  /** Closed because the effort budget ran out, which nobody decided. */
  | "unverified"
  | "resolved"
  | "superseded"
  | "cancelled"
  | "accepted"
  | "open";

export interface ValidationFindingStateInput {
  status: "open" | "closed";
  closedReason: ValidationFindingClosedReason | null;
  decision: ValidationFindingDecision | null;
  decisionStatus: ValidationFindingDecisionStatus | null;
}

export function findingState(finding: ValidationFindingStateInput): ValidationFindingState {
  if (finding.status === "closed") {
    switch (finding.closedReason) {
      case "resolved":
        return "resolved";
      case "superseded":
        return "superseded";
      case "accepted":
        return "accepted";
      case "cancelled":
        return "cancelled";
      // A budget running out is not a judgement: no person read the finding.
      case "budget_exhausted":
        return "unverified";
      case "rejected":
      case null:
        return "rejected";
    }
  }
  if (finding.decisionStatus === "pending") return "pending_decision";
  if (finding.decisionStatus === "suggested") return "suggested";
  if (finding.decision === "wont_fix") return "disputed";
  // An answered decision leaves the finding open with the owner's word on it.
  // `fix` with no decision behind it is every finding's default, not an answer.
  if (finding.decisionStatus === "resolved") {
    if (finding.decision === "answer") return "answered";
    if (finding.decision === "fixed") return "fixed";
    if (finding.decision === "fix") return "fix_required";
  }
  return "open";
}

/** The chip's wording per state, one uppercase word like the severity chips
 *  it sits beside; `open` paints no chip. */
export const FINDING_STATE_LABEL: Record<Exclude<ValidationFindingState, "open">, string> = {
  pending_decision: "DECISION",
  disputed: "DISPUTED",
  fixed: "FIXED",
  suggested: "TRIAGE",
  answered: "ANSWERED",
  fix_required: "FIX",
  resolved: "RESOLVED",
  accepted: "ACCEPTED",
  rejected: "REJECTED",
  unverified: "UNVERIFIED",
  superseded: "SUPERSEDED",
  cancelled: "CANCELLED",
};

/** `.chip` tone per state: what needs a person is attention, what is back with
 *  an agent is active, what closed well is done. A dispute is between the
 *  coordinator and the validator, so it is active, not attention. */
export const FINDING_STATE_CHIP: Record<Exclude<ValidationFindingState, "open">, string> = {
  pending_decision: "chip attention",
  disputed: "chip active",
  fixed: "chip active",
  suggested: "chip active",
  answered: "chip active",
  fix_required: "chip active",
  resolved: "chip done",
  accepted: "chip done",
  rejected: "chip inactive",
  unverified: "chip inactive",
  superseded: "chip inactive",
  cancelled: "chip inactive",
};

/**
 * A finding still waits on a person. A dispute does not: it is the
 * coordinator's case to the validator that re-verifies the finding.
 */
export function findingNeedsDecision(state: ValidationFindingState): boolean {
  return state === "pending_decision";
}
