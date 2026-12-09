import { eq } from "drizzle-orm";
import { slackHandoffCards, slackHandoffCardRenders } from "@/server/db/schema";
import type { DispatchOutcome, OutboxHandlerContext, OutboxRow } from "../routing/registry";
import type { SlackClient } from "./client";
import { slackOutboxReceipt, type SlackOutboxCoordinates } from "./outbox-reconcile";
import { renderSlackOutboxText } from "./outbox-render";

/** Content is the immutable render admitted by the registered notice's final send fence. */
export async function dispatchHandoffCardOutbox(input: {
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  ctx: OutboxHandlerContext;
}): Promise<DispatchOutcome | undefined> {
  const { op, ctx, client, coordinates } = input;
  if (!op.payload.notice || !ctx.notice) return undefined;
  const [row] = await ctx.db
    .select({ render: slackHandoffCardRenders, card: slackHandoffCards })
    .from(slackHandoffCardRenders)
    .innerJoin(slackHandoffCards, eq(slackHandoffCards.id, slackHandoffCardRenders.cardId))
    .where(eq(slackHandoffCardRenders.opId, op.id));
  if (!row) return undefined;
  const payload = op.payload;
  const ts =
    "op" in payload && payload.op === "update" ? payload.providerMessageId : row.card.messageTs;
  const message = {
    channel: coordinates.channel,
    text: renderSlackOutboxText(row.render.content.text),
    entities: row.render.content.entity ? [row.render.content.entity] : [],
    metadata: {
      event_type: "unc_outbox",
      event_payload: { marker: op.marker ?? op.idempotencyKey },
    },
    maxRetries: 0,
  };
  let messageTs: string | undefined;
  if (ts) {
    await client.chatUpdate({ ...message, ts }, { signal: ctx.signal });
    messageTs = ts;
  } else {
    const sent = await client.chatPostMessage(
      { ...message, ...(coordinates.thread_ts ? { thread_ts: coordinates.thread_ts } : {}) },
      { signal: ctx.signal },
    );
    messageTs = sent.ts;
  }
  if (!messageTs) return { ambiguous: true };
  await ctx.db
    .update(slackHandoffCards)
    .set({ messageTs, repairDueAt: new Date() })
    .where(eq(slackHandoffCards.id, row.card.id));
  return {
    sent: true,
    providerMessageId: messageTs,
    receipt: slackOutboxReceipt(coordinates, messageTs),
  };
}
