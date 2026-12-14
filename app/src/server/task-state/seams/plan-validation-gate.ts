import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { tasks } from "@/server/db/schema";
import { validatorTopologyFor } from "@/server/engine/validator-selection";
import { dispatchableValidatorInstance } from "@/server/engine/goal-validator-instances";
import { validationBudgetState } from "@/server/engine/validation-budget";

type TaskRow = typeof tasks.$inferSelect;

/** Whether this workflow has a dispatchable sole or default validator. */
export async function hasSingleValidator(db: AppDb | Tx, task: TaskRow): Promise<boolean> {
  if (task.kind === "goal" || !task.workflowId) return false;
  const topology = await validatorTopologyFor(db, task.id);
  if (
    topology.eligibleRoles.length === 0 ||
    (topology.eligibleRoles.length > 1 && topology.defaultRole === null)
  ) {
    return false;
  }
  return (
    (await dispatchableValidatorInstance(db, { targetTaskId: task.id, ownerTaskId: task.id })) !==
    null
  );
}

export interface PlanGateDecision {
  hold: boolean;
  hasValidator: boolean;
  budgetExhausted: boolean;
}

/** Typed decision boundary for a freshly submitted plan's validation gate. */
export async function planGateDecision(db: AppDb | Tx, task: TaskRow): Promise<PlanGateDecision> {
  // Never gate a goal parent (no control-plane validation path) even if an
  // effort somehow got set — defense-in-depth over the UI hiding the control.
  if (task.validationEffort === "off" || task.kind === "goal") {
    return { hold: false, hasValidator: false, budgetExhausted: false };
  }
  const hasValidator = await hasSingleValidator(db, task);
  // Never hold for a validation nothing can run. The hold arms an
  // `automatic_validation_kick` whose `requestValidation` would find no
  // validator and record the `ValidationUnavailable` that releases the gate to
  // the user — a release a `requirePlanApproval=false` task has nobody to act
  // on, leaving the Plan pending forever. Release here instead: the plan takes
  // the normal require-approval rule in `mcpSubmitPlan`.
  if (!hasValidator) return { hold: false, hasValidator: false, budgetExhausted: false };
  // Release happens off ValidationCompleted rather than via resubmit, so a
  // fresh submission is held for validation — but only up to the effort's
  // budget of completed passes. Past it the gate releases and the plan takes
  // the normal require-approval rule in `mcpSubmitPlan`.
  const budget = await validationBudgetState(db, {
    taskId: task.id,
    kind: "plan",
    effort: task.validationEffort,
    offset: task.planValidationPassOffset,
  });
  if (budget.exhausted) {
    return { hold: false, hasValidator, budgetExhausted: true };
  }
  return { hold: true, hasValidator, budgetExhausted: false };
}
