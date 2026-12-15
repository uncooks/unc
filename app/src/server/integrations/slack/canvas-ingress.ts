import { armCanvasImportsInTransaction, extractSlackCanvasRefs } from "./canvas-import";
import { slackAuthoredReferenceText } from "./blocks";
import { and, eq, inArray } from "drizzle-orm";
import { isJsonObject } from "@/lib/json-value";
import { integrationInbox, integrationInboxDeliveries, taskChannels } from "@/server/db/schema";
import { prepareDirectHumanDocumentRefsInTransaction } from "@/server/engine/document-ref-ingress";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";
import type { Tx } from "@/server/task-state/tx";
import type {
  HumanDocumentIngressInput,
  HumanDocumentIngressContribution,
  InboxOccurrence,
} from "../routing/registry";
import type { HumanDocumentMentionInput } from "../provider-registry";
import { RoutingDeferred, RoutingRefusal } from "../routing/settlement";
import { slackCoordinatesSchema, slackRoutingPayloadSchema } from "./routing-types";
import {
  freezeSlackCanvasSourceAuthority,
  readSlackCanvasChannelAuthority,
} from "./canvas-authority";
import { loadSlackBindingContext } from "./access";
import { requestCanvasSync } from "./canvas-sync-requests";

/** Effective subject projections may carry edits; only the delivery's inbox is provenance. */
export async function readOriginalCanvasIngress(
  tx: Tx,
  input: { inbox: InboxOccurrence; deliveryId: string; taskId: string },
) {
  const [row] = await tx
    .select({ inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(eq(integrationInboxDeliveries.id, input.deliveryId))
    .limit(1);
  const original = row?.inbox;
  if (
    !original ||
    original.id !== input.inbox.id ||
    original.provider !== "slack" ||
    original.accountId !== input.inbox.accountId ||
    original.connectionKey !== input.inbox.connectionKey ||
    original.subjectKey !== input.inbox.subjectKey ||
    original.actor.providerUserId !== input.inbox.actor.providerUserId
  )
    throw new RoutingRefusal("document_ingress_provenance_changed");
  if (
    original.eventClass !== "fresh" ||
    original.isDelete ||
    original.actor.isBot ||
    original.actor.machine ||
    !original.actor.providerUserId
  )
    return null;
  const parsed = slackRoutingPayloadSchema.safeParse(original.payload);
  if (!parsed.success) return null;
  const message = parsed.data.message;
  if (message === undefined || !isJsonObject(message)) return null;
  const refs = await prepareDirectHumanDocumentRefsInTransaction(tx, {
    kind: "direct_human_message",
    taskId: input.taskId,
    normalizedText: slackAuthoredReferenceText({
      text: typeof message.text === "string" ? message.text : undefined,
      blocks: message.blocks,
    }),
    urlPolicy: getExternalDocumentUrlPolicy(),
  });
  return {
    original,
    message,
    originalDocumentIds: [...new Set(refs.documents.map((document) => document.documentId))],
  };
}

/** Runs only after core admission and source-channel attachment; it never takes late authority locks. */
export async function contributeSlackHumanDocumentIngress(
  tx: Tx,
  input: HumanDocumentIngressInput,
): Promise<HumanDocumentIngressContribution> {
  if (input.mode !== "message") return {};
  const source = await readOriginalCanvasIngress(tx, input);
  if (!source) return {};
  const payload = slackRoutingPayloadSchema.parse(source.original.payload);
  if (!payload.channelId || !payload.ts || input.sourceChannelIds.length === 0) return {};
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, input.taskId),
        inArray(taskChannels.id, [...input.sourceChannelIds]),
      ),
    );
  const candidates = channels.filter((channel) => {
    const coordinates = slackCoordinatesSchema.safeParse(channel.coordinates);
    return (
      channel.provider === "slack" &&
      channel.status !== "closed" &&
      coordinates.success &&
      coordinates.data.installationId === source.original.connectionKey &&
      coordinates.data.channel === payload.channelId &&
      (payload.channelType === "im" ||
        coordinates.data.thread_ts === (payload.threadTs ?? payload.ts))
    );
  });
  if (candidates.length === 0) return {};
  if (candidates.length !== 1) throw new RoutingRefusal("canvas_source_ambiguous");
  const channel = candidates[0];
  if (!channel) return {};
  if (channel.status !== "active") throw new RoutingDeferred("canvas_source_pending");
  const authority = await readSlackCanvasChannelAuthority(tx, {
    taskId: input.taskId,
    channelId: channel.id,
    actorUserId: input.userId,
  });
  if (
    !authority ||
    authority.installation.accountIntegrationId !== source.original.connectionKey ||
    authority.installation.accountId !== source.original.accountId ||
    authority.actorExternalUserId !== source.original.actor.providerUserId
  )
    return {};
  const context = await loadSlackBindingContext(tx, {
    bindingId: authority.installation.projectIntegrationId,
    projectId: authority.installation.projectId,
  });
  if (!context) return {};
  const sourceAuthority = freezeSlackCanvasSourceAuthority(authority, {
    inboxId: source.original.id,
    deliveryId: input.deliveryId,
    externalUserId: source.original.actor.providerUserId,
  });
  await armCanvasImportsInTransaction(tx, {
    context,
    hostTaskId: input.taskId,
    requestedByUserId: input.userId,
    requesterExternalUserId: source.original.actor.providerUserId,
    sourceRefId: null,
    sourceAuthority,
    channelId: payload.channelId,
    messageTs: payload.ts,
    threadTs: payload.threadTs ?? payload.ts,
    refs: extractSlackCanvasRefs(
      {
        blocks: source.message.blocks,
        text: typeof source.message.text === "string" ? source.message.text : null,
      },
      authority.installation.externalWorkspaceId,
    ),
  });
  return {
    documentMention: { provider: "slack", originalDocumentIds: source.originalDocumentIds },
  };
}

/** Canonical native grants are already complete; only original successful targets reach this hook. */
export async function armSlackHumanDocumentMentions(
  tx: Tx,
  input: HumanDocumentMentionInput,
): Promise<void> {
  await requestCanvasSync(
    tx,
    input.documents.map((document) => ({
      projectId: document.documentProjectId,
      documentId: document.documentId,
      hostTaskId: input.hostTaskId,
      reason: "mention" as const,
      access: document.attachmentChanged,
    })),
  );
}
