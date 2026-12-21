// A Plan submission, Plan decision or Return to planning cancels a child's
// pending user questions while holding only the child. A parent-routed
// question has an open mirror and notice on the parent; this effect commits
// with the cancellation, then takes the parent-first entry and settles them
// as an answer would.
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import { tasks, todos } from "@/server/db/schema";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { Tx } from "@/server/task-state/tx";
import { acquireGoalChildEntry } from "./goal-child-entry";
import { settleGoalQuestionInput } from "./goal-child-input-settlement";

const ORIGIN_NAMESPACE = "question_mirror_settlement";
const REPAIR_KEY_PREFIX = `${ORIGIN_NAMESPACE}:`;

export function questionMirrorSettlementRepairKey(questionId: string): string {
  return `${REPAIR_KEY_PREFIX}${questionId}`;
}

/** The cancelled child question a repair key settles, or null for another key. */
export function parseQuestionMirrorSettlementRepairKey(repairKey: string): string | null {
  if (!repairKey.startsWith(REPAIR_KEY_PREFIX)) return null;
  const questionId = repairKey.slice(REPAIR_KEY_PREFIX.length);
  return questionId.length > 0 ? questionId : null;
}

/**
 * Arm one settlement per cancelled question whose parent mirror is still open.
 * The caller holds the child and cancels these questions in this transaction.
 */
export async function armQuestionMirrorSettlements(
  tx: Tx,
  input: { taskId: string; cycle: number; questionIds: readonly string[] },
): Promise<void> {
  if (input.questionIds.length === 0) return;
  const [task] = await tx
    .select({ parentTaskId: tasks.parentTaskId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  const parentTaskId = task?.parentTaskId ?? null;
  if (parentTaskId === null) return;
  const mirror = alias(todos, "parent_question_mirror");
  const questions = await tx
    .select({ id: todos.id })
    .from(todos)
    .innerJoin(
      mirror,
      and(
        eq(mirror.id, todos.linkedTodoId),
        eq(mirror.taskId, parentTaskId),
        eq(mirror.completed, false),
      ),
    )
    .where(
      and(
        eq(todos.taskId, input.taskId),
        eq(todos.kind, "question"),
        eq(todos.targetType, "user"),
        inArray(todos.id, [...input.questionIds]),
      ),
    );
  for (const question of questions) {
    await armOriginKeyEffects(
      tx,
      {
        taskId: input.taskId,
        originKey: stableTaskEffectOriginKey(ORIGIN_NAMESPACE, question.id),
        originCycle: input.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "db_repair",
          target: parentTaskId,
          payload: { repairKey: questionMirrorSettlementRepairKey(question.id) },
        },
      ]),
    );
  }
}

/** Settle the parent's mirror and notice of a closed child question; a settled pair is a no-op. */
export async function reportQuestionMirrorSettlement(
  db: AppDb,
  input: { childTaskId: string; parentTaskId: string; questionId: string },
): Promise<void> {
  await withNotificationPublicationTransaction(db, async (tx) => {
    const [child] = await tx
      .select({ parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.id, input.childTaskId))
      .limit(1);
    if (child?.parentTaskId !== input.parentTaskId) return;
    await acquireGoalChildEntry(tx, input.childTaskId, input.parentTaskId);
    const [question] = await tx
      .select()
      .from(todos)
      .where(and(eq(todos.id, input.questionId), eq(todos.taskId, input.childTaskId)))
      .for("update")
      .limit(1);
    if (!question?.completed || question.targetType !== "user") return;
    await settleGoalQuestionInput(tx, {
      childTaskId: input.childTaskId,
      parentTaskId: input.parentTaskId,
      questionId: question.id,
      mirrorId: question.linkedTodoId,
    });
  });
}
