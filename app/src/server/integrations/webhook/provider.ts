import { createHash } from "node:crypto";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { NormalizedEnvelope } from "@/server/db/json-types";
import {
  registerIntegrationProvider,
  type IntegrationProvider,
  type NormalizedOccurrence,
  type RoutingSubscription,
} from "../routing/registry";
import { inferPayloadSchema } from "../routing/template-language/schema";
import { webhookOccurrenceId } from "./occurrence";
import type { WebhookConfig } from "./auth";

export const webhookProvider: IntegrationProvider = {
  id: "webhook",
  label: "Webhook",
  source: "webhook",
  eventTypes: {
    request: {
      type: "request",
      label: "Inbound request",
      eventClass: "fresh",
      authorityKind: "webhook_subscription",
      filterSchema: z.object({}).strict(),
      payloadSchema: (subscription) => inferPayloadSchema(subscription.samplePayload ?? null),
      payloadSchemaFromSample: true,
      keyPrecedence: [],
      supportsWorkOnTriggerHead: false,
    },
  },
};
export function registerWebhookProvider(): void {
  registerIntegrationProvider(webhookProvider);
}

export function normalizeWebhookOccurrence(input: {
  subscription: RoutingSubscription;
  config: WebhookConfig;
  headers: Headers;
  rawBody: string;
  payload: JsonValue;
  receivedAt: Date;
}): NormalizedOccurrence {
  const { subscription } = input;
  const envelope: NormalizedEnvelope = {
    provider: "webhook",
    type: "request",
    receivedAt: input.receivedAt.toISOString(),
    actor: { providerUserId: `subscription:${subscription.id}`, isBot: false, machine: true },
    subject: {},
  };
  const occurrenceId = webhookOccurrenceId({
    ...input,
    subscriptionId: subscription.id,
    source: input.config.occurrenceIdSource,
    event: envelope,
  });
  envelope.subject = { occurrenceId };
  return {
    accountId: subscription.accountId,
    provider: "webhook",
    connectionKey: `subscription:${subscription.id}`,
    occurrenceId,
    payloadHash: createHash("sha256").update(input.rawBody).digest("hex"),
    eventClass: "fresh",
    envelope,
    payload: input.payload,
    receivedAt: input.receivedAt,
    routingKeys: [],
    targetSubscriptionId: subscription.id,
    authorityEvidence: {
      subscriptionId: subscription.id,
      secretRevision: subscription.secretRevision,
      endpointId: subscription.endpointId,
    },
  };
}
