import type { events } from "@/server/db/schema";
import { insertTaskEventRows } from "@/server/engine/events";
import type { LockedValidationCancellation } from "@/server/engine/validation-rounds";
import type { Tx } from "@/server/task-state/tx";

export const RESULT_ACCEPTED_VALIDATION_CANCEL_REASON =
  "Validation cancelled because the Result was accepted.";
export const RESULT_CHANGES_VALIDATION_CANCEL_REASON =
  "Validation cancelled because changes were requested.";

/**
 * Write one `ValidationCancelled` transcript event per live pass a locked
 * cancellation stops, all in one statement, carrying the cancellation reason.
 * The caller publishes the returned rows after its transaction commits.
 */
export async function insertValidationCancelledEvents(
  tx: Tx,
  locked: Pick<LockedValidationCancellation, "livePasses" | "request">,
): Promise<(typeof events.$inferSelect)[]> {
  return insertTaskEventRows(
    tx,
    locked.livePasses.map((pass) => ({
      taskId: pass.taskId,
      agentId: pass.validatorAgentId,
      eventType: "ValidationCancelled",
      source: "system" as const,
      payload: {
        type: "ValidationCancelled",
        validationId: pass.id,
        kind: pass.kind,
        attempt: pass.attempt,
        reason: locked.request.reason,
      },
    })),
  );
}
