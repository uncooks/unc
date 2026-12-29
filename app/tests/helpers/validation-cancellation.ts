import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  discoverPlanDecisionValidationCancellation,
  discoverStandaloneValidationCancellation,
  type ValidationCancellationRequest,
} from "@/server/engine/validation-rounds";
import { dispatchValidationCancellationNotices } from "@/server/engine/validation-cancellation-notice";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";

export async function applyValidationCancellation(tx: Tx, request: ValidationCancellationRequest) {
  const { policy, replay, ...target } = request;
  const locked =
    policy === "standalone_exact_round" && replay
      ? await discoverStandaloneValidationCancellation(tx, { ...target, replay })
      : policy === "plan_decision_exact_round"
        ? await discoverPlanDecisionValidationCancellation(tx, target)
        : await discoverAndLockValidationCancellation(tx, request);
  return applyLockedValidationCancellation(tx, locked);
}

export async function runValidationCancellation(db: AppDb, request: ValidationCancellationRequest) {
  const result = await withNotificationPublicationTransaction(db, (tx) =>
    applyValidationCancellation(tx, request),
  );
  await dispatchValidationCancellationNotices(db, request.target.taskId);
  return result;
}
