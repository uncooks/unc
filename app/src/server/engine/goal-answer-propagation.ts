import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import {
  goalAnswerContentRecipient,
  loadGoalAnswerPreflight,
  propagateGoalieAnswerToChild,
  unmirrorChildQuestion,
} from "@/server/engine/goal-bridge";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
// The goal answer and its child delivery have separate task owners. The effect
// commits with the goal answer, then acquires child locks after that commit.
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { taskEffects, todos } from "@/server/db/schema";
import type {
  TaskEffectIntent,
  goalAnswerPropagationPayloadSchema,
} from "@/server/task-state/effects/intents";

type GoalAnswer = z.infer<typeof goalAnswerPropagationPayloadSchema>;

export function goalAnswerPropagationIntent(
  input: GoalAnswer & { goalTaskId: string },
): TaskEffectIntent {
  const { goalTaskId, ...answer } = input;
  return {
    kind: "db_repair",
    target: goalTaskId,
    payload: {
      repairKey: `goal_answer_propagation:${answer.goalieTodoId}`,
      goalAnswerPropagation: answer,
    },
  };
}

export async function reportGoalAnswerPropagation(
  db: AppDb,
  goalTaskId: string,
  answer: GoalAnswer,
): Promise<void> {
  const [source] = await db.select().from(todos).where(eq(todos.id, answer.goalieTodoId)).limit(1);
  if (
    !source ||
    source.taskId !== goalTaskId ||
    source.kind !== "question" ||
    source.targetType !== "agent" ||
    !source.completed ||
    source.linkedTodoId !== answer.childTodoId
  )
    return;

  const preflight = await loadGoalAnswerPreflight(db, answer.childTodoId);
  if (!preflight) return;
  if (goalAnswerContentRecipient(preflight) !== "parent") {
    await unmirrorChildQuestion(db, {
      goalTaskId,
      childTaskId: preflight.child.id,
      questionId: answer.childTodoId,
      mirrorId: source.id,
    });
    return;
  }
  await propagateGoalieAnswerToChild(db, source, answer.answers, preflight, answer.collab);
}

export async function dispatchGoalAnswerPropagation(
  db: AppDb,
  goalTaskId: string,
  goalieTodoId: string,
): Promise<void> {
  const armed = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, goalTaskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, goalTaskId),
        sql`${taskEffects.payload}->>'repairKey' = ${`goal_answer_propagation:${goalieTodoId}`}`,
      ),
    );
  if (!armed.length) return;

  await runEffectSweep(db, {
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds: armed.map(({ id }) => id),
    limit: armed.length,
    reconciliationProvider: reconcileRuntimeEffectOwner,
  });
}
