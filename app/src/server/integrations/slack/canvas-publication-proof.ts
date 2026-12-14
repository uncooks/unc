import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type {
  ResultDocumentPublicationRef,
  SlackCanvasPublicationPrincipal,
} from "@/server/db/json-types";
import {
  documentBindings,
  documentBindingWork,
  documentRevisions,
  integrationEntities,
  integrationOutbox,
  resultAttempts,
  resultReviews,
  slackCanvasBindingState,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
} from "@/server/db/schema";
import type { AccessPrincipal, SyncDb } from "../provider-sync-storage";
import { registeredNoticeCleanupKey } from "../outbound/notice-cleanup";
import { readCanvasAccessState } from "./canvas-access-entitlements";
import {
  CANVAS_LINK_DELETE_NOTICE_KIND,
  canvasNoticeDataSchema,
  readConfirmedCanvasLinkReceipt,
} from "./canvas-notices";
import { slackCanvasChannelAuthorityMatches, snapshotSlackCanvasChannel } from "./canvas-authority";

export interface CanvasPublicationProof {
  documentPublication: ResultDocumentPublicationRef;
  associationId: string;
  documentId: string;
  documentProjectId: string;
  appliedRevisionId: string;
  bindingId: string;
  bindingGeneration: number;
  canvasId: string;
  selectedPrincipal: SlackCanvasPublicationPrincipal;
  outboxId: string;
  channelId: string;
  providerMessageId: string;
  destinationAccountIntegrationId: string;
}

export interface CanvasPublicationEvidence {
  bindingMatches: boolean;
  selectedAccessConfirmed: boolean;
  confirmedLinkReceipt: Awaited<ReturnType<typeof readConfirmedCanvasLinkReceipt>>;
  confirmedPublicationProof: CanvasPublicationProof | null;
}

const samePrincipal = (left: AccessPrincipal, right: AccessPrincipal) =>
  left.kind === right.kind && left.id === right.id;

/** Current selected-audience proof, not a historical binding or an independent sharing reason. */
export async function readCanvasPublicationEvidence(
  db: SyncDb,
  input: {
    taskId: string;
    attemptId: string;
    documentId: string;
    documentProjectId: string;
    documentPublication: ResultDocumentPublicationRef;
  },
): Promise<CanvasPublicationEvidence> {
  const evidence: CanvasPublicationEvidence = {
    bindingMatches: false,
    selectedAccessConfirmed: false,
    confirmedLinkReceipt: null,
    confirmedPublicationProof: null,
  };
  if (input.documentPublication.provider !== "slack") return evidence;
  const [review] = await db
    .select({ resultId: resultReviews.resultId })
    .from(resultReviews)
    .innerJoin(resultAttempts, eq(resultAttempts.id, resultReviews.attemptId))
    .where(
      and(
        eq(resultReviews.taskId, input.taskId),
        eq(resultReviews.attemptId, input.attemptId),
        eq(resultReviews.state, "committed"),
        eq(resultAttempts.state, "accepted"),
        eq(resultReviews.documentPublication, input.documentPublication),
      ),
    )
    .limit(1);
  if (!review) return evidence;
  const [request] = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(
      and(
        eq(slackCanvasPublishRequests.id, input.documentPublication.requestId),
        eq(slackCanvasPublishRequests.taskId, input.taskId),
        eq(slackCanvasPublishRequests.attemptId, input.attemptId),
        eq(slackCanvasPublishRequests.resultId, review.resultId),
        isNotNull(slackCanvasPublishRequests.consumedAt),
      ),
    );
  if (!request) return evidence;
  const [association] = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      and(
        eq(slackCanvasPublicationDocuments.requestId, request.id),
        eq(slackCanvasPublicationDocuments.accountId, request.accountId),
        eq(slackCanvasPublicationDocuments.hostTaskId, input.taskId),
        eq(slackCanvasPublicationDocuments.documentId, input.documentId),
        eq(slackCanvasPublicationDocuments.documentProjectId, input.documentProjectId),
      ),
    );
  if (!association) return evidence;
  // Retained link identity is factual even after its selected authority is withdrawn.
  evidence.confirmedLinkReceipt = await readConfirmedCanvasLinkReceipt(db, association.id);
  if (
    association.refusalCode ||
    !association.bindingId ||
    !association.appliedRevisionId ||
    association.bindingGeneration === null
  )
    return evidence;
  const applied = alias(documentRevisions, "publication_binding_applied");
  const [row] = await db
    .select({
      binding: documentBindings,
      mirror: slackCanvasBindingState,
      canvasId: integrationEntities.externalId,
      appliedVersion: applied.version,
    })
    .from(documentBindings)
    .innerJoin(
      slackCanvasBindingState,
      and(
        eq(slackCanvasBindingState.bindingId, documentBindings.id),
        eq(slackCanvasBindingState.projectId, documentBindings.projectId),
      ),
    )
    .innerJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.accountId, documentBindings.accountId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
        eq(integrationEntities.entityKind, "document"),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .leftJoin(
      applied,
      and(
        eq(applied.id, documentBindings.appliedDocumentRevisionId),
        eq(applied.documentId, input.documentId),
        eq(applied.projectId, input.documentProjectId),
      ),
    )
    .where(
      and(
        eq(documentBindings.id, association.bindingId),
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.projectId, input.documentProjectId),
        eq(documentBindings.accountId, association.accountId),
        eq(documentBindings.providerScopeId, association.providerScopeId),
        eq(documentBindings.accountIntegrationId, association.installation.accountIntegrationId),
        eq(documentBindings.projectIntegrationId, association.installation.projectIntegrationId),
        eq(slackCanvasBindingState.generation, association.bindingGeneration),
        eq(documentBindings.origin, "owned"),
        eq(documentBindings.state, "live"),
      ),
    );
  if (!row) return evidence;
  evidence.bindingMatches = true;
  const state = await readCanvasAccessState(db, row.binding, row.canvasId);
  const reason = state.entitlements.reasons.find(
    (candidate) =>
      candidate.grant &&
      candidate.channel.status === "active" &&
      candidate.channel.id === request.selectedDestinationTaskChannelId &&
      candidate.publication?.request.id === request.id &&
      candidate.publication.association.id === association.id &&
      candidate.publication.association.appliedRevisionId === association.appliedRevisionId &&
      candidate.publication.association.bindingId === row.binding.id &&
      candidate.publication.association.bindingGeneration === row.mirror.generation &&
      samePrincipal(candidate.principal, association.principal),
  );
  if (!reason || !state.inventory.authorizingBindingIds.includes(row.binding.id)) return evidence;
  // The canonical resolver proves physical effects across bindings and lineage generations.
  evidence.selectedAccessConfirmed = state.inventory.effectiveAccess.some(
    (access) =>
      access.confirmed &&
      access.accountId === row.binding.accountId &&
      access.accountIntegrationId === row.binding.accountIntegrationId &&
      access.providerScopeId === row.binding.providerScopeId &&
      access.target === row.canvasId &&
      samePrincipal(access.principal, reason.principal),
  );
  const desired = (principal: AccessPrincipal) =>
    state.entitlements.desired.some((current) => samePrincipal(current, principal));
  const cleanupPending =
    state.inventory.effectiveAccess.some(
      (access) => (access.outstanding || access.unresolved) && !desired(access.principal),
    ) ||
    state.inventory.readyGrants.some(
      (op) =>
        !state.entitlements.desired.some(
          (principal) =>
            principal.kind === op.receipt.principalKind && principal.id === op.receipt.principalId,
        ),
    ) ||
    state.inventory.contentOperations.some(
      (op) =>
        op.receipt.target === row.canvasId &&
        op.receipt.operation === "delete" &&
        (op.status === "ready" || op.status === "dispatch_unknown"),
    );
  const [accepted] = await db
    .select({ version: documentRevisions.version })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.id, association.appliedRevisionId),
        eq(documentRevisions.documentId, input.documentId),
        eq(documentRevisions.projectId, input.documentProjectId),
      ),
    );
  const [provision] = await db
    .select({ id: documentBindingWork.id })
    .from(documentBindingWork)
    .where(
      and(
        eq(documentBindingWork.projectId, input.documentProjectId),
        eq(documentBindingWork.bindingId, row.binding.id),
        eq(documentBindingWork.workKind, "provision"),
      ),
    )
    .limit(1);
  const link = evidence.confirmedLinkReceipt;
  const [notice] = link
    ? await db
        .select({ payload: integrationOutbox.payload })
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, link.outboxId))
        .limit(1)
    : [];
  const noticeData = canvasNoticeDataSchema.safeParse(notice?.payload.notice?.data);
  const linkAuthorityCurrent =
    noticeData.success &&
    noticeData.data.reasonKey === reason.key &&
    isDeepStrictEqual(noticeData.data.installation, request.snapshot.installation) &&
    slackCanvasChannelAuthorityMatches(
      noticeData.data.channel,
      snapshotSlackCanvasChannel(reason.channel),
    );
  const [linkCleanup] = link
    ? await db
        .select({ id: integrationOutbox.id })
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, request.accountId),
            eq(
              integrationOutbox.idempotencyKey,
              registeredNoticeCleanupKey(CANVAS_LINK_DELETE_NOTICE_KIND, link.outboxId),
            ),
            inArray(integrationOutbox.status, ["pending", "sending", "unconfirmed", "failed"]),
          ),
        )
        .limit(1)
    : [];
  if (
    !evidence.selectedAccessConfirmed ||
    cleanupPending ||
    !accepted ||
    provision ||
    row.appliedVersion === null ||
    row.appliedVersion < accepted.version ||
    row.mirror.conversionPhase !== "editable" ||
    row.mirror.mirrorStatus !== "active" ||
    !link ||
    !linkAuthorityCurrent ||
    linkCleanup ||
    link.canvasId !== row.canvasId ||
    link.bindingId !== row.binding.id ||
    link.bindingGeneration !== row.mirror.generation ||
    link.channelId !== reason.channel.id ||
    link.destinationAccountIntegrationId !== association.installation.accountIntegrationId
  )
    return evidence;
  evidence.confirmedPublicationProof = {
    documentPublication: input.documentPublication,
    associationId: association.id,
    documentId: input.documentId,
    documentProjectId: input.documentProjectId,
    appliedRevisionId: association.appliedRevisionId,
    bindingId: row.binding.id,
    bindingGeneration: row.mirror.generation,
    canvasId: row.canvasId,
    selectedPrincipal: association.principal,
    outboxId: link.outboxId,
    channelId: link.channelId,
    providerMessageId: link.providerMessageId,
    destinationAccountIntegrationId: link.destinationAccountIntegrationId,
  };
  return evidence;
}
