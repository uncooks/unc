import type { AppDb } from "@/server/db/client";
import { formatValidationBudgetFailureReason } from "@/server/engine/messages";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";

/**
 * `full` promised four passes and a verdict. This is the verdict: the budget is
 * spent and the task still owes severe repair work, so the task fails.
 *
 * Failing is not the end of the road. A failed task is revivable, and the
 * findings that caused it are still on it, named in the failure reason.
 */
export async function handleValidationBudgetFailure(effect: TaskEffectRow, context: { db: AppDb }) {
  const parsed = EFFECT_INTENT_SPECS.validation_budget_failure.payloadSchema.safeParse(
    effect.payload,
  );
  if (!parsed.success || effect.leaseToken === null) {
    return { outcome: "compensated" as const, error: "invalid_payload" };
  }
  const payload = parsed.data;
  // The ids were frozen at settlement. Resolving them now can come back short
  // if one was superseded since, and the reason says what it can say.
  const refs = await formatValidationFindingIds(context.db, payload.findingIds);
  await claimTaskCloseTransition(context.db, effect.taskId, {
    status: "failed",
    cause: payload.kind === "plan" ? "plan_validation" : "code_validation",
    commandId: `validation-budget-failure:${effect.id}`,
    ingress: "effect_callback",
    actionOwner: { ownerKind: "task", ownerId: null },
    terminalEvidence: {
      kind: "effect_callback",
      effectId: effect.id,
      leaseToken: effect.leaseToken,
    },
    failureReason: formatValidationBudgetFailureReason(
      payload.kind,
      payload.findingIds.map((id) => refs.get(id) ?? id),
    ),
  });
  // `succeeded`, not `settled`: the terminal transaction closes the task but
  // writes nothing to `task_effects`, so the dispatcher still owes this row its
  // `completeEffect`. Claiming settlement leaves it leased until lease recovery
  // re-arms it and the whole close repeats.
  return { outcome: "succeeded" as const };
}
