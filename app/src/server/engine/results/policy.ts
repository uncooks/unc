import { isTerminalMemoryRepairOnly } from "@/server/engine/memory/terminal-repair-owner";
import {
  resolveTaskMemoryWriteDestination,
  type MemoryWriteTaskSnapshot,
} from "@/server/engine/memory/stage-context";
import { projectRepoSelection, type RepoProject } from "@/server/engine/repo";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { eq } from "drizzle-orm";
import { projects, tasks } from "@/server/db/schema";
import { hasRepo } from "@/server/engine/repo";
import { McpToolError } from "@/server/engine/delivery";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { validatorTopologyFor } from "@/server/engine/validator-selection";
import { dispatchableValidatorInstance } from "@/server/engine/goal-validator-instances";
import { codeValidationTopologyIsEligible } from "@/lib/task-state/validation-freshness";
import { isAutonomousTask, hasConversationRetention } from "@/lib/task-policy";
import { validationEffortBudget } from "@/lib/validation-effort";
import { validationBudgetState } from "@/server/engine/validation-budget";
import type { ResultPolicy } from "./types";

type ResultPolicyTask = typeof tasks.$inferSelect;

export function resolveResultPolicyAxes(task: ResultPolicyTask): {
  deliveryCode: "required" | "not_required";
  requirement: "required" | "optional";
  autonomous: boolean;
} {
  const autonomous = isAutonomousTask(task);
  return {
    deliveryCode: task.executionPolicy.deliveryCode,
    requirement: task.executionPolicy.resultRequirement,
    autonomous,
  };
}

async function resultValidationIsDispatchable(
  db: AppDbOrTx,
  task: ResultPolicyTask,
  requiresRepository: boolean,
): Promise<boolean> {
  if (!task.workflowId) return false;
  const prepared = await dispatchableValidatorInstance(db, {
    targetTaskId: task.id,
    ownerTaskId: task.id,
  });
  if (prepared === null) return false;
  if (!requiresRepository) return true;
  return codeValidationTopologyIsEligible({
    coordinator: await getCoordinatorAgentForTask(db, task.id),
    validatorTopology: await validatorTopologyFor(db, task.id),
    validator: { executionRepo: prepared.executionRepo },
  });
}

/** Result subject axes do not depend on validation dispatch or credentials. */
export function resolveResultPolicySubject(
  task: ResultPolicyTask,
  project: Parameters<typeof hasRepo>[0],
) {
  const { deliveryCode, requirement, autonomous } = resolveResultPolicyAxes(task);
  const conversation = hasConversationRetention(task);
  const primaryKind: ResultPolicy["primaryKind"] =
    deliveryCode === "required"
      ? task.goalTaskId !== null
        ? "goal_child"
        : hasRepo(project)
          ? "repository"
          : "itemless"
      : "itemless";
  return {
    deliveryCode,
    requirement,
    autonomous,
    conversation,
    primaryKind,
    goalParent: task.kind === "goal",
  };
}

export async function resolveResultPolicy(
  db: AppDbOrTx,
  taskId: string,
  /** Advisory preparation only; admission takes fresh write authority. */
  preparation?: {
    task: ResultPolicyTask;
    project: RepoProject;
    memoryWriteTask?: MemoryWriteTaskSnapshot;
    memoryRepairOnly?: boolean;
  },
): Promise<ResultPolicy> {
  if (preparation && preparation.task.id !== taskId)
    throw new McpToolError("result policy preparation belongs to another task");
  const row =
    preparation ??
    (
      await db
        .select({ task: tasks, project: projectRepoSelection() })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(tasks.id, taskId))
        .limit(1)
    )[0];
  if (!row) throw new McpToolError("task not found");
  const task = row.task;
  const { deliveryCode, requirement, autonomous, conversation, primaryKind, goalParent } =
    resolveResultPolicySubject(task, row.project);
  // Goal verification belongs to the goalie path, and a Manager task has no
  // validation. Completed passes consume the effort budget across repair
  // submissions, just as they do at the plan gate.
  const validationBudget = validationEffortBudget(task.validationEffort);
  const validationRequired =
    validationBudget > 0 &&
    task.kind !== "goal" &&
    task.kind !== "manager" &&
    !(
      await validationBudgetState(db, {
        taskId: task.id,
        kind: "result",
        effort: task.validationEffort,
        offset: task.resultValidationPassOffset,
      })
    ).exhausted;
  const validationDispatchable =
    validationRequired &&
    (await resultValidationIsDispatchable(
      db,
      task,
      primaryKind === "repository" || primaryKind === "goal_child",
    ));
  return {
    memoryRepairOnly:
      preparation?.memoryRepairOnly ?? (await isTerminalMemoryRepairOnly(db, taskId)),
    // An unfinished required Result stages regardless of the goal or overlay.
    // Full routing still resolves the owner for actual memory writes and for
    // optional/successful task prompts, where those facts change this boolean.
    stagesMemory:
      (preparation?.memoryWriteTask?.id === task.id &&
        preparation.memoryWriteTask.projectId === task.projectId &&
        preparation.memoryWriteTask.resultRequirement === "required" &&
        preparation.memoryWriteTask.outcome !== "success") ||
      (
        await resolveTaskMemoryWriteDestination(db as AppDb, task.projectId, taskId, {
          allowUnavailable: true,
          preparation: preparation?.memoryWriteTask,
        })
      ).kind === "stage",
    requirement,
    deliveryCode,
    primaryKind,
    autonomous,
    conversation,
    goalParent,
    validationRequired,
    validationDispatchable,
  };
}
