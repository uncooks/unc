import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { summaryBody } from "./summary-body";
import { renderSlackOutboxText } from "./outbox-render";
import { jsonStringField } from "@/lib/json-value";
import { randomUUID } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import {
  integrationOutbox,
  slackBreakoutIntents,
  slackChannelOffers,
  slackSummaryDrafts,
  taskChannels,
  users,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { enqueueOutboxOp } from "../outbound/enqueue";
import {
  createDisclosureGrant,
  enqueueDisclosureOutbox,
  revokeDisclosureGrant,
} from "../outbound/disclosure-grants";
import { markOutboxBearingTx } from "../outbound/errors";
import { RoutingRefusal } from "../routing/settlement";
import {
  getCapabilityHandler,
  registerCapabilityHandler,
  type CapabilityAuthorizationContext,
  type CapabilityHandler,
} from "../routing/registry";
import {
  activeSlackBreakoutChannels,
  currentSlackBreakout,
  readSlackBreakout,
  readSlackOffer,
  supersedePendingSlackBreakouts,
} from "./channel-offer-storage";
import { slackCapabilityValue } from "./press-normalize";

async function offerAuthorization(tx: Tx, context: CapabilityAuthorizationContext) {
  const row = await readSlackOffer(tx, context.target.targetId);
  const payload = context.occurrence.payload;
  if (
    !row ||
    context.occurrence.provider !== "slack" ||
    row.offer.taskId !== context.target.taskId ||
    row.source.taskId !== row.offer.taskId ||
    row.source.provider !== "slack" ||
    row.source.coordinates.installationId !== context.occurrence.connectionKey ||
    row.source.status === "closed" ||
    !context.actor.uncUserId ||
    context.actor.isBot ||
    context.actor.machine ||
    !isJsonObject(payload) ||
    payload.channelId !== row.source.coordinates.channel ||
    (row.source.coordinates.thread_ts && payload.threadTs !== row.source.coordinates.thread_ts) ||
    (row.source.privacy === "private" && row.source.ownerUserId !== context.actor.uncUserId)
  )
    return { refused: "target_unauthorized" as const };
  if (context.target.generation !== row.offer.generation)
    return { refused: "target_stale" as const };
  return { ok: true as const, row };
}
const open: CapabilityHandler = {
  actorScoped: true,
  async authorize(tx, context) {
    const check = await offerAuthorization(tx, context);
    if ("refused" in check) return check;
    return check.row.offer.kind === "breakout" &&
      check.row.source.privacy === "public" &&
      !check.row.source.side
      ? { ok: true }
      : { refused: "target_unauthorized" };
  },
  async execute(tx, context) {
    markOutboxBearingTx(tx);
    const row = await readSlackOffer(tx, context.target.targetId);
    if (!row || !context.actor.uncUserId) throw new RoutingRefusal("target_missing");
    const latest = await currentSlackBreakout(tx, row.offer.taskId, context.actor.uncUserId);
    await supersedePendingSlackBreakouts(tx, row.offer.taskId, context.actor.uncUserId);
    const [intent] = await tx
      .insert(slackBreakoutIntents)
      .values({
        offerId: row.offer.id,
        taskId: row.offer.taskId,
        ownerUserId: context.actor.uncUserId,
        providerUserId: context.actor.providerUserId,
        generation: (latest?.generation ?? 0) + 1,
      })
      .returning();
    if (!intent) throw new Error("breakout_intent_missing");
    const operation = await enqueueOutboxOp(tx, {
      subject: {
        kind: "task_user",
        taskId: intent.taskId,
        connection: {
          accountId: context.occurrence.accountId,
          provider: "slack",
          connectionKey: context.occurrence.connectionKey,
        },
        principalUserId: intent.ownerUserId,
        recipientProviderUserId: intent.providerUserId,
      },
      op: "open_private_channel",
      payload: { op: "open_private_channel", intentId: intent.id },
      actor: { kind: "system" },
      idempotencyKey: `breakout-open:${intent.id}`,
    });
    await tx
      .update(slackBreakoutIntents)
      .set({ outboxId: operation.id })
      .where(eq(slackBreakoutIntents.id, intent.id));
    return { ui: "feedback", text: "Opening your DM thread…", intentId: intent.id };
  },
};
function attachment(row: NonNullable<Awaited<ReturnType<typeof readSlackBreakout>>>) {
  return {
    channel: {
      provider: "slack",
      kind: "dm",
      destination: {
        installationId: jsonStringField(row.source.coordinates, "installationId") ?? "",
        channel: row.intent.dmChannelId ?? "",
        ownerProviderUserId: row.intent.providerUserId,
        breakoutIntentId: row.intent.id,
      },
      result: false,
      triggerOrigin: false,
    },
    loopRevisionId: row.source.loopRevisionId,
    recipientAgentId: row.offer.agentId,
  };
}
const attach: CapabilityHandler = {
  actorScoped: true,
  async prepare(tx, context) {
    const row = await readSlackBreakout(tx, context.target.targetId);
    if (!row?.intent.dmChannelId || !context.actor.uncUserId) return {};
    return {
      attachments: [attachment(row)],
      closeChannelIds: await activeSlackBreakoutChannels(
        tx,
        row.intent.taskId,
        context.actor.uncUserId,
      ),
    };
  },
  async authorize(tx, context, options) {
    const row = await readSlackBreakout(tx, context.target.targetId);
    if (
      !row ||
      !isJsonObject(context.occurrence.payload) ||
      context.occurrence.occurrenceId !== `breakout-attach:${row.intent.id}` ||
      context.occurrence.payload.openingOpId !== row.intent.outboxId ||
      context.actor.uncUserId !== row.intent.ownerUserId ||
      context.actor.providerUserId !== row.intent.providerUserId ||
      context.occurrence.connectionKey !== row.source.coordinates.installationId ||
      context.target.taskId !== row.intent.taskId ||
      context.target.generation !== row.intent.generation ||
      !row.intent.dmChannelId ||
      row.source.status === "closed"
    )
      return { refused: "target_unauthorized" };
    const [operation] = row.intent.outboxId
      ? await tx
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, row.intent.outboxId))
      : [];
    if (
      operation?.subjectKind !== "task_user" ||
      !("op" in operation.payload) ||
      operation.payload.op !== "open_private_channel" ||
      operation.payload.intentId !== row.intent.id ||
      !["sending", "unconfirmed", "sent"].includes(operation.status)
    )
      return { refused: "target_unauthorized" };
    const latest = await currentSlackBreakout(tx, row.intent.taskId, row.intent.ownerUserId);
    if (
      latest?.id !== row.intent.id ||
      (row.intent.state !== "pending" &&
        !(options.mode === "replay" && row.intent.state === "attached"))
    )
      return { refused: "target_stale" };
    return { ok: true };
  },
  async execute(tx, context) {
    markOutboxBearingTx(tx);
    const row = await readSlackBreakout(tx, context.target.targetId);
    if (!row) throw new RoutingRefusal("target_missing");
    // Task ownership serializes attachment and supersession for this owner only.
    const predecessors = await activeSlackBreakoutChannels(
      tx,
      row.intent.taskId,
      row.intent.ownerUserId,
    );
    await tx
      .update(slackBreakoutIntents)
      .set({ state: "superseded" })
      .where(
        and(
          eq(slackBreakoutIntents.taskId, row.intent.taskId),
          eq(slackBreakoutIntents.ownerUserId, row.intent.ownerUserId),
          eq(slackBreakoutIntents.state, "attached"),
          ne(slackBreakoutIntents.id, row.intent.id),
        ),
      );
    const channel = await context.channels.attach(0);
    await enqueueOutboxOp(tx, {
      subject: { taskId: row.intent.taskId, channelId: channel.channelId },
      op: "post",
      payload: {
        op: "post",
        text: "Your DM side thread with the agents. Task content is visible to project members. Use the summary controls to approve a post to the original channel.",
        breakoutIntentId: row.intent.id,
      },
      actor: { kind: "agent", agentId: row.offer.agentId },
      idempotencyKey: `breakout-root:${row.intent.id}`,
    });
    for (const id of predecessors.filter((id) => id !== channel.channelId))
      await context.channels.close(id, "breakout_superseded", channel.channelId);
    await tx
      .update(slackBreakoutIntents)
      .set({ state: "attached", channelId: channel.channelId })
      .where(eq(slackBreakoutIntents.id, row.intent.id));
    return { channelId: channel.channelId };
  },
};
const revoke: CapabilityHandler = {
  actorScoped: true,
  async prepare(tx, context) {
    const row = await readSlackBreakout(tx, context.target.targetId);
    return { closeChannelIds: row?.intent.channelId ? [row.intent.channelId] : [] };
  },
  async authorize(tx, context) {
    const row = await readSlackBreakout(tx, context.target.targetId);
    const payload = context.occurrence.payload;
    if (
      row?.intent.state !== "attached" ||
      row.intent.ownerUserId !== context.actor.uncUserId ||
      row.intent.providerUserId !== context.actor.providerUserId ||
      row.intent.generation !== context.target.generation ||
      row.intent.taskId !== context.target.taskId ||
      row.source.coordinates.installationId !== context.occurrence.connectionKey ||
      !isJsonObject(payload) ||
      payload.channelId !== row.intent.dmChannelId
    )
      return { refused: "target_unauthorized" };
    const [channel] = row.intent.channelId
      ? await tx.select().from(taskChannels).where(eq(taskChannels.id, row.intent.channelId))
      : [];
    return channel?.coordinates.thread_ts === payload.threadTs
      ? { ok: true }
      : { refused: "target_unauthorized" };
  },
  async execute(tx, context) {
    markOutboxBearingTx(tx);
    const row = await readSlackBreakout(tx, context.target.targetId);
    if (!row?.intent.channelId) throw new RoutingRefusal("target_missing");
    await context.channels.close(row.intent.channelId, "breakout_revoked");
    await tx
      .update(slackBreakoutIntents)
      .set({ state: "revoked" })
      .where(eq(slackBreakoutIntents.id, row.intent.id));
    return { closed: true };
  },
};
async function refreshOffer(tx: Tx, offer: typeof slackChannelOffers.$inferSelect) {
  if (!offer.outboxId) return;
  await enqueueOutboxOp(tx, {
    subject: { taskId: offer.taskId, channelId: offer.sourceChannelId },
    op: "update",
    payload: {
      op: "update",
      providerMessageId: `offer:${offer.id}`,
      text: "Summary decision recorded.",
      offerId: offer.id,
    },
    actor: { kind: "agent", agentId: offer.agentId },
    idempotencyKey: `summary-card:${offer.id}:${offer.generation + 1}`,
    dependsOnOpId: offer.outboxId,
  });
}
async function summaryEditModal(
  tx: Tx,
  context: CapabilityAuthorizationContext,
): Promise<JsonValue> {
  const row = await readSlackOffer(tx, context.target.targetId);
  if (!row) throw new RoutingRefusal("target_missing");
  const offer = row.offer;
  const [owner] = await tx
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, offer.ownerUserId ?? ""));
  if (!owner || !offer.ownerUserId) throw new RoutingRefusal("target_unauthorized");
  return {
    ui: "modal",
    view: {
      type: "modal",
      callback_id: "summary.edit",
      title: { type: "plain_text", text: "Edit summary" },
      submit: { type: "plain_text", text: "Post to channel" },
      close: { type: "plain_text", text: "Back" },
      private_metadata: JSON.stringify({
        capability: slackCapabilityValue({
          kind: "summary.submit",
          targetId: offer.id,
          taskId: offer.taskId,
          generation: offer.generation,
          exp: Math.min(
            context.target.exp,
            Math.floor((await dueWorkTime(tx)).getTime() / 1000) + 900,
          ),
        }),
        threadTs: row.source.coordinates.thread_ts ?? null,
      }),
      blocks: [
        {
          type: "section",
          text: {
            type: "plain_text",
            text: `Shared by ${offer.attribution ?? owner.name}. Only your approved text is sent to the original channel; mentions are rendered without notifications.`,
          },
        },
        {
          type: "input",
          block_id: "summary",
          label: { type: "plain_text", text: "Summary" },
          element: {
            type: "plain_text_input",
            action_id: "text",
            multiline: true,
            initial_value: offer.draft,
            max_length: 2900,
          },
        },
      ],
    },
  };
}
function summaryHandler(kind: "post" | "edit" | "submit" | "cancel" | "revoke"): CapabilityHandler {
  return {
    opensModal: kind === "edit",
    ...(kind === "edit" ? { replayResult: summaryEditModal } : {}),
    async authorize(tx, context) {
      const check = await offerAuthorization(tx, context);
      if ("refused" in check) return check;
      const offer = check.row.offer;
      if (
        offer.kind !== "summary" ||
        offer.ownerUserId !== context.actor.uncUserId ||
        !check.row.source.side ||
        check.row.source.privacy !== "private"
      )
        return { refused: "target_unauthorized" };
      return offer.state === (kind === "revoke" ? "posted" : "open")
        ? { ok: true }
        : { refused: "target_stale" };
    },
    async execute(tx, context): Promise<JsonValue> {
      const row = await readSlackOffer(tx, context.target.targetId);
      if (!row) throw new RoutingRefusal("target_missing");
      const offer = row.offer;
      const [owner] = await tx
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, offer.ownerUserId ?? ""));
      if (!owner || !offer.ownerUserId) throw new RoutingRefusal("target_unauthorized");
      if (kind === "edit") return summaryEditModal(tx, context);
      markOutboxBearingTx(tx);
      if (kind === "revoke") {
        if (!offer.grantId) throw new RoutingRefusal("target_stale");
        await revokeDisclosureGrant(tx, {
          grantId: offer.grantId,
          generation: offer.generation - 1,
          ownerUserId: offer.ownerUserId,
        });
        await tx
          .update(slackChannelOffers)
          .set({ state: "revoked", generation: offer.generation + 1 })
          .where(eq(slackChannelOffers.id, offer.id));
        await refreshOffer(tx, offer);
        return { revoked: true };
      }
      if (kind === "cancel") {
        await tx
          .update(slackChannelOffers)
          .set({ state: "cancelled", generation: offer.generation + 1 })
          .where(eq(slackChannelOffers.id, offer.id));
        await refreshOffer(tx, offer);
        return { cancelled: true };
      }
      let draft = offer.draft;
      if (kind === "submit") {
        const payload = context.occurrence.payload;
        const state = isJsonObject(payload) ? (payload.state ?? null) : null;
        const field = isJsonObject(state) ? (state.summary ?? null) : null;
        const value = isJsonObject(field) ? (field.text ?? null) : null;
        if (
          !isJsonObject(value) ||
          typeof value.value !== "string" ||
          !value.value.trim() ||
          value.value.length > 2900
        )
          throw new RoutingRefusal("invalid_payload");
        draft = value.value;
      }
      const body = summaryBody(offer.attribution ?? owner.name, draft);
      if (renderSlackOutboxText(body).length > 2900) throw new RoutingRefusal("invalid_payload");
      const draftId = randomUUID();
      await tx.insert(slackSummaryDrafts).values({ id: draftId, offerId: offer.id, body });
      const grant = await createDisclosureGrant(tx, {
        taskId: offer.taskId,
        ownerUserId: offer.ownerUserId,
        sourceChannelId: offer.sourceChannelId,
        generation: offer.generation,
        purpose: "summary",
        target: { kind: "summary_draft", id: draftId, revision: "1" },
        coveredEntities: [],
        destinationChannelIds: offer.destinationChannelIds,
        idempotencyKey: `summary:${offer.id}:${offer.generation}`,
      });
      for (const channelId of offer.destinationChannelIds)
        await enqueueDisclosureOutbox(tx, {
          subject: { taskId: offer.taskId, channelId },
          op: "post",
          payload: { op: "post", text: body },
          actor: { kind: "system" },
          disclosure: { grantId: grant.id, generation: grant.generation },
          idempotencyKey: `summary:${offer.id}:${offer.generation}:${channelId}`,
        });
      await tx
        .update(slackChannelOffers)
        .set({ state: "posted", grantId: grant.id, generation: offer.generation + 1 })
        .where(eq(slackChannelOffers.id, offer.id));
      await refreshOffer(tx, offer);
      return { posted: true };
    },
  };
}
export function registerSlackChannelOfferCapabilities() {
  for (const [kind, handler] of Object.entries({
    "breakout.open": open,
    "breakout.attach": attach,
    "breakout.revoke": revoke,
    "summary.post": summaryHandler("post"),
    "summary.edit": summaryHandler("edit"),
    "summary.submit": summaryHandler("submit"),
    "summary.cancel": summaryHandler("cancel"),
    "summary.revoke": summaryHandler("revoke"),
  }))
    if (!getCapabilityHandler(kind)) registerCapabilityHandler(kind, handler);
}
