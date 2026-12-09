import { jsonStringField } from "@/lib/json-value";
import { summaryBody } from "./summary-body";
import { renderSlackOutboxText } from "./outbox-render";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  users,
  events,
  taskInputMailbox,
  integrationInbox,
  integrationInboxDeliveries,
  slackBreakoutIntents,
  slackChannelOffers,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { OutboxError, markOutboxBearingTx } from "../outbound/errors";
import type { ChannelOutboundSpec } from "../routing/registry";

/** Adapter-owned durable rendering intent; no provider work runs in this transaction. */
export const createSlackChannelOffer: NonNullable<ChannelOutboundSpec["createOffer"]> = async (
  tx,
  input,
) => {
  markOutboxBearingTx(tx);
  await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
  const [source] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, input.taskId)));
  if (source?.provider !== "slack" || source.status === "closed")
    throw new OutboxError("destination_unauthorized");
  const [replay] = await tx
    .select()
    .from(slackChannelOffers)
    .where(
      and(
        eq(slackChannelOffers.taskId, input.taskId),
        eq(slackChannelOffers.idempotencyKey, input.idempotencyKey),
      ),
    );
  if (replay) {
    if (
      replay.sourceChannelId !== source.id ||
      replay.agentId !== input.agentId ||
      replay.kind !== input.kind ||
      replay.draft !== input.text
    )
      throw new OutboxError("invalid_payload");
    return replay.id;
  }
  let activityKey: string | null = null;
  let attribution: string | null = null;
  let destinationChannelIds: string[] = [];
  if (input.kind === "breakout") {
    if (source.privacy !== "public" || source.side)
      throw new OutboxError("destination_unauthorized");
  } else {
    if (
      !source.side ||
      source.privacy !== "private" ||
      !source.ownerUserId ||
      source.status !== "active"
    )
      throw new OutboxError("destination_unauthorized");
    const [opening] = await tx
      .select({ offer: slackChannelOffers })
      .from(slackBreakoutIntents)
      .innerJoin(slackChannelOffers, eq(slackChannelOffers.id, slackBreakoutIntents.offerId))
      .where(
        and(
          eq(slackBreakoutIntents.channelId, source.id),
          eq(slackBreakoutIntents.state, "attached"),
          eq(slackBreakoutIntents.ownerUserId, source.ownerUserId),
        ),
      );
    if (!opening) throw new OutboxError("destination_unauthorized");
    const [destination] = await tx
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.id, opening.offer.sourceChannelId),
          eq(taskChannels.taskId, input.taskId),
        ),
      );
    if (destination?.privacy !== "public" || destination.side || destination.status !== "active")
      throw new OutboxError("destination_unauthorized");
    destinationChannelIds = [destination.id];
    const [owner] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, source.ownerUserId));
    if (!owner) throw new OutboxError("destination_unauthorized");
    attribution = owner.name;
    if (renderSlackOutboxText(summaryBody(owner.name, input.text)).length > 2900)
      throw new McpToolError("summary_too_long: rendered preview exceeds 2900 characters");
    if (input.text.length > 2900)
      throw new McpToolError("summary_too_long: maximum 2900 characters");
    const [human] = await tx
      .select({ sequence: taskInputMailbox.sequence })
      .from(taskInputMailbox)
      .where(
        and(
          eq(taskInputMailbox.taskId, input.taskId),
          sql`${taskInputMailbox.sourceChannelIds} @> ${JSON.stringify([source.id])}::jsonb`,
          sql`${taskInputMailbox.sender}->>'userId' = ${source.ownerUserId}`,
        ),
      )
      .orderBy(desc(taskInputMailbox.sequence))
      .limit(1);
    // Direct deliveries bypass the start backlog; their settled ingress is durable activity too.
    const [deliveredHuman] = await tx
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(
        and(
          eq(integrationInboxDeliveries.taskId, input.taskId),
          eq(integrationInboxDeliveries.decision, "followup"),
          gte(integrationInboxDeliveries.admittedAt, source.createdAt),
          eq(integrationInbox.provider, "slack"),
          eq(integrationInbox.eventType, "slack.dm_message"),
          eq(
            integrationInbox.connectionKey,
            jsonStringField(source.coordinates, "installationId") ?? "",
          ),
          sql`${integrationInbox.actor}->>'providerUserId' = ${jsonStringField(source.coordinates, "ownerProviderUserId") ?? ""}`,
          sql`${integrationInbox.payload}->>'channelId' = ${jsonStringField(source.coordinates, "channel") ?? ""}`,
          sql`${integrationInbox.payload}->>'threadTs' = ${jsonStringField(source.coordinates, "thread_ts") ?? ""}`,
        ),
      )
      .orderBy(desc(integrationInboxDeliveries.admittedAt), desc(integrationInboxDeliveries.id))
      .limit(1);
    const [document] = await tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.taskId, input.taskId),
          eq(events.eventType, "DocumentUpdated"),
          eq(events.agentId, input.agentId),
          gte(events.createdAt, source.createdAt),
        ),
      )
      .orderBy(desc(events.id))
      .limit(1);
    activityKey = JSON.stringify([
      human?.sequence ?? null,
      deliveredHuman?.id ?? null,
      document?.id ?? null,
    ]);
    const [last] = await tx
      .select()
      .from(slackChannelOffers)
      .where(
        and(
          eq(slackChannelOffers.sourceChannelId, source.id),
          eq(slackChannelOffers.agentId, input.agentId),
          eq(slackChannelOffers.kind, "summary"),
        ),
      )
      .orderBy(desc(slackChannelOffers.createdAt), desc(slackChannelOffers.id))
      .limit(1);
    if ((!human && !deliveredHuman && !document) || last?.activityKey === activityKey)
      throw new McpToolError(
        "summary_new_development_required: the owner must speak here or you must update a document after the breakout opened or the last summary offer",
      );
  }
  const [created] = await tx
    .insert(slackChannelOffers)
    .values({
      taskId: input.taskId,
      sourceChannelId: source.id,
      agentId: input.agentId,
      kind: input.kind,
      ownerUserId: source.ownerUserId,
      draft: input.text,
      activityKey,
      attribution,
      destinationChannelIds,
      idempotencyKey: input.idempotencyKey,
    })
    .onConflictDoNothing()
    .returning();
  const [row] = created
    ? [created]
    : await tx
        .select()
        .from(slackChannelOffers)
        .where(
          and(
            eq(slackChannelOffers.taskId, input.taskId),
            eq(slackChannelOffers.idempotencyKey, input.idempotencyKey),
          ),
        );
  if (
    !row ||
    row.sourceChannelId !== source.id ||
    row.agentId !== input.agentId ||
    row.kind !== input.kind ||
    row.draft !== input.text
  )
    throw new OutboxError("invalid_payload");
  return row.id;
};
export async function readSlackOffer(db: AppDb | Tx, id: string) {
  const [row] = await db
    .select({ offer: slackChannelOffers, source: taskChannels })
    .from(slackChannelOffers)
    .innerJoin(taskChannels, eq(taskChannels.id, slackChannelOffers.sourceChannelId))
    .where(eq(slackChannelOffers.id, id));
  return row ?? null;
}
export async function readSlackBreakout(db: AppDb | Tx, id: string) {
  const [row] = await db
    .select({ intent: slackBreakoutIntents, offer: slackChannelOffers, source: taskChannels })
    .from(slackBreakoutIntents)
    .innerJoin(slackChannelOffers, eq(slackChannelOffers.id, slackBreakoutIntents.offerId))
    .innerJoin(taskChannels, eq(taskChannels.id, slackChannelOffers.sourceChannelId))
    .where(eq(slackBreakoutIntents.id, id));
  return row ?? null;
}
export async function currentSlackBreakout(tx: Tx, taskId: string, ownerUserId: string) {
  const [latest] = await tx
    .select()
    .from(slackBreakoutIntents)
    .where(
      and(
        eq(slackBreakoutIntents.taskId, taskId),
        eq(slackBreakoutIntents.ownerUserId, ownerUserId),
      ),
    )
    .orderBy(desc(slackBreakoutIntents.generation))
    .limit(1);
  return latest ?? null;
}
export async function activeSlackBreakoutChannels(tx: Tx, taskId: string, ownerUserId: string) {
  return (
    await tx
      .select({ id: slackBreakoutIntents.channelId })
      .from(slackBreakoutIntents)
      .where(
        and(
          eq(slackBreakoutIntents.taskId, taskId),
          eq(slackBreakoutIntents.ownerUserId, ownerUserId),
          eq(slackBreakoutIntents.state, "attached"),
        ),
      )
  ).flatMap((row) => (row.id ? [row.id] : []));
}
export async function supersedePendingSlackBreakouts(tx: Tx, taskId: string, ownerUserId: string) {
  await tx
    .update(slackBreakoutIntents)
    .set({ state: "superseded" })
    .where(
      and(
        eq(slackBreakoutIntents.taskId, taskId),
        eq(slackBreakoutIntents.ownerUserId, ownerUserId),
        inArray(slackBreakoutIntents.state, ["pending"]),
      ),
    );
}
