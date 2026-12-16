import { and, eq } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { resultAttempts, validationRounds } from "@/server/db/schema";
import {
  RESULT_ACCEPT_PUBLICATION_PENDING_MESSAGE,
  RESULT_ACCEPT_PUBLICATION_UNAVAILABLE_MESSAGE,
  RESULT_ACCEPT_VALIDATION_RUNNING_MESSAGE,
} from "@/lib/result-command-attempt";
import type { ResultAcceptanceClass } from "./member-completion-scope";
import { exactDesignationCurrent, loadResultPublicationViews } from "./publication";
import type { ResultPublicationView } from "./types";
import { loadResultPublishIntent } from "./publication-intent";

/** Why a plain member Accept is unavailable for a Result that owes a pull request. */
export type ResultAcceptBlock =
  | "validation_running"
  | "publication_pending"
  | "publication_failed"
  | "publication_unavailable";

export const RESULT_ACCEPT_BLOCK_MESSAGES: Record<ResultAcceptBlock, string> = {
  validation_running: RESULT_ACCEPT_VALIDATION_RUNNING_MESSAGE,
  publication_pending: RESULT_ACCEPT_PUBLICATION_PENDING_MESSAGE,
  publication_failed: RESULT_ACCEPT_PUBLICATION_PENDING_MESSAGE,
  publication_unavailable: RESULT_ACCEPT_PUBLICATION_UNAVAILABLE_MESSAGE,
};

/**
 * Whether the frozen deliverable owes a pull request before a plain Accept: a
 * repository merge Result (non-goal, non-empty snapshot, not a post-merge
 * repair) of a task that requires delivered code. Current provider, branch and
 * commit prerequisites do not change it; they decide whether publication can run.
 */
export function resultRequiresPublication(
  task: { deliveryCode: "required" | "not_required" | null },
  acceptanceClass: ResultAcceptanceClass,
): boolean {
  return acceptanceClass === "repository_merge" && task.deliveryCode === "required";
}

/**
 * For a Result that requires publication: what keeps a plain Accept
 * unavailable, or null once its pull request is designated and no validation
 * runs. A manual round started after designation blocks again.
 */
export async function resultAcceptBlock(
  db: AppDbOrTx,
  input: { taskId: string; attemptId: string },
  /** The attempt's publication view when the caller already loaded it. */
  loaded?: { publication: ResultPublicationView | undefined },
): Promise<ResultAcceptBlock | null> {
  const [round] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, input.taskId),
        eq(validationRounds.attemptId, input.attemptId),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1);
  if (round) return "validation_running";
  const view = loaded
    ? loaded.publication
    : (
        await loadResultPublicationViews(db, [{ taskId: input.taskId, attemptId: input.attemptId }])
      ).get(`${input.taskId}:${input.attemptId}`);
  switch (view?.state) {
    case "designated":
      return (await exactDesignationCurrent(db, input)) ? null : "publication_unavailable";
    case "failed":
      return "publication_failed";
    case "pending":
      return "publication_pending";
    default: {
      const [attempt] = await db
        .select({ resultId: resultAttempts.resultId })
        .from(resultAttempts)
        .where(and(eq(resultAttempts.taskId, input.taskId), eq(resultAttempts.id, input.attemptId)))
        .limit(1);
      return attempt === undefined ||
        (await loadResultPublishIntent(db, { ...input, resultId: attempt.resultId })) === null
        ? "publication_unavailable"
        : "publication_pending";
    }
  }
}
