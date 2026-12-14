import { z } from "zod";
import { isManagerTask, isManagerKind } from "./manager-task";
import type { TaskExecutionPolicy } from "@/server/db/json-types";
import type {
  TaskDeliveryCode,
  TaskKind,
  TaskOrigin,
  TaskResultRequirement,
  tasks,
} from "@/server/db/schema";

export const taskExecutionPolicySchema = z
  .object({
    version: z.literal(1),
    startMode: z.enum(["plan", "direct"]),
    planApproval: z.boolean(),
    autonomous: z.boolean(),
    deliveryCode: z.enum(["required", "not_required"]),
    resultRequirement: z.enum(["required", "optional"]),
    retention: z.enum(["standard", "conversation"]),
    dormancy: z.enum(["enabled", "disabled"]),
  })
  .strict() satisfies z.ZodType<TaskExecutionPolicy>;

export type TaskProduct = "code" | "other";
export interface TaskCreationPolicyInput {
  product: TaskProduct;
  directGoalChild?: boolean;
  parentReviewed?: boolean;
  autonomous?: boolean;
}
export interface TaskCreationPolicy {
  deliveryCode: TaskDeliveryCode;
  resultRequirement: TaskResultRequirement;
}
export interface LegacyTaskPolicyIdentity {
  kind: TaskKind;
  workflowId?: string | null;
  origin: TaskOrigin;
  integrationOriginChannelKey: string | null;
}
export interface TaskConsumerIdentity {
  kind: TaskKind;
  executionPolicy: TaskExecutionPolicy;
}
export interface ExistingTaskPolicyIdentity extends TaskConsumerIdentity {
  workflowId?: string | null;
  origin: TaskOrigin;
  goalTaskId: string | null;
  parentTaskId?: string | null;
  deliveryCode: TaskDeliveryCode;
}
export interface TaskCreatorExecutionFields extends TaskCreationPolicy {
  executionPolicy: TaskExecutionPolicy;
  requirePlanApproval?: boolean;
}
export interface TaskExecutionFields extends TaskCreatorExecutionFields {
  requirePlanApproval: boolean;
}
export type ExecutionPolicyInput =
  | {
      mode: "legacy";
      task: LegacyTaskPolicyIdentity;
      product: TaskProduct;
      requirePlanApproval: boolean;
      parentReviewed?: boolean;
      directGoalChild?: boolean;
    }
  | {
      mode: "loop";
      workflowKind: "regular" | "collab";
      product: TaskProduct;
      planApproval: boolean;
    }
  | {
      mode: "existing";
      policy: TaskExecutionPolicy;
      managerTask?: boolean;
      product: TaskProduct;
      parentReviewed?: boolean;
      directGoalChild?: boolean;
      planApproval?: boolean;
      autonomous?: boolean;
      startMode?: TaskExecutionPolicy["startMode"];
    };

/**
 * A collab's start mode follows its plan approval: with approval on it plans
 * first and waits for a member to approve, otherwise it starts in execution.
 */
export function collabStartMode(planApproval: boolean): TaskExecutionPolicy["startMode"] {
  return planApproval ? "plan" : "direct";
}

export function taskCreationPolicy(input: TaskCreationPolicyInput): TaskCreationPolicy {
  if (input.directGoalChild) return { deliveryCode: "required", resultRequirement: "required" };
  if (input.parentReviewed && input.product === "other")
    return { deliveryCode: "not_required", resultRequirement: "required" };
  if (input.product === "other")
    return { deliveryCode: "not_required", resultRequirement: "optional" };
  return {
    deliveryCode: "required",
    resultRequirement: input.autonomous ? "optional" : "required",
  };
}

/** The single derivation for creation, configuration edits and policy mirrors. */
export function deriveExecutionPolicy(input: ExecutionPolicyInput): TaskExecutionPolicy {
  const manager =
    input.mode === "existing"
      ? input.managerTask === true
      : input.mode === "legacy" &&
        isManagerTask({
          kind: input.task.kind,
          workflowId: input.task.workflowId ?? null,
        });
  if (manager) {
    if (input.mode !== "loop" && input.directGoalChild)
      throw new Error("Manager tasks cannot be direct goal children");
    return {
      version: 1,
      startMode: "direct",
      planApproval: false,
      autonomous: false,
      deliveryCode: input.product === "code" ? "required" : "not_required",
      resultRequirement: "optional",
      retention: "conversation",
      dormancy: "enabled",
    };
  }
  if (input.mode === "existing") {
    const autonomous = input.autonomous ?? input.policy.autonomous;
    return {
      ...input.policy,
      ...(input.startMode !== undefined ? { startMode: input.startMode } : {}),
      ...taskCreationPolicy({
        product: input.product,
        directGoalChild: input.directGoalChild,
        parentReviewed: input.parentReviewed,
        autonomous,
      }),
      planApproval: input.planApproval ?? input.policy.planApproval,
      autonomous,
      dormancy:
        input.autonomous === undefined
          ? input.policy.dormancy
          : autonomous
            ? "disabled"
            : "enabled",
    };
  }
  if (input.mode === "loop")
    return {
      version: 1,
      startMode: input.workflowKind === "collab" ? collabStartMode(input.planApproval) : "plan",
      planApproval: input.planApproval,
      autonomous: false,
      ...taskCreationPolicy({ product: input.product }),
      retention: input.workflowKind === "collab" ? "conversation" : "standard",
      dormancy: "enabled",
    };
  const task = input.task;
  const conversation =
    !isManagerKind(task) && (task.kind === "collab" || task.integrationOriginChannelKey !== null);
  return {
    version: 1,
    startMode: isManagerKind(task)
      ? "direct"
      : task.kind === "collab"
        ? collabStartMode(input.requirePlanApproval)
        : conversation
          ? "direct"
          : "plan",
    planApproval: input.requirePlanApproval,
    autonomous: false,
    ...taskCreationPolicy({
      product: input.product,
      directGoalChild: input.directGoalChild,
      parentReviewed: input.parentReviewed,
      autonomous: false,
    }),
    retention: conversation ? "conversation" : "standard",
    dormancy: "enabled",
  };
}

export function executionPolicyFields(policy: TaskExecutionPolicy): TaskExecutionFields {
  return {
    executionPolicy: policy,
    requirePlanApproval: policy.planApproval,
    deliveryCode: policy.deliveryCode,
    resultRequirement: policy.resultRequirement,
  };
}

type TaskPolicyDraft = Omit<Partial<typeof tasks.$inferInsert>, "executionPolicy"> & {
  executionPolicy?: TaskExecutionPolicy | null;
};
/** Finalize a creator's explicit draft, or preserve a cloned/loop policy. */
export function withTaskExecutionPolicy<T extends TaskPolicyDraft>(
  task: T,
): T & TaskCreatorExecutionFields {
  const policy = isManagerTask({
    kind: task.kind ?? "regular",
    workflowId: task.workflowId ?? null,
  })
    ? deriveExecutionPolicy({
        mode: "legacy",
        task: {
          kind: task.kind ?? "regular",
          workflowId: task.workflowId ?? null,
          origin: task.origin ?? "ui",
          integrationOriginChannelKey: null,
        },
        product:
          (task.deliveryCode ?? task.executionPolicy?.deliveryCode) === "not_required"
            ? "other"
            : "code",
        requirePlanApproval: false,
        directGoalChild: task.goalTaskId != null,
        parentReviewed: task.parentTaskId != null && task.goalTaskId == null,
      })
    : (task.executionPolicy ??
      deriveExecutionPolicy({
        mode: "legacy",
        task: {
          kind: task.kind ?? "regular",
          workflowId: task.workflowId ?? null,
          origin: task.origin ?? "ui",
          integrationOriginChannelKey: task.integrationOriginChannelKey ?? null,
        },
        product: task.deliveryCode === "not_required" ? "other" : "code",
        // Omitted approval keeps a collab direct, like every creation surface.
        requirePlanApproval: task.requirePlanApproval ?? task.kind !== "collab",
        directGoalChild: task.goalTaskId != null,
        parentReviewed: task.parentTaskId != null && task.goalTaskId == null,
      }));
  const { requirePlanApproval, ...fields } = executionPolicyFields(policy);
  return {
    ...task,
    ...fields,
    ...(task.requirePlanApproval !== undefined || !requirePlanApproval
      ? { requirePlanApproval }
      : {}),
  };
}

export function taskPolicyForIdentity(
  task: ExistingTaskPolicyIdentity,
  change: {
    product?: TaskProduct;
    planApproval?: boolean;
    startMode?: TaskExecutionPolicy["startMode"];
  } = {},
): TaskExecutionFields & { userManaged?: boolean } {
  const fields = executionPolicyFields(
    deriveExecutionPolicy({
      mode: "existing",
      policy: task.executionPolicy,
      managerTask: isManagerTask({ kind: task.kind, workflowId: task.workflowId ?? null }),
      product:
        change.product ?? (task.executionPolicy.deliveryCode === "required" ? "code" : "other"),
      directGoalChild: task.goalTaskId !== null,
      parentReviewed: task.parentTaskId != null && task.goalTaskId === null,
      planApproval: change.planApproval,
      startMode: change.startMode,
    }),
  );
  return {
    ...fields,
    ...(task.parentTaskId != null && task.goalTaskId === null
      ? { userManaged: fields.deliveryCode === "required" }
      : {}),
  };
}

/**
 * Policy fields for a setup-time identity change between regular, goal and
 * collab (`task.setTaskKind`). Entering collab starts directly with
 * conversation retention and no plan approval; a collab that stays collab (a
 * workflow-only change) keeps its start mode and approval; leaving collab
 * restores a planned start, standard retention and plan approval on; otherwise
 * approval is kept.
 */
export function taskPolicyForKindChange(
  task: Pick<ExistingTaskPolicyIdentity, "kind" | "executionPolicy">,
  change: { kind: "regular" | "goal" | "collab"; product: TaskProduct },
): TaskExecutionFields {
  const collab = change.kind === "collab";
  const staysCollab = collab && task.kind === "collab";
  return executionPolicyFields(
    deriveExecutionPolicy({
      mode: "existing",
      policy: {
        ...task.executionPolicy,
        startMode: staysCollab ? task.executionPolicy.startMode : collab ? "direct" : "plan",
        retention: collab ? "conversation" : "standard",
      },
      product: change.product,
      planApproval: staysCollab
        ? undefined
        : collab
          ? false
          : task.kind === "collab"
            ? true
            : undefined,
    }),
  );
}

export type TaskConsumerClass =
  | "manager"
  | "collab"
  | "provider_conversation"
  | "autonomous"
  | "ordinary";
/** Transport identity only: lifecycle decisions use the persisted policy. */
export function isProviderConversationTask(
  task: Pick<LegacyTaskPolicyIdentity, "integrationOriginChannelKey">,
): boolean {
  return task.integrationOriginChannelKey !== null;
}
export function isAutonomousTask(task: Pick<TaskConsumerIdentity, "executionPolicy">): boolean {
  return task.executionPolicy.autonomous;
}
export function classifyTaskConsumer(task: TaskConsumerIdentity): TaskConsumerClass {
  if (task.kind === "collab") return "collab";
  if (task.executionPolicy.retention === "conversation") return "provider_conversation";
  if (isManagerKind(task)) return "manager";
  if (task.executionPolicy.autonomous) return "autonomous";
  return "ordinary";
}
/** Audience for proactive reminders on owned conversational reviews. */
export function collabReviewRemindersApply(task: TaskConsumerIdentity): boolean {
  return hasConversationRetention(task) && classifyTaskConsumer(task) === "collab";
}
export function startsPlanless(task: Pick<TaskConsumerIdentity, "executionPolicy">): boolean {
  return task.executionPolicy.startMode === "direct";
}
export function hasConversationRetention(
  task: Pick<TaskConsumerIdentity, "executionPolicy">,
): boolean {
  return task.executionPolicy.retention === "conversation";
}
/** A conversation whose Result is optional: a member may close it successfully without one. */
export function closesWithoutResult(task: Pick<TaskConsumerIdentity, "executionPolicy">): boolean {
  return (
    task.executionPolicy.retention === "conversation" &&
    task.executionPolicy.resultRequirement === "optional"
  );
}
