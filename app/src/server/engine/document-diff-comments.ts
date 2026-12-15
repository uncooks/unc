import {
  closedTaskAdmitsPendingInput,
  readClosedTaskInputState,
} from "@/server/engine/closed-task-input-admission";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  documentProposals,
  documentRevisions,
  documents,
  events,
  members,
  projects,
  resultAttempts,
  resultItems,
  taskResults,
  tasks,
} from "@/server/db/schema";
import type { DocumentDiffComment } from "@/server/engine/messages/delivery";
import { formatDocumentDiffCommentsMessage } from "@/server/engine/messages/delivery";
import { isMcpToolError, requestPendingInputDrain } from "@/server/engine/delivery";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { loadExactDocumentSnapshotByRef } from "@/server/engine/document-snapshots";
import { resolveEffectiveDocumentAttachment } from "@/server/engine/document-effective-attachments";
import { taskRevisionWriteRefusal } from "@/server/engine/document-diff-task-writes";
import { parseDocumentTaskRefSource, parseUncRef, type DocumentTaskRefSource } from "@/lib/unc-ref";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  lockPreparedHumanTextReferenceResourcesInTransaction,
  emptyHumanTextAttachments,
  publishHumanTextAttachments,
  reserveHumanTextAttachmentNoticesInTransaction,
} from "@/server/engine/human-text-attachments";
import {
  resultRevisionItemMatch,
  type ResultRevisionItemPair,
} from "@/server/engine/results/revision-item-diff";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export type DocumentDiffCommentsTarget =
  | { kind: "proposal_diff"; proposalRef: string }
  | {
      kind: "revision_diff";
      documentRef: string;
      fromRef: string | null;
      toRef: string;
    };

export interface SubmitDocumentDiffCommentsInput {
  projectId: string;
  taskId: string;
  commandId: string;
  target: DocumentDiffCommentsTarget;
  resultAttemptRef?: string;
  comments: readonly DocumentDiffComment[];
  feedback?: string;
}

export class DocumentDiffCommentsError extends Error {
  constructor(
    readonly kind: "unavailable" | "conflict" | "no_coordinator",
    message: string,
  ) {
    super(message);
    this.name = "DocumentDiffCommentsError";
  }
}

interface LockedTaskAccess {
  task: typeof tasks.$inferSelect;
  accountId: string;
  projectSlug: string;
}

interface AuthorizedTarget {
  auditTarget: DocumentDiffCommentsTarget;
  proposalId: string | null;
  revisionPair: ResultRevisionItemPair | null;
}

function unavailable(): never {
  throw new DocumentDiffCommentsError("unavailable", "Document diff target is unavailable");
}

type TaskAccessInput = Pick<SubmitDocumentDiffCommentsInput, "projectId" | "taskId"> & {
  userId: string;
};

function taskAccessQuery(tx: Tx, input: TaskAccessInput) {
  return tx
    .select({
      task: tasks,
      accountId: projects.accountId,
      projectSlug: projects.slug,
      memberId: members.id,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.userId)),
    )
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(tasks.projectId, input.projectId),
        taskVisibleToUserSql(input.userId),
      ),
    )
    .limit(1);
}

async function lockTaskAccess(tx: Tx, input: TaskAccessInput): Promise<LockedTaskAccess> {
  const [owner] = await taskAccessQuery(tx, input).for(TASK_ROW_LOCK, { of: tasks });
  if (!owner) unavailable();
  const [membership] = await tx
    .select({ id: members.id })
    .from(members)
    .where(eq(members.id, owner.memberId))
    .limit(1)
    .for("share");
  if (!membership) unavailable();
  return { task: owner.task, accountId: owner.accountId, projectSlug: owner.projectSlug };
}

async function lockAndAuthorizeSnapshot(
  tx: Tx,
  owner: LockedTaskAccess,
  ref: DocumentTaskRefSource,
) {
  const snapshot = await loadExactDocumentSnapshotByRef(tx, ref, { accountId: owner.accountId });
  if (!snapshot) unavailable();
  const [lockedDocument] = await tx
    .select({ id: documents.id, state: documents.state })
    .from(documents)
    .where(
      and(
        eq(documents.id, snapshot.documentId),
        eq(documents.projectId, snapshot.documentProjectId),
      ),
    )
    .limit(1)
    .for("share");
  if (!lockedDocument) unavailable();

  if (snapshot.sourceKind === "document_proposal") {
    const [source] = await tx
      .select({ id: documentProposals.id })
      .from(documentProposals)
      .where(
        and(
          eq(documentProposals.id, snapshot.sourceId),
          eq(documentProposals.documentId, snapshot.documentId),
        ),
      )
      .limit(1)
      .for("share");
    if (!source) unavailable();
  } else {
    const [source] = await tx
      .select({ id: documentRevisions.id })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.id, snapshot.sourceId),
          eq(documentRevisions.documentId, snapshot.documentId),
        ),
      )
      .limit(1)
      .for("share");
    if (!source || lockedDocument.state !== "live") unavailable();
  }

  // The same effective grant the diff read accepts: the task's own attachment
  // or one inherited from its goal, locked so a revocation serializes with this send.
  if (snapshot.documentProjectId !== owner.task.projectId) {
    const attachment = await resolveEffectiveDocumentAttachment(tx, {
      taskId: owner.task.id,
      documentId: snapshot.documentId,
      lock: true,
    });
    if (!attachment) unavailable();
  }
  return snapshot;
}

async function authorizeProposalTarget(
  tx: Tx,
  owner: LockedTaskAccess,
  proposalRef: string,
): Promise<AuthorizedTarget> {
  const parsed = parseDocumentTaskRefSource(proposalRef);
  if (parsed?.kind !== "documentProposal") unavailable();
  const snapshot = await lockAndAuthorizeSnapshot(tx, owner, parsed);
  const [proposal] = await tx
    .select({ id: documentProposals.id })
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.id, snapshot.sourceId),
        eq(documentProposals.taskProjectId, owner.task.projectId),
        eq(documentProposals.taskId, owner.task.id),
      ),
    )
    .limit(1);
  if (!proposal) unavailable();
  return {
    auditTarget: { kind: "proposal_diff", proposalRef: snapshot.ref },
    proposalId: proposal.id,
    revisionPair: null,
  };
}

async function authorizeRevisionTarget(
  tx: Tx,
  owner: LockedTaskAccess,
  target: Extract<DocumentDiffCommentsTarget, { kind: "revision_diff" }>,
  resultContext: boolean,
): Promise<AuthorizedTarget> {
  const documentRef = parseUncRef(target.documentRef);
  const toParsed = parseDocumentTaskRefSource(target.toRef);
  const fromParsed = target.fromRef === null ? null : parseDocumentTaskRefSource(target.fromRef);
  if (
    documentRef?.kind !== "document" ||
    toParsed?.kind !== "documentRevision" ||
    (target.fromRef !== null && fromParsed?.kind !== "documentRevision") ||
    documentRef.projectSlug !== toParsed.projectSlug ||
    documentRef.documentSequence !== toParsed.documentSequence ||
    (fromParsed !== null &&
      (fromParsed.projectSlug !== toParsed.projectSlug ||
        fromParsed.documentSequence !== toParsed.documentSequence))
  ) {
    unavailable();
  }
  const exactFrom =
    fromParsed === null
      ? null
      : fromParsed.kind === "documentRevision"
        ? fromParsed
        : unavailable();
  const to = await lockAndAuthorizeSnapshot(tx, owner, toParsed);
  const from = exactFrom === null ? null : await lockAndAuthorizeSnapshot(tx, owner, exactFrom);
  if (from !== null && from.documentId !== to.documentId) unavailable();
  const auditTarget: DocumentDiffCommentsTarget = {
    kind: "revision_diff",
    documentRef: to.documentRef,
    fromRef: from?.ref ?? null,
    toRef: to.ref,
  };
  // A Result revision item's pair is checked against its frozen base instead.
  if (resultContext) {
    return {
      auditTarget,
      proposalId: null,
      revisionPair: { toRevisionId: to.sourceId, fromRevisionId: from?.sourceId ?? null },
    };
  }

  const refusal = await taskRevisionWriteRefusal(tx, {
    taskId: owner.task.id,
    documentProjectId: to.documentProjectId,
    documentId: to.documentId,
    toRevision: toParsed.revision,
    fromRevision: exactFrom?.revision ?? null,
    toRef: target.toRef,
  });
  if (refusal !== null) unavailable();
  return { auditTarget, proposalId: null, revisionPair: null };
}

async function authorizeResultContext(
  tx: Tx,
  owner: LockedTaskAccess,
  resultAttemptRef: string | undefined,
  source: Pick<AuthorizedTarget, "proposalId" | "revisionPair">,
): Promise<string | undefined> {
  if (resultAttemptRef === undefined) return undefined;
  const itemMatch =
    source.proposalId !== null
      ? and(
          eq(resultItems.registeredType, "document_proposal"),
          eq(resultItems.documentProposalId, source.proposalId),
        )
      : source.revisionPair !== null
        ? resultRevisionItemMatch(source.revisionPair)
        : unavailable();
  const parsed = parseUncRef(resultAttemptRef);
  if (parsed?.kind !== "resultAttempt" || parsed.projectSlug !== owner.projectSlug) unavailable();
  const [context] = await tx
    .select({ attemptId: resultAttempts.id })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.resultId, taskResults.id),
        eq(resultAttempts.id, taskResults.currentAttemptId),
      ),
    )
    .innerJoin(resultItems, and(eq(resultItems.attemptId, resultAttempts.id), itemMatch))
    .where(
      and(
        eq(taskResults.projectId, owner.task.projectId),
        eq(taskResults.taskId, owner.task.id),
        eq(taskResults.number, parsed.resultSequence),
        eq(taskResults.state, "open"),
        eq(resultAttempts.attemptNumber, parsed.attempt),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .limit(1);
  if (!context) unavailable();
  return resultAttemptRef;
}

function requestHash(input: SubmitDocumentDiffCommentsInput): string {
  return hashTaskStatePayload({
    projectId: input.projectId,
    taskId: input.taskId,
    target: input.target,
    resultAttemptRef: input.resultAttemptRef,
    comments: input.comments,
    ...(input.feedback ? { feedback: input.feedback } : {}),
  });
}

export async function submitDocumentDiffComments(
  db: AppDb,
  input: SubmitDocumentDiffCommentsInput & { userId: string },
): Promise<{ ok: true; eventId: string; replayed: boolean; undelivered?: "task_closed" }> {
  const hash = requestHash(input);
  const bodies = [
    ...input.comments.map((comment) => comment.body),
    ...(input.feedback ? [input.feedback] : []),
  ];
  const markdown = bodies.join("\n\n");
  // Assigned per transaction attempt: only the committed one publishes.
  let attachments = emptyHumanTextAttachments();
  const boundary = productionTaskEntityMutationBoundary(db);
  const settled = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      attachments = emptyHumanTextAttachments();
      const dedupeKey = `document-diff-comments:${input.commandId}`;
      const [replayHint] = await tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
        .limit(1);
      // Deny hidden hosts before reference errors can surface; acquire project locks before the task lock.
      const [visible] = await taskAccessQuery(tx, input);
      if (!visible) unavailable();
      const authored = { userId: input.userId, taskId: input.taskId, markdown };
      const reviewed = parseDocumentTaskRefSource(
        input.target.kind === "proposal_diff" ? input.target.proposalRef : input.target.toRef,
      );
      const snapshot =
        !replayHint && reviewed
          ? await loadExactDocumentSnapshotByRef(tx, reviewed, { accountId: visible.accountId })
          : null;
      try {
        if (!replayHint) {
          if (!snapshot) unavailable();
          await prepareHumanTextReferencesInTransaction(tx, authored, {
            extraProjectIds: [input.projectId, snapshot.documentProjectId],
          });
        }
      } catch (error) {
        if (error instanceof Error && isMcpToolError(error) && /not found/i.test(error.message))
          unavailable();
        throw error;
      }
      const owner = await lockTaskAccess(tx, input);
      return boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
        const value = await (async () => {
          const [existing] = await tx
            .select()
            .from(events)
            .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, dedupeKey)))
            .limit(1);
          if (existing) {
            if (
              existing.payload.type !== "UserDocumentDiffComments" ||
              existing.payload.userId !== input.userId ||
              existing.payload.commandId !== input.commandId ||
              existing.payload.requestHash !== hash
            ) {
              throw new DocumentDiffCommentsError(
                "conflict",
                "Document diff comment command was already used with different arguments",
              );
            }
            return {
              event: existing,
              coordinatorId: null,
              executionGeneration: null,
              replayed: true as const,
            };
          }
          if (!snapshot) unavailable();
          await lockPreparedHumanTextReferenceResourcesInTransaction(tx, [authored], {
            documentIds: [snapshot.documentId],
          });

          const authorized =
            input.target.kind === "proposal_diff"
              ? await authorizeProposalTarget(tx, owner, input.target.proposalRef)
              : await authorizeRevisionTarget(
                  tx,
                  owner,
                  input.target,
                  input.resultAttemptRef !== undefined,
                );
          const resultAttemptRef = await authorizeResultContext(
            tx,
            owner,
            input.resultAttemptRef,
            authorized,
          );
          const [coordinator] = await tx
            .select({ id: agents.id, executionGeneration: agents.executionGeneration })
            .from(agents)
            .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
            .limit(1)
            .for("update");
          if (!coordinator) {
            throw new DocumentDiffCommentsError(
              "no_coordinator",
              "This task has no coordinator to send comments to",
            );
          }
          attachments = await attachHumanTextReferencesInTransaction(tx, authored, {
            deferNotices: true,
          });
          // Read after `lockTaskAccess` took the task row, so a close that held it
          // first is visible. The audit row records the refusal for replays.
          const state = await readClosedTaskInputState(tx, input.taskId);
          const taskClosed =
            state !== undefined &&
            !closedTaskAdmitsPendingInput(state, { kind: "document_comments" });
          const inserted = await insertTaskEventRowIfAbsent(tx, {
            taskId: input.taskId,
            agentId: null,
            eventType: "UserDocumentDiffComments",
            source: "user",
            dedupeKey,
            payload: {
              type: "UserDocumentDiffComments",
              userId: input.userId,
              commandId: input.commandId,
              requestHash: hash,
              target: authorized.auditTarget,
              commentCount: input.comments.length,
              ...(input.feedback ? { feedback: input.feedback } : {}),
              ...(resultAttemptRef === undefined ? {} : { resultAttemptRef }),
              comments: input.comments.map((comment) => ({
                field: comment.field,
                side: comment.side,
                ...(comment.line === undefined ? {} : { line: comment.line }),
                quote: comment.quote,
                body: comment.body,
              })),
              ...(taskClosed ? { undelivered: "task_closed" as const } : {}),
            },
          });
          if (!inserted.inserted) {
            throw new DocumentDiffCommentsError(
              "conflict",
              "Document diff comment command could not be recorded",
            );
          }
          await recordHumanTaskAction(tx, {
            taskId: input.taskId,
            userId: input.userId,
            mentionSource: { markdown: bodies },
          });
          const eventId = inserted.row.id;
          // Nobody is left on a closed task to receive the input.
          if (taskClosed) {
            await reserveHumanTextAttachmentNoticesInTransaction(tx, attachments);
            return {
              event: inserted.row,
              systemInput: undefined,
              coordinatorId: coordinator.id,
              executionGeneration: coordinator.executionGeneration,
              pendingInputId: null,
              replayed: false as const,
            };
          }
          const notificationId = `document-diff-comments:${eventId}`;
          const payload = formatDocumentDiffCommentsMessage({
            target: authorized.auditTarget,
            ...(resultAttemptRef === undefined ? {} : { resultAttemptRef }),
            comments: input.comments,
            feedback: input.feedback,
          });
          const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
            tx,
            attachments,
            { targetAgentId: coordinator.id, text: payload },
          );
          const queued = await insertPendingAgentInput(
            tx,
            {
              id: notificationId,
              taskId: input.taskId,
              targetAgentId: coordinator.id,
              payload,
              coveredAttachmentNotices,
              kind: "document_comments",
              refId: eventId,
              triggeringEventId: eventId,
              notificationId,
            },
            // The audit row renders the comments as the person's turn.
            { coveredByEventId: eventId },
          );
          if (!queued.row) {
            throw new DocumentDiffCommentsError("conflict", "Document diff comment input is stale");
          }
          return {
            event: inserted.row,
            systemInput: queued.event,
            coordinatorId: coordinator.id,
            executionGeneration: coordinator.executionGeneration,
            pendingInputId: queued.row.id as string | null,
            replayed: false as const,
          };
        })();
        return { value, sources: [] };
      });
    }),
    [input.taskId],
  );
  const committed = settled.value;

  if (committed.replayed) {
    return committed.event.payload.type === "UserDocumentDiffComments" &&
      committed.event.payload.undelivered !== undefined
      ? {
          ok: true,
          eventId: committed.event.id,
          replayed: true,
          undelivered: committed.event.payload.undelivered,
        }
      : { ok: true, eventId: committed.event.id, replayed: true };
  }
  await publishHumanTextAttachments(db, attachments);
  await publishInsertedTaskEvent(db, committed.event);
  if (committed.pendingInputId === null) {
    return { ok: true, eventId: committed.event.id, replayed: false, undelivered: "task_closed" };
  }
  if (committed.systemInput) await publishInsertedTaskEvent(db, committed.systemInput);
  await ensureAgentRunningForPendingInput(db, committed.pendingInputId);
  await requestPendingInputDrain(db, committed.coordinatorId, { kind: "dispatch" });
  return { ok: true, eventId: committed.event.id, replayed: false };
}
