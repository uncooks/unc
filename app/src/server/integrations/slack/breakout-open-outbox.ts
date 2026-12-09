import { jsonStringField } from "@/lib/json-value";
import { OutboxError } from "../outbound/errors";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { isJsonObject } from "@/lib/json-value";
import { slackBreakoutIntents, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { signCapabilityTarget } from "../routing/capabilities";
import { admitAndProcessNow } from "../routing/admission";
import type {
  OutboundDestinationInput,
  OutboxHandlerContext,
  OutboxReconcileContext,
  OutboxRow,
} from "../routing/registry";
import type { SlackAccountIntegrationRow, SlackClient } from "./client";
import { readSlackBreakout, currentSlackBreakout } from "./channel-offer-storage";

/** DM lookup is idempotent. The marker-bearing root is a separate outbox operation. */
export async function openSlackBreakout(input: {
  op: OutboxRow;
  destination: OutboundDestinationInput;
  ctx: OutboxHandlerContext | OutboxReconcileContext;
  client: SlackClient;
  installation: SlackAccountIntegrationRow;
}) {
  const { op, destination, ctx, client, installation } = input;
  if (
    destination.subject !== "task_user" ||
    !("op" in op.payload) ||
    op.payload.op !== "open_private_channel"
  )
    throw new OutboxError("destination_unauthorized");
  const intentId = op.payload.intentId;
  let row = await readSlackBreakout(ctx.db, intentId);
  if (
    !row ||
    row.intent.ownerUserId !== destination.principalUserId ||
    row.intent.providerUserId !== destination.recipientProviderUserId
  )
    throw new OutboxError("destination_unauthorized");
  let dm = row.intent.dmChannelId;
  if (!dm) {
    const checkpoint = "providerCheckpoint" in ctx ? ctx.providerCheckpoint : op.providerCheckpoint;
    dm =
      isJsonObject(checkpoint) && typeof checkpoint.dmChannelId === "string"
        ? checkpoint.dmChannelId
        : (
            await client.conversationsOpen(
              { users: row.intent.providerUserId, maxRetries: 0 },
              { signal: ctx.signal },
            )
          ).channelId;
    if (!dm.startsWith("D")) throw new OutboxError("destination_unauthorized");
    if ("checkpoint" in ctx) await ctx.checkpoint({ dmChannelId: dm });
    const snapshot = row;
    await ctx.db.transaction(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, snapshot.intent.taskId)).for(TASK_ROW_LOCK);
      const current = await currentSlackBreakout(
        tx,
        snapshot.intent.taskId,
        snapshot.intent.ownerUserId,
      );
      if (!current || current.id !== intentId || !["pending", "attached"].includes(current.state))
        throw new OutboxError("destination_unauthorized");
      await tx
        .update(slackBreakoutIntents)
        .set({ dmChannelId: dm })
        .where(eq(slackBreakoutIntents.id, intentId));
    });
  }
  row = await readSlackBreakout(ctx.db, intentId);
  if (!row) throw new OutboxError("destination_unauthorized");
  const target = signCapabilityTarget({
    kind: "breakout.attach",
    targetId: intentId,
    taskId: row.intent.taskId,
    generation: row.intent.generation,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const channelId = jsonStringField(row.source.coordinates, "channel") ?? "";
  const threadTs = row.source.coordinates.thread_ts;
  const payload = {
    channelId,
    channelType: "channel",
    ...(typeof threadTs === "string" ? { threadTs } : {}),
    authenticatedActorProviderUserId: row.intent.providerUserId,
    openingOpId: op.id,
  };
  const receivedAt = new Date();
  const result = await admitAndProcessNow(
    {
      accountId: op.accountId,
      provider: "slack",
      connectionKey: installation.id,
      occurrenceId: `breakout-attach:${intentId}`,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      eventClass: "capability_press",
      receivedAt,
      routingKeys: [],
      capabilityTarget: target,
      authorityEvidence: {
        lifecycleRevision: installation.lifecycleRevision,
        accessRevision: installation.accessRevision,
      },
      envelope: {
        provider: "slack",
        type: "slack.capability_press",
        actor: { providerUserId: row.intent.providerUserId, isBot: false, machine: false },
        subject: {
          channelId,
          channelType: "channel",
          ...(typeof threadTs === "string" ? { threadTs } : {}),
        },
        receivedAt: receivedAt.toISOString(),
      },
      payload,
    },
    ctx.db,
  );
  if (result.decision !== "action") throw new OutboxError("destination_unauthorized");
  return {
    providerMessageId: `breakout:${intentId}`,
    receipt: { coordinates: { installationId: installation.id, channel: dm } },
  };
}
