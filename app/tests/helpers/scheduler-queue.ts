import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, plans, taskStates, tasks } from "@/server/db/schema";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { scaffoldTask, type ScaffoldResult } from "./fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "./task-state-preset";
import { seedAgentLifecycleProjection } from "./lifecycle";
import { NOW } from "./scheduler-foundation";

export async function seedQueuedApprovedPlan(
  db: AppDb,
  options: {
    sourceRuntimeId: string;
    targetRuntimeId: string;
    accountId?: string;
    userId?: string;
    project?: ScaffoldResult;
    /** Unique task number when adding another task in the supplied project. */
    taskNumber?: number;
  },
) {
  let fixture: ScaffoldResult;
  if (options.project) {
    const project = options.project;
    const taskId = ulid();
    const taskNumber = options.taskNumber ?? 2;
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: project.projectId,
        workflowId: project.workflowId,
        number: taskNumber,
        slug:
          options.taskNumber === undefined ? "second-task" : `queued-task-${String(taskNumber)}`,
        title: "Second queued Plan",
        content: "Work",
        createdBy: project.userId,
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: false,
      }),
      commandId: `scheduler-queue:${taskId}`,
      ingress: "scheduler",
      receipt: { scope: "project", scopeId: project.projectId },
    });
    await installLegacyTaskStatusPreset(db, taskId, "planning");
    const [agent] = await db
      .insert(agents)
      .values({
        taskId,
        runtimeId: options.targetRuntimeId,
        roleId: project.coordinatorRoleId,
        state: "unknown",
        wireName: "coordinator",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: "/worktree",
        branchName: "branch",
      })
      .returning();
    if (!agent) throw new Error("missing second coordinator");
    await seedAgentLifecycleProjection(db, agent.id);
    fixture = {
      ...project,
      taskId,
      taskNumber,
      coordinator: { id: agent.id, wireName: agent.wireName },
    };
  } else {
    fixture = await scaffoldTask(db, {
      accountId: options.accountId,
      userId: options.userId,
      taskStatus: "planning",
      withWorker: false,
      coordinatorState: "unknown",
      withRuntime: { coordinatorRuntimeId: options.targetRuntimeId },
    });
  }
  await db.update(agents).set({ createdAt: NOW }).where(eq(agents.id, fixture.coordinator.id));

  await db
    .update(tasks)
    .set({ runtimeId: options.targetRuntimeId })
    .where(eq(tasks.id, fixture.taskId));
  await seedApprovedPlan(db, fixture);
  return { ...fixture };
}

export async function seedApprovedPlan(db: AppDb, fixture: ScaffoldResult) {
  const planId = ulid();
  await ensureTaskPlanCycleClaimTx(db, fixture.taskId, 1);
  await db.insert(plans).values({
    id: planId,
    taskId: fixture.taskId,
    cycle: 1,
    revision: 1,
    content: "plan",
    approvalStatus: "approved",
    isCurrent: true,
    createdAt: NOW,
    updatedAt: NOW,
  });
  for (const payload of [
    { type: "PlanSubmitted" as const, cycle: 1, planId },
    { type: "PlanApproved" as const, cycle: 1, planId },
  ]) {
    await db.transaction(async (tx) => {
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, fixture.taskId));
      if (!state) throw new Error("missing task state");
      const result = await appendAndProjectTaskLifecycle(tx, {
        taskId: fixture.taskId,
        previousLifecycleEventId: state.lastLifecycleEventId,
        dedupeKey: `scheduler-fixture:${payload.type}:${planId}`,
        source: "system",
        payload,
      });
      if (!result.applied) throw new Error("obsolete plan fixture");
    });
  }
  return planId;
}

/** A terminal-reportable automatic Plan round with a parked coordinator. */
export async function seedAutomaticPlanRound(db: AppDb, fixture: ScaffoldResult) {
  const { validationRounds, validations } = await import("@/server/db/schema");
  const [plan] = await db.select().from(plans).where(eq(plans.taskId, fixture.taskId));
  if (!plan) throw new Error("missing current Plan");
  await db.update(plans).set({ approvalStatus: "pending" }).where(eq(plans.id, plan.id));
  const roundId = ulid(),
    validationId = ulid();
  await db.insert(validationRounds).values({
    id: roundId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    targetKind: "plan",
    planId: plan.id,
  });
  await db.insert(validations).values({
    id: validationId,
    projectId: fixture.projectId,
    number: fixture.taskNumber,
    taskId: fixture.taskId,
    kind: "plan",
    planId: plan.id,
    roundId,
    status: "running",
    automatic: true,
    requesterKind: "system",
    requestedRoleId: fixture.workerRoleId,
    requestedRoleSlug: "reviewer",
  });
  await db.transaction(async (tx) => {
    const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, fixture.taskId));
    if (!state) throw new Error("missing Plan state");
    const result = await appendAndProjectTaskLifecycle(tx, {
      taskId: fixture.taskId,
      previousLifecycleEventId: state.lastLifecycleEventId,
      dedupeKey: `scheduler-fixture:PlanValidationStarted:${roundId}`,
      source: "system",
      payload: { type: "PlanValidationStarted", cycle: 1, planId: plan.id, roundId },
    });
    if (!result.applied) throw new Error("obsolete round fixture");
  });
  return { planId: plan.id, roundId, validationId };
}
