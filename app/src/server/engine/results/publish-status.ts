/** Selected publication status. Unrelated document bindings never prove the chosen audience. */
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type {
  ResultDocumentPublicationRef,
  SlackCanvasPublicationRefusalCode,
} from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import {
  canvasSyncRequests,
  documentBindingWork,
  documentBindings,
  documentProposals,
  documentRevisions,
  resultAttempts,
  resultItems,
  resultReviews,
  slackCanvasPublishRequests,
  slackCanvasPublicationDocuments,
  slackCanvasBindingState,
  type DocumentBindingOrigin,
  type DocumentBindingState,
  type SlackCanvasMirrorStatus,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { readCanvasPublicationEvidence } from "@/server/integrations/slack/canvas-publication-proof";

export type ResultPublishStatus = "publishing" | "published" | "failed";

/** Mirror statuses that stay put until a human re-mirrors or edits, or never retry. */
const FAILED_MIRROR_STATUSES: ReadonlySet<SlackCanvasMirrorStatus> = new Set([
  "quarantined",
  "ambiguous_create",
  "abandoned",
  "overflow",
]);

export interface PublishBinding {
  id: string;
  documentId: string;
  origin: DocumentBindingOrigin;
  state: DocumentBindingState;
  appliedVersion: number | null;
  generation: number | null;
  mirrorStatus: SlackCanvasMirrorStatus | null;
  linkPending: boolean | null;
  createdAt: Date;
}

/**
 * An owned binding proves publication when its Canvas shows the accepted
 * revision or a later one, its link post is done, it has no provision work,
 * and it is live, or it is retiring, waiting on cleanup or removed after a
 * handoff to a successor binding of a higher generation.
 */
function bindingProvesPublication(
  binding: PublishBinding,
  siblings: readonly PublishBinding[],
  acceptedVersion: number,
  provisioning: ReadonlySet<string>,
): boolean {
  if (binding.origin !== "owned") return false;
  if (binding.appliedVersion === null || binding.appliedVersion < acceptedVersion) return false;
  if (binding.linkPending !== false || provisioning.has(binding.id)) return false;
  if (binding.state === "live") return true;
  if (
    binding.state !== "retiring" &&
    binding.state !== "cleanup_unavailable" &&
    binding.state !== "removed"
  ) {
    return false;
  }
  const generation = binding.generation;
  return (
    generation !== null &&
    siblings.some(
      (sibling) =>
        sibling.origin === "owned" &&
        sibling.generation !== null &&
        sibling.generation > generation,
    )
  );
}

/** Removed bindings take part only as handed-off proof, never as the current binding. */
function currentBinding(bindings: readonly PublishBinding[]): PublishBinding | null {
  const imported = bindings.find(
    (binding) => binding.origin === "imported" && binding.state !== "removed",
  );
  if (imported) return imported;
  let current: PublishBinding | null = null;
  for (const binding of bindings) {
    if (binding.origin !== "owned" || binding.state === "removed") continue;
    if (
      current === null ||
      (binding.generation ?? -1) > (current.generation ?? -1) ||
      ((binding.generation ?? -1) === (current.generation ?? -1) &&
        binding.createdAt > current.createdAt)
    ) {
      current = binding;
    }
  }
  return current;
}

export function deriveResultPublishStatus(input: {
  acceptedVersion: number | null;
  bindings: readonly PublishBinding[];
  provisioning: ReadonlySet<string>;
  publishRequestPending: boolean;
}): ResultPublishStatus {
  const current = currentBinding(input.bindings);
  if (current === null) return input.publishRequestPending ? "publishing" : "failed";
  if (
    current.origin === "owned" &&
    current.mirrorStatus !== null &&
    FAILED_MIRROR_STATUSES.has(current.mirrorStatus)
  ) {
    return "failed";
  }
  if (current.origin === "imported") return current.state === "live" ? "published" : "publishing";
  const acceptedVersion = input.acceptedVersion;
  if (
    acceptedVersion !== null &&
    input.bindings.some((binding) =>
      bindingProvesPublication(binding, input.bindings, acceptedVersion, input.provisioning),
    )
  ) {
    return "published";
  }
  return "publishing";
}

/** Read-only status for the exact consumed selection carried by the accepting review. */
export async function loadResultPublishStatuses(
  db: AppDb | Tx,
  attemptId: string,
): Promise<Map<string, ResultPublishStatus>> {
  const statuses = new Map<string, ResultPublishStatus>();
  const [review] = await db
    .select({ taskId: resultReviews.taskId, publication: resultReviews.documentPublication })
    .from(resultReviews)
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultReviews.attemptId))
    .where(
      and(
        eq(resultReviews.attemptId, attemptId),
        eq(resultReviews.state, "committed"),
        isNotNull(resultReviews.documentPublication),
        eq(resultAttempts.state, "accepted"),
      ),
    )
    .limit(1);
  if (!review?.publication || review.publication.provider !== "slack") return statuses;
  const [request] = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(
      and(
        eq(slackCanvasPublishRequests.id, review.publication.requestId),
        eq(slackCanvasPublishRequests.taskId, review.taskId),
        eq(slackCanvasPublishRequests.attemptId, attemptId),
        isNotNull(slackCanvasPublishRequests.consumedAt),
      ),
    );
  if (!request) return statuses;
  const acceptedRevisions = alias(documentRevisions, "accepted_revisions");
  const proposals = await db
    .select({
      documentId: documentProposals.documentId,
      documentProjectId: documentProposals.documentProjectId,
      appliedRevisionId: documentProposals.appliedRevisionId,
      acceptedVersion: acceptedRevisions.version,
    })
    .from(resultItems)
    .innerJoin(
      documentProposals,
      and(
        eq(documentProposals.documentId, resultItems.documentId),
        eq(documentProposals.id, resultItems.documentProposalId),
      ),
    )
    .leftJoin(acceptedRevisions, eq(acceptedRevisions.id, documentProposals.appliedRevisionId))
    .where(
      and(
        eq(resultItems.attemptId, attemptId),
        eq(resultItems.registeredType, "document_proposal"),
      ),
    );
  if (!proposals.length) return statuses;
  const associations = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(eq(slackCanvasPublicationDocuments.requestId, request.id));
  const appliedRevisions = alias(documentRevisions, "applied_revisions");
  const bindingIds = associations.flatMap((row) => (row.bindingId ? [row.bindingId] : []));
  const bindingRows = bindingIds.length
    ? await db
        .select({
          id: documentBindings.id,
          documentId: documentBindings.documentId,
          origin: documentBindings.origin,
          state: documentBindings.state,
          accountIntegrationId: documentBindings.accountIntegrationId,
          projectIntegrationId: documentBindings.projectIntegrationId,
          providerScopeId: documentBindings.providerScopeId,
          appliedVersion: appliedRevisions.version,
          generation: slackCanvasBindingState.generation,
          mirrorStatus: slackCanvasBindingState.mirrorStatus,
          linkPending: slackCanvasBindingState.linkPending,
          createdAt: documentBindings.createdAt,
        })
        .from(documentBindings)
        .leftJoin(
          slackCanvasBindingState,
          and(
            eq(slackCanvasBindingState.bindingId, documentBindings.id),
            eq(slackCanvasBindingState.projectId, documentBindings.projectId),
          ),
        )
        .leftJoin(
          appliedRevisions,
          and(
            eq(appliedRevisions.id, documentBindings.appliedDocumentRevisionId),
            eq(appliedRevisions.documentId, documentBindings.documentId),
          ),
        )
        .where(inArray(documentBindings.id, bindingIds))
    : [];
  const pending = await db
    .select({ documentId: canvasSyncRequests.documentId })
    .from(canvasSyncRequests)
    .where(
      and(
        eq(canvasSyncRequests.publicationRequestId, request.id),
        eq(canvasSyncRequests.reason, "publish"),
      ),
    );
  const provision = bindingIds.length
    ? await db
        .select({ bindingId: documentBindingWork.bindingId })
        .from(documentBindingWork)
        .where(
          and(
            inArray(documentBindingWork.bindingId, bindingIds),
            eq(documentBindingWork.workKind, "provision"),
          ),
        )
    : [];
  const provisioning = new Set(provision.map((row) => row.bindingId));
  for (const proposal of proposals) {
    const association = associations.find((row) => row.documentId === proposal.documentId);
    if (association?.refusalCode) {
      statuses.set(proposal.documentId, "failed");
      continue;
    }
    if (!association) {
      statuses.set(proposal.documentId, "failed");
      continue;
    }
    const bindings: PublishBinding[] = bindingRows.flatMap((binding) =>
      binding.id === association.bindingId &&
      binding.documentId === proposal.documentId &&
      binding.accountIntegrationId === association.installation.accountIntegrationId &&
      binding.projectIntegrationId === association.installation.projectIntegrationId &&
      binding.providerScopeId === association.providerScopeId &&
      association.appliedRevisionId === proposal.appliedRevisionId
        ? [{ ...binding, documentId: proposal.documentId }]
        : [],
    );
    const derived = deriveResultPublishStatus({
      acceptedVersion: proposal.acceptedVersion,
      bindings,
      provisioning,
      publishRequestPending: pending.some((row) => row.documentId === proposal.documentId),
    });
    if (derived === "failed") {
      statuses.set(proposal.documentId, "failed");
      continue;
    }
    const evidence = await readCanvasPublicationEvidence(db, {
      taskId: review.taskId,
      attemptId,
      documentId: proposal.documentId,
      documentProjectId: proposal.documentProjectId,
      documentPublication: review.publication,
    });
    statuses.set(
      proposal.documentId,
      evidence.confirmedPublicationProof ? "published" : "publishing",
    );
  }
  return statuses;
}

/** Durable refusal of the exact consumed selection, never a heuristic from another Canvas. */
export async function loadResultPublishFailures(
  db: AppDb | Tx,
  attemptId: string,
): Promise<
  Map<
    string,
    {
      failureReason: SlackCanvasPublicationRefusalCode;
      documentPublication: ResultDocumentPublicationRef;
    }
  >
> {
  const failures = new Map<
    string,
    {
      failureReason: SlackCanvasPublicationRefusalCode;
      documentPublication: ResultDocumentPublicationRef;
    }
  >();
  const [review] = await db
    .select({ taskId: resultReviews.taskId, publication: resultReviews.documentPublication })
    .from(resultReviews)
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultReviews.attemptId))
    .where(
      and(
        eq(resultReviews.attemptId, attemptId),
        eq(resultReviews.state, "committed"),
        eq(resultAttempts.state, "accepted"),
        isNotNull(resultReviews.documentPublication),
      ),
    )
    .limit(1);
  if (!review?.publication || review.publication.provider !== "slack") return failures;
  const rows = await db
    .select({
      documentId: slackCanvasPublicationDocuments.documentId,
      reason: slackCanvasPublicationDocuments.refusalCode,
    })
    .from(slackCanvasPublicationDocuments)
    .innerJoin(
      slackCanvasPublishRequests,
      eq(slackCanvasPublishRequests.id, slackCanvasPublicationDocuments.requestId),
    )
    .where(
      and(
        eq(slackCanvasPublishRequests.id, review.publication.requestId),
        eq(slackCanvasPublishRequests.taskId, review.taskId),
        eq(slackCanvasPublishRequests.attemptId, attemptId),
        isNotNull(slackCanvasPublishRequests.consumedAt),
        isNotNull(slackCanvasPublicationDocuments.refusalCode),
      ),
    );
  for (const row of rows)
    if (row.reason)
      failures.set(row.documentId, {
        failureReason: row.reason,
        documentPublication: review.publication,
      });
  return failures;
}

/** Only a currently authorized, confirmed selected-audience publication exposes its live URL. */
export async function loadResultPublishedCanvasUrls(
  db: AppDb | Tx,
  attemptId: string,
): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  const rows = await db
    .select({ association: slackCanvasPublicationDocuments, request: slackCanvasPublishRequests })
    .from(slackCanvasPublishRequests)
    .innerJoin(
      slackCanvasPublicationDocuments,
      eq(slackCanvasPublicationDocuments.requestId, slackCanvasPublishRequests.id),
    )
    .where(
      and(
        eq(slackCanvasPublishRequests.attemptId, attemptId),
        isNotNull(slackCanvasPublishRequests.consumedAt),
      ),
    );
  for (const { association, request } of rows) {
    const { confirmedPublicationProof: proof } = await readCanvasPublicationEvidence(db, {
      taskId: request.taskId,
      attemptId,
      documentId: association.documentId,
      documentProjectId: association.documentProjectId,
      documentPublication: { provider: "slack", requestId: request.id },
    });
    if (proof)
      urls.set(
        association.documentId,
        `https://app.slack.com/docs/${encodeURIComponent(request.snapshot.installation.externalWorkspaceId)}/${encodeURIComponent(proof.canvasId)}`,
      );
  }
  return urls;
}
