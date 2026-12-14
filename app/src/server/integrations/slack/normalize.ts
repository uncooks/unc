import { isOwnSlackMessage, type SlackSelfIdentity } from "./echo";
import { createHash } from "node:crypto";
import { isJsonObject, jsonStringField, type JsonObject, type JsonValue } from "@/lib/json-value";
import type { NormalizedOccurrence } from "../routing/registry";
import { isSlackBotMessage, toSlackMessage, type SlackAccountIntegrationRow } from "./client";
import { renderSlackMessageText } from "./blocks";
import { parseSlackCommand } from "./command";
import { slackSubjectKey, slackConversationKey, slackRoutingKeys } from "./routing-types";
import { slackStatePayloadSchema } from "./state-payload";
import { readLinkSharedEvent } from "./link-shared";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import {
  isSlackCanvasFile,
  sanitizeSlackFilename,
  MAX_SLACK_FILES_PER_BATCH,
  MAX_SLACK_FILES_PER_SOURCE_SCAN,
} from "./files";
import { normalizedMimeType } from "@/server/storage/serve";

export const SLACK_ROUTED_STATE_EVENTS = new Set([
  "app_uninstalled",
  "tokens_revoked",
  "channel_rename",
  "group_rename",
  "channel_archive",
  "group_archive",
  "channel_deleted",
  "group_deleted",
  "channel_left",
  "group_left",
  "member_left_channel",
  "channel_unarchive",
  "group_unarchive",
  "user_change",
  "team_join",
  "subteam_created",
  "subteam_updated",
  "subteam_members_changed",
  "app_rate_limited",
]);

function object(value: JsonValue | undefined): JsonObject {
  return value != null && isJsonObject(value) ? value : {};
}

/** Exclude Canvas; persist only byte-file identity and credential-free display metadata. */
export function safeSlackFiles(value: JsonValue | undefined): JsonObject[] {
  if (!Array.isArray(value)) return [];
  const files: JsonObject[] = [];
  const seen = new Set<string>();
  for (const file of value.slice(0, MAX_SLACK_FILES_PER_SOURCE_SCAN)) {
    if (
      !isJsonObject(file) ||
      isSlackCanvasFile(file) ||
      typeof file.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,255}$/.test(file.id) ||
      seen.has(file.id)
    )
      continue;
    seen.add(file.id);
    files.push({
      id: file.id,
      name: sanitizeSlackFilename(typeof file.name === "string" ? file.name : file.id) ?? file.id,
      size:
        typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 0
          ? file.size
          : 0,
      mimetype: normalizedMimeType(
        typeof file.mimetype === "string" ? file.mimetype : "application/octet-stream",
      ),
    });
    if (files.length >= MAX_SLACK_FILES_PER_BATCH) break;
  }
  return files;
}

/** Only authenticated Slack-message shares become quoted context, never website previews. */
function safeSharedMessages(value: JsonValue | undefined): JsonObject[] {
  if (!Array.isArray(value)) return [];
  const attachments: JsonObject[] = [];
  for (const entry of value.slice(0, 50)) {
    if (!isJsonObject(entry) || (entry.is_msg_unfurl !== true && entry.is_share !== true)) continue;
    const attachment: JsonObject = {};
    for (const key of ["is_msg_unfurl", "is_share"])
      if (entry[key] === true) attachment[key] = true;
    for (const key of [
      "text",
      "fallback",
      "author_name",
      "author_subname",
      "author_id",
      "ts",
      "channel_id",
    ])
      if (typeof entry[key] === "string") attachment[key] = entry[key];
    attachments.push(attachment);
    if (attachments.length >= 5) break;
  }
  return attachments;
}

/** The stored revision is the sole source of text, blocks, actor and command. */
function safeMessage(message: JsonObject): JsonObject {
  const keys = [
    "user",
    "bot_id",
    "app_id",
    "subtype",
    "ts",
    "thread_ts",
    "text",
    "blocks",
    "edited",
  ];
  const result: JsonObject = {};
  for (const key of keys) if (message[key] !== undefined) result[key] = message[key];
  if (Array.isArray(message.files)) result.files = safeSlackFiles(message.files);
  if (Array.isArray(message.attachments))
    result.attachments = safeSharedMessages(message.attachments);
  const metadata = object(message.metadata);
  const eventPayload = object(metadata.event_payload);
  if (metadata.event_type === "unc_outbox" && typeof eventPayload.marker === "string") {
    result.metadata = { event_type: "unc_outbox", event_payload: { marker: eventPayload.marker } };
  }
  return result;
}

/** Convert provider event shapes to the state hook's bounded, credential-free contract. */
function stateProjection(event: JsonObject, evidence: JsonObject): JsonObject | null {
  const channel = object(event.channel);
  const user = object(event.user);
  const tokens = object(event.tokens);
  const minute = event.minute_rate_limited;
  const parsed = slackStatePayloadSchema.safeParse({
    type: event.type,
    ...evidence,
    channelId: jsonStringField(event, "channel") ?? jsonStringField(channel, "id"),
    userId: jsonStringField(event, "user") ?? jsonStringField(user, "id"),
    name: jsonStringField(channel, "name"),
    botUserIds: Array.isArray(tokens.bot)
      ? tokens.bot.filter((id): id is string => typeof id === "string")
      : [],
    minute:
      typeof minute === "number" && Number.isSafeInteger(minute) && minute >= 0 ? minute : null,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * A posted-message `link_shared` becomes durable demand carrying only accepted own-entity URLs.
 * Drafts, foreign or credential-bearing links and over-long links are never retained.
 */
function linkSharedProjection(event: JsonObject, evidence: JsonObject): JsonObject | null {
  const origin = resolveUsableExternalPublicOrigin();
  const parsed = origin ? readLinkSharedEvent(event, origin) : null;
  if (!parsed) return null;
  const projected = slackStatePayloadSchema.safeParse({
    type: "link_shared",
    ...evidence,
    channelId: parsed.channel,
    userId: parsed.user,
    messageTs: parsed.messageTs,
    urls: parsed.urls,
  });
  return projected.success ? projected.data : null;
}

/** Pure authentication-boundary normalization. No Slack client is constructed here. */
export function normalizeSlackEvent(input: {
  integration: SlackAccountIntegrationRow;
  payload: JsonObject;
  receivedAt?: Date;
  selfIdentity?: SlackSelfIdentity;
  botPrincipalUserId?: string;
}): NormalizedOccurrence | null {
  const { integration, payload } = input;
  const receivedAt = input.receivedAt ?? new Date();
  const event = payload.type === "app_rate_limited" ? payload : object(payload.event);
  const eventType = jsonStringField(event, "type");
  if (!eventType) return null;
  const linkShared = eventType === "link_shared";
  const state = linkShared || SLACK_ROUTED_STATE_EVENTS.has(eventType);
  if (!state && eventType !== "message" && eventType !== "app_mention") return null;
  const eventId = jsonStringField(payload, "event_id");
  const occurrenceId =
    eventType === "app_rate_limited"
      ? `rate:${createHash("sha256")
          .update(
            JSON.stringify([
              integration.id,
              integration.lifecycleRevision,
              payload.minute_rate_limited ?? null,
            ]),
          )
          .digest("hex")}`
      : eventId;
  if (!occurrenceId) return null;
  const evidence = {
    lifecycleRevision: integration.lifecycleRevision,
    accessRevision: integration.accessRevision,
  };
  if (state) {
    const statePayload = linkShared
      ? linkSharedProjection(event, evidence)
      : stateProjection(event, evidence);
    if (!statePayload) return null;
    return {
      accountId: integration.accountId,
      provider: "slack",
      connectionKey: integration.id,
      occurrenceId,
      // A link fact hashes its projection: rejected link bytes never reach the inbox in any form.
      payloadHash: createHash("sha256")
        .update(JSON.stringify(linkShared ? statePayload : event))
        .digest("hex"),
      eventClass: "provider_state_fact",
      receivedAt,
      routingKeys: [],
      authorityEvidence: evidence,
      envelope: {
        provider: "slack",
        type: "slack.state",
        subtype: eventType,
        actor: { providerUserId: "slack", isBot: false, machine: true },
        subject: {},
        receivedAt: receivedAt.toISOString(),
      },
      payload: statePayload,
    };
  }
  const subtype = jsonStringField(event, "subtype");
  const mutation = subtype === "message_changed" || subtype === "message_deleted";
  const deleted = subtype === "message_deleted";
  const message = mutation ? object(deleted ? event.previous_message : event.message) : event;
  const channelId = jsonStringField(event, "channel");
  const ts = deleted ? jsonStringField(event, "deleted_ts") : jsonStringField(message, "ts");
  if (!channelId || !ts) return null;
  const threadTs = jsonStringField(message, "thread_ts") ?? ts;
  const declaredType = jsonStringField(event, "channel_type");
  const channelType =
    declaredType ??
    (channelId.startsWith("D") ? "im" : channelId.startsWith("C") ? "channel" : null);
  const supportedSurface =
    (channelType === "im" && channelId.startsWith("D")) ||
    (channelType === "channel" && channelId.startsWith("C")) ||
    (channelType === "group" && (channelId.startsWith("C") || channelId.startsWith("G")));
  const command = parseSlackCommand(message, integration.botUserId);
  const isBot =
    isSlackBotMessage(toSlackMessage(message)) || message.user === integration.botUserId;
  const authenticatedActorProviderUserId = jsonStringField(message, "user");
  const providerUserId =
    authenticatedActorProviderUserId ?? jsonStringField(message, "bot_id") ?? "slack";
  const type = mutation
    ? deleted
      ? "slack.message_deleted"
      : "slack.message_edited"
    : !supportedSurface
      ? "slack.mention"
      : channelType === "im"
        ? "slack.dm_message"
        : command.addressed === true
          ? "slack.mention"
          : threadTs !== ts || isBot
            ? "slack.thread_reply"
            : null;
  if (!type) return null;
  const storedMessage = deleted ? {} : safeMessage(message);
  const subjectKey = slackSubjectKey(channelId, ts);
  const conversationKey = slackConversationKey(channelId, ts, threadTs);
  const subjectRevision = mutation ? jsonStringField(event, "event_ts") : ts;
  if (mutation && !subjectRevision) return null;
  return {
    accountId: integration.accountId,
    provider: "slack",
    connectionKey: integration.id,
    occurrenceId,
    payloadHash: createHash("sha256").update(JSON.stringify(event)).digest("hex"),
    eventClass: mutation ? "input_mutation" : "fresh",
    receivedAt,
    subjectKey,
    conversationKey,
    ...(threadTs !== ts ? { parentSubjectKey: slackSubjectKey(channelId, threadTs) } : {}),
    subjectRevision: subjectRevision ?? ts,
    isDelete: deleted,
    reopenAuthority:
      supportedSurface && !isBot && (channelType === "im" || command.addressed === true),
    routingKeys: slackRoutingKeys(
      { accountId: integration.accountId, provider: "slack", connectionKey: integration.id },
      { channelId, ts, threadTs, ...(channelType ? { channelType } : {}) },
    ),
    authorityEvidence: evidence,
    envelope: {
      provider: "slack",
      ...(input.selfIdentity && isOwnSlackMessage(toSlackMessage(message), input.selfIdentity)
        ? { ignoredReason: "self_actor" }
        : !supportedSurface
          ? { ignoredReason: "unsupported_surface" }
          : {}),
      type,
      ...(subtype ? { subtype } : {}),
      actor: {
        providerUserId,
        isBot,
        machine: false,
        ...(isBot && input.botPrincipalUserId
          ? { botPrincipal: { userId: input.botPrincipalUserId } }
          : {}),
      },
      text: deleted
        ? ""
        : renderSlackMessageText({
            message: toSlackMessage(storedMessage),
            botUserId: integration.botUserId,
            maxChars: 40_000,
          }),
      command,
      subject: { installationId: integration.id, channelId, ts, threadTs, channelType },
      receivedAt: receivedAt.toISOString(),
    },
    payload: {
      channelId,
      ts,
      threadTs,
      ...(channelType ? { channelType } : {}),
      ...(authenticatedActorProviderUserId ? { authenticatedActorProviderUserId } : {}),
      ...(mutation
        ? ((): JsonObject => {
            const previous = object(event.previous_message);
            const previousCommand = parseSlackCommand(previous, integration.botUserId);
            return Object.keys(previous).length &&
              !previousCommand.addressed &&
              channelType !== "im"
              ? { passiveContextOriginalEventType: "slack.thread_reply" }
              : {};
          })()
        : {}),
      message: storedMessage,
    },
  };
}
