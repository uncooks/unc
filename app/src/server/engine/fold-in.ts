import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { acquireGoalChildEntry } from "./goal-child-entry";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TRPCError } from "@trpc/server";
import { eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { projects, taskStates, tasks } from "@/server/db/schema";
import { finalizeCancel } from "@/server/engine/goal-terminal-cascade";
import { prelockCancelRoundOwnerTasks } from "@/server/engine/validation-rounds";
import {
  notificationPublicationKeys,
  publishNotificationSnapshots,
  type NotificationPublicationKey,
} from "@/server/notifications/notifications";
import {
  finishCommittedTerminalCommand,
  runGuardedTerminalCommand,
  type TaskLifecycleCommandResult,
} from "@/server/task-state/terminal-writers";
import type { Tx } from "@/server/task-state/tx";

/**
 * Folding a follow-up into the task it came from: the follow-up closes as
 * abandoned and the parent's coordinator gets a chat message asking it to
 * absorb the work. Both halves commit in the parent's chat admission
 * transaction, so the coordinator never hears of a close that did not happen,
 * and a follow-up never closes without the coordinator being told.
 */

/** The follow-up's lifecycle command id, derived from the chat command's. */
export function foldInLifecycleCommandId(commandId: string): string {
  return `fold-in:${commandId}`;
}

/** Refuse a fold-in whose follow-up is not a related task of `parentTaskId`. */
export async function assertFoldInTarget(
  db: AppDb,
  input: { projectId: string; parentTaskId: string; followUpTaskId: string },
): Promise<{ goalTaskId: string | null }> {
  if (input.followUpTaskId === input.parentTaskId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A task cannot fold into itself" });
  }
  const [followUp] = await db
    .select({
      projectId: tasks.projectId,
      relatedTaskId: tasks.relatedTaskId,
      goalTaskId: tasks.goalTaskId,
    })
    .from(tasks)
    .where(eq(tasks.id, input.followUpTaskId))
    .limit(1);
  if (followUp?.projectId !== input.projectId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Follow-up task not found" });
  }
  if (followUp.relatedTaskId !== input.parentTaskId) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "Only a follow-up of this task can be folded into it",
    });
  }
  return { goalTaskId: followUp.goalTaskId };
}

export interface FoldInClose {
  followUpTaskId: string;
  /** Null when the follow-up was already abandoned before this fold-in. */
  result: TaskLifecycleCommandResult | null;
  notificationKeys: NotificationPublicationKey[];
}

/**
 * Close the follow-up inside the caller's chat admission transaction, as its
 * first step. The close allocates the project card cursor, which stays held
 * until commit, so every task row the admission needs (the parent's and the
 * follow-up's, goal first) is locked before it. A follow-up that already
 * closed abandoned (archived meanwhile) is left as it is; one that started is
 * refused, which rolls the whole admission back.
 */
export async function closeFoldedFollowUpInTransaction(
  tx: Tx,
  input: {
    parentTaskId: string;
    followUpTaskId: string;
    goalTaskId: string | null;
    commandId: string;
  },
): Promise<FoldInClose> {
  const [discovered] = await tx
    .select({ parentTaskId: tasks.parentTaskId })
    .from(tasks)
    .where(eq(tasks.id, input.followUpTaskId));
  await acquireGoalChildEntry(tx, input.followUpTaskId, discovered?.parentTaskId ?? null);
  await prelockCancelRoundOwnerTasks(tx, input.followUpTaskId);
  const owners = [input.parentTaskId, input.followUpTaskId].sort();
  for (const id of owners) markTaskOwnerAcquisition(tx, id);
  const lockedTasks = await tx
    .select({ id: tasks.id, goalTaskId: tasks.goalTaskId, parentTaskId: tasks.parentTaskId })
    .from(tasks)
    .where(inArray(tasks.id, owners))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK);
  const lockedFollowUp = lockedTasks.find((task) => task.id === input.followUpTaskId);
  if (lockedFollowUp?.parentTaskId !== discovered?.parentTaskId)
    throw new TRPCError({ code: "CONFLICT", message: "Follow-up parent relation changed" });
  if (lockedFollowUp?.goalTaskId !== input.goalTaskId) {
    const goalLabel = (goalTaskId: string | null | undefined) =>
      goalTaskId ? `goal ${goalTaskId}` : "no goal";
    throw new TRPCError({
      code: "CONFLICT",
      message: `Follow-up goal relation changed: the follow-up now belongs to ${goalLabel(lockedFollowUp?.goalTaskId)}, not ${goalLabel(input.goalTaskId)}`,
    });
  }
  const states = await tx
    .select({ taskId: taskStates.taskId, phase: taskStates.phase, outcome: taskStates.outcome })
    .from(taskStates)
    .where(inArray(taskStates.taskId, owners))
    .orderBy(taskStates.taskId)
    .for("update");
  const state = states.find((row) => row.taskId === input.followUpTaskId);
  if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "Follow-up task not found" });
  if (state.phase === "closed" && state.outcome === "abandoned") {
    return { followUpTaskId: input.followUpTaskId, result: null, notificationKeys: [] };
  }
  if (state.phase !== "setup") {
    throw new TRPCError({
      code: "CONFLICT",
      message: "The follow-up has already started, so it can no longer be folded in",
    });
  }
  const result = await runGuardedTerminalCommand(tx, {
    taskId: input.followUpTaskId,
    commandId: foldInLifecycleCommandId(input.commandId),
    ingress: "browser",
    actionOwner: { ownerKind: "task", ownerId: null },
    proposal: {
      type: "close",
      fromPhase: "setup",
      closure: { outcome: "abandoned", cause: "user" },
    },
  });
  return {
    followUpTaskId: input.followUpTaskId,
    result,
    notificationKeys: notificationPublicationKeys(tx),
  };
}

/** Post-commit half of a fold-in close: publication and worktree teardown. */
export async function finishFoldedFollowUp(db: AppDb, close: FoldInClose): Promise<void> {
  if (close.result === null) return;
  await finishCommittedTerminalCommand(db, close.followUpTaskId, close.result);
  await publishNotificationSnapshots(db, close.notificationKeys);
  const [followUp] = await db
    .select({ id: tasks.id, kind: tasks.kind, projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, close.followUpTaskId))
    .limit(1);
  if (!followUp) return;
  const [project] = await db
    .select({ repoUrl: projects.repoUrl })
    .from(projects)
    .where(eq(projects.id, followUp.projectId))
    .limit(1);
  await finalizeCancel(db, followUp, project?.repoUrl ?? null);
}
