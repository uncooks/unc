import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  canvasSyncRequests,
  documentBindings,
  documentBindingWork,
  documents,
  externalIdentities,
  integrationEntities,
  integrationOutbox,
  resultReviews,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
  taskAttachments,
} from "@/server/db/schema";
import { readCoreFixtureChannels, readCoreFixtureEvidence } from "./core-channel-fixture";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { readCanvasMirror } from "@/server/integrations/slack/canvas-binding-state";
import {
  inspectEnvGatedSlackCanvasEvidence,
  registerEnvGatedSlackFakeBinding,
} from "@/server/integrations/slack/client";
import { readAccessOps } from "@/server/integrations/provider-sync-storage";
import { readCanvasPublicationEvidence } from "@/server/integrations/slack/canvas-publication-proof";
import { loadResultPublishStatuses } from "@/server/engine/results/publish-status";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";

export const slackCanvasMirrorInspectionInputSchema = z.strictObject({
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  documentId: z.string().min(1),
  integrationId: z.string().min(1),
  requestId: z.uuid().optional(),
});
function missing(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "Canvas fixture relationship not found" });
}

/** Read-only exact selection and provider evidence; no pending operation proves delivery. */
export async function inspectSlackCanvasMirrorForE2e(
  db: AppDb,
  raw: z.infer<typeof slackCanvasMirrorInspectionInputSchema>,
  userId: string,
) {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
    throw new TRPCError({ code: "FORBIDDEN", message: "Capstone E2E-only endpoint" });
  const input = slackCanvasMirrorInspectionInputSchema.parse(raw);
  const project = await getProjectForUser(db, userId, input.projectId);
  await assertAdminOfAccount(db, userId, project.accountId);
  const context = await loadSlackBindingContext(db, {
    projectId: input.projectId,
    bindingId: input.integrationId,
  });
  if (context?.integration.teardownPendingAt !== null || context.binding.teardownPendingAt !== null)
    missing();
  const scope = { ...input, accountId: project.accountId, userId };
  const owned = await readCoreFixtureChannels(db, scope);
  if (!owned || owned.binding.accountIntegrationId !== context.integration.id) missing();
  const channels = owned.channels;
  const channelIds = channels.map((channel) => channel.id);
  const [document] = await db
    .select({ id: documents.id, taskId: documents.taskId, sourceTaskId: documents.sourceTaskId })
    .from(documents)
    .where(and(eq(documents.id, input.documentId), eq(documents.projectId, input.projectId)));
  if (!document) missing();
  // Native Library placement preserves the exact original task without adding an attachment.
  const relatedToTask = document.taskId === input.taskId || document.sourceTaskId === input.taskId;
  // Without an explicit selection, inspect the accepting review's exact reference, never a latest draft.
  const [review] = await db
    .select({ publication: resultReviews.documentPublication })
    .from(resultReviews)
    .where(
      and(
        eq(resultReviews.taskId, input.taskId),
        eq(resultReviews.state, "committed"),
        isNotNull(resultReviews.documentPublication),
      ),
    )
    .orderBy(desc(resultReviews.createdAt), desc(resultReviews.id))
    .limit(1);
  const requestId =
    input.requestId ??
    (review?.publication?.provider === "slack" ? review.publication.requestId : undefined);
  const [request] = requestId
    ? await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(
          and(
            eq(slackCanvasPublishRequests.id, requestId),
            eq(slackCanvasPublishRequests.accountId, project.accountId),
            eq(slackCanvasPublishRequests.projectId, project.id),
            eq(slackCanvasPublishRequests.taskId, input.taskId),
            inArray(slackCanvasPublishRequests.selectedDestinationTaskChannelId, channelIds),
          ),
        )
    : [];
  if (
    requestId &&
    (!request ||
      request.actorUserId !== userId ||
      request.snapshot.installation.accountIntegrationId !== context.integration.id ||
      request.snapshot.installation.projectIntegrationId !== context.binding.id ||
      request.snapshot.installation.externalWorkspaceId !==
        context.integration.externalWorkspaceId ||
      !request.snapshot.documents.some(
        (target) =>
          target.documentId === input.documentId && target.documentProjectId === input.projectId,
      ))
  )
    missing();
  const [association] = request
    ? await db
        .select()
        .from(slackCanvasPublicationDocuments)
        .where(
          and(
            eq(slackCanvasPublicationDocuments.requestId, request.id),
            eq(slackCanvasPublicationDocuments.accountId, project.accountId),
            eq(slackCanvasPublicationDocuments.hostTaskId, input.taskId),
            eq(slackCanvasPublicationDocuments.documentId, input.documentId),
            eq(slackCanvasPublicationDocuments.documentProjectId, input.projectId),
          ),
        )
    : [];
  if (
    request &&
    (!association ||
      association.installation.accountIntegrationId !== context.integration.id ||
      association.installation.projectIntegrationId !== context.binding.id ||
      association.destination.id !== request.selectedDestinationTaskChannelId)
  )
    missing();
  const [attachment] =
    !relatedToTask && !association
      ? await db
          .select({ id: taskAttachments.id })
          .from(taskAttachments)
          .where(
            and(
              eq(taskAttachments.accountId, project.accountId),
              eq(taskAttachments.taskId, input.taskId),
              eq(taskAttachments.taskProjectId, input.projectId),
              eq(taskAttachments.documentId, input.documentId),
              eq(taskAttachments.sourceProjectId, input.projectId),
              activeDocumentTaskAttachmentSql(taskAttachments),
            ),
          )
      : [];
  if (!relatedToTask && !association && !attachment) missing();
  const [binding] = await db
    .select()
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.accountId, project.accountId),
        eq(documentBindings.projectId, input.projectId),
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.accountIntegrationId, context.integration.id),
        eq(documentBindings.projectIntegrationId, context.binding.id),
        association?.bindingId
          ? eq(documentBindings.id, association.bindingId)
          : ne(documentBindings.state, "removed"),
      ),
    )
    .orderBy(desc(documentBindings.createdAt), desc(documentBindings.id))
    .limit(1);
  const [entity] =
    binding?.integrationEntityId && binding.providerScopeId
      ? await db
          .select({ canvasId: integrationEntities.externalId })
          .from(integrationEntities)
          .where(
            and(
              eq(integrationEntities.id, binding.integrationEntityId),
              eq(integrationEntities.accountId, project.accountId),
              eq(integrationEntities.providerScopeId, binding.providerScopeId),
              eq(integrationEntities.entityKind, "document"),
            ),
          )
      : [];
  const read = await readCanvasMirror(db, input.documentId);
  const mirror = read.mirror?.bindingId === binding?.id ? read.mirror : null;
  const [refresh] = binding
    ? await db
        .select()
        .from(documentBindingWork)
        .where(
          and(
            eq(documentBindingWork.projectId, input.projectId),
            eq(documentBindingWork.bindingId, binding.id),
            eq(documentBindingWork.workKind, "reconcile"),
          ),
        )
    : [];
  const canvasId = entity?.canvasId ?? mirror?.canvasId ?? null;
  const identities = await db
    .select({ externalUserId: externalIdentities.externalUserId })
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, project.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
        eq(externalIdentities.userId, userId),
      ),
    );
  const userIds = new Set(identities.map((identity) => identity.externalUserId));
  const visible = (principal: { kind: string; id: string }) =>
    principal.kind === "channel"
      ? channels.some((channel) => channel.coordinates.channel === principal.id)
      : principal.kind === "user" && userIds.has(principal.id);
  if (association && !visible(association.principal)) missing();
  const accessOps = binding
    ? await readAccessOps(db, { projectId: input.projectId, bindingId: binding.id })
    : [];
  const receipts = accessOps.filter(
    ({ receipt }) =>
      receipt.accountId === project.accountId &&
      receipt.accountIntegrationId === context.integration.id &&
      receipt.projectIntegrationId === context.binding.id &&
      receipt.providerScopeId === binding?.providerScopeId &&
      receipt.integrationEntityId === binding.integrationEntityId &&
      receipt.target === canvasId &&
      receipt.principalKind !== null &&
      receipt.principalId !== null &&
      visible({ kind: receipt.principalKind, id: receipt.principalId }),
  );
  const evidence = request
    ? await readCanvasPublicationEvidence(db, {
        taskId: input.taskId,
        attemptId: request.attemptId,
        documentId: input.documentId,
        documentProjectId: input.projectId,
        documentPublication: { provider: "slack", requestId: request.id },
      })
    : null;
  const bindingMatches = evidence?.bindingMatches ?? false;
  const outbox = association?.linkReceipt
    ? await db
        .select({
          id: integrationOutbox.id,
          status: integrationOutbox.status,
          providerMessageId: integrationOutbox.providerMessageId,
          sentAt: integrationOutbox.sentAt,
        })
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, project.accountId),
            eq(integrationOutbox.projectId, input.projectId),
            eq(integrationOutbox.taskId, input.taskId),
            eq(integrationOutbox.channelId, association.linkReceipt.channelId),
            inArray(integrationOutbox.channelId, channelIds),
            eq(integrationOutbox.providerMessageId, association.linkReceipt.providerMessageId),
            inArray(integrationOutbox.op, ["post", "create_root"]),
            eq(integrationOutbox.subjectKind, "task_channel"),
            eq(integrationOutbox.destination, {
              provider: association.destination.provider,
              kind: association.destination.kind,
              connection: {
                accountId: project.accountId,
                provider: "slack",
                connectionKey: context.integration.id,
              },
              coordinates: association.destination.coordinates,
              logicalKey: association.destination.logicalKey,
            }),
          ),
        )
    : [];
  const confirmedLink = Boolean(evidence?.confirmedLinkReceipt);
  const [syncRequest] = await db
    .select({ id: canvasSyncRequests.id })
    .from(canvasSyncRequests)
    .where(
      and(
        eq(canvasSyncRequests.documentId, input.documentId),
        eq(canvasSyncRequests.projectId, input.projectId),
        request ? eq(canvasSyncRequests.publicationRequestId, request.id) : undefined,
      ),
    )
    .limit(1);
  const statuses =
    request &&
    review?.publication?.provider === "slack" &&
    review.publication.requestId === request.id
      ? await loadResultPublishStatuses(db, request.attemptId)
      : null;
  const coreEvidence = await readCoreFixtureEvidence(db, scope);
  if (!coreEvidence) missing();
  // All relationship and visibility gates precede access to the fake workspace.
  registerEnvGatedSlackFakeBinding(context.binding.id, context.integration.id);
  const fake = canvasId
    ? inspectEnvGatedSlackCanvasEvidence(context.integration.id, canvasId)
    : null;
  const granted = (mirror?.grantedPrincipals ?? []).filter(visible);
  const source = channels.find((channel) => channel.id === mirror?.refId);
  return {
    generation: mirror?.generation ?? null,
    status: mirror?.status ?? null,
    mirroredVersion: mirror?.mirroredVersion ?? null,
    hasCanvas: canvasId !== null,
    degraded: mirror !== null && mirror.status !== "active" && mirror.status !== "provisioning",
    grantedPrincipalKinds: granted.map((principal) => principal.kind),
    grantedToSourceChannel:
      typeof source?.coordinates.channel === "string" &&
      granted.some(
        (principal) => principal.kind === "channel" && principal.id === source.coordinates.channel,
      ),
    linkPending: mirror?.linkPending === true,
    pendingOperation: mirror?.pendingOperation ?? null,
    refreshPending: refresh !== undefined,
    syncRequested: syncRequest !== undefined,
    refreshWrittenAt: refresh?.writtenAt?.toISOString() ?? null,
    nextAttemptAt: refresh?.nextAttemptAt?.toISOString() ?? null,
    leasePresent: refresh !== undefined && refresh.leaseToken !== null,
    leaseExpiresAt: refresh?.leaseExpiresAt?.getTime() ?? null,
    targetVersion: refresh?.targetVersion ?? null,
    coreOnly: coreEvidence,
    binding: binding
      ? {
          id: binding.id,
          state: binding.state,
          origin: binding.origin,
          desiredRevisionId: binding.desiredDocumentRevisionId,
          appliedRevisionId: binding.appliedDocumentRevisionId,
        }
      : null,
    publication:
      request && association
        ? {
            requestId: request.id,
            consumed: request.consumedAt !== null,
            associationId: association.id,
            destinationChannelId: association.destination.id,
            appliedRevisionId: association.appliedRevisionId,
            refusalCode: association.refusalCode,
            bindingMatches,
            selectedAccessConfirmed: evidence?.selectedAccessConfirmed ?? false,
            status: statuses?.get(input.documentId) ?? null,
            linkReceiptOutboxConfirmed: confirmedLink,
            confirmedPublicationProof: evidence?.confirmedPublicationProof ?? null,
            // A missing callback receipt is missing evidence, not a queued or delivered link.
            linkReceiptPresent: association.linkReceipt !== null,
          }
        : null,
    accessReceipts: receipts.map(({ receipt, status }) => ({
      id: receipt.id,
      status,
      generation: receipt.accessGeneration,
      intent: receipt.accessIntent,
      ordinal: receipt.accessOrdinal,
      principalKind: receipt.principalKind,
      principalId: receipt.principalId,
    })),
    noticeOutbox: outbox.map((row) => ({
      id: row.id,
      status: row.status,
      sentAt: row.sentAt,
      providerMessageIdPresent: row.providerMessageId !== null,
      confirmed: evidence?.confirmedLinkReceipt?.outboxId === row.id,
    })),
    fakeSlack: {
      canvasCreateCount: fake?.creates ?? 0,
      canvasEditCount: fake?.edits ?? 0,
      canvasReadCount: fake?.reads ?? 0,
      canvasInfoReadCount: fake?.infoReads ?? 0,
      canvasDeleteCount: fake?.deletes ?? 0,
      canvasGrantCount:
        fake?.accessCalls.filter((call) => call.operation === "set" && visible(call.principal))
          .length ?? 0,
      canvasRevokeCount:
        fake?.accessCalls.filter((call) => call.operation === "delete" && visible(call.principal))
          .length ?? 0,
      linkPostCount: confirmedLink ? 1 : 0,
      accessCalls: fake?.accessCalls.filter((call) => visible(call.principal)) ?? [],
      grantedPrincipals: fake?.grantedPrincipals.filter((grant) => visible(grant.principal)) ?? [],
    },
  };
}
