import type { AppDb } from "@/server/db/client";
import type {
  OutboxHandlerContext,
  OutboxRow,
  DispatchOutcome,
  ReconcileOutcome,
} from "../routing/registry";
import { publishTaskEntitySources } from "@/server/engine/user-signals";
import { SlackApiError, type SlackClient, type SlackWriteEcho } from "./client";
import type { RenderedSlackResultCard } from "./result-card-render";
import {
  confirmResultCardProjection,
  recordResultCardObservation,
  resultCardRenderForOp,
} from "./result-card-projections";
import { logSlackWriteWarnings } from "./write-warnings";
import {
  reconcileSlackMessage,
  slackOutboxReceipt,
  type SlackOutboxCoordinates,
} from "./outbox-reconcile";

/** The fields of a render row a Result card write reads. */
export interface ResultCardWriteRow {
  render: { generation: number; content: RenderedSlackResultCard };
  projection: { id: string };
  createMarker: string | null;
  createKey: string;
}

/**
 * One Result card write, shared by post, update and reconcile. Entity fields are
 * write-only, so the create marker and generation ride in readable metadata.
 */
export function resultCardWriteMessage(row: ResultCardWriteRow, channel: string) {
  const content = row.render.content;
  return {
    channel,
    text: content.text,
    entities: [content.entity],
    blocks: content.blocks ?? [],
    metadata: {
      event_type: "unc_outbox",
      event_payload: {
        marker: row.createMarker ?? row.createKey,
        projectionId: row.projection.id,
        generation: String(row.render.generation),
      },
    },
    maxRetries: 0,
  };
}

export async function dispatchResultCardOutbox(input: {
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  ctx: OutboxHandlerContext;
}): Promise<DispatchOutcome | undefined> {
  const { client, op, coordinates, ctx } = input;
  const row = await resultCardRenderForOp(ctx.db, op.id);
  if (!row) return undefined;
  const payload = op.payload;
  if (!("op" in payload)) return { rejected: true, code: "channel_op_unsupported" };
  if (payload.op === "delete") {
    try {
      await client.chatDelete(
        { channel: coordinates.channel, ts: payload.providerMessageId, maxRetries: 0 },
        { signal: ctx.signal },
      );
    } catch (error) {
      if (!(error instanceof SlackApiError) || error.code !== "message_not_found") throw error;
    }
    return {
      sent: true,
      providerMessageId: payload.providerMessageId,
      receipt: slackOutboxReceipt(coordinates, payload.providerMessageId),
    };
  }
  const content = row.render.content;
  if (!content) return { rejected: true, code: "channel_op_unsupported" };
  const message = resultCardWriteMessage(
    { ...row, render: { ...row.render, content } },
    coordinates.channel,
  );
  const write = { opId: op.id, projectionId: row.projection.id, generation: row.render.generation };
  if (payload.op === "update") {
    const echo = await client.chatUpdate(
      { ...message, ts: payload.providerMessageId },
      { signal: ctx.signal },
    );
    const observed = await observeResultCardWrite(ctx.db, write, "chat.update", echo);
    return {
      sent: true,
      providerMessageId: payload.providerMessageId,
      receipt: slackOutboxReceipt(coordinates, payload.providerMessageId),
      ...observed,
    };
  }
  if (payload.op !== "result_card" && payload.op !== "create_root")
    return { rejected: true, code: "channel_op_unsupported" };
  const sent = await client.chatPostMessage(
    { ...message, ...(coordinates.thread_ts ? { thread_ts: coordinates.thread_ts } : {}) },
    { signal: ctx.signal },
  );
  if (!sent.ts) return { ambiguous: true };
  // Recorded before confirmation: a warning Slack returned survives a confirmation
  // failure that reconcile later recovers through the "found" path.
  const observed = await observeResultCardWrite(ctx.db, write, "chat.postMessage", sent);
  await confirmResultCardProjection(ctx.db, op.id, sent.ts);
  return {
    sent: true,
    providerMessageId: sent.ts,
    receipt: slackOutboxReceipt(coordinates, sent.ts, payload.op === "create_root"),
    ...observed,
  };
}

export async function reconcileResultCardOutbox(input: {
  db: AppDb;
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  self: { botId: string | null; appId: string | null };
  signal: AbortSignal;
}): Promise<ReconcileOutcome | undefined> {
  const { db, client, op, coordinates, self, signal } = input;
  const row = await resultCardRenderForOp(db, op.id);
  if (!row) return undefined;
  const payload = op.payload;
  if (!("op" in payload)) return { unknown: true };
  const found = await reconcileSlackMessage({
    client,
    op: { ...op, marker: row.createMarker ?? row.createKey },
    coordinates,
    self,
    signal,
  });
  if (payload.op === "result_card" || payload.op === "create_root") {
    if ("found" in found) await confirmResultCardProjection(db, op.id, found.providerMessageId);
    return found;
  }
  if (payload.op !== "update" && payload.op !== "delete") return { unknown: true };
  if ("not_found" in found && payload.op === "delete")
    return {
      found: true,
      providerMessageId: payload.providerMessageId,
      receipt: slackOutboxReceipt(coordinates, payload.providerMessageId),
    };
  if (!("found" in found) || found.providerMessageId !== payload.providerMessageId)
    return { unknown: true };
  // Dependencies prohibit later generations until this exact immutable write is confirmed.
  let observed: Pick<ReconcileOutcome, "afterSettle"> = {};
  if (payload.op === "update") {
    const content = row.render.content;
    if (!content) return { unknown: true };
    const echo = await client.chatUpdate(
      {
        ...resultCardWriteMessage(
          { ...row, render: { ...row.render, content } },
          coordinates.channel,
        ),
        ts: payload.providerMessageId,
      },
      { signal },
    );
    observed = await observeResultCardWrite(
      db,
      { opId: op.id, projectionId: row.projection.id, generation: row.render.generation },
      "chat.update",
      echo,
    );
  } else {
    try {
      await client.chatDelete(
        { channel: coordinates.channel, ts: payload.providerMessageId, maxRetries: 0 },
        { signal },
      );
    } catch (error) {
      if (!(error instanceof SlackApiError) || error.code !== "message_not_found") throw error;
    }
  }
  return {
    found: true,
    providerMessageId: payload.providerMessageId,
    receipt: slackOutboxReceipt(coordinates, payload.providerMessageId),
    ...observed,
  };
}

/**
 * Logs and stores what Slack said about an accepted card write. A failure to
 * store is logged and never changes delivery. When the card's latest
 * observation changed, the Results invalidation runs after settlement.
 */
async function observeResultCardWrite(
  db: AppDb,
  write: { opId: string; projectionId: string; generation: number },
  method: "chat.postMessage" | "chat.update",
  echo: SlackWriteEcho,
): Promise<{ afterSettle?: () => Promise<void> }> {
  const codes = logSlackWriteWarnings(
    { surface: "result_card", method, opId: write.opId, projectionId: write.projectionId },
    echo,
  );
  try {
    const recorded = await recordResultCardObservation(db, write, codes);
    if (!recorded?.changed) return {};
    const { taskId } = recorded;
    return {
      afterSettle: () =>
        publishTaskEntitySources(db, [
          { taskId, sources: ["slack_result_card_projections.provider_warnings"] },
        ]),
    };
  } catch (error) {
    console.warn("[slack-work-object] observation record failed", {
      projectionId: write.projectionId,
      error: error instanceof Error ? error.name : typeof error,
    });
    return {};
  }
}
