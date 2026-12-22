import {
  revokeGoalBaseProvisionIntent,
  saveGoalBaseProvisionIntent,
  type GoalBaseProvisionRequest,
} from "./goal-base-provision-intent";
import { setupRepositoryPatch } from "@/server/git/task-repository";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, sql } from "drizzle-orm";

import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { taskSupportsValidation } from "@/lib/validation-effort";
import { isProviderConversationTask, taskPolicyForIdentity } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import { taskStates, tasks, type ValidationEffort } from "@/server/db/schema";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { InvalidTaskStateProjectionError } from "@/server/task-state/query";
import { textSeqBump } from "@/server/task-state/text-seq";
import type { Tx } from "@/server/task-state/tx";

type TaskRow = typeof tasks.$inferSelect;
type TaskDeliverable = "code" | "answer";

type SetupTaskPatch = Partial<
  Pick<
    TaskRow,
    | "title"
    | "brief"
    | "content"
    | "baseBranch"
    | "remoteId"
    | "executionPolicy"
    | "requirePlanApproval"
    | "deliveryCode"
    | "resultRequirement"
    | "validationEffort"
    | "runDevServer"
    | "userManaged"
    | "autoStartRequestedAt"
  >
>;

export interface SetupTaskMutationHooks {
  /** Internal explicit confirmation; omitted by public setup requests. */
  goalBaseProvision?: { actor: { userId: string }; request: GoalBaseProvisionRequest };
  /** Root preparation precedes the entity/card and task owners. */
  rootPrelock?: (tx: Tx) => Promise<void>;
  afterEligibility?: () => void | Promise<void>;
  /** `previous` is the locked row before this edit's patch. */
  beforeCommit?: (tx: Tx, task: TaskRow, previous: TaskRow) => void | Promise<void>;
}

export class SetupTaskMutationRejectedError extends Error {
  constructor(
    readonly reason:
      | "not_found"
      | "not_setup"
      | "conflict"
      | "invalid_edit"
      | "immutable_code_target",
    message: string,
  ) {
    super(message);
    this.name = "SetupTaskMutationRejectedError";
  }
}

/**
 * A child's automatic start follows its management mode while it waits in
 * setup: user-managed children wait for a member's Start, parent-managed
 * pinned children carry durable start demand.
 */
export function childStartDemandPatch(
  task: Pick<TaskRow, "parentTaskId" | "runtimeId" | "userManaged" | "autoStartRequestedAt">,
  userManaged: boolean | undefined,
): Pick<SetupTaskPatch, "autoStartRequestedAt"> {
  if (userManaged === undefined || userManaged === task.userManaged || task.parentTaskId === null)
    return {};
  if (userManaged) return task.autoStartRequestedAt === null ? {} : { autoStartRequestedAt: null };
  return task.runtimeId === null ? {} : { autoStartRequestedAt: new Date() };
}

export interface SetupTaskEditInput {
  projectId: string;
  taskId: string;
  title?: string;
  brief?: string;
  content?: string;
  deliverable?: TaskDeliverable;
  baseBranch?: string;
  remoteId?: string;
  expectedCardChangeSeq?: number;
  requireSetup?: boolean;
  requireBrief?: boolean;
}

function exactPatchConditions(task: TaskRow, patch: SetupTaskPatch) {
  const conditions = [eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)];
  if (patch.title !== undefined) {
    conditions.push(sql`${tasks.title} IS NOT DISTINCT FROM ${task.title}`);
  }
  if (patch.brief !== undefined) {
    conditions.push(sql`${tasks.brief} IS NOT DISTINCT FROM ${task.brief}`);
  }
  if (patch.content !== undefined) {
    conditions.push(sql`${tasks.content} IS NOT DISTINCT FROM ${task.content}`);
  }
  if (patch.remoteId !== undefined)
    conditions.push(sql`${tasks.remoteId} IS NOT DISTINCT FROM ${task.remoteId}`);
  if (patch.baseBranch !== undefined) {
    conditions.push(sql`${tasks.baseBranch} IS NOT DISTINCT FROM ${task.baseBranch}`);
  }
  if (patch.executionPolicy !== undefined) {
    conditions.push(eq(tasks.executionPolicy, task.executionPolicy));
    conditions.push(eq(tasks.requirePlanApproval, task.requirePlanApproval));
  }
  if (patch.deliveryCode !== undefined) {
    conditions.push(sql`${tasks.deliveryCode} IS NOT DISTINCT FROM ${task.deliveryCode}`);
    conditions.push(sql`${tasks.resultRequirement} IS NOT DISTINCT FROM ${task.resultRequirement}`);
  }
  if (patch.validationEffort !== undefined) {
    conditions.push(sql`${tasks.validationEffort} IS NOT DISTINCT FROM ${task.validationEffort}`);
  }
  if (patch.runDevServer !== undefined) {
    conditions.push(sql`${tasks.runDevServer} IS NOT DISTINCT FROM ${task.runDevServer}`);
  }
  if (patch.userManaged !== undefined) {
    conditions.push(eq(tasks.userManaged, task.userManaged));
  }
  return conditions;
}

async function lockAuthoritativeTask(
  tx: Tx,
  input: { projectId: string; taskId: string; requireSetup: boolean },
): Promise<TaskRow> {
  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) {
    throw new SetupTaskMutationRejectedError("not_found", "Task not found");
  }
  const [stateRow] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, task.id))
    .for("update")
    .limit(1);
  if (!stateRow) throw new InvalidTaskStateProjectionError(task.id);
  if (input.requireSetup && stateRow.phase !== "setup") {
    throw new SetupTaskMutationRejectedError("not_setup", "Task setup has already finished");
  }
  return task;
}

async function writeExactTaskPatch(tx: Tx, task: TaskRow, patch: SetupTaskPatch): Promise<TaskRow> {
  const written = await tx
    .update(tasks)
    .set({ ...patch, ...textSeqBump(task, patch) })
    .where(and(...exactPatchConditions(task, patch)))
    .returning();
  const updated = written[0];
  if (!updated) {
    throw new SetupTaskMutationRejectedError(
      "conflict",
      "Task setup changed while the edit was applied",
    );
  }
  const [projected] = await tx.select().from(tasks).where(eq(tasks.id, task.id)).limit(1);
  return projected ?? updated;
}

export function canEditSetupDeliverable(task: TaskRow, deliverable: TaskDeliverable) {
  return (
    task.goalTaskId === null &&
    ((task.kind === "regular" && !isProviderConversationTask(task)) ||
      (task.kind === "goal" && task.parentTaskId !== null && deliverable === "code"))
  );
}

export async function commitSetupTaskEdit(
  db: AppDb,
  input: SetupTaskEditInput,
  hooks: SetupTaskMutationHooks = {},
): Promise<TaskRow> {
  return (await commitSetupTaskEditReport(db, input, hooks)).task;
}

/** `commitSetupTaskEdit`, also reporting whether the edit changed the task's remote or branch. */
export async function commitSetupTaskEditReport(
  db: AppDb,
  input: SetupTaskEditInput,
  hooks: SetupTaskMutationHooks = {},
): Promise<{ task: TaskRow; pairChanged: boolean }> {
  const editsRepository =
    input.baseBranch !== undefined ||
    input.remoteId !== undefined ||
    input.deliverable !== undefined;
  const editsSetupOnlyFields =
    input.brief !== undefined || input.content !== undefined || editsRepository;
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      await hooks.rootPrelock?.(tx);
      if (editsRepository || hooks.goalBaseProvision)
        await lockNormalTaskCreation(tx, input.projectId);
      return boundary.mutateInTransaction(tx, input.taskId, async (ownerTx) => {
        const task = await lockAuthoritativeTask(ownerTx, {
          projectId: input.projectId,
          taskId: input.taskId,
          requireSetup:
            editsRepository ||
            !!hooks.goalBaseProvision ||
            (input.requireSetup ?? editsSetupOnlyFields),
        });
        if (input.requireBrief && !task.brief) {
          throw new SetupTaskMutationRejectedError(
            "invalid_edit",
            "task has no brief — fill_task_details is only for brief-created tasks",
          );
        }
        if (input.deliverable !== undefined && !canEditSetupDeliverable(task, input.deliverable)) {
          throw new SetupTaskMutationRejectedError(
            "invalid_edit",
            "Can only edit the product of ordinary regular tasks",
          );
        }
        if (
          task.codeTarget &&
          input.baseBranch !== undefined &&
          input.baseBranch.trim() !== task.codeTarget.baseBranch
        ) {
          throw new SetupTaskMutationRejectedError(
            "immutable_code_target",
            `Task ${String(task.number)} follows PR branch ${task.codeTarget.branch}, so its base branch stays ${task.codeTarget.baseBranch}`,
          );
        }
        if (task.goalTaskId !== null && input.baseBranch !== undefined) {
          throw new SetupTaskMutationRejectedError(
            "invalid_edit",
            "Goal children use the goal branch",
          );
        }
        if (
          task.parentTaskId !== null &&
          task.goalTaskId === null &&
          input.baseBranch !== undefined &&
          (input.deliverable ?? (task.deliveryCode === "required" ? "code" : "answer")) === "answer"
        ) {
          throw new SetupTaskMutationRejectedError(
            "invalid_edit",
            "Other tasks cannot specify a branch",
          );
        }
        await hooks.afterEligibility?.();

        const patch: SetupTaskPatch = {};
        if (input.title !== undefined) patch.title = input.title;
        if (input.brief !== undefined) patch.brief = normalizeMarkdown(input.brief);
        if (input.content !== undefined) patch.content = normalizeMarkdown(input.content);
        if (input.baseBranch !== undefined) patch.baseBranch = input.baseBranch.trim() || null;
        if (input.deliverable !== undefined) {
          Object.assign(
            patch,
            taskPolicyForIdentity(task, {
              product: input.deliverable === "code" ? "code" : "other",
            }),
          );
          if (input.deliverable === "answer") {
            if (!taskSupportsValidation(task))
              patch.validationEffort = "off" satisfies ValidationEffort;
            patch.runDevServer = false;
            patch.baseBranch = null;
          }
        }
        const demand = childStartDemandPatch(task, patch.userManaged);
        // Switching a parent-managed scratch child to Code withdraws its routed
        // start in this mutation. Check the first pin against that same demand.
        const pair = editsRepository
          ? await setupRepositoryPatch(
              ownerTx,
              demand.autoStartRequestedAt === null &&
                task.remoteId === null &&
                task.baseBranch === null &&
                task.deliveryCode === "not_required"
                ? { ...task, autoStartRequestedAt: null }
                : task,
              input,
              input.deliverable === undefined
                ? task.deliveryCode
                : input.deliverable === "code"
                  ? "required"
                  : "not_required",
            )
          : null;
        if (pair) Object.assign(patch, pair);
        Object.assign(patch, demand);
        if (task.codeTarget) {
          if (
            (patch.baseBranch === undefined ? task.baseBranch : patch.baseBranch) !==
            task.codeTarget.baseBranch
          )
            patch.baseBranch = task.codeTarget.baseBranch;
        }
        async function saveProvision(next: TaskRow) {
          if (hooks.goalBaseProvision) {
            const { actor, request } = hooks.goalBaseProvision;
            await saveGoalBaseProvisionIntent(ownerTx, next, actor, request);
          } else if (
            task.kind === "goal" &&
            (task.remoteId !== next.remoteId ||
              task.baseBranch !== next.baseBranch ||
              task.deliveryCode !== next.deliveryCode)
          ) {
            await revokeGoalBaseProvisionIntent(ownerTx, task.id);
          }
        }
        if (Object.keys(patch).length === 0) {
          await saveProvision(task);
          await hooks.beforeCommit?.(ownerTx, task, task);
          const changed = !!hooks.goalBaseProvision;
          return {
            value: { task, changed, pairChanged: false },
            sources: changed ? ["tasks"] : [],
          };
        }
        const updated = await writeExactTaskPatch(ownerTx, task, patch);
        await saveProvision(updated);
        await hooks.beforeCommit?.(ownerTx, updated, task);
        return {
          value: {
            task: updated,
            changed: true,
            pairChanged:
              updated.remoteId !== task.remoteId || updated.baseBranch !== task.baseBranch,
          },
          sources: ["tasks"],
        };
      });
    }),
    [input.taskId],
  );
  if (settlement.value.changed) {
    await publishCommittedTaskMutation(db, {
      taskId: input.taskId,
      projectId: input.projectId,
      signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
      settlement,
    });
  }
  return { task: settlement.value.task, pairChanged: settlement.value.pairChanged };
}
