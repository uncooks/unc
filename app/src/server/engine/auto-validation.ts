import type { AppDb } from "@/server/db/client";
import type { tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { planGateDecision as decidePlanGate } from "@/server/task-state/seams/plan-validation-gate";

type TaskRow = typeof tasks.$inferSelect;

/**
 * Plan-gate decision for a freshly-submitted plan: whether the submission must
 * be HELD for validation (never auto-approved this call), and whether the
 * workflow has a validator available. `hold` requires an effort other than
 * `off`, a non-goal task, an available validator, and fewer completed plan
 * passes than the effort's budget — past the budget the gate releases and the
 * plan takes the normal require-approval rule in `mcpSubmitPlan`.
 */
export async function planGateDecision(
  db: AppDb | Tx,
  task: TaskRow,
): Promise<{ hold: boolean; hasValidator: boolean; budgetExhausted: boolean }> {
  return decidePlanGate(db, task);
}
