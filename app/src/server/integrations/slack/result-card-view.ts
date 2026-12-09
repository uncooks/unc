/** Render-time Result status and document readers shared by core projections. */
import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  documentProposals,
  documentRevisions,
  resultItems,
  resultAttemptMemberApprovals,
  tasks,
  type ResultAttemptState,
  type ResultAttemptValidationStanding,
} from "@/server/db/schema";
import {
  countDocumentLineChanges,
  loadDocumentChangeBase,
} from "@/server/engine/document-change-counts";
import {
  loadResultPublishFailures,
  loadResultPublishStatuses,
} from "@/server/engine/results/publish-status";
import { hasUnavailableDocumentResultSource } from "@/server/engine/results/source-availability";
import {
  deriveResultValidationStatus,
  loadGoalValidationRequests,
  loadResultValidationRecords,
  type ResultValidationStatus,
} from "@/server/engine/results/validation-status";
import { activeResultDocumentApplicationAttemptIds } from "@/server/engine/results/document-application";
import { loadMemberResultDecisionActions } from "@/server/engine/results/member-decision";
import { documentPublicationPossible } from "@/server/engine/results/review";
import type { ResultCardDocument, ResultCardStatus, ResultCardView } from "./result-card-types";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * Card status. `validation_standing` wins where it is set; NULL standing is
 * read through `validationStatus`, which tells "no round yet" (`pending`) from
 * "round passed" (`passed`). An invalidated attempt has no card. A round a
 * project member ended is no unavailable validator: `validation_cancelled`.
 */
export function deriveResultCardStatus(input: {
  attemptState: ResultAttemptState;
  validationStanding: ResultAttemptValidationStanding | null;
  validationStatus: ResultValidationStatus;
  documentApplicationActive: boolean;
  memberApproved?: boolean;
  /** The attempt's newest validation fact records a member ending the round. */
  validationCancelledByMember?: boolean;
}): ResultCardStatus | null {
  const unavailable = input.validationCancelledByMember
    ? "validation_cancelled"
    : "validation_unavailable";
  switch (input.attemptState) {
    case "invalidated":
      return null;
    case "cancelled":
      return "cancelled";
    case "accepted":
      return input.documentApplicationActive ? "document_application_pending" : "accepted";
    case "changes_requested":
      // A failed round moves the attempt to changes_requested with standing `failed`.
      return input.validationStanding === "failed" ? "validation_failed" : "changes_requested";
    case "submitted":
      break;
  }
  if (input.documentApplicationActive) return "document_application_pending";
  if (input.memberApproved) return "approved_awaiting_goal";
  switch (input.validationStanding) {
    case "running":
      return "validating";
    case "unavailable":
      return unavailable;
    case "failed":
      return "validation_failed";
    case null:
      break;
  }
  switch (input.validationStatus) {
    case "not_required":
    case "passed":
      return "ready_for_review";
    case "running":
      return "validating";
    case "unavailable":
      return unavailable;
    case "failed":
      return "validation_failed";
    case "pending":
    case "cancelled":
      return "submitted";
  }
}

async function hasActiveDocumentApplication(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string },
): Promise<boolean> {
  const active = await activeResultDocumentApplicationAttemptIds(db, {
    taskId: input.taskId,
    attemptIds: [input.attemptId],
  });
  return active.has(input.attemptId);
}

export async function loadCardDocuments(
  db: AppDb | Tx,
  attemptId: string,
): Promise<{ documents: ResultCardDocument[]; hasDocumentProposals: boolean }> {
  const items = await db
    .select({
      registeredType: resultItems.registeredType,
      documentId: resultItems.documentId,
      documentRevisionId: resultItems.documentRevisionId,
      baseDocumentRevisionId: resultItems.baseDocumentRevisionId,
      documentProposalId: resultItems.documentProposalId,
      providerObservationId: resultItems.providerObservationId,
    })
    .from(resultItems)
    .where(
      and(
        eq(resultItems.attemptId, attemptId),
        inArray(resultItems.registeredType, ["document_proposal", "document_revision"]),
      ),
    )
    .orderBy(asc(resultItems.position));
  const publishStatuses = await loadResultPublishStatuses(db, attemptId);
  const publishFailures = await loadResultPublishFailures(db, attemptId);
  const documents: ResultCardDocument[] = [];
  let hasDocumentProposals = false;
  for (const item of items) {
    if (hasUnavailableDocumentResultSource(item) || item.documentId === null) continue;
    if (item.registeredType === "document_proposal" && item.documentProposalId !== null) {
      const [proposal] = await db
        .select({
          title: documentProposals.title,
          body: documentProposals.canonicalMarkdown,
          baseRevisionId: documentProposals.baseRevisionId,
        })
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.documentId, item.documentId),
            eq(documentProposals.id, item.documentProposalId),
          ),
        )
        .limit(1);
      if (!proposal) continue;
      const base = await loadDocumentChangeBase(db, {
        documentId: item.documentId,
        baseRevisionId: proposal.baseRevisionId,
      });
      if (!base) continue;
      hasDocumentProposals = true;
      documents.push({
        documentId: item.documentId,
        title: proposal.title,
        change: base.change,
        ...countDocumentLineChanges(base.baseBody, proposal.body),
        publishStatus: publishStatuses.get(item.documentId) ?? null,
        publishFailureReason: publishFailures.get(item.documentId)?.failureReason ?? null,
      });
    } else if (item.registeredType === "document_revision" && item.documentRevisionId !== null) {
      const [revision] = await db
        .select({
          title: documentRevisions.title,
          body: documentRevisions.canonicalMarkdown,
        })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.documentId, item.documentId),
            eq(documentRevisions.id, item.documentRevisionId),
          ),
        )
        .limit(1);
      if (!revision) continue;
      const base = await loadDocumentChangeBase(db, {
        documentId: item.documentId,
        baseRevisionId: item.baseDocumentRevisionId,
      });
      if (!base) continue;
      documents.push({
        documentId: item.documentId,
        title: revision.title,
        change: base.change,
        ...countDocumentLineChanges(base.baseBody, revision.body),
        publishStatus: null,
        publishFailureReason: null,
      });
    }
  }
  return { documents, hasDocumentProposals };
}

/**
 * The card status of one attempt from its validation records and any active
 * document application. Null for an invalidated attempt. Members read it, so
 * the goalie round counts.
 */
export async function loadResultCardStatus(
  db: AppDb | Tx,
  attempt: {
    taskId: string;
    attemptId: string;
    attemptState: ResultAttemptState;
    validationStanding: ResultAttemptValidationStanding | null;
    validationRequired: boolean;
  },
): Promise<ResultCardStatus | null> {
  const target = { taskId: attempt.taskId, attemptId: attempt.attemptId };
  const records = await loadResultValidationRecords(db, target);
  const goalRequests = records.goalRound
    ? await loadGoalValidationRequests(db, records.goalRound.id)
    : [];
  const validationStatus = deriveResultValidationStatus({
    validationRequired: attempt.validationRequired,
    attemptState: attempt.attemptState,
    records,
    goalRequests,
    mayReadGoalValidationState: true,
  });
  const [approval] = await db
    .select({ id: resultAttemptMemberApprovals.id })
    .from(resultAttemptMemberApprovals)
    .innerJoin(
      tasks,
      and(
        eq(tasks.id, resultAttemptMemberApprovals.taskId),
        eq(tasks.parentTaskId, resultAttemptMemberApprovals.parentTaskId),
      ),
    )
    .where(
      and(
        eq(resultAttemptMemberApprovals.attemptId, attempt.attemptId),
        eq(resultAttemptMemberApprovals.taskId, attempt.taskId),
      ),
    )
    .limit(1);
  return deriveResultCardStatus({
    memberApproved: !!approval,
    attemptState: attempt.attemptState,
    validationStanding: attempt.validationStanding,
    validationStatus,
    documentApplicationActive: await hasActiveDocumentApplication(db, target),
    validationCancelledByMember: records.validationCancelledByMember,
  });
}

/**
 * Whether the card offers Accept, and Publish, which accepts: only a ready
 * card of an attempt the review embed would let a member Accept now, and
 * Publish only for documents no member's destination changes the answer on.
 * A Result owing a pull request waits for its designation; the publication
 * and round settlement facts refresh the card when that changes.
 */
export async function resultCardMemberDecisions(
  db: AppDb | Tx,
  input: {
    taskId: string;
    attemptId: string;
    status: ResultCardStatus;
    canMemberApprove: boolean;
    hasDocumentProposals: boolean;
  },
): Promise<Pick<ResultCardView, "memberAcceptAvailable" | "memberPublishAvailable">> {
  const none = { memberAcceptAvailable: false, memberPublishAvailable: false };
  if (input.status !== "ready_for_review" || input.canMemberApprove) return none;
  const decisions = await loadMemberResultDecisionActions(db, {
    taskId: input.taskId,
    attemptId: input.attemptId,
  });
  if (!decisions.includes("accept")) return none;
  return {
    memberAcceptAvailable: true,
    memberPublishAvailable:
      input.hasDocumentProposals && (await documentPublicationPossible(db, input)),
  };
}
