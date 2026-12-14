import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { plans, taskStates, tasks } from "@/server/db/schema";
import { ensureTaskPlanCycleClaimTx, nextTaskPlanRevisionTx } from "@/server/engine/plan-serial";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import type { Tx } from "@/server/task-state/tx";

export interface ExactCurrentPlanSnapshotInput {
  taskId: string;
  planId: string;
  content: string;
  approvalStatus?: "pending" | "approved";
  now?: Date;
}

/**
 * Atomically install an explicitly identified plan as a task's cycle-owned
 * current plan. This is deliberately a setup seam for dev/test/E2E fixtures;
 * live lifecycle writers must append typed facts through the projector. It never chooses a
 * plan by recency and refuses to overwrite an existing current owner.
 */
export async function installExactCurrentPlanSnapshot(
  db: AppDb,
  input: ExactCurrentPlanSnapshotInput,
): Promise<void> {
  await withNotificationPublicationTransaction(db, (tx) =>
    installExactCurrentPlanSnapshotTx(tx, input),
  );
}

export async function installExactCurrentPlanSnapshotTx(
  tx: Tx,
  input: ExactCurrentPlanSnapshotInput,
): Promise<void> {
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [state] = await tx
    .select({
      phase: taskStates.phase,
      cycle: taskStates.cycle,
      lastLifecycleEventId: taskStates.lastLifecycleEventId,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update")
    .limit(1);

  if (!task || !state) throw new Error("Exact current-plan snapshot owner is missing");
  if (state.phase !== "plan") {
    throw new Error("Exact current-plan snapshot requires plan authoring");
  }
  const [currentPlan] = await tx
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.taskId, input.taskId), eq(plans.isCurrent, true)))
    .limit(1);
  if (currentPlan !== undefined) {
    throw new Error("Exact current-plan snapshot already has a current plan");
  }

  const approvalStatus = input.approvalStatus ?? "pending";
  const now = input.now ?? new Date();
  await ensureTaskPlanCycleClaimTx(tx, input.taskId, state.cycle, now);
  const revision = await nextTaskPlanRevisionTx(tx, input.taskId, state.cycle);
  await tx.insert(plans).values({
    id: input.planId,
    taskId: input.taskId,
    content: input.content,
    approvalStatus,
    cycle: state.cycle,
    revision,
    isCurrent: true,
    createdAt: now,
    updatedAt: now,
  });

  const submitted = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    dedupeKey: `exact-current-plan:${input.planId}:submitted`,
    previousLifecycleEventId: state.lastLifecycleEventId,
    source: "system",
    payload: { type: "PlanSubmitted", cycle: state.cycle, planId: input.planId },
  });
  if (!submitted.applied) {
    throw new Error("Exact current-plan snapshot submission is obsolete");
  }
  if (approvalStatus === "approved") {
    const approved = await appendAndProjectTaskLifecycle(tx, {
      taskId: input.taskId,
      dedupeKey: `exact-current-plan:${input.planId}:approved`,
      previousLifecycleEventId: submitted.event.id,
      source: "system",
      payload: { type: "PlanApproved", cycle: state.cycle, planId: input.planId },
    });
    if (!approved.applied) {
      throw new Error("Exact current-plan snapshot approval is obsolete");
    }
    collectNotificationPublicationKeys(
      tx,
      await resolveNotificationSubjects(tx, [`plan:${input.planId}`]),
    );
  }
}
