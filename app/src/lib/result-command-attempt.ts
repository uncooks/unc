import type { CommandOutcome } from "@/lib/browser-command";
import type { CommandRow } from "@/lib/command-contract";
import { isAmbiguousTaskActionFailure } from "@/lib/task-state/client-actions";

export const RESULT_MERGE_IN_PROGRESS_MESSAGE =
  "Result merge is already in progress; retry the same action";
export const RESULT_MERGE_RETRY_MESSAGE =
  "Result merge could not be confirmed; retry the same action";
export const RESULT_MERGE_UNRESOLVED_MESSAGE = "provider_merge_unresolved";
/** `lastErrorCode` of a member merge abandoned because its pull request targets another branch. */
export const MEMBER_MERGE_BASE_BRANCH_CHANGED = "base_branch_changed";
export const RESULT_MERGE_AUTHORITY_LOST_MESSAGE =
  "Result merge authority was lost before provider dispatch";

export interface ResultCommandAttempt {
  payloadKey: string;
  commandId: string;
}

export function resolveResultCommandAttempt(
  current: ResultCommandAttempt | null,
  payload: object,
  createCommandId: () => string,
): ResultCommandAttempt {
  const payloadKey = JSON.stringify(payload);
  return current?.payloadKey === payloadKey
    ? current
    : { payloadKey, commandId: createCommandId() };
}

export function resultCommandAttemptAfterFailure(
  current: ResultCommandAttempt | null,
  data: object | null | undefined,
  shape: object | null | undefined,
  retryable = false,
): ResultCommandAttempt | null {
  return retryable || isAmbiguousTaskActionFailure(data, shape) ? current : null;
}

/** The accept committed and handed its changes to the async apply effect. */
export const RESULT_DOCUMENT_APPLICATION_PENDING_MESSAGE =
  "Result accepted; its changes are being applied";
/** Another command owns the active document apply for this attempt. */
export const RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE =
  "Another Result application is in progress; wait for it to finish. Nothing was written.";
export const RESULT_DOCUMENT_APPLICATION_ALREADY_STARTED_MESSAGE =
  "Result document application already started. Nothing was written.";
/** A plain accept of a Result that owes a pull request waits for its validation. */
export const RESULT_ACCEPT_VALIDATION_RUNNING_MESSAGE =
  "Validation is running. Cancel validation or wait for it to finish, then accept. Nothing was written.";
/** A plain accept of a Result that owes a pull request waits for its publication. */
export const RESULT_ACCEPT_PUBLICATION_PENDING_MESSAGE =
  "This Result's pull request is not published yet. Accept becomes available once it is published. Nothing was written.";
/** The Result owes a pull request the current repository setup cannot publish. */
export const RESULT_ACCEPT_PUBLICATION_UNAVAILABLE_MESSAGE =
  "This Result's pull request can't be published from the current repository setup. Request changes so the coordinator resubmits. Nothing was written.";
/** A plain accept cannot apply a repository Result's documents before its merge. */
export const RESULT_DOCUMENTS_REQUIRE_REPOSITORY_MERGE_MESSAGE =
  "This Result's document proposals apply after its pull request merges. Merge the pull request, or use Accept and merge. Nothing was written.";

/**
 * A non-merge Result accept admitted as `accepted_pending`: the accept committed
 * and its documents are still being applied. A pending merge also reports
 * `accepted_pending` and is excluded.
 */
export function isResultDocumentApplicationPendingOutcome(
  row: Pick<CommandRow, "kind" | "payload">,
  outcome: Pick<CommandOutcome, "state">,
): boolean {
  return (
    row.kind === "reviewResult" &&
    outcome.state === "accepted_pending" &&
    row.payload.decision !== "accept_and_merge" &&
    row.payload.decision !== "accept_merge_and_publish"
  );
}

/** An Accept and close whose acceptance and task closure committed together. */
export const RESULT_ACCEPTED_AND_CLOSED_MESSAGE = "Result accepted and task closed";

/**
 * A committed Accept and close: the accept and the close landed in one
 * transaction. A deferred document application reports `accepted_pending`,
 * so its browser confirmation is the applying-changes toast; the task's
 * closure then arrives through the published task slices.
 */
export function isResultAcceptedAndClosedOutcome(
  row: Pick<CommandRow, "kind" | "payload">,
  outcome: Pick<CommandOutcome, "state">,
): boolean {
  return (
    row.kind === "reviewResult" && row.payload.closeTask === true && outcome.state === "accepted"
  );
}
