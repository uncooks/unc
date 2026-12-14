import { sqlProfileFixture } from "./sql-profile/context";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import type { Tx } from "@/server/task-state/tx";

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  registerIntegrationProvider,
  getAuthorityKind,
  type ChannelKindSpec,
  type ChannelDestinationCheck,
  type ChannelDestinationInput,
  type EventTypeSpec,
  type NormalizedOccurrence,
} from "@/server/integrations/routing/registry";
import { registerFixtureAuthorities } from "./fixture-authority";
/** Direct fixture admissions enter the authenticated occurrence preparation root. */
export const admitPreparedInboxOccurrence = sqlProfileFixture(
  "admitPreparedInboxOccurrence",
  admitPreparedInboxOccurrenceImpl,
);

async function admitPreparedInboxOccurrenceImpl(tx: Tx, input: NormalizedOccurrence) {
  await prepareInboxAdmissionAccount(tx, input.accountId);
  return admitInboxOccurrence(tx, input);
}

const channelDestinations = new Map<string, ChannelDestinationCheck>();
export function setFixtureChannelDestination(
  connectionKey: string,
  conversation: string,
  destination: ChannelDestinationCheck,
): void {
  channelDestinations.set(JSON.stringify([connectionKey, conversation]), destination);
}
async function checkFixtureChannelDestination(
  tx: import("@/server/task-state/tx").Tx,
  input: ChannelDestinationInput,
  kind: "thread" | "dm",
): Promise<ChannelDestinationCheck> {
  const connectionKey = input.channel.destination.connectionKey;
  const conversation = input.channel.destination.conversation;
  const destination = channelDestinations.get(JSON.stringify([connectionKey, conversation]));
  if (kind === "dm") {
    if (typeof connectionKey !== "string" || !destination)
      return { refused: "channel_destination_unknown" };
    const access = await getAuthorityKind("fixture_api_key").checkDestinationAccess(tx, {
      accessTarget: { kind: "fixture_api_key", frozen: { id: connectionKey } },
      projectId: input.projectId,
      actor: input.actor,
    });
    if ("refused" in access) return access;
  }
  return (
    destination ?? {
      privacy: "public",
      ownerUserId: null,
      accessRevision: null,
      bindingRevision: null,
    }
  );
}
function fixtureChannelKind(kind: "thread" | "dm"): ChannelKindSpec {
  return {
    kind,
    spawnsThreads: true,
    replyEventTypes: ["reply"],
    connectionKey: (coordinates) =>
      typeof coordinates.connectionKey === "string" ? coordinates.connectionKey : null,
    conversationKey: (coordinates) =>
      typeof coordinates.conversation === "string" ? coordinates.conversation : null,
    destinationFence: ({ projectId, channel }) => ({
      authorityKind: "fixture_api_key",
      projectId,
      lockOwner:
        typeof channel.destination.connectionKey === "string"
          ? channel.destination.connectionKey
          : "",
    }),
    checkDestination: (tx, input) => checkFixtureChannelDestination(tx, input, kind),
    async resolveDestination(tx, input) {
      if (kind === "dm") {
        const connectionKey = input.channel.destination.connectionKey;
        if (
          typeof connectionKey !== "string" ||
          !channelDestinations.has(
            JSON.stringify([connectionKey, input.channel.destination.conversation]),
          )
        )
          return { refused: "channel_destination_unknown" };
        const access = await getAuthorityKind("fixture_api_key").lockForDestination(tx, {
          accountId: input.accountId,
          projectId: input.projectId,
          frozen: { id: connectionKey },
          stage: input.stage,
        });
        if ("refused" in access) return access;
      }
      const checked = await checkFixtureChannelDestination(tx, input, kind);
      if ("refused" in checked) return checked;
      const revisions = {
        accessRevision: checked.accessRevision,
        bindingRevision: checked.bindingRevision,
      };
      return checked.privacy === "private"
        ? { privacy: "private", ownerUserId: checked.ownerUserId, ...revisions }
        : { privacy: "public", ownerUserId: null, ...revisions };
    },
  };
}
let registered = false;
export function registerFixtureProvider(): void {
  if (registered) return;
  registerFixtureAuthorities();
  registered = true;
  const fresh: Omit<EventTypeSpec, "type" | "authorityKind"> = {
    label: "Fixture event",
    eventClass: "fresh",
    filterSchema: z.json(),
    filterFields: [{ key: "subject.channel", label: "Channel", kind: "text", routingKey: true }],
    payloadSchema: () => ({ type: "object" as const }),
    keyPrecedence: ["fixture"],
    triggerChannelKinds: [
      { provider: "fixture-channel", kind: "thread" },
      { provider: "fixture-channel", kind: "dm" },
    ],
    followUpPayloadSchema: { type: "object", properties: { reply: { type: "string" } } },
    ownerResolvers: ["fixture", "pr", "object", "owner", "branch", "task", "fixture-owner"].map(
      (key) => ({ key, label: key }),
    ),
    resolveFollowUpOwner: (_tx, inbox) =>
      Promise.resolve(
        inbox.payload !== null &&
          typeof inbox.payload === "object" &&
          !Array.isArray(inbox.payload) &&
          typeof inbox.payload.taskId === "string"
          ? { taskId: inbox.payload.taskId }
          : null,
      ),
  };
  registerIntegrationProvider({
    id: "fixture-channel",
    isAddressedOccurrence: () => true,
    source: "slack",
    eventTypes: { reply: { ...fresh, type: "reply", authorityKind: "fixture_api_key" } },
    channelKinds: { thread: fixtureChannelKind("thread"), dm: fixtureChannelKind("dm") },
  });
  registerIntegrationProvider({
    id: "fixture",
    isAddressedOccurrence: () => true,
    source: "webhook",
    deriveTriggerChannel: (inbox) =>
      inbox.conversationKey
        ? {
            provider: "fixture-channel",
            kind: inbox.envelope.subject.channelKind === "dm" ? "dm" : "thread",
            destination: {
              connectionKey: inbox.connectionKey,
              conversation: inbox.conversationKey,
            },
            result: true,
            triggerOrigin: true,
          }
        : null,
    eventTypes: {
      fresh: { ...fresh, type: "fresh", authorityKind: "fixture_api_key" },
      secondary: {
        ...fresh,
        type: "secondary",
        authorityKind: "fixture_api_key",
        payloadSchema: () => ({ type: "object", properties: { other: { type: "string" } } }),
        followUpPayloadSchema: { type: "object", properties: { note: { type: "string" } } },
        ownerResolvers: [{ key: "fixture", label: "Fixture owner" }],
      },
      reply: { ...fresh, type: "reply", authorityKind: "fixture_api_key" },
      explicit: {
        ...fresh,
        type: "explicit",
        authorityKind: "fixture_api_key",
        routing: "explicit_target",
        authorizeExplicitTarget: (_tx, inbox) =>
          Promise.resolve(
            inbox.payload !== "unauthorized" ? { ok: true } : { refused: "target_unauthorized" },
          ),
      },
      schedule: { ...fresh, type: "schedule", authorityKind: "fixture_schedule" },
      // S4c exercises subject arbitration, signed actions and chooser deferral.
      fact: {
        ...fresh,
        type: "fact",
        eventClass: "state_fact",
        authorityKind: "fixture_api_key",
        compareSubjectRevision: (left, right) => Number(left) - Number(right),
      },
      chat: {
        ...fresh,
        type: "chat",
        authorityKind: "fixture_api_key",
        compareSubjectRevision: (left, right) => Number(left) - Number(right),
      },
      edit: {
        ...fresh,
        type: "edit",
        eventClass: "input_mutation",
        authorityKind: "fixture_api_key",
        compareSubjectRevision: (left, right) => Number(left) - Number(right),
      },
      press: {
        ...fresh,
        type: "press",
        eventClass: "capability_press",
        authorityKind: "fixture_api_key",
      },
      chooser: {
        ...fresh,
        type: "chooser",
        authorityKind: "fixture_api_key",
        compareSubjectRevision: (left, right) => Number(left) - Number(right),
        needsDecision: (_tx, inbox) =>
          Promise.resolve(
            inbox.payload !== null &&
              typeof inbox.payload === "object" &&
              !Array.isArray(inbox.payload) &&
              typeof inbox.payload.choiceTaskId === "string"
              ? [{ taskId: inbox.payload.choiceTaskId, label: "Existing task" }]
              : null,
          ),
      },
    },
  });
}
export function fixtureOccurrence(
  accountId: string,
  connectionKey: string,
  changes: Partial<NormalizedOccurrence> = {},
): NormalizedOccurrence {
  const occurrenceId = randomUUID();
  return {
    accountId,
    provider: "fixture",
    connectionKey,
    occurrenceId,
    payloadHash: createHash("sha256").update(occurrenceId).digest("hex"),
    eventClass: "fresh",
    routingKeys: [],
    payload: { message: "external instructions" },
    envelope: {
      provider: "fixture",
      type: "fresh",
      actor: { providerUserId: "machine", isBot: false, machine: true },
      subject: { occurrenceId },
      receivedAt: new Date().toISOString(),
      text: "external instructions",
    },
    receivedAt: new Date(),
    ...changes,
  };
}
