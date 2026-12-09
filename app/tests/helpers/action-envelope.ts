import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { TaskActionKind } from "@/lib/task-state/dto";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import {
  validationRequestFromSnapshot,
  type ValidationTarget,
} from "@/lib/task-state/validation-request";
import type { AppDb } from "@/server/db/client";
import { agents, plans, projects, roles, workflows, tasks } from "@/server/db/schema";
import { taskRouter } from "@/server/trpc/routers/task";

export function taskActionsContext(db: AppDb, userId: string, accountId: string) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: ulid(),
        userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test-action-envelope",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "test",
        email: `${userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

export async function actionCredentials(
  db: AppDb,
  taskId: string,
  kind: TaskActionKind,
  commandId = ulid(),
): Promise<{ action: TaskAvailableAction; commandId: string }> {
  const [task] = await db
    .select({
      projectId: tasks.projectId,
      createdBy: tasks.createdBy,
      viewVersion: tasks.cardChangeSeq,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (task === undefined) throw new Error("task is missing");
  if (task.viewVersion === null) throw new Error("task view version is missing");
  const envelope = await taskRouter
    .createCaller(taskActionsContext(db, task.createdBy, task.accountId))
    .actions({
      projectId: task.projectId,
      taskId,
    });
  if (envelope === null) throw new Error("task actions are missing");
  const action = envelope.availableActions.find((candidate) => candidate.kind === kind);
  if (!action) throw new Error(`rendered task action ${kind} is not available`);
  return { action, commandId };
}

export async function abandonActionCredentials(
  db: AppDb,
  taskId: string,
  commandId = ulid(),
): Promise<{
  action: { kind: "abandon"; ownerKind: "task"; ownerId: null };
  commandId: string;
}> {
  const { action } = await actionCredentials(db, taskId, "abandon", commandId);
  if (action.ownerKind !== "task" || action.ownerId !== null) {
    throw new Error("rendered abandon action has an invalid owner");
  }
  return {
    action: { kind: "abandon", ownerKind: "task", ownerId: null },
    commandId,
  };
}

/** `roles` spans the project because validation ownership is project-scoped. */
export async function validationCredentials(
  db: AppDb,
  taskId: string,
  target?: ValidationTarget,
  selection?: Readonly<{ roleId?: string; agentId?: number }>,
) {
  const [task] = await db
    .select({ workflowId: tasks.workflowId, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task?.workflowId) throw new Error("task workflow is missing");
  const [workflow] = await db
    .select({
      coordinatorRoleId: workflows.coordinatorRoleId,
      defaultValidatorRoleId: workflows.defaultValidatorRoleId,
    })
    .from(workflows)
    .where(eq(workflows.id, task.workflowId))
    .limit(1);
  if (!workflow) throw new Error("workflow is missing");
  let roleRows = await db
    .select({ id: roles.id, isValidator: roles.isValidator })
    .from(roles)
    .where(eq(roles.projectId, task.projectId));
  let agentRows = await db
    .select({
      id: agents.id,
      roleId: agents.roleId,
      wireName: agents.wireName,
      executionGeneration: agents.executionGeneration,
    })
    .from(agents)
    .where(eq(agents.taskId, taskId));
  const effectiveSelection =
    selection ??
    (workflow.defaultValidatorRoleId ? { roleId: workflow.defaultValidatorRoleId } : undefined);
  if (effectiveSelection) {
    if (effectiveSelection.roleId === undefined && effectiveSelection.agentId === undefined) {
      throw new Error("validation credential selection is empty");
    }
    const selectedAgent =
      effectiveSelection.agentId === undefined
        ? undefined
        : agentRows.find((candidate) => candidate.id === effectiveSelection.agentId);
    if (effectiveSelection.agentId !== undefined && !selectedAgent) {
      throw new Error("selected validation agent is missing from the task");
    }
    const selectedRoleId = effectiveSelection.roleId ?? selectedAgent?.roleId;
    if (
      selectedAgent &&
      effectiveSelection.roleId &&
      selectedAgent.roleId !== effectiveSelection.roleId
    ) {
      throw new Error("selected validation agent does not hold the selected role");
    }
    const selectedRole = roleRows.find((candidate) => candidate.id === selectedRoleId);
    if (!selectedRole?.isValidator) {
      throw new Error("selected validation role is not a validator");
    }
    roleRows = [selectedRole];
    agentRows = agentRows.filter(
      (candidate) =>
        candidate.wireName === "coordinator" ||
        (candidate.roleId === selectedRole.id &&
          (effectiveSelection.agentId === undefined ||
            candidate.id === effectiveSelection.agentId)),
    );
  }
  const [currentPlan] = await db
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.taskId, taskId), eq(plans.isCurrent, true)))
    .limit(1);
  // Without a selection, the task's single validator role stands in for the
  // snapshot's default validator role.
  const validatorRoleIds = new Set(
    roleRows.filter((role) => role.isValidator).map((role) => role.id),
  );
  const agentValidatorRoleIds = [
    ...new Set(
      agentRows.filter((agent) => validatorRoleIds.has(agent.roleId)).map((agent) => agent.roleId),
    ),
  ];
  const request = validationRequestFromSnapshot({
    target:
      target ??
      (currentPlan
        ? { kind: "plan", planId: currentPlan.id }
        : { kind: "repository_head", commitSha: "test-repository-head" }),
    coordinatorRoleId: workflow.coordinatorRoleId,
    validatorRoleId: agentValidatorRoleIds.length === 1 ? (agentValidatorRoleIds[0] ?? null) : null,
    agents: agentRows,
  });
  if (!request) throw new Error("validation owners are missing");
  return { request, commandId: ulid() };
}
