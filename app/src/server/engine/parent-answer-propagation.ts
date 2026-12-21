// A child coordinator's answer to its parent's `ask_child` question and the
// asker's delivery have separate task owners. The effect commits with the
// child's answer, then acquires the parent's locks after that commit.
import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { projects, taskEffects, tasks, todos } from "@/server/db/schema";
import { formatTaskRef } from "@/lib/unc-ref";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import type {
  TaskEffectIntent,
  parentAnswerPropagationPayloadSchema,
} from "@/server/task-state/effects/intents";
import { LinkedChildInputRefusedError } from "./linked-child-input-authority";
import { formatChildCoordinatorSender } from "./messages";
import { answerQuestionCore } from "./todos";
import { formatChildPeerLabel, linkedPeerProject } from "@/lib/cross-task-peer";

type ParentAnswer = z.infer<typeof parentAnswerPropagationPayloadSchema>;

export function parentAnswerPropagationIntent(
  input: ParentAnswer & { childTaskId: string },
): TaskEffectIntent {
  const { childTaskId, ...answer } = input;
  return {
    kind: "db_repair",
    target: childTaskId,
    payload: {
      repairKey: `parent_answer_propagation:${answer.mirrorTodoId}`,
      parentAnswerPropagation: answer,
    },
  };
}

/** Close the asker's source question with the child's answer and deliver it. */
export async function reportParentAnswerPropagation(
  db: AppDb,
  childTaskId: string,
  answer: ParentAnswer,
): Promise<void> {
  const [mirror] = await db.select().from(todos).where(eq(todos.id, answer.mirrorTodoId)).limit(1);
  if (
    !mirror ||
    mirror.taskId !== childTaskId ||
    mirror.kind !== "question" ||
    !mirror.completed ||
    mirror.linkedTodoId !== answer.sourceTodoId
  )
    return;
  const [source] = await db.select().from(todos).where(eq(todos.id, answer.sourceTodoId)).limit(1);
  const [child] = await db
    .select({
      parentTaskId: tasks.parentTaskId,
      number: tasks.number,
      projectId: tasks.projectId,
      slug: projects.slug,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, childTaskId))
    .limit(1);
  if (
    source?.kind !== "question" ||
    source.completed ||
    source.linkedTodoId !== mirror.id ||
    source.createdByAgentId === null ||
    child?.parentTaskId !== source.taskId
  )
    return;
  const [parent] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, source.taskId))
    .limit(1);
  if (!parent) return;

  const items = source.questions;
  const expected = items && items.length > 1 ? items.length : 1;
  const consolidated = answer.answers.join("\n\n");
  const sourceAnswers =
    answer.answers.length === expected
      ? answer.answers
      : Array.from({ length: expected }, () => consolidated);

  try {
    await answerQuestionCore(db, {
      todoId: source.id,
      answers: sourceAnswers,
      senderWire: formatChildCoordinatorSender(formatTaskRef(child.slug, child.number)),
      senderAgentId: null,
      crossTaskTranscript: {
        kind: "cross_task_answer",
        senderLabel: formatChildPeerLabel(child.number),
        body: consolidated,
        ...linkedPeerProject(child.projectId, parent.projectId),
      },
      taskId: source.taskId,
      // Not a human request: every argument is derived from the bridge rows read above.
      caller: "system",
      childAdmissionId: source.childAdmissionId ?? undefined,
      bridgeAsker: true,
    });
  } catch (error) {
    if (!(error instanceof LinkedChildInputRefusedError)) throw error;
    // A detached linked pair cannot forward an answer.
  }
}

export async function dispatchParentAnswerPropagation(
  db: AppDb,
  childTaskId: string,
  mirrorTodoId: string,
): Promise<void> {
  const armed = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, childTaskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, childTaskId),
        sql`${taskEffects.payload}->>'repairKey' = ${`parent_answer_propagation:${mirrorTodoId}`}`,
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
