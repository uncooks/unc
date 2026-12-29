import type { AppDb } from "@/server/db/client";
import { planPassesForTarget } from "@/server/engine/validation";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import {
  openRound,
  type OpenValidationRoundResult,
  type ValidationRoundTarget,
} from "@/server/engine/validation-rounds";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";

/** Atomically materialize the resubmission's re-verification and fresh pass list. */
export async function openPlannedReverification(
  db: AppDb,
  input: { target: ValidationRoundTarget; commandId: string },
): Promise<OpenValidationRoundResult | null> {
  const publication = captureValidationEntityPublication(db);
  const result = await withNotificationPublicationTransaction(db, async (tx) => {
    const passes = await planPassesForTarget(tx, input.target);
    if (passes.length === 0) return null;
    return openRound(
      tx,
      {
        target: input.target,
        requester: { kind: "system", validatorOwnerTaskId: input.target.taskId },
        passes,
        commandId: input.commandId,
      },
      publication,
    );
  });
  await publication.publish();
  return result;
}
