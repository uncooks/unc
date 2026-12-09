import type { TaskDeliveryCode, TaskKind, ValidationEffort } from "@/server/db/schema";

/** Number of completed validation passes each effort level permits per kind. */
export function validationEffortBudget(effort: ValidationEffort): number {
  switch (effort) {
    case "off":
      return 0;
    case "light":
      return 1;
    case "medium":
      return 2;
    case "full":
      return 4;
  }
}

/**
 * Attempt hint for validation buttons, tooltips and transcript rows: which
 * pass of a kind this is, against the effort budget.
 *
 * Reads "pass N of M" inside the budget and "pass N" past it (or under 'off',
 * where validation is manual-only and the budget is 0). It is deliberately
 * noun-led: this used to degrade to a bare English ordinal ("1st", "2nd"),
 * which said nothing about what was being counted — a `· 1st` on a transcript
 * row is only legible to someone who already knows the validation model.
 *
 * The boundary is `<=`, not `<`: the FINAL budgeted pass is still inside the
 * budget, and it is by far the most common hint on screen (effort 'light'
 * budgets a single pass, so every hint under it is the last one).
 */
export function validationAttemptHint(attempt: number, effort: ValidationEffort): string {
  const budget = validationEffortBudget(effort);
  return attempt <= budget
    ? `pass ${String(attempt)} of ${String(budget)}`
    : `pass ${String(attempt)}`;
}

/**
 * Whether a task can carry a validation effort and run Result/Plan passes.
 * Goal parents never do (per-child effort lives on the goal). Code tasks of
 * every other kind do. Non-code work does only for Other (`regular`) and Collab
 * (`collab`) tasks; non-code Manager tasks stay without validation.
 */
export function taskSupportsValidation(task: {
  kind: TaskKind;
  deliveryCode: TaskDeliveryCode;
}): boolean {
  if (task.kind === "goal") return false;
  if (task.deliveryCode === "required") return true;
  return task.kind === "regular" || task.kind === "collab";
}
