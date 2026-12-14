import { loadChildRouting } from "@/server/engine/child-routing";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { notifyGoalieOfChildStrict, unmirrorChildQuestion } from "./goal-bridge";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { taskEffects, todos, tasks, taskStates } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockGoalChildParentRows } from "./goal-child-locks";
import { goalChildInputIsCurrent } from "./goal-child-inputs";

const PREFIX = "goal_question_notice:";
export function parseGoalQuestionNotice(
  key: string,
): { childTaskId: string; questionId: string } | null {
  if (!key.startsWith(PREFIX)) return null;
  const [childTaskId, questionId, ...rest] = key.slice(PREFIX.length).split(":");
  return childTaskId && questionId && rest.length === 0 ? { childTaskId, questionId } : null;
}

/** Immutable exact-question identity. Returns true only for a newly inserted intent. */
export async function armGoalQuestionNotice(
  tx: Tx,
  input: {
    childTaskId: string;
    goalTaskId: string;
    questionId: string;
    cycle: number;
  },
): Promise<boolean> {
  if ((await loadChildRouting(tx, input.childTaskId)).contentRecipient !== "parent") return false;
  const intents = preallocateEffectIntents([
    {
      kind: "db_repair",
      target: input.goalTaskId,
      payload: { repairKey: `${PREFIX}${input.childTaskId}:${input.questionId}` },
    },
  ]);
  const [effect] = await armOriginKeyEffects(
    tx,
    {
      taskId: input.childTaskId,
      originCycle: input.cycle,
      originKey: stableTaskEffectOriginKey("goal_question_notice", input.questionId),
    },
    intents,
  );
  return effect !== undefined && effect.id === intents[0]?.id;
}

function noticeEffect(input: { childTaskId: string; goalTaskId: string; questionId: string }) {
  return and(
    eq(taskEffects.taskId, input.childTaskId),
    eq(taskEffects.originKey, `goal_question_notice:${input.questionId}`),
    eq(taskEffects.effectKind, "db_repair"),
    eq(taskEffects.target, input.goalTaskId),
    sql`${taskEffects.payload}->>'repairKey' = ${`${PREFIX}${input.childTaskId}:${input.questionId}`}`,
  );
}

/** Runs inside normal delivery admission, under goal/child owners, beside the pending INSERT. */
export async function reserveGoalQuestionNotice(
  tx: Tx,
  input: {
    childTaskId: string;
    goalTaskId: string;
    questionId: string;
  },
): Promise<boolean> {
  // eslint-disable-next-line unc/no-owner-write-outside-task-boundary -- Normal delivery admission holds parent/child owners; this result is an exact non-presentational reservation ledger, committed beside its pending input.
  const [reserved] = await tx
    .update(taskEffects)
    .set({
      result: { goalQuestionNoticeDelivery: { questionId: input.questionId } },
    })
    .where(
      and(noticeEffect(input), sql`${taskEffects.result}->'goalQuestionNoticeDelivery' IS NULL`),
    )
    .returning({ id: taskEffects.id });
  return reserved !== undefined;
}

/** Legacy pending rows still carry exact source identity; retain it before consumption deletes them. */
export async function recordConsumedGoalQuestionNotice(
  tx: Tx,
  input: {
    childTaskId: string;
    goalTaskId: string;
    questionId: string;
  },
): Promise<void> {
  const [effect] = await tx
    .select({ result: taskEffects.result })
    .from(taskEffects)
    .where(noticeEffect(input));
  if (effect?.result && "goalQuestionNoticeDelivery" in effect.result) return;
  await lockGoalChildParentRows(tx, { goalTaskId: input.goalTaskId, goalieAgentId: null });
  const [child] = await tx
    .select({ goalTaskId: tasks.parentTaskId, cycle: taskStates.cycle })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, input.childTaskId))
    .for(TASK_ROW_LOCK, { of: tasks });
  if (child?.goalTaskId !== input.goalTaskId) return;
  await armGoalQuestionNotice(tx, { ...input, cycle: child.cycle });
  await reserveGoalQuestionNotice(tx, input);
}

export async function reportGoalQuestionNotice(
  db: AppDb,
  input: {
    childTaskId: string;
    goalTaskId: string;
    questionId: string;
  },
): Promise<void> {
  if ((await loadChildRouting(db, input.childTaskId)).contentRecipient !== "parent") {
    const [question] = await db.select().from(todos).where(eq(todos.id, input.questionId)).limit(1);
    if (question?.taskId === input.childTaskId && question.linkedTodoId !== null) {
      await unmirrorChildQuestion(db, { ...input, mirrorId: question.linkedTodoId });
    }
    return;
  }

  if (
    !(await goalChildInputIsCurrent(db, {
      taskId: input.goalTaskId,
      sourceChildTaskId: input.childTaskId,
      refId: `goal-child-question:${input.questionId}`,
    }))
  )
    return;

  await notifyGoalieOfChildStrict(db, {
    goalTaskId: input.goalTaskId,
    childTaskId: input.childTaskId,
    questionTodoId: input.questionId,
    reason: "escalation",
  });
}

/** A failed immediate attempt leaves the persisted effect to the normal sweeper. */
export async function dispatchGoalQuestionNotice(
  db: AppDb,
  childTaskId: string,
  questionId: string,
): Promise<void> {
  const effects = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, childTaskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.state, "pending"),
        sql`${taskEffects.payload}->>'repairKey' = ${`${PREFIX}${childTaskId}:${questionId}`}`,
      ),
    );
  if (!effects.length) return;

  await runEffectSweep(db, {
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds: effects.map(({ id }) => id),
    limit: effects.length,
    reconciliationProvider: reconcileRuntimeEffectOwner,
  });
}
