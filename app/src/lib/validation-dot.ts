/**
 * Mark presentation for plans and validation passes, plus the per-plan
 * validation derivation both the chat's plan panel and the plan drawer need.
 *
 * These marks speak the app-wide vocabulary (`StatusMark`), so a pass and the
 * task it belongs to say the same thing in the same colour: a pass in flight
 * is `amber-pulse`, exactly as the task carrying `activity: plan_validation`
 * is, and a plan awaiting you is `amber-ping`, exactly as the task carrying
 * `attention: plan_approval` is.
 *
 * The one rule worth restating here: a running validation is emphatically NOT
 * blocked on the user, so it pulses rather than pings. Giving it the ping would
 * make a busy validator indistinguishable from a plan that has been sitting
 * unread — which is the single thing the ping exists to say.
 *
 * Nothing here renders — the plan drawer's chips (`StatusChipButton`) take the
 * mark; the sidebar rows read the target in words (`validation-row-summary`).
 */

import type { StatusMark } from "@/lib/status-tone";
import type {
  PlanApprovalStatus,
  ValidationItem,
  ValidationRoundStatus,
  ValidationStatus,
} from "@/server/db/schema";

/** The shape of a `task.snapshot` validation row this module reads. */
export interface ValidationDotInput {
  id: string;
  planId: string | null;
  kind: "plan" | "result";
  status: ValidationStatus;
  roundStatus: ValidationRoundStatus | null;
  /** A project member ended the pass's round: it has no outcome to report. */
  roundCancelledByMember: boolean;
  openFindingCount: number;
  highestOpenSeverity: ValidationItem["severity"] | null;
  attempt: number;
}

/** The shape of a `task.snapshot` plan row this module reads. */
export interface PlanDotInput {
  id: string;
  approvalStatus: PlanApprovalStatus;
}

export interface DotState {
  mark: StatusMark;
  /** Human-readable outcome, used as the tooltip's second half. */
  label: string;
}

/**
 * How one validation pass reads as a dot.
 *
 * `kind` decides what a settled pass MEANS, not merely what it is called. A
 * plan validation is terminal: the plan was checked, the check is over, and
 * nothing downstream reopens it — the `done` tone. A code review is not. It
 * approves a branch that is still unmerged, and the task carries on past it, so
 * it reads solid green: the same affirmative-but-unfinished state an approved
 * plan sits in. Pale green is reserved for things that have actually ended.
 *
 * A pass says "completed" only after its round settles. Open findings choose
 * the colour, using the same severity tones as the findings drawer.
 */
export function validationDotState(
  v: Pick<
    ValidationDotInput,
    | "kind"
    | "status"
    | "roundStatus"
    | "roundCancelledByMember"
    | "openFindingCount"
    | "highestOpenSeverity"
  >,
): DotState {
  const settled: StatusMark = v.kind === "plan" ? "green-pale" : "green";
  // A member ended the round: a pass that had already failed in it reports
  // no failure. Its recorded status stays; only the chip stops reading red.
  if (v.roundCancelledByMember && (v.status === "errored" || v.status === "unavailable"))
    return { mark: "gray", label: "Cancelled" };
  switch (v.status) {
    case "queued":
      return { mark: "gray-pulse", label: "Queued" };
    case "running":
      // The machine is in flight. Nothing is wanted from the user, so this must
      // never look like the "blocked on you" ping. Same split as the task dot:
      // a plan pass hands off to your approval and stays amber, a code pass
      // runs with nobody waiting on it and pulses green.
      return { mark: v.kind === "plan" ? "amber-pulse" : "green-pulse", label: "Running" };
    case "completed":
      if (v.roundStatus === "running") return { mark: "gray", label: "Round in progress" };
      if (v.roundStatus === "cancelled") return { mark: "gray", label: "Cancelled" };
      return {
        mark:
          v.highestOpenSeverity === "BLOCKER"
            ? "red"
            : v.highestOpenSeverity === "MAJOR"
              ? "amber"
              : v.highestOpenSeverity === "MINOR"
                ? "gray"
                : settled,
        label:
          v.openFindingCount === 0
            ? "Completed, no findings"
            : `Completed, ${String(v.openFindingCount)} ${v.openFindingCount === 1 ? "finding" : "findings"}`,
      };
    case "errored":
      return { mark: "red", label: "Errored" };
    case "cancelled":
      return { mark: "gray", label: "Cancelled" };
    case "unavailable":
      return { mark: "red", label: "Unavailable" };
  }
}

/** Plan-kind passes bound to one plan, newest first (input order preserved). */
export function planValidationsFor<T extends ValidationDotInput>(
  validations: readonly T[],
  planId: string | null,
): T[] {
  if (!planId) return [];
  return validations.filter((v) => v.kind === "plan" && v.planId === planId);
}

export interface PlanValidationSummary<T> {
  /** Every plan-kind pass for the plan, newest first. */
  passes: T[];
  /** Their ids, for request identity (`usePlanValidationRequest`). */
  passIds: string[];
  /** A pass is in flight right now. */
  validating: boolean;
  /** Nothing runs and a project member ended the newest round. */
  cancelled: boolean;
  /** Newest completed or errored pass outside member-cancelled rounds, if any. */
  latestTerminal: T | null;
  /** That pass, when it completed and nothing is running. */
  completed: T | null;
  /** That pass errored, nothing is running, and no member cancel followed it. */
  errored: boolean;
}

/**
 * The plan panel's validation state, derived once for every consumer.
 *
 * The newest terminal pass wins: a fresh error must not be masked by an older
 * success, which is why this looks at the first terminal row of a newest-first
 * list rather than asking "did any pass ever complete?". A pass in flight
 * suppresses both terminal readings — the control it drives becomes
 * "Validating…", not a stale outcome.
 *
 * A round a project member ended reports nothing: none of its passes is an
 * outcome, whatever each reached before the cancel. Ending the newest round
 * also sets aside the error it was retrying — nothing failed since — while an
 * earlier completed pass keeps its findings on offer.
 */
export function planValidationSummary<T extends ValidationDotInput>(
  validations: readonly T[],
  planId: string | null,
): PlanValidationSummary<T> {
  const passes = planValidationsFor(validations, planId);
  const validating = passes.some((v) => v.status === "queued" || v.status === "running");
  const cancelled = !validating && passes[0]?.roundCancelledByMember === true;
  const latestTerminal =
    passes.find(
      (v) => !v.roundCancelledByMember && (v.status === "completed" || v.status === "errored"),
    ) ?? null;
  return {
    passes,
    passIds: passes.map((v) => v.id),
    validating,
    cancelled,
    latestTerminal,
    completed: !validating && latestTerminal?.status === "completed" ? latestTerminal : null,
    errored: !validating && !cancelled && latestTerminal?.status === "errored",
  };
}

/**
 * The outcome chip beside the task chat's pending-Plan control, or none.
 *
 * Validation that could not run outranks an earlier completed pass, as the
 * approval view's unavailable notice outranks its View findings. A member's
 * cancel of the newest round leaves no chip: the user stopped it, and nothing
 * failed.
 */
export function planValidationChip(input: {
  summary: Pick<PlanValidationSummary<ValidationDotInput>, "completed" | "cancelled" | "errored">;
  /** The pending Plan's validation is unavailable (`snapshot.planValidationUnavailable`). */
  unavailable: boolean;
}): "validated" | "failed" | null {
  if (input.unavailable) return "failed";
  if (input.summary.completed && !input.summary.cancelled) return "validated";
  if (input.summary.errored) return "failed";
  return null;
}

/**
 * How one plan reads as a dot.
 *
 * A plan under validation outranks its approval status: `pending` is what every
 * plan awaiting the user is, but "a validator is looking at it right now" is
 * the more specific thing to say. It stays amber — the decision is still the
 * user's — but pulses rather than pings: the next move is the validator's, so
 * it should not shout the way an idle pending plan does.
 */
export function planDotState(
  plan: PlanDotInput,
  validations: readonly ValidationDotInput[],
): DotState {
  if (planValidationSummary(validations, plan.id).validating) {
    return { mark: "amber-pulse", label: "Validating" };
  }
  switch (plan.approvalStatus) {
    case "pending":
      // The one genuine "blocked on you" in this module.
      return { mark: "amber-ping", label: "Pending approval" };
    case "approved":
      return { mark: "green", label: "Approved" };
    case "rejected":
      return { mark: "red", label: "Rejected" };
  }
}

/**
 * Visible text for a validation pass rendered as a chip: `Validation 2 ·
 * Failed`.
 *
 * It sits in a header that has already named the plan, so `Plan validation`
 * would spend two words repeating the surroundings. The number is the pass's
 * own `attempt`, so it matches the "pass N of M" hint the transcript row and
 * the Validate buttons show for the same pass.
 */
export function validationChipLabel(
  v: Pick<
    ValidationDotInput,
    | "kind"
    | "attempt"
    | "status"
    | "roundStatus"
    | "roundCancelledByMember"
    | "openFindingCount"
    | "highestOpenSeverity"
  >,
  /** Other and Collab tasks (`not_required`) use Result review. */
  deliveryCode: "required" | "not_required" = "required",
): string {
  const noun =
    v.kind === "result"
      ? deliveryCode === "not_required"
        ? "Result review"
        : "Code review"
      : "Validation";
  return `${noun} ${String(v.attempt)} · ${validationDotState(v).label}`;
}
