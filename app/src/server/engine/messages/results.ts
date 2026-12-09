import type { ResultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import type { ResultPolicy } from "@/server/engine/results/types";

export const RESULT_ACCEPT_PENDING_MESSAGE =
  "Acceptance is not final. Documents or memories are being applied. Exactly one notice will report the outcome. Do not report the child as accepted until that notice confirms it.";

export function resultReviewAbandonmentRefusal(code: string | null): string {
  switch (code) {
    case "converted_to_changes_requested":
      return "Acceptance returned for changes; see the Result timeline.";
    case "result_cancelled":
      return "Acceptance ended: the attempt was cancelled.";
    case "result_invalidated":
      return "Acceptance ended: the attempt was invalidated; review the child's current Result.";
    case "parent_deleted":
      return "Acceptance ended: the parent was deleted.";
    default:
      return "Document application did not start. Retry acceptance with a new command.";
  }
}

export const GOAL_DOCUMENT_STAGING_CLOSED_MESSAGE =
  "The owning goal is closed or archived. Document changes cannot be staged until the goal is open.";

export function renderResultContract(policy: ResultPolicy): string {
  if (policy.memoryRepairOnly) {
    return "Memory repair only: resolve the prepared memory conflicts with the mem tools. Do not call submit_result or create another merge. The control plane republishes clean memory changes and finishes the repair cycle automatically.";
  }
  const codePrimary = policy.primaryKind === "repository" || policy.primaryKind === "goal_child";
  const stagesMemory = policy.stagesMemory ?? policy.requirement === "required";
  const lines = [
    `Result submission: ${policy.requirement}.`,
    codePrimary
      ? "Primary item: the control plane freezes the coordinator branch and exact head automatically."
      : policy.conversation
        ? "Primary item: attach the document or Slack observation that carries the output; a Result without one is refused."
        : "Primary item: none required; a document or Slack observation you attach becomes the primary item.",
    `Automatically attached to the Result: directly created tasks, accepted direct child Results, artifacts${stagesMemory ? ", memory changes" : ""}.`,
    "You need to attach explicitly: task-related document proposals by the exact ref the document tool returns (`unc://<project>/document/<n>-<revision>/proposal/<m>`), current document revisions `unc://<project>/document/<n>-<revision>`, or Slack observation `unc://<project>/slack/<n>`.",
    "A resubmission carries the previous attempt's documents forward; `exclude` drops one.",
    policy.validationRequired
      ? `Validation: required and bound to this exact attempt${codePrimary ? " and frozen head" : ""}.`
      : "Validation: not required by task policy.",
  ];
  if (policy.goalParent) {
    lines.push(
      "Goal parent: submit after progress reaches 100% and the task enters assessment. Setting progress below 100 during assessment returns it to execution and invalidates a submitted Result; it is refused while a merge or document application settles that Result.",
    );
  }
  if (policy.conversation) {
    lines.push(
      "Call `submit_result` only with primary task output that needs the user's acceptance. Follow the task channels section for conversation replies.",
    );
  }
  return lines.join("\n");
}

export function resultAssessmentSafetyMessage(blocker: ResultAssessmentSafetyBlocker): string {
  switch (blocker) {
    case "result_snapshot_stale":
      return "task work appeared after the Result snapshot; submit a new Result attempt";
    case "worker_work_unintegrated":
      return "worker commits are newer than the coordinator commit; check their worktrees and integrate that work before Result acceptance";
    case "worker_dream_pending":
      return "worker memory review is still running; Result acceptance must wait";
    case "worker_not_stopped":
      return "workers must be stopped before Result acceptance so their memory review can run";
    case "coordinator_dream_pending":
      return "coordinator memory review must finish before Result acceptance";
  }
}

export type ResultIncludeErrorCode =
  | "invalid_ref"
  | "document_not_found"
  | "stale_document_revision"
  | "document_content_missing"
  | "document_unrelated"
  | "unknown_ref_type"
  | "observation_not_found"
  | "observation_content_missing"
  | "stale_observation"
  | "observation_unrelated"
  | "observation_revision_unauthorized";

export function formatResultIncludeError(code: ResultIncludeErrorCode, ref: string): string {
  const prefix = {
    invalid_ref: "invalid Result include ref",
    document_not_found: "Result document not found",
    stale_document_revision: "stale Result document revision",
    document_content_missing: "Result document revision has no inspectable content",
    document_unrelated: "document is unrelated to this task",
    unknown_ref_type: "unknown Result include ref type",
    observation_not_found: "provider observation not found",
    observation_content_missing: "provider observation has no inspectable content",
    stale_observation: "stale provider observation",
    observation_unrelated: "provider observation is unrelated to this task",
    observation_revision_unauthorized:
      "provider observation revision is not authorized by this task attachment",
  } satisfies Record<ResultIncludeErrorCode, string>;
  return `${prefix[code]}: ${ref}`;
}

/**
 * Refusal for an include of an attached document's current revision that the
 * task has not read: its attachment last consumed `readRef`. A Slack edit merged
 * into the task's own Canvas write leaves it there.
 */
export function formatResultIncludeUnreadRevisionError(ref: string, readRef: string): string {
  return `document revision ${ref} is newer than your last read (${readRef}); read the document again, then submit the revision you read`;
}

export function formatWorkerIntegrationGapMessage(input: {
  count: number;
  oldestSha: string;
}): string {
  const oldest = input.oldestSha ? `, starting at ${input.oldestSha}` : "";
  return `${String(input.count)} worker commit${input.count === 1 ? " is" : "s are"} newer than the coordinator commit${oldest}; check their worktrees and integrate worker work before submitting the Result`;
}

/** Once-per-task `submit_result` refusal over unc entity refs the task diff adds. */
export function formatDiffEntityRefRefusal(
  hits: readonly { path: string; line: number; ref: string }[],
  remaining: number,
): string {
  const lines = hits.map((hit) => `- ${hit.path}:${String(hit.line)} ${hit.ref}`);
  if (remaining > 0) lines.push(`- ${String(remaining)} more not listed`);
  return [
    "The task diff (committed and uncommitted work) adds unc entity refs:",
    ...lines,
    "Code and commit messages are read outside unc: state the fact instead of citing a unc entity. Remove the refs, commit and resubmit.",
    "The check runs once per task: if a ref belongs in the code (a test fixture, a ref parser), resubmit as is.",
  ].join("\n");
}

export type ResultExcludeErrorCode = "first_attempt" | "nothing_to_exclude" | "also_included";

/** Refusal for an `exclude` ref of `submit_result`. */
export function formatResultExcludeError(code: ResultExcludeErrorCode, ref: string): string {
  switch (code) {
    case "first_attempt":
      return `exclude applies to a resubmission; this is the first attempt of the Result: ${ref}`;
    case "nothing_to_exclude":
      return `nothing to exclude: the previous Result attempt has no document named by ${ref}`;
    case "also_included":
      return `the document of ${ref} is both included and excluded; keep it in one list`;
  }
}

const CARRIED_DOCUMENT_WAYS_OUT =
  "Include a current ref for that document (a fresh proposal from `doc update`, or its current revision), or list the document in `exclude` to leave it out.";

/**
 * Refusal for a document of the previous attempt that cannot carry into the
 * resubmission because its proposal is no longer pending.
 */
export function formatResultCarriedDocumentBlocked(input: {
  documentRef: string;
  sourceRef: string;
  proposalState: string;
  attemptNumber: number;
}): string {
  return `Attempt ${String(input.attemptNumber)} included ${input.documentRef} through ${input.sourceRef}, which is ${input.proposalState} and cannot carry into this attempt. ${CARRIED_DOCUMENT_WAYS_OUT}`;
}

/** Refusal for a ref carried from the previous attempt that no longer resolves. */
export function formatResultCarriedItemRefused(input: {
  ref: string;
  attemptNumber: number;
  reason: string;
}): string {
  return `${input.ref} was carried from attempt ${String(input.attemptNumber)} and is refused: ${input.reason}. ${CARRIED_DOCUMENT_WAYS_OUT}`;
}

/**
 * Refusal for accepting, or accepting and merging, a goal that still has
 * completion blockers. `taskNumbers` arrive in ascending order from
 * `loadGoalCompletionBlockers`.
 */
export function formatGoalMemberCompletionBlocked(taskNumbers: readonly number[]): string {
  const refs = taskNumbers.map((n) => `#${String(n)}`).join(", ");
  return `Cannot accept this goal while active child tasks or untriaged backlog tasks remain. Tasks: ${refs}.`;
}
