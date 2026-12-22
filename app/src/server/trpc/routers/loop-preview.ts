import { jsonObjectSchema } from "./loop-input";
import {
  forgeConnectionKey,
  forgeSubscriptionConfigSchema,
} from "@/server/integrations/forge/contracts";
import { z } from "zod";
import { integrationEventClassEnum } from "@/server/db/schema";
import {
  buildAdmissionOccurrence,
  inboxRowFromOccurrence,
} from "@/server/integrations/routing/admission";
import {
  supportsLoopRoutingKey,
  type NormalizedOccurrence,
} from "@/server/integrations/routing/registry";
import type { IntegrationAccessTarget, IntegrationActor } from "@/server/db/json-types";
import type { JsonValue } from "@/lib/json-value";
import type { projectSubscriptions, projectLoops } from "@/server/db/schema";
import type { InboxDelivery, InboxOccurrence } from "@/server/integrations/routing/registry";
import { eventType, invalid } from "./loop-validation";
import { eventEnvelopeSchemaForType } from "@/server/integrations/routing/template-language/schema";
import { sampleSchemaErrors } from "@/lib/loop-match-sample";

export const normalizedMatchSampleSchema = z.strictObject({
  command: jsonObjectSchema.optional(),
  text: z.string().optional(),
  url: z.string().optional(),
  actor: z
    .strictObject({
      providerUserId: z.string().min(1),
      uncUserId: z.string().optional(),
      bot: z.boolean(),
      botPrincipal: z.strictObject({ userId: z.string().min(1) }).optional(),
    })
    .optional(),
  integrationId: z.string().trim().min(1).max(128).optional(),
  subjectKey: z.string().optional(),
  conversationKey: z.string().optional(),
  parentSubjectKey: z.string().optional(),
  routingKey: z.string().optional(),
  explicitProject: z
    .discriminatedUnion("status", [
      z.strictObject({ status: z.literal("valid"), projectId: z.string().min(1) }),
      z.strictObject({ status: z.enum(["invalid", "ambiguous"]), slug: z.string() }),
    ])
    .optional(),
  eventClass: z.enum(integrationEventClassEnum.enumValues).optional(),
});
export type NormalizedMatchSample = z.infer<typeof normalizedMatchSampleSchema>;

export function loopPreviewActor(
  subscription: { id: string },
  sample?: NormalizedMatchSample,
): IntegrationActor {
  return sample?.actor
    ? {
        providerUserId: sample.actor.providerUserId,
        uncUserId: sample.actor.uncUserId,
        isBot: sample.actor.bot,
        botPrincipal: sample.actor.botPrincipal,
        machine: false,
      }
    : { providerUserId: `subscription:${subscription.id}`, isBot: false, machine: true };
}

/** Samples use a validated integration authority rather than caller-supplied frozen evidence. */
export function loopPreviewSubscription(
  subscription: typeof projectSubscriptions.$inferSelect,
  sample?: NormalizedMatchSample,
): typeof projectSubscriptions.$inferSelect {
  if (!sample?.integrationId) return subscription;
  if (subscription.provider === "slack")
    return {
      ...subscription,
      connectionKey: sample.integrationId,
      authorityConfig: { connectionId: sample.integrationId },
    };
  if (subscription.provider === "github" || subscription.provider === "gitlab") {
    const config = forgeSubscriptionConfigSchema.parse(subscription.authorityConfig);
    const connection = { via: "installation" as const, integrationId: sample.integrationId };
    return {
      ...subscription,
      connectionKey: forgeConnectionKey(subscription.provider, connection),
      authorityConfig: { ...connection, repository: config.repository },
    };
  }
  return invalid("Sample integration is only supported for Slack and Forge");
}

/** Synthetic rows never pass through admission or persistence. */
export function loopPreviewRows(
  head: typeof projectLoops.$inferSelect,
  subscription: typeof projectSubscriptions.$inferSelect,
  payload: JsonValue,
  _userId: string,
  revisionId: string,
  sample?: NormalizedMatchSample,
  accessTarget: IntegrationAccessTarget = { kind: subscription.authorityKind, frozen: null },
  selectedEventType?: string,
  authorityActor?: IntegrationActor,
): { inbox: InboxOccurrence; delivery: InboxDelivery; occurrence: NormalizedOccurrence } {
  const typeId =
    selectedEventType ??
    (subscription.eventTypes.length === 1 ? subscription.eventTypes[0] : undefined);
  if (!typeId) invalid("eventType is required for a multi-event loop");
  if (!subscription.eventTypes.includes(typeId)) invalid("Event type is not accepted by this loop");
  const type = eventType(subscription.provider, typeId);
  let normalized: ReturnType<NonNullable<typeof type.normalizeSample>> | undefined;
  try {
    normalized = type.normalizeSample?.(payload);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`);
      invalid(`Sample payload is not a valid ${typeId} event: ${issues.join("; ")}`);
    }
    console.warn("[loop-preview] sample normalization refused:", error);
    invalid(`Sample payload is not a valid ${typeId} event`);
  }
  const command = sample?.command ?? normalized?.command;
  if (command && type.carriesCommand === false) invalid("This event type does not carry a command");
  const commandSchema = eventEnvelopeSchemaForType(type).properties?.command;
  if (command) {
    const errors = sampleSchemaErrors(command, commandSchema ?? { type: "object" });
    if (errors.length) invalid(`Invalid sample command: ${errors.join("; ")}`);
  }
  const now = new Date();
  const occurrenceId = crypto.randomUUID();
  const actor = authorityActor ?? loopPreviewActor(subscription, sample);
  const identity = {
    accountId: head.accountId,
    provider: subscription.provider,
    connectionKey: subscription.connectionKey,
  };
  const routingKey = supportsLoopRoutingKey(type)
    ? (sample?.routingKey ?? subscription.routingKey)
    : undefined;
  const occurrence = buildAdmissionOccurrence({
    ...identity,
    occurrenceId,
    payloadHash: "0".repeat(64),
    eventClass: sample?.eventClass ?? type.eventClass,
    envelope: {
      provider: subscription.provider,
      type: type.type,
      ...(subscription.subtype ? { subtype: subscription.subtype } : {}),
      actor,
      ...normalized,
      ...(command ? { command } : {}),
      ...(sample?.text !== undefined ? { text: sample.text } : {}),
      ...(sample?.url !== undefined ? { url: sample.url } : {}),
      subject: normalized?.subject ?? { occurrenceId },
      receivedAt: now.toISOString(),
    },
    payload,
    authorityEvidence: accessTarget.frozen,
    receivedAt: now,
    routingKey: routingKey ?? undefined,
    explicitProject: sample?.explicitProject,
    subjectKey: sample?.subjectKey,
    conversationKey: sample?.conversationKey,
    parentSubjectKey: sample?.parentSubjectKey,
    ...(subscription.provider === "webhook" ? { targetSubscriptionId: subscription.id } : {}),
  });
  const inbox = inboxRowFromOccurrence(occurrence, accessTarget);
  const delivery: InboxDelivery = {
    machineKind: null,
    wakeBotEntityId: null,
    wakeBotSponsorUserId: null,
    id: crypto.randomUUID(),
    inboxId: inbox.id,
    accountId: head.accountId,
    createProjectId: head.projectId,
    destinationProjectId: null,
    status: "pending",
    inputRearmedAt: null,
    repeatCountedTaskId: null,
    holdUntil: null,
    routingTrace: [],
    receiptId: crypto.randomUUID(),
    decision: null,
    reason: null,
    taskId: null,
    failureOwnerTaskId: null,
    candidates: [
      {
        subscriptionId: subscription.id,
        projectId: head.projectId,
        loopId: head.id,
        revisionId,
        action: head.action,
        priority: head.priority,
        enabled: head.enabled && subscription.enabled,
      },
    ],
    selectedSubscriptionId: null,
    selectedLoopId: null,
    selectedRevisionId: null,
    subscriptionSnapshot: null,
    renderedIntent: null,
    subjectKey: null,
    canonicalDeliveryId: null,
    appliedRevision: null,
    pendingInputId: null,
    decisionKey: null,
    decisionIntakeKey: null,
    decisionGroupId: null,
    decisionSequence: null,
    decisionRuntimeSettledAt: null,
    decisionReserved: false,
    decisionState: null,
    decisionPolicy: null,
    decisionDueAt: null,
    decisionClaimToken: null,
    decisionClaimUntil: null,
    decisionRetryAttempts: 0,
    decisionRetryNotBefore: null,
    decisionRetryLastError: null,
    decisionRetryFirstFailedAt: null,
    decisionRetryGaveUpAt: null,
    activationGate: null,
    eventsLoopId: null,
    decisionGeneration: 0,
    decisionActivatedAt: null,
    decisionActivation: null,
    decisionExpiresAt: null,
    identityHoldActive: false,
    identityKey: null,
    identityGroupId: null,
    identityGeneration: 0,
    identityExpiresAt: null,
    preparedOccurrence: null,
    admittedAt: now,
    settledAt: null,
    dueAt: null,
    claimToken: null,
    claimUntil: null,
    retryAttempts: 0,
    retryNotBefore: null,
    retryLastError: null,
    retryFirstFailedAt: null,
    retryGaveUpAt: null,
  };
  return { inbox, delivery, occurrence };
}
