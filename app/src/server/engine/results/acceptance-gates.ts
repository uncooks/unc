import type { resultAttempts, resultItems } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  ResultAcceptanceRefusedError,
  resultAcceptanceSafetyRefusal,
} from "./acceptance-refusal-error";
import { ResultReviewPreparationStaleError } from "../validation-cancellation-errors";
import { resultAssessmentSafetyBlocker } from "./assessment-safety";
import * as resultInvalidation from "./invalidation";
import type { FrozenInputChangeExclusions } from "./invalidation";

export const RESULT_INPUTS_CHANGED_MESSAGE_PREFIX = "Result inputs changed since submission";

const UNAVAILABLE_DOCUMENT_SOURCE_MESSAGE =
  "Result contains a required document source that is unavailable";

/** A primary document input whose source row is gone refuses acceptance. */
export function assertDocumentSourcesAvailable(
  primaryItems: readonly Pick<typeof resultItems.$inferSelect, "registeredType" | "documentId">[],
  owner: { taskId: string; attemptId: string },
): void {
  const unavailable = primaryItems.some(
    (item) =>
      (item.registeredType === "document_revision" ||
        item.registeredType === "document_proposal" ||
        item.registeredType === "provider_observation") &&
      item.documentId === null,
  );
  if (unavailable) {
    throw new ResultAcceptanceRefusedError(UNAVAILABLE_DOCUMENT_SOURCE_MESSAGE, {
      cause: "inputs_changed",
      ...owner,
    });
  }
}

/**
 * Hold every frozen input the gate reads, then refuse when one changed since
 * submission. Writers arm durable intents instead of locking the task, so a
 * writer either committed before this check or waits for the caller to commit.
 */
export async function assertFrozenInputsUnchanged(
  tx: Tx,
  attempt: typeof resultAttempts.$inferSelect,
  frozenItems: readonly (typeof resultItems.$inferSelect)[],
  exclusions?: FrozenInputChangeExclusions,
  assertDiscoveredBindings?: (ids: ReadonlySet<string>) => void,
): Promise<void> {
  await resultInvalidation.lockFrozenResultInputCursors(tx, attempt.id, {
    items: frozenItems,
    attempt,
    assertDiscoveredBindings,
  });
  const change = await resultInvalidation.findFrozenInputChange(
    tx,
    attempt,
    exclusions,
    frozenItems,
  );
  if (change) {
    throw new ResultAcceptanceRefusedError(
      `${RESULT_INPUTS_CHANGED_MESSAGE_PREFIX} (${change.reason}); it will be invalidated. Resubmit.`,
      { cause: "inputs_changed", taskId: attempt.taskId, attemptId: attempt.id },
    );
  }
}

/**
 * Accept-and-merge admission refuses what member acceptance would refuse once
 * the merge lands, under a task row taken after the provider authorities of
 * `prelocked.bindingIds`: changed frozen inputs and every Result safety blocker
 * except the coordinator's own review dream, which a member decision outlives.
 * `prelocked.frozenItems` are the attempt's items read in this transaction
 * before those locks, as {@link resultInvalidation.findFrozenInputChange} takes.
 */
export async function assertMemberMergeAcceptanceGates(
  tx: Tx,
  attempt: typeof resultAttempts.$inferSelect,
  prelocked: {
    frozenItems: readonly (typeof resultItems.$inferSelect)[];
    bindingIds: ReadonlySet<string>;
  },
): Promise<void> {
  const owner = { taskId: attempt.taskId, attemptId: attempt.id };
  const { frozenItems } = prelocked;
  await assertFrozenInputsUnchanged(tx, attempt, frozenItems, undefined, (bindingIds) => {
    // Check exactly the discovered set the gate will lock. A new binding's
    // provider authority must be acquired by a fresh attempt, before the task.
    for (const id of bindingIds) {
      if (!prelocked.bindingIds.has(id)) {
        throw new ResultReviewPreparationStaleError(
          `Result attempt ${attempt.id} gained an input binding while its merge was being locked; retry`,
        );
      }
    }
    assertDocumentSourcesAvailable(
      frozenItems.filter((item) => item.role === "primary"),
      owner,
    );
  });
  if (attempt.coordinatorAgentId === null) return;
  const blocker = await resultAssessmentSafetyBlocker(tx, {
    taskId: attempt.taskId,
    coordinatorAgentId: attempt.coordinatorAgentId,
    attemptId: attempt.id,
  });
  if (blocker !== null && blocker !== "coordinator_dream_pending") {
    throw resultAcceptanceSafetyRefusal(blocker, owner);
  }
}
