import { z } from "zod";

import { jsonValueSchema } from "@/lib/json-value";
import type { ChannelSpec, IntegrationScopedKey, PayloadSchema } from "@/server/db/json-types";
import {
  scopedKey,
  type ConnectionIdentity,
  type EventTypeSpec,
  type InboxOccurrence,
} from "../routing/registry";

export const SLACK_PROVIDER = "slack";
export const SLACK_AUTHORITY = "slack_installation";
export const SLACK_STATE_AUTHORITY = "slack_state";
export const slackCoordinatesSchema = z
  .object({
    installationId: z.string().min(1),
    channel: z.string().min(1),
    thread_ts: z.string().min(1).optional(),
    ownerProviderUserId: z.string().min(1).optional(),
    breakoutIntentId: z.uuid().optional(),
  })
  .strict();
export const slackRoutingPayloadSchema = z.looseObject({
  channelId: z.string().optional(),
  ts: z.string().optional(),
  threadTs: z.string().optional(),
  channelType: z.string().optional(),
  // Occurrence evidence from signed ingress, independent of message content and fetched revisions.
  authenticatedActorProviderUserId: z.string().min(1).optional(),
  message: jsonValueSchema.optional(),
  state: jsonValueSchema.optional(),
});
export const slackAuthorityEvidenceSchema = z.object({
  lifecycleRevision: z.number().int(),
  accessRevision: z.number().int(),
});
export const slackCommandSchema: PayloadSchema = {
  type: "object",
  properties: {
    addressed: { type: "boolean", description: "Message mentions unc" },
    verb: { type: "string", description: "Command word after the mention" },
    projectSlug: { type: "string", description: "Project named in the command" },
    roles: {
      type: "array",
      items: { type: "string" },
      description: "Roles named in the command",
    },
  },
  required: ["addressed", "verb", "projectSlug", "roles"],
};
export const slackPayloadSchema: PayloadSchema = {
  type: "object",
  properties: {
    channelId: { type: "string", description: "Slack channel id" },
    ts: { type: "string", description: "Message timestamp id" },
    threadTs: { type: "string", description: "Thread's parent message timestamp" },
    channelType: { type: "string", description: "channel, group, im or mpim" },
    authenticatedActorProviderUserId: {
      type: "string",
      description: "Verified Slack user who sent it",
    },
    message: { type: "object", description: "Raw Slack message" },
    state: { type: "object", description: "Raw Slack state change" },
  },
};
export const slackStateCatalogPayloadSchema: PayloadSchema = {
  type: "object",
  properties: {
    type: { type: "string" },
    lifecycleRevision: { type: "number" },
    accessRevision: { type: "number" },
    channelId: { type: "string" },
    userId: { type: "string" },
    name: { type: "string" },
    botUserIds: { type: "array", items: { type: "string" } },
    minute: { type: "number" },
    messageTs: { type: "string" },
    urls: { type: "array", items: { type: "string" } },
  },
  required: ["type", "lifecycleRevision", "accessRevision"],
};
export function slackSubjectKey(channelId: string, ts: string): string {
  return `${channelId}:${ts}`;
}
export function slackConversationKey(channelId: string, ts: string, threadTs?: string): string {
  return slackSubjectKey(channelId, threadTs ?? ts);
}
/** Only the actual origin conversation is claimable; channel ids select project routing. */
export function slackRoutingKeys(
  identity: ConnectionIdentity,
  input: {
    channelId: string;
    ts: string;
    threadTs?: string;
    channelType?: string;
  },
): IntegrationScopedKey[] {
  const key = slackConversationKey(input.channelId, input.ts, input.threadTs);
  return [
    { scope: scopedKey(identity, "channel", "channel"), key: input.channelId },
    ...[input.channelType === "im" ? "dm" : input.threadTs ? "thread" : "channel"].map((kind) => ({
      scope: scopedKey(identity, "conversation", kind),
      key,
    })),
  ];
}
export const slackKeyPrecedence = ["pending-root", "conversation", "channel", "dedupe"];
/** Slack decimal timestamps compare without losing subsecond precision. */
export function compareSlackSubjectRevision(left: string, right: string): number {
  const parse = (value: string) => {
    const [seconds = "0", fraction = ""] = value.split(".");
    return {
      seconds: BigInt(/^\d+$/.test(seconds) ? seconds : "0"),
      fraction: fraction.padEnd(12, "0"),
    };
  };
  const a = parse(left),
    b = parse(right);
  return a.seconds < b.seconds
    ? -1
    : a.seconds > b.seconds
      ? 1
      : a.fraction.localeCompare(b.fraction);
}
export function deriveSlackTriggerChannel(inbox: InboxOccurrence): ChannelSpec | null {
  if (inbox.envelope.ignoredReason) return null;
  if (inbox.eventType === "slack.capability_press") {
    const press = slackRoutingPayloadSchema.safeParse(inbox.payload);
    if (!press.success || !press.data.channelId) return null;
    const dm = press.data.channelId.startsWith("D");
    return {
      provider: SLACK_PROVIDER,
      kind: dm ? "dm" : press.data.threadTs ? "thread" : "channel",
      destination: {
        installationId: inbox.connectionKey,
        channel: press.data.channelId,
        ...(press.data.threadTs ? { thread_ts: press.data.threadTs } : {}),
        ...(dm ? { ownerProviderUserId: inbox.actor.providerUserId } : {}),
      },
      result: false,
      triggerOrigin: false,
    };
  }
  if (inbox.eventType !== "slack.mention" && inbox.eventType !== "slack.dm_message") return null;
  const payload = slackRoutingPayloadSchema.safeParse(inbox.payload);
  if (!payload.success || !payload.data.channelId || !payload.data.ts) return null;
  return {
    provider: SLACK_PROVIDER,
    kind: inbox.eventType === "slack.dm_message" ? "dm" : "thread",
    destination: {
      installationId: inbox.connectionKey,
      channel: payload.data.channelId,
      thread_ts: payload.data.threadTs ?? payload.data.ts,
      ...(inbox.eventType === "slack.dm_message"
        ? { ownerProviderUserId: inbox.actor.providerUserId }
        : {}),
    },
    result: true,
    triggerOrigin: true,
  };
}
export function createSlackEventTypes(
  resolveParentRoot: NonNullable<EventTypeSpec["resolveParentRoot"]>,
): Record<string, EventTypeSpec> {
  const types: [string, string][] = [
    ["slack.mention", "Mention"],
    ["slack.thread_reply", "Thread reply"],
    ["slack.dm_message", "Direct message"],
    ["slack.message_edited", "Message edited"],
    ["slack.message_deleted", "Message deleted"],
    ["slack.state", "Connection state"],
    ["slack.capability_press", "Button press"],
    ["slack.identity_link", "Link account"],
  ];
  return Object.fromEntries(
    types.map(([type, label]) => [
      type,
      {
        type,
        label,
        eventClass:
          type === "slack.capability_press"
            ? "capability_press"
            : type === "slack.state"
              ? "provider_state_fact"
              : type === "slack.identity_link"
                ? "state_fact"
                : type === "slack.message_edited" || type === "slack.message_deleted"
                  ? "input_mutation"
                  : "fresh",
        authorityKind: type === "slack.state" ? SLACK_STATE_AUTHORITY : SLACK_AUTHORITY,
        loopTrigger: type === "slack.mention" || type === "slack.dm_message",
        catalogPayloadSchema:
          type === "slack.state" ? slackStateCatalogPayloadSchema : slackPayloadSchema,
        filterFields: [
          { key: "subject.channelId", label: "Channel ID", kind: "text", routingKey: true },
        ],
        filterSchema: z
          .object({ subject: z.object({ channelId: z.string().optional() }).strict().optional() })
          .strict(),
        payloadSchema: () =>
          type === "slack.state" ? slackStateCatalogPayloadSchema : slackPayloadSchema,
        commandSchema: slackCommandSchema,
        testMatchSample: ({ projectSlug }) => ({
          command: { addressed: true, verb: "implement", projectSlug, roles: [] },
          text: "Sample Slack message",
        }),
        keyPrecedence: slackKeyPrecedence,
        compareSubjectRevision: compareSlackSubjectRevision,
        resolveParentRoot,
        supportsWorkOnTriggerHead: false,
        triggerChannelKinds:
          type === "slack.mention"
            ? [{ provider: "slack", kind: "thread" }]
            : type === "slack.dm_message"
              ? [{ provider: "slack", kind: "dm" }]
              : [],
      } satisfies EventTypeSpec,
    ]),
  );
}
