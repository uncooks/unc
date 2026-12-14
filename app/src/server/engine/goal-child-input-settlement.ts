import { publishCommittedTaskMutation, productionTaskEntityMutationBoundary } from "./user-signals";
import { takeTaskEntitySources } from "@/server/scheduler/dispatch-collection";
import { taskEntityDependencySourceEnum } from "@/server/task-state/entity-dependencies";
import { goalChildEntry, assertGoalChildEntry } from "./goal-child-entry";
import { and, eq, inArray, or, exists, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { pendingAgentInputs, todos } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";
import { terminallyRemovePendingInputsMatching } from "./pending-input-outbox";

/** The caller owns the parent-first task prefix and the retired child. */
export async function settleGoalChildInputs(
  tx: Tx,
  input: {
    childTaskId: string;
    parentTaskId: string;
    projectId: string;
    hasPendingInputs: boolean;
    hasQuestions: boolean;
  },
): Promise<void> {
  if (input.hasPendingInputs) {
    await terminallyRemovePendingInputsMatching(tx, {
      where: and(
        eq(pendingAgentInputs.sourceChildTaskId, input.childTaskId),
        eq(pendingAgentInputs.kind, "goal_child_notice"),
      ),
      reason: "task_terminal",
    });
  }
  if (!input.hasQuestions) return;
  const source = alias(todos, "retired_child_question");
  // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- The terminal owner holds parent and child tasks; recordTaskCardUpsert captures each changed todo owner below.
  const completed = await tx
    .update(todos)
    .set({
      completed: true,
      completedAt: new Date(),
      resolution: "cancelled: source child retired",
    })
    .where(
      and(
        eq(todos.kind, "question"),
        eq(todos.completed, false),
        or(
          eq(todos.taskId, input.childTaskId),
          and(
            eq(todos.taskId, input.parentTaskId),
            inArray(
              todos.linkedTodoId,
              tx.select({ id: source.id }).from(source).where(eq(source.taskId, input.childTaskId)),
            ),
          ),
        ),
      ),
    )
    .returning({ id: todos.id, taskId: todos.taskId });
  if (completed.length > 0) {
    collectNotificationPublicationKeys(
      tx,
      await resolveNotificationSubjects(
        tx,
        completed.map((row) => `todo:${row.id}`),
      ),
    );
    for (const taskId of new Set(completed.map((row) => row.taskId))) {
      await recordTaskCardUpsert(tx, { taskId, projectId: input.projectId, writerKind: "todo" });
    }
  }
}

/** Scalar presence facts piggyback on the caller's existing locked task read. */
export function goalChildInputPresence(db: Tx, childTaskId: string, parentTaskId: string | SQL) {
  const source = alias(todos, "goal_child_source_question");
  return {
    hasPendingInputs: exists(
      db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.sourceChildTaskId, childTaskId),
            eq(pendingAgentInputs.kind, "goal_child_notice"),
          ),
        ),
    ).mapWith(Boolean),
    hasQuestions: exists(
      db
        .select({ id: todos.id })
        .from(todos)
        .where(
          and(
            eq(todos.kind, "question"),
            eq(todos.completed, false),
            or(
              eq(todos.taskId, childTaskId),
              and(
                eq(todos.taskId, parentTaskId),
                inArray(
                  todos.linkedTodoId,
                  db.select({ id: source.id }).from(source).where(eq(source.taskId, childTaskId)),
                ),
              ),
            ),
          ),
        ),
    ).mapWith(Boolean),
  };
}

/** Exact source completion; the parent-first entry and child owner are already held. */
export async function settleGoalQuestionInput(
  tx: Tx,
  input: {
    childTaskId: string;
    parentTaskId: string;
    questionId: string;
    mirrorId: string | null;
  },
): Promise<void> {
  assertGoalChildEntry(tx, input.childTaskId, input.parentTaskId);
  const entry = goalChildEntry(tx, input.childTaskId);
  if (!entry?.locked.prefix || !entry.locked.goal) throw new Error("missing goal capture owner");
  // A collab child may live in another project; the mirror and its
  // publications belong to the parent's.
  const parentProjectId = entry.locked.goal.projectId;
  const removed = await terminallyRemovePendingInputsMatching(tx, {
    heldOwners: { recipientTaskId: input.parentTaskId, sourceChildTaskId: input.childTaskId },
    where: and(
      eq(pendingAgentInputs.taskId, input.parentTaskId),
      eq(pendingAgentInputs.sourceChildTaskId, input.childTaskId),
      eq(pendingAgentInputs.kind, "goal_child_notice"),
      eq(pendingAgentInputs.refId, `goal-child-question:${input.questionId}`),
    ),
    reason: "task_terminal",
  });
  const changed = await closeMirror();
  if (!changed.length && !removed.length) return;
  if (changed.length)
    collectNotificationPublicationKeys(
      tx,
      await resolveNotificationSubjects(
        tx,
        changed.map(({ id }) => `todo:${id}`),
      ),
    );
  await recordTaskCardUpsert(
    tx,
    {
      taskId: input.parentTaskId,
      projectId: parentProjectId,
      writerKind: "todo",
    },
    { boundaryFrame: true },
  );
  const declared = takeTaskEntitySources(tx, input.parentTaskId);
  const sources = taskEntityDependencySourceEnum.filter((source) => declared.includes(source));
  if (changed.length) sources.push("todos.questions");
  const boundary = productionTaskEntityMutationBoundary();
  const captured = await boundary.captureCommittedBatchInTransaction(
    tx,
    [{ taskId: input.parentTaskId, sources }],
    {
      lockedTaskPrefix: entry.locked.prefix,
    },
  );
  boundary.publishAfterCommit(
    tx,
    captured,
    [input.parentTaskId],
    `goal-question:${input.questionId}`,
    (root, settlement) =>
      publishCommittedTaskMutation(root, {
        taskId: input.parentTaskId,
        projectId: parentProjectId,
        signals: [{ tag: "todoChanged" }, { tag: "taskChanged" }],
        settlement,
      }),
  );

  async function closeMirror() {
    if (input.mirrorId === null) return [];
    // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- Exact parent and child owners are held; the changed goal todo is published below.
    const changed = await tx
      .update(todos)
      .set({
        completed: true,
        completedAt: new Date(),
        resolution: "cancelled: source question completed",
      })
      .where(
        and(
          eq(todos.id, input.mirrorId),
          eq(todos.taskId, input.parentTaskId),
          eq(todos.linkedTodoId, input.questionId),
          eq(todos.kind, "question"),
          eq(todos.targetType, "agent"),
          eq(todos.completed, false),
        ),
      )
      .returning({ id: todos.id });
    return changed;
  }
}
