import type { ResultTaskAttemptView, ResultTaskView } from "@/server/engine/results/task-view";
import { RESULT_CARD_STATUS_LABELS } from "@/lib/result-card-labels";

/** The accept committed and its documents are still being applied. */
export function resultAttemptApplyingDocuments(attempt: ResultTaskAttemptView): boolean {
  return (
    attempt.documentApplicationPending &&
    (attempt.state === "submitted" || attempt.state === "accepted")
  );
}

/**
 * The round ended because a project member cancelled it or turned automatic
 * validation off. The attempt still reads `unavailable`, but nothing failed:
 * it is not drawn as an error, and the drawer offers no reason or Retry.
 */
export function resultAttemptValidationCancelledByMember(attempt: ResultTaskAttemptView): boolean {
  return attempt.validation.status === "unavailable" && attempt.validation.cancelledByMember;
}

/** Validation could not run on the attempt, so it can be run again. A member's cancel is no such failure. */
export function resultAttemptValidationRetryable(attempt: ResultTaskAttemptView): boolean {
  return (
    attempt.validation.status === "unavailable" &&
    !resultAttemptValidationCancelledByMember(attempt)
  );
}

/** Why the attempt's validation stopped, unless a member stopped it: that needs no explaining. */
export function resultAttemptValidationReason(attempt: ResultTaskAttemptView): string | null {
  return resultAttemptValidationCancelledByMember(attempt) ? null : attempt.validation.reason;
}

/** What the attempt IS, in one phrase, for every surface that says it. */
export function resultAttemptStatusLabel(attempt: ResultTaskAttemptView): string {
  if (resultAttemptApplyingDocuments(attempt)) {
    return RESULT_CARD_STATUS_LABELS.document_application_pending;
  }
  if (attempt.state === "changes_requested") return "Changes requested";
  if (attempt.state === "accepted") return "Accepted";
  if (attempt.state === "invalidated") return "Invalidated";
  if (attempt.state === "submitted" && attempt.memberApproval)
    return "Approved — awaiting goal integration";
  // A member ended the round: the Result is simply waiting on its reviewer.
  if (resultAttemptValidationCancelledByMember(attempt)) return "Ready for review";
  if (attempt.validation.status === "unavailable") return "Validation unavailable";
  if (attempt.validation.status === "failed") return "Validation error";
  if (attempt.validation.status === "running") return "Validation running";
  if (attempt.validation.status === "pending") return "Validation pending";
  return "Ready for review";
}

/**
 * The attempt's chip: the label above, plus the tone the transcript card and
 * the drawer header BOTH read, so the two surfaces cannot disagree about what
 * the same attempt is.
 *
 * Amber while the attempt waits — on the reader (including after a member
 * cancelled its validation), or on a pass still pending or running — green once
 * accepted, red when a pass could not run, grey once it was set aside.
 *
 * A pass that is still RUNNING is amber, never green. `.chip.active` and
 * `.chip.done` are both washes of `--tone-active` and read alike at 11px, so a
 * green "Validation running" says "accepted" at a glance.
 */
export type ResultAttemptTone = "attention" | "accepted" | "error" | "neutral";

const CHIP_CLASS: Record<ResultAttemptTone, string> = {
  attention: "chip attention",
  accepted: "chip done",
  error: "chip error",
  neutral: "chip inactive",
};

export function resultAttemptChip(attempt: ResultTaskAttemptView): {
  label: string;
  className: string;
  /** The same tone, for a surface that tints more than the chip. */
  tone: ResultAttemptTone;
} {
  const label = resultAttemptStatusLabel(attempt);
  const [shown, tone]: [string, ResultAttemptTone] = resultAttemptApplyingDocuments(attempt)
    ? [label, "attention"]
    : attempt.state === "accepted"
      ? [label, "accepted"]
      : attempt.state === "changes_requested"
        ? [label, "neutral"]
        : attempt.state === "invalidated" || attempt.state === "cancelled"
          ? ["Retired", "neutral"]
          : attempt.memberApproval
            ? [label, "attention"]
            : resultAttemptValidationCancelledByMember(attempt)
              ? [label, "attention"]
              : attempt.validation.status === "unavailable" ||
                  attempt.validation.status === "failed"
                ? [label, "error"]
                : [label, "attention"];
  return { label: shown, className: CHIP_CLASS[tone], tone };
}

/**
 * The chip for an accepted attempt the task's Result views do not carry — a
 * conversation checkpoint accepted while its task stays open. It says the same
 * as `resultAttemptChip` says of any accepted attempt.
 */
export function acceptedResultChip(): {
  label: string;
  className: string;
  tone: ResultAttemptTone;
} {
  return { label: "Accepted", className: CHIP_CLASS.accepted, tone: "accepted" };
}

/** How often a Result view refetches while a document is still publishing to Canvas. */
export const RESULT_PUBLISH_POLL_MS = 5_000;

/**
 * The refetch interval for a query holding these Result views: every
 * `RESULT_PUBLISH_POLL_MS` while any item is publishing to Canvas, else off.
 * Mirror progress publishes no entity frame, so polling is how the label moves.
 */
export function resultPublishPollInterval(
  views: readonly (ResultTaskView | null | undefined)[],
): number | false {
  const publishing = views.some((view) =>
    view?.attempts.some((attempt) =>
      attempt.items.some((item) => item.publishStatus === "publishing"),
    ),
  );
  return publishing ? RESULT_PUBLISH_POLL_MS : false;
}
