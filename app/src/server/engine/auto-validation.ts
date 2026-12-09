import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
/**
 * Validation effort gates (`tasks.validationEffort`) — force plan + result
 * validation through the workflow's validator agent.
 *
 * Plan validation is admitted with the submitted revision. Result validation
 * follows the same rule in Result submission.
 *
 *  - **Plan gate** — a task never leaves `planning` until its plan has been
 *    validated. `mcpSubmitPlan` stores a held plan `pending` and atomically
 * The effort budget counts completed, non-reverification system and coordinator
 * passes after subtracting the task's kind-specific offset.
 */
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { plans, tasks } from "@/server/db/schema";
import {
  collectNotificationPublicationKeys,
  raiseNotification,
  withNotificationPublicationTransaction,
  publishNotificationSnapshots,
  notificationPublicationKeys,
} from "@/server/notifications/notifications";
import { buildTaskPath } from "@/server/routing/task-url";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { planGateDecision as decidePlanGate } from "@/server/task-state/seams/plan-validation-gate";

type TaskRow = typeof tasks.$inferSelect;

/* ————————————————————————————————————————————————————————————————————————— */
/*  Predicates                                                                 */
/* ————————————————————————————————————————————————————————————————————————— */

/**
 * The DB-backed gate seam resolves a sole or configured default validator.
 */
/* ————————————————————————————————————————————————————————————————————————— */
/*  Plan gate                                                                  */
/* ————————————————————————————————————————————————————————————————————————— */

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

/**
 * Recovery when a validator agent dies with an in-flight plan pass on an
 * effort-gated task. Without this the task could hang in `planning` awaiting a
 * completion that will never arrive. Called from `failRunningValidationsForAgent`.
 *
 * Leaves the exact Plan pending and tells its named user to approve or reject
 * manually. Validator loss never spends validation effort and never grants an
 * autonomous approval. No-op unless the task is an effort-gated task in
 * `planning` with a pending Plan.
 * (The code-gate death case is not handled here — the result gate simply
 * treats an errored validator as absent and stops holding.)
 */
export async function recoverPlanGateAfterValidatorLoss(
  db: AppDb,
  taskId: string,
  authority?: SessionAuthority,
): Promise<void> {
  const rows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = rows[0];

  const state = await readTaskLifecycleState(db, taskId);
  if (!task || task.validationEffort === "off" || state?.phase !== "plan") return;
  const pendingRows = await db
    .select()
    .from(plans)
    .where(
      and(eq(plans.taskId, taskId), eq(plans.isCurrent, true), eq(plans.approvalStatus, "pending")),
    )
    .limit(1);
  const pending = pendingRows[0];
  if (!pending) return;

  try {
    const payload = {
      title: "Plan needs a decision",
      body: `${task.title}: validator unavailable; approve or reject the Plan manually`,
      url: (await buildTaskPath(db, taskId)) ?? "/",
    };
    const raise = async (tx: Tx) => {
      const [locked] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const currentState = await readTaskLifecycleState(tx, taskId);
      const [currentPlan] = await tx
        .select()
        .from(plans)
        .where(
          and(
            eq(plans.id, pending.id),
            eq(plans.isCurrent, true),
            eq(plans.approvalStatus, "pending"),
            eq(plans.cycle, currentState?.cycle ?? -1),
          ),
        )
        .limit(1);
      if (
        !locked ||
        locked.validationEffort === "off" ||
        currentState?.phase !== "plan" ||
        !currentPlan
      )
        return;
      collectNotificationPublicationKeys(
        tx,
        await raiseNotification(tx, {
          userId: locked.createdBy,
          taskId,
          category: "planApproval",
          subjectRef: `plan:${currentPlan.id}`,
          ...payload,
        }),
      );
    };
    if (authority) {
      let keys: ReturnType<typeof notificationPublicationKeys> = [];
      await authority.runFenced(db, async (tx) => {
        if ("$client" in tx) throw new Error("fenced notification requires a transaction");
        await raise(tx);
        keys = notificationPublicationKeys(tx);
      });
      await publishNotificationSnapshots(db, keys);
    } else {
      await withNotificationPublicationTransaction(db, raise);
    }
  } catch (err) {
    console.warn(`[auto-validation] Plan decision notice after validator loss for ${taskId}:`, err);
  }
}
