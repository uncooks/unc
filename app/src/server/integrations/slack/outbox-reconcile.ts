import { isRegisteredNoticeCleanup, readOutboundNotice } from "../outbound/notice-kinds";
import { z } from "zod";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import type { OutboxReceipt } from "@/server/db/json-types";
import type { OutboundDestinationInput, OutboxRow, ReconcileOutcome } from "../routing/registry";
import type { SlackClient, SlackMessage } from "./client";

const coordinatesSchema = z.object({
  installationId: z.string().min(1),
  channel: z.string().min(1),
  thread_ts: z.string().min(1).optional(),
});
export type SlackOutboxCoordinates = z.infer<typeof coordinatesSchema>;

export function slackOutboxCoordinates(
  destination: OutboundDestinationInput,
): SlackOutboxCoordinates {
  if (destination.subject === "connection_user" || destination.subject === "task_user")
    throw new Error("destination_unauthorized");
  const frozen =
    (Boolean(destination.outboxRow.disclosureGrantId) ||
      isRegisteredNoticeCleanup(destination.outboxRow) ||
      (destination.purpose === "reconcile" &&
        Boolean(readOutboundNotice(destination.outboxRow)?.kind.authorizeHistoricalOutcome))) &&
    (destination.outboxRow.op === "delete" || destination.purpose === "reconcile");
  const coordinates = coordinatesSchema.parse(
    destination.subject === "task_channel"
      ? frozen
        ? destination.outboxRow.destination.coordinates
        : destination.channelRow.coordinates
      : destination.destination.coordinates,
  );
  const connection = destination.outboxRow.destination.connection;
  if (
    connection.provider !== "slack" ||
    connection.accountId !== destination.accountId ||
    connection.connectionKey !== coordinates.installationId
  )
    throw new Error("destination_unauthorized");
  return coordinates;
}

export function slackOutboxReceipt(
  coordinates: SlackOutboxCoordinates,
  ts: string,
  root = false,
): OutboxReceipt {
  return {
    coordinates: {
      installationId: coordinates.installationId,
      channel: coordinates.channel,
      ...(root
        ? { thread_ts: ts }
        : coordinates.thread_ts
          ? { thread_ts: coordinates.thread_ts }
          : {}),
    },
    providerReceipt: { channel: coordinates.channel, ts },
  };
}

export function slackMessageHasMarker(message: SlackMessage, marker: string): boolean {
  const metadata = message.metadata;
  if (!metadata || !isJsonObject(metadata) || metadata.event_type !== "unc_outbox") return false;
  const payload = metadata.event_payload;
  return !!payload && isJsonObject(payload) && payload.marker === marker;
}

/** Exhaustion is evidence of absence; a pagination bound is not. */
export async function reconcileSlackMessage(input: {
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  self: { botId: string | null; appId: string | null };
  signal: AbortSignal;
  maxPages?: number;
}): Promise<ReconcileOutcome> {
  const { client, op, coordinates, self, signal } = input;
  let cursor: string | undefined;
  for (let page = 0; page < (input.maxPages ?? 5); page += 1) {
    const opts = {
      channel: coordinates.channel,
      limit: 100,
      cursor,
      include_all_metadata: true,
      maxRetries: 0,
    };
    const result = coordinates.thread_ts
      ? await client.conversationsReplies({ ...opts, ts: coordinates.thread_ts }, { signal })
      : await client.conversationsHistory(opts, { signal });
    for (const message of result.messages) {
      const own =
        self.botId !== null
          ? message.bot_id === self.botId
          : self.appId !== null && message.app_id === self.appId;
      if (!own || !message.ts || !slackMessageHasMarker(message, op.marker ?? op.idempotencyKey))
        continue;
      if (message.channel !== undefined && message.channel !== coordinates.channel) continue;
      if (
        coordinates.thread_ts
          ? message.thread_ts !== coordinates.thread_ts
          : message.thread_ts !== undefined && message.thread_ts !== message.ts
      )
        continue;
      return {
        found: true,
        providerMessageId: message.ts,
        receipt: slackOutboxReceipt(coordinates, message.ts, op.op === "create_root"),
      };
    }
    if (!result.nextCursor) return { not_found: true };
    cursor = result.nextCursor;
  }
  return { unknown: true };
}

/** Read-only settlement of an exact registered delete; pagination limits never prove absence. */
export async function reconcileSlackNoticeDelete(input: {
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  signal: AbortSignal;
}): Promise<ReconcileOutcome> {
  const { client, op, coordinates, signal } = input;
  if (
    !isRegisteredNoticeCleanup(op) ||
    !("op" in op.payload) ||
    op.payload.op !== "delete" ||
    op.payload.redactText !== undefined
  )
    return { unknown: true };
  const target = op.payload.providerMessageId;
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const options = { channel: coordinates.channel, cursor, limit: 100, maxRetries: 0 };
    const result = coordinates.thread_ts
      ? await client.conversationsReplies({ ...options, ts: coordinates.thread_ts }, { signal })
      : await client.conversationsHistory(options, { signal });
    for (const message of result.messages) {
      if (
        (message.channel !== undefined && message.channel !== coordinates.channel) ||
        (coordinates.thread_ts &&
          message.thread_ts !== undefined &&
          message.thread_ts !== coordinates.thread_ts)
      )
        return { unknown: true };
      if (message.ts === target) return { deferred: true, retryAt: Date.now() + 1000 };
    }
    if (!result.nextCursor)
      return {
        found: true,
        providerMessageId: target,
        receipt: slackOutboxReceipt(coordinates, target),
      };
    cursor = result.nextCursor;
  }
  return { unknown: true };
}

/**
 * An upload checkpoint blocks a new allocation only within its own resend generation.
 * Explicit Resend increments `resendCount`, which authorizes a replacement file. A
 * checkpoint without a `resend` field is generation 0.
 */
export function slackUploadCheckpointBlocks(
  op: Pick<OutboxRow, "providerCheckpoint" | "resendCount">,
): boolean {
  const checkpoint = op.providerCheckpoint;
  if (checkpoint === null) return false;
  const generation =
    isJsonObject(checkpoint) && typeof checkpoint.resend === "number" ? checkpoint.resend : 0;
  return generation === op.resendCount;
}

export function slackUploadFileId(checkpoint: JsonValue | null): string | null {
  if (!checkpoint || !isJsonObject(checkpoint)) return null;
  return (checkpoint.stage === "allocated" || checkpoint.stage === "uploaded") &&
    typeof checkpoint.fileId === "string"
    ? checkpoint.fileId
    : null;
}

/** File shares, not allocation or uploaded bytes, prove delivery. */
export function slackFileShareReceipt(
  file: JsonObject,
  coordinates: SlackOutboxCoordinates,
): OutboxReceipt | null {
  const shares = file.shares;
  if (!shares || !isJsonObject(shares)) return null;
  for (const visibility of ["public", "private"]) {
    const group = shares[visibility];
    if (!group || !isJsonObject(group)) continue;
    const entries = group[coordinates.channel];
    if (!Array.isArray(entries)) continue;
    for (const share of entries) {
      if (!share || !isJsonObject(share) || typeof share.ts !== "string") continue;
      if (
        coordinates.thread_ts
          ? share.thread_ts !== coordinates.thread_ts
          : share.thread_ts !== undefined && share.thread_ts !== share.ts
      )
        continue;
      return slackOutboxReceipt(coordinates, share.ts);
    }
  }
  return null;
}
