import { and, desc, eq, inArray } from "drizzle-orm";
import { goalDocumentHeads, taskEffects, taskResults } from "@/server/db/schema";
import { discardGoalDocumentHeads } from "@/server/engine/goal-document-staging";
import { publishDocumentTaskChanges } from "@/server/engine/document-task-publication";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import type { Tx } from "@/server/task-state/tx";

/** The terminal owner holds the goal task lock until cleanup commits. */
export async function discardGoalDocumentsOnTerminal(tx: Tx, goalTaskId: string): Promise<void> {
  const pending = await tx
    .select({ documentId: goalDocumentHeads.documentId })
    .from(goalDocumentHeads)
    .where(
      and(eq(goalDocumentHeads.goalTaskId, goalTaskId), eq(goalDocumentHeads.state, "pending")),
    );
  if (pending.length === 0) return;
  await discardGoalDocumentHeads(tx, goalTaskId);
  collectPostcommitPublication(tx, `goal-document-discard:${goalTaskId}`, async (db) => {
    await publishDocumentTaskChanges(db, {
      taskIds: [goalTaskId],
      documentIds: pending.map((head) => head.documentId),
      sources: ["document_proposals"],
    });
  });
}

/** A current application must cover the entire still-pending goal snapshot. */
export async function assertGoalDocumentsSettledForSuccess(
  tx: Tx,
  goalTaskId: string,
  cycle: number,
): Promise<void> {
  const heads = await tx
    .select()
    .from(goalDocumentHeads)
    .where(
      and(eq(goalDocumentHeads.goalTaskId, goalTaskId), eq(goalDocumentHeads.state, "pending")),
    );
  if (heads.length === 0) return;
  const results = await tx
    .select({
      id: taskResults.id,
      attemptId: taskResults.currentAttemptId,
      projectId: taskResults.projectId,
    })
    .from(taskResults)
    .where(and(eq(taskResults.taskId, goalTaskId), eq(taskResults.cycle, cycle)))
    .orderBy(desc(taskResults.number))
    .limit(1);
  const effects = await tx
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, goalTaskId),
        eq(taskEffects.originCycle, cycle),
        eq(taskEffects.effectKind, "result_document_apply"),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    );
  for (const effect of effects) {
    const parsed = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.safeParse(
      effect.payload,
    );
    if (!parsed.success) continue;
    const payload = parsed.data;
    if (
      payload.taskId !== goalTaskId ||
      !results.some(
        (result) =>
          result.id === payload.resultId &&
          result.attemptId === payload.attemptId &&
          result.projectId === payload.projectId,
      )
    )
      continue;
    if (
      heads.every((head) =>
        payload.goalDocumentManifest?.some(
          (entry) =>
            entry.goalTaskId === goalTaskId &&
            entry.headId === head.id &&
            entry.documentId === head.documentId &&
            entry.proposalId === head.proposalId &&
            entry.generation === head.generation,
        ),
      )
    )
      return;
  }
  throw new Error(
    "success close requires published goal documents or a covering document application",
  );
}
