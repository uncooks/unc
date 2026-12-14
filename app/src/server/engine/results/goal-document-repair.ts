import { and, eq, inArray, sql } from "drizzle-orm";
import { formatDocumentProposalRef, formatDocumentRevisionRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  documentProposals,
  documentRevisions,
  documents,
  events,
  goalDocumentHeads,
  projects,
} from "@/server/db/schema";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { formatGoalDocumentPublicationRepair } from "@/server/engine/messages/goal-documents";
import type { Tx } from "@/server/task-state/tx";
import type { GoalDocumentManifestEntry } from "./goal-document-publication-schema";
import type { GoalDocumentPublicationConflictError } from "./goal-document-publication";

type Head = typeof goalDocumentHeads.$inferSelect;
type Document = typeof documents.$inferSelect;

/** The document lock fences record admission; the pending head fences its lifetime. */
export async function admitsGoalDocumentPublicationRepair(
  db: AppDb | Tx,
  input: {
    taskId: string;
    head: Head | null;
    document: Document;
    baseRevisionId: string | null;
    baseProposalId: string | null;
    /** A durable application receipt owns the selected proposal's advanced base. */
    receiptOwned?: boolean;
  },
): Promise<boolean> {
  const { head, document } = input;
  if (
    head?.state !== "pending" ||
    head.goalTaskId !== input.taskId ||
    head.documentId !== document.id ||
    input.baseProposalId !== head.proposalId ||
    input.baseRevisionId === null ||
    (!input.receiptOwned && input.baseRevisionId !== document.currentRevisionId) ||
    document.state !== "live"
  )
    return false;
  const records = await db
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.eventType, "GoalDocumentPublicationRepairOpened"),
        sql`${events.payload}->>'headId' = ${head.id}`,
      ),
    );
  const candidates = records.filter(
    ({ payload }) =>
      payload.type === "GoalDocumentPublicationRepairOpened" &&
      payload.goalTaskId === input.taskId &&
      payload.documentId === document.id &&
      payload.headProposalId === head.proposalId &&
      payload.headGeneration === head.generation &&
      payload.currentRevisionId === input.baseRevisionId,
  );
  if (!candidates.length) return false;
  const retired = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.eventType, "GoalDocumentPublicationRepairSettled"),
        sql`${events.payload}->>'headId' = ${head.id}`,
      ),
    );
  const retiredIds = new Set(
    retired.flatMap(({ payload }) =>
      payload.type === "GoalDocumentPublicationRepairSettled" ? [payload.repairEventId] : [],
    ),
  );
  return candidates.some((record) => !retiredIds.has(record.id));
}

/** Read-only feedback discovery; record creation rechecks these exact refs under the document lock. */
export async function describeGoalDocumentPublicationRepair(
  db: AppDb | Tx,
  error: GoalDocumentPublicationConflictError,
) {
  const { conflict } = error;
  const [row] = await db
    .select({ document: documents, slug: projects.slug, proposal: documentProposals })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentProposals,
      and(
        eq(documentProposals.documentId, documents.id),
        eq(documentProposals.id, conflict.entry.proposalId),
      ),
    )
    .where(eq(documents.id, conflict.entry.documentId))
    .limit(1);
  if (
    row?.document.state !== "live" ||
    !row.document.currentRevisionId ||
    row.document.currentRevisionId !== conflict.currentRevisionId ||
    row.document.version === null
  )
    return null;
  const [base] =
    row.proposal.baseRevisionId === null
      ? []
      : await db
          .select({ version: documentRevisions.version })
          .from(documentRevisions)
          .where(eq(documentRevisions.id, row.proposal.baseRevisionId))
          .limit(1);
  const currentRevisionRef = formatDocumentRevisionRef(
    row.slug,
    row.document.seq,
    row.document.version,
  );
  const headProposalRef = formatDocumentProposalRef(
    row.slug,
    row.document.seq,
    row.proposal.number,
    base?.version ?? null,
  );
  return {
    currentRevisionRef,
    headProposalRef,
    feedback: formatGoalDocumentPublicationRepair({ currentRevisionRef, headProposalRef }),
  };
}

/** Runs inside the exact goal request-changes transaction, after its task prefix. Never changes child provenance. */
export async function recordGoalDocumentPublicationRepairInTransaction(
  tx: Tx,
  error: GoalDocumentPublicationConflictError,
  refs: { currentRevisionRef: string; headProposalRef: string },
): Promise<boolean> {
  const { conflict } = error;
  const [document] = await tx
    .select()
    .from(documents)
    .where(eq(documents.id, conflict.entry.documentId))
    .for("update")
    .limit(1);
  if (
    document?.state !== "live" ||
    !document.currentRevisionId ||
    document.currentRevisionId !== conflict.currentRevisionId
  )
    return false;
  const [head] = await tx
    .select()
    .from(goalDocumentHeads)
    .where(
      and(
        eq(goalDocumentHeads.id, conflict.entry.headId),
        eq(goalDocumentHeads.goalTaskId, conflict.taskId),
      ),
    )
    .for("update")
    .limit(1);
  if (
    head?.state !== "pending" ||
    head.documentId !== document.id ||
    head.generation !== conflict.entry.generation ||
    head.proposalId !== conflict.entry.proposalId
  )
    return false;
  await insertTaskEventRowIfAbsent(tx, {
    taskId: conflict.taskId,
    agentId: null,
    source: "system",
    eventType: "GoalDocumentPublicationRepairOpened",
    dedupeKey: `goal-document-repair:${conflict.attemptId}:${head.id}:${String(head.generation)}:${document.currentRevisionId}`,
    payload: {
      type: "GoalDocumentPublicationRepairOpened",
      goalTaskId: conflict.taskId,
      headId: head.id,
      documentId: document.id,
      headProposalId: head.proposalId,
      headGeneration: head.generation,
      currentRevisionId: document.currentRevisionId,
      resultId: conflict.resultId,
      attemptId: conflict.attemptId,
      ...refs,
    },
  });
  return true;
}

/** A successful head settlement retires every exact repair capability for that generation. */
export async function retireGoalDocumentPublicationRepairs(
  tx: Tx,
  taskId: string,
  manifest: readonly GoalDocumentManifestEntry[],
): Promise<void> {
  if (!manifest.length) return;
  const records = await tx
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "GoalDocumentPublicationRepairOpened"),
        inArray(
          sql<string>`${events.payload}->>'headId'`,
          manifest.map((e) => e.headId),
        ),
      ),
    );
  for (const record of records) {
    const payload = record.payload;
    if (
      payload.type !== "GoalDocumentPublicationRepairOpened" ||
      !manifest.some((e) => e.headId === payload.headId && e.generation === payload.headGeneration)
    )
      continue;
    await insertTaskEventRowIfAbsent(tx, {
      taskId,
      agentId: null,
      source: "system",
      eventType: "GoalDocumentPublicationRepairSettled",
      dedupeKey: `goal-document-repair-settled:${record.id}`,
      payload: {
        type: "GoalDocumentPublicationRepairSettled",
        repairEventId: record.id,
        headId: payload.headId,
        generation: payload.headGeneration,
      },
    });
  }
}
