import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { PayloadSchema } from "@/server/db/json-types";
import {
  registerAuthorityKind,
  registerIntegrationProvider,
  type NormalizedOccurrence,
  type RoutingSubscription,
} from "../routing/registry";
import { scheduleAuthority } from "./authority";

const schedulePayloadSchema: PayloadSchema = {
  type: "object",
  properties: {
    scheduleId: { type: "string", description: "This schedule's id" },
    nominalFireAt: { type: "string", description: "Planned run time" },
  },
};

export function registerScheduleProvider(): void {
  registerAuthorityKind(scheduleAuthority);
  registerIntegrationProvider({
    id: "schedule",
    source: "schedule",
    label: "Schedule",
    eventTypes: {
      tick: {
        type: "tick",
        label: "Scheduled run",
        eventClass: "fresh",
        authorityKind: "schedule",
        filterSchema: z.strictObject({}),
        keyPrecedence: [],
        // A tick fills only provider, type, receivedAt, subject and a synthetic machine actor.
        carriesCommand: false,
        absentEnvelopeFields: ["subtype", "text", "url", "actor.uncUserId"],
        contentPaths: ["payload.nominalFireAt", "payload.scheduleId"],
        catalogPayloadSchema: schedulePayloadSchema,
        payloadSchema: () => schedulePayloadSchema,
      },
    },
  });
}
export function scheduleOccurrence(
  subscription: RoutingSubscription,
  nominal: Date,
  receivedAt: Date,
  options: { manual?: boolean } = {},
): NormalizedOccurrence {
  // A manual run owns a fresh identity: same-millisecond clicks are distinct runs.
  const occurrenceId = options.manual
    ? `${subscription.id}:manual:${randomUUID()}`
    : `${subscription.id}:${nominal.toISOString()}`;
  const payload = { scheduleId: subscription.id, nominalFireAt: nominal.toISOString() };
  return {
    accountId: subscription.accountId,
    provider: "schedule",
    connectionKey: subscription.connectionKey,
    occurrenceId,
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    eventClass: "fresh",
    payload,
    receivedAt,
    routingKeys: [],
    targetSubscriptionId: subscription.id,
    authorityEvidence: {
      subscriptionId: subscription.id,
      generation: subscription.scheduleGeneration,
    },
    envelope: {
      provider: "schedule",
      type: "tick",
      receivedAt: receivedAt.toISOString(),
      subject: { occurrenceId },
      actor: { providerUserId: `subscription:${subscription.id}`, isBot: false, machine: true },
    },
  };
}
