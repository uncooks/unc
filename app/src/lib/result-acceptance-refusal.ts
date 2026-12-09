/**
 * What a member sees when a Result acceptance is refused for a reason the
 * coordinator (or time) can fix. Shared by the browser warning toast and the
 * Slack Result card reply, so both surfaces say the same thing.
 */
export const RESULT_ACCEPTANCE_REFUSAL_CAUSES = [
  "workers_unstopped",
  "workers_exiting",
  "work_unintegrated",
  "goal_children_open",
  "snapshot_stale",
  "inputs_changed",
  "worker_review_running",
] as const;
export type ResultAcceptanceRefusalCause = (typeof RESULT_ACCEPTANCE_REFUSAL_CAUSES)[number];

/**
 * What the refusal handler actually did, which decides what the warning may
 * claim. Only `nudged`/`already_notified` say the coordinator was asked, only
 * `invalidated` says the attempt was invalidated.
 */
export const RESULT_ACCEPTANCE_REFUSAL_DISPOSITIONS = [
  "nudged",
  "already_notified",
  "cleared",
  "not_current",
  "invalidated",
  "wait",
  "unconfirmed",
] as const;
export type ResultAcceptanceRefusalDisposition =
  (typeof RESULT_ACCEPTANCE_REFUSAL_DISPOSITIONS)[number];

const PROBLEM: Record<ResultAcceptanceRefusalCause, string> = {
  workers_unstopped:
    "Not accepted yet: workers are still running, and their memory review must run before acceptance.",
  workers_exiting: "Not accepted yet: workers are finishing their memory review and exiting.",
  work_unintegrated: "Not accepted yet: worker commits aren't integrated into the Result.",
  goal_children_open: "Not accepted yet: child or backlog tasks of this goal are still open.",
  snapshot_stale: "Not accepted: new commits landed after this Result was submitted.",
  inputs_changed: "Not accepted: the Result's inputs changed since it was submitted.",
  worker_review_running: "Not accepted yet: worker memory review is running.",
};

const ASKED: Record<ResultAcceptanceRefusalCause, string> = {
  workers_unstopped: "The coordinator was asked to stop the finished workers. Retry once it does.",
  workers_exiting: "Retry in a moment.",
  work_unintegrated:
    "The coordinator was asked to integrate them and submit an updated Result. Review the new attempt once it arrives.",
  goal_children_open: "The goalie was asked to resolve them. Retry once it does.",
  snapshot_stale: "Retry shortly.",
  inputs_changed: "Retry shortly.",
  worker_review_running: "Retry when it finishes.",
};

export function resultAcceptanceRefusalWarning(
  cause: ResultAcceptanceRefusalCause,
  disposition: ResultAcceptanceRefusalDisposition,
): string {
  const problem = PROBLEM[cause];
  switch (disposition) {
    case "nudged":
    case "already_notified":
      return `${problem} ${ASKED[cause]}`;
    case "invalidated":
      return `${problem} This attempt was invalidated and the coordinator was asked to resubmit. Review the new attempt.`;
    case "not_current":
      return `${problem} This attempt is no longer under review. Review the current Result.`;
    case "cleared":
      return `${problem} That has since cleared. Retry now.`;
    case "wait":
      return `${problem} ${ASKED[cause]}`;
    case "unconfirmed":
      return `${problem} Retry shortly.`;
  }
}

const REASON_PREFIX = "result_accept:";

/** Durable Slack refusal reason carrying both halves of the warning. */
export function resultAcceptanceRefusalReason(
  cause: ResultAcceptanceRefusalCause,
  disposition: ResultAcceptanceRefusalDisposition,
): string {
  return `${REASON_PREFIX}${cause}:${disposition}`;
}

export function parseResultAcceptanceRefusalReason(reason: string): {
  cause: ResultAcceptanceRefusalCause;
  disposition: ResultAcceptanceRefusalDisposition;
} | null {
  if (!reason.startsWith(REASON_PREFIX)) return null;
  const [cause, disposition] = reason.slice(REASON_PREFIX.length).split(":");
  if (
    !(RESULT_ACCEPTANCE_REFUSAL_CAUSES as readonly string[]).includes(cause ?? "") ||
    !(RESULT_ACCEPTANCE_REFUSAL_DISPOSITIONS as readonly string[]).includes(disposition ?? "")
  )
    return null;
  return {
    cause: cause as ResultAcceptanceRefusalCause,
    disposition: disposition as ResultAcceptanceRefusalDisposition,
  };
}
