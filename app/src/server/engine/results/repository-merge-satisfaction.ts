import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import {
  providerMergeReceiptSelection,
  providerReviewHasExactBinding,
  type ProviderMergeReceipt,
} from "./provider-merge-checkpoint";
export type { ResultRepositoryMergeSatisfaction } from "./repository-merge-satisfaction-schema";
import {
  repositoryMergeSatisfactionSchema,
  type ResultRepositoryMergeSatisfaction,
} from "./repository-merge-satisfaction-schema";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { getResultDocumentPublicationProvider } from "./document-publication";
import { ResultDocumentPublicationError } from "./document-publication-error";
import { sameResultDocumentPublication } from "./document-publication-schema";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { parseProviderEventPayload } from "@/lib/provider-event-receipts";
import type { AppDb } from "@/server/db/client";
import {
  documentProposals,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  taskResults,
} from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface ResultDocumentEffectLeaseRef {
  effectId: string;
  leaseToken: string;
  projectId: string;
  taskId: string;
  resultId: string;
  attemptId: string;
}

export interface ResultDocumentEffectAuthorityRef extends ResultDocumentEffectLeaseRef {
  proposalId: string;
  documentId: string;
  commandId: string;
  acceptingUserId?: string;
  goalDocumentHeadId?: string;
}

class ResultRepositoryMergeSatisfactionError extends Error {}

/** Only a missing, malformed or conflicting witness can deny this authority check. */
export function isRepositoryMergeSatisfactionRefusal(error: Error): boolean {
  return (
    error instanceof ResultRepositoryMergeSatisfactionError ||
    error instanceof ResultDocumentPublicationError ||
    error instanceof z.ZodError
  );
}

/** Recheck the immutable provider receipt, publication and review for one merge. */
export async function assertResultRepositoryMergeSatisfactionInTransaction(
  tx: Tx,
  input: {
    projectId: string;
    taskId: string;
    resultId: string;
    attemptId: string;
    satisfaction: ResultRepositoryMergeSatisfaction;
    satisfactionOwner?: { resultId: string; attemptId: string };
  },
): Promise<{
  decidedByUserId: string | null;
  documentPublication: ResultDocumentPublicationRef | null;
  receipt: ProviderMergeReceipt;
}> {
  const evidence = input.satisfaction;
  const satisfactionResultId = input.satisfactionOwner?.resultId ?? input.resultId;
  const satisfactionAttemptId = input.satisfactionOwner?.attemptId ?? input.attemptId;
  const [receipt] = await tx
    .select(providerMergeReceiptSelection())
    .from(providerEventReceipts)
    .where(eq(providerEventReceipts.id, evidence.receiptId))
    .for("update")
    .limit(1);
  const [publication] = await tx
    .select({ publication: resultAttemptPublications, item: resultItems })
    .from(resultAttemptPublications)
    .innerJoin(resultItems, eq(resultItems.id, resultAttemptPublications.primaryItemId))
    .where(eq(resultAttemptPublications.id, evidence.publicationId))
    .for("share")
    .limit(1);
  const [review] = await tx
    .select()
    .from(resultReviews)
    .where(and(eq(resultReviews.id, evidence.reviewId), eq(resultReviews.state, "committed")))
    .for("share")
    .limit(1);
  if (!receipt || !publication || !review) {
    throw new ResultRepositoryMergeSatisfactionError(
      "repository merge satisfaction is unavailable",
    );
  }
  const payload = parseProviderEventPayload(receipt.eventKind, receipt.eventPayload);
  if (
    receipt.projectId !== input.projectId ||
    receipt.taskId !== input.taskId ||
    receipt.eventKind !== "pull_request_merged" ||
    receipt.resolution !== "matched" ||
    receipt.resultPublicationId !== evidence.publicationId ||
    payload.providerPullRequestId !== evidence.providerPullRequestId ||
    payload.number !== evidence.prNumber ||
    payload.headBranch !== evidence.headBranch ||
    payload.terminalHeadSha.toLowerCase() !== evidence.terminalHeadSha.toLowerCase() ||
    payload.mergeCommitSha?.toLowerCase() !== evidence.mergeCommitSha.toLowerCase() ||
    publication.publication.projectId !== input.projectId ||
    publication.publication.taskId !== input.taskId ||
    publication.publication.resultId !== satisfactionResultId ||
    publication.publication.attemptId !== satisfactionAttemptId ||
    publication.publication.provider !== evidence.provider ||
    publication.publication.providerPullRequestId !== evidence.providerPullRequestId ||
    publication.publication.providerPullRequestNumber !== evidence.prNumber ||
    publication.publication.headBranch !== evidence.headBranch ||
    publication.publication.submittedHeadSha.toLowerCase() !==
      evidence.submittedHeadSha.toLowerCase() ||
    publication.item.attemptId !== satisfactionAttemptId ||
    publication.item.registeredType !== "repository_snapshot" ||
    publication.item.role !== "primary" ||
    publication.item.snapshotBranch !== evidence.headBranch ||
    publication.item.snapshotHeadSha?.toLowerCase() !== evidence.submittedHeadSha.toLowerCase() ||
    review.projectId !== input.projectId ||
    review.taskId !== input.taskId ||
    review.resultId !== satisfactionResultId ||
    review.attemptId !== satisfactionAttemptId ||
    review.itemId !== publication.item.id ||
    review.decision !== "provider_merge" ||
    review.providerEventReceiptId !== evidence.receiptId ||
    review.resultPublicationId !== evidence.publicationId ||
    !(await providerReviewHasExactBinding(tx, receipt, review)) ||
    review.acceptedHeadSha?.toLowerCase() !== evidence.terminalHeadSha.toLowerCase() ||
    review.goalMergeSha?.toLowerCase() !== evidence.mergeCommitSha.toLowerCase() ||
    review.commandId !== evidence.reviewCommandId ||
    review.requestHash !== evidence.reviewRequestHash
  ) {
    throw new ResultRepositoryMergeSatisfactionError(
      "repository merge satisfaction conflicts with the frozen Result",
    );
  }
  if (!evidence.memberMerge) {
    if (review.documentPublication)
      throw new ResultRepositoryMergeSatisfactionError(
        "publication requires an exact member merge reservation",
      );
    return { decidedByUserId: null, documentPublication: null, receipt };
  }
  const [command] = await tx
    .select()
    .from(resultMemberMergeCommands)
    .where(eq(resultMemberMergeCommands.id, evidence.memberMerge.commandRowId))
    .for("update")
    .limit(1);
  if (
    !command ||
    !["pending", "reconciling", "committed"].includes(command.state) ||
    // `not_started`: the PR was already merged when the command first read it.
    !["not_started", "dispatched", "ambiguous"].includes(command.providerMutationState) ||
    command.projectId !== input.projectId ||
    command.taskId !== input.taskId ||
    command.resultId !== satisfactionResultId ||
    command.attemptId !== satisfactionAttemptId ||
    command.resultPublicationId !== evidence.publicationId ||
    command.actorUserId !== evidence.memberMerge.actorUserId ||
    command.commandId !== evidence.memberMerge.commandId ||
    command.requestHash !== evidence.memberMerge.requestHash ||
    !sameResultDocumentPublication(
      command.documentPublication,
      evidence.memberMerge.documentPublication,
    ) ||
    !sameResultDocumentPublication(review.documentPublication, command.documentPublication) ||
    command.provider !== evidence.provider ||
    command.prNumber !== evidence.prNumber ||
    command.branch !== evidence.headBranch ||
    command.submittedHeadSha.toLowerCase() !== evidence.submittedHeadSha.toLowerCase() ||
    (command.state === "committed" &&
      (command.reviewId !== evidence.reviewId ||
        command.acceptedHeadSha?.toLowerCase() !== evidence.terminalHeadSha.toLowerCase() ||
        command.mergeSha?.toLowerCase() !== evidence.mergeCommitSha.toLowerCase()))
  ) {
    throw new ResultRepositoryMergeSatisfactionError(
      "member merge satisfaction conflicts with the frozen command",
    );
  }
  if (command.documentPublication) {
    const preparation = await getResultDocumentPublicationProvider(
      command.documentPublication.provider,
    ).prepare(tx, {
      taskId: command.taskId,
      resultId: command.resultId,
      attemptId: command.attemptId,
      actorUserId: command.actorUserId,
      commandId: command.commandId,
      publication: command.documentPublication,
    });
    if (preparation.phase !== "consumed_resume")
      throw new ResultRepositoryMergeSatisfactionError(
        "member publication reservation is not consumed",
      );
  }
  return {
    decidedByUserId: command.actorUserId,
    documentPublication: command.documentPublication,
    receipt,
  };
}

const repositorySatisfiedEffectPayloadSchema = z
  .object({
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    resultId: z.string().min(1),
    attemptId: z.string().min(1),
    repositoryMergeRequired: z.literal(true),
    repositoryMerge: repositoryMergeSatisfactionSchema,
    proposalIds: z.array(z.string().min(1)),
    providerProposalIds: z.array(z.string().min(1)),
  })
  .loose();

/**
 * Lock one live effect lease and recheck the exact merge witness frozen in its
 * payload. This is the only authority that can carry an agent-owned provider
 * document write across the task's terminal lifecycle fact.
 */
export async function lockRepositorySatisfiedResultDocumentEffect(
  tx: Tx,
  ref: ResultDocumentEffectAuthorityRef,
  taskCycle: number,
  actorAgentId: number,
): Promise<boolean> {
  const lease = await lockActiveEffectLeaseForCommit(tx, {
    id: ref.effectId,
    leaseToken: ref.leaseToken,
  });
  if (lease.outcome !== "applied") return false;
  const effect = lease.effect;
  const payload = repositorySatisfiedEffectPayloadSchema.safeParse(effect.payload);
  if (
    effect.effectKind !== "result_document_apply" ||
    effect.taskId !== ref.taskId ||
    effect.target !== ref.attemptId ||
    effect.originCycle !== taskCycle ||
    !payload.success ||
    payload.data.projectId !== ref.projectId ||
    payload.data.taskId !== ref.taskId ||
    payload.data.resultId !== ref.resultId ||
    payload.data.attemptId !== ref.attemptId ||
    !payload.data.proposalIds.includes(ref.proposalId) ||
    !payload.data.providerProposalIds.includes(ref.proposalId) ||
    ref.commandId !== `result-document-apply:${ref.attemptId}:${ref.proposalId}`
  ) {
    return false;
  }
  const [owner] = await tx
    .select({ attemptState: resultAttempts.state, resultState: taskResults.state })
    .from(resultItems)
    .innerJoin(documentProposals, eq(documentProposals.id, resultItems.documentProposalId))
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultItems.attemptId))
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(
      and(
        eq(resultItems.attemptId, ref.attemptId),
        eq(resultItems.role, "primary"),
        eq(resultItems.registeredType, "document_proposal"),
        eq(resultItems.documentProposalId, ref.proposalId),
        eq(resultItems.documentId, ref.documentId),
        eq(documentProposals.taskId, ref.taskId),
        eq(documentProposals.createdByAgentId, actorAgentId),
        eq(documentProposals.state, "pending"),
        eq(resultAttempts.resultId, ref.resultId),
        eq(taskResults.currentAttemptId, ref.attemptId),
      ),
    )
    .for("share")
    .limit(1);
  if (owner?.attemptState !== "submitted" || owner.resultState !== "open") return false;
  const satisfaction = await bestEffortInSavepoint(
    tx,
    "result-document.repository-merge-satisfaction",
    (sp) =>
      assertResultRepositoryMergeSatisfactionInTransaction(sp, {
        projectId: ref.projectId,
        taskId: ref.taskId,
        resultId: ref.resultId,
        attemptId: ref.attemptId,
        satisfaction: payload.data.repositoryMerge,
      }),
    { isExpected: isRepositoryMergeSatisfactionRefusal },
  );
  return satisfaction.ok;
}
