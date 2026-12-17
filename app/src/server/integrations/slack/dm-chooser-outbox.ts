import { replacementOpen } from "../routing/decision-group-state";
import { escapeSlackEntities } from "./entities";
import { asc, eq, or } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import {
  integrationInboxDeliveries,
  integrationOutbox,
  slackDmChooserChoices,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type {
  DispatchOutcome,
  OutboxHandlerContext,
  OutboxRow,
  ReconcileOutcome,
} from "../routing/registry";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { loadEffectiveInboxByDeliveryId } from "../routing/occurrence-preparation";
import { readSlackDmProjection, slackDmCandidates } from "./dm-chooser";
import { slackCapabilityValue } from "./press-normalize";
import type { SlackClient } from "./client";
import {
  reconcileSlackMessage,
  slackOutboxReceipt,
  type SlackOutboxCoordinates,
} from "./outbox-reconcile";

async function projectionForOp(db: AppDb, op: OutboxRow) {
  const match = /^(dm-chooser|dm-quote):([0-9a-f-]{36}):/.exec(op.idempotencyKey);
  if (!match?.[2]) return null;
  const row = await readSlackDmProjection(db, match[2]);
  if (
    !row ||
    op.subjectKind !== "pre_task" ||
    row.rootDeliveryId !== op.deliveryId ||
    row.accountId !== op.accountId ||
    row.projectId !== op.projectId ||
    row.installationId !== op.destination.connection.connectionKey
  )
    return null;
  return { row, quote: match[1] === "dm-quote" };
}
async function readChooserMessageWitness(
  db: AppDb,
  row: NonNullable<Awaited<ReturnType<typeof readSlackDmProjection>>>,
  quote: boolean,
) {
  const marker = quote ? row.quoteCreateMarker : row.createMarker;
  const ts = quote ? row.quoteCreateTs : row.createTs;
  if (marker && ts) return { marker, ts };
  const initialId = quote ? row.quoteCreateOpId : row.createOpId;
  const [initial] = initialId
    ? await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, initialId))
    : [];
  if (!initial && initialId) {
    const fresh = await readSlackDmProjection(db, row.id);
    return {
      marker: quote ? fresh?.quoteCreateMarker : fresh?.createMarker,
      ts: quote ? fresh?.quoteCreateTs : fresh?.createTs,
    };
  }
  return {
    marker: marker ?? initial?.marker ?? initial?.idempotencyKey,
    ts: ts ?? (initial?.status === "sent" ? initial.providerMessageId : null),
  };
}
class StaleChooserRender extends Error {}
const closedChooser = {
  text: "This chooser is closed. Send a new message to start again.",
  blocks: [],
};
async function chooserRender(
  db: AppDb,
  row: NonNullable<Awaited<ReturnType<typeof readSlackDmProjection>>>,
) {
  const [root] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, row.rootDeliveryId));
  const inbox = await loadEffectiveInboxByDeliveryId(db, row.rootDeliveryId);
  const phase = root?.decisionState?.phase;
  if (
    !root ||
    !inbox ||
    phase !== "awaiting" ||
    !root.decisionExpiresAt ||
    (root.decisionState?.replacementCutoff
      ? !(await replacementOpen(db, root, true))
      : root.decisionExpiresAt <= (await dueWorkTime(db)))
  ) {
    const members =
      phase === "active"
        ? await db
            .select()
            .from(integrationInboxDeliveries)
            .where(
              or(
                eq(integrationInboxDeliveries.id, row.rootDeliveryId),
                eq(integrationInboxDeliveries.decisionGroupId, row.rootDeliveryId),
              ),
            )
        : [];
    const text =
      phase === "active"
        ? members.some((member) => member.decision === "created" || member.decision === "followup")
          ? "Your messages were picked up."
          : members.some((member) => member.reason === "followup_disabled")
            ? "Your messages were recorded without delivery because follow-ups are disabled for this conversation."
            : "Your messages were recorded without adding task input."
        : phase === "selected" || phase === "activating"
          ? "Choice recorded. Picking up your messages…"
          : phase === "failed"
            ? "This choice couldn't be activated. Remaining messages return to fresh routing."
            : "This chooser is closed. Send a new message to start again.";
    return { text, blocks: [] as JsonValue[] };
  }
  const choices = await db
    .select()
    .from(slackDmChooserChoices)
    .where(eq(slackDmChooserChoices.projectionId, row.id))
    .orderBy(asc(slackDmChooserChoices.position));
  const candidates = await slackDmCandidates(db, inbox, row.projectId);
  const live = choices.filter((choice) =>
    choice.outcome.kind === "new"
      ? root.candidates.some(
          (candidate) =>
            choice.outcome.kind === "new" &&
            candidate.enabled &&
            candidate.loopId === choice.outcome.loopId &&
            candidate.revisionId === choice.outcome.revisionId,
        )
      : candidates.some(
          (candidate) =>
            choice.outcome.kind === "existing" &&
            candidate.channel.id === choice.outcome.channelId &&
            candidate.task.id === choice.outcome.taskId,
        ),
  );
  const expiresAt = root.decisionExpiresAt;
  const token = (id: string) =>
    slackCapabilityValue({
      kind: "dm.choose",
      targetId: id,
      generation: row.generation,
      exp: Math.ceil(expiresAt.getTime() / 1000),
    });
  const start = live.find((choice) => choice.outcome.kind === "new");
  const existing = live.filter((choice) => choice.outcome.kind === "existing");
  const button = (choice: (typeof choices)[number]) => ({
    type: "button",
    action_id: `unc_capability:dm.choose:${choice.id}`,
    text: { type: "plain_text", text: choice.label.slice(0, 75) || "Conversation" },
    value: token(choice.id),
  });
  const text = "Where does this message belong? I've held on to it until you say.";
  const blocks: JsonValue[] = [{ type: "section", text: { type: "plain_text", text } }];
  const buttons = [
    ...(start ? [{ ...button(start), style: "primary" }] : []),
    ...existing.slice(0, 3).map(button),
  ];
  if (buttons.length) blocks.push({ type: "actions", elements: buttons });
  if (existing.length > 3)
    blocks.push({
      type: "section",
      text: { type: "plain_text", text: "Older conversations" },
      accessory: {
        type: "static_select",
        action_id: "unc_capability:dm.choose",
        placeholder: { type: "plain_text", text: "Pick another conversation" },
        options: existing.slice(3, 103).map((choice) => ({
          text: { type: "plain_text", text: choice.label.slice(0, 75) || "Conversation" },
          value: token(choice.id),
        })),
      },
    });
  if (row.overflowed)
    blocks.push({
      type: "context",
      elements: [
        {
          type: "plain_text",
          text: "Older conversations aren't listed here. Reply inside a thread to carry that one on.",
        },
      ],
    });
  if (
    root.decisionState?.replacementCutoff &&
    (root.decisionGeneration !== row.generation || !(await replacementOpen(db, root, true)))
  )
    return closedChooser;
  return { text, blocks, replacement: root.decisionState?.replacementCutoff ? root : null };
}
export async function dispatchSlackDmChooserOutbox(input: {
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  ctx: OutboxHandlerContext;
}): Promise<DispatchOutcome | undefined> {
  const { client, op, coordinates, ctx } = input;
  const projection = await projectionForOp(ctx.db, op);
  if (!projection) return undefined;
  const { row, quote } = projection;
  const payload = op.payload;
  if (!("op" in payload) || (payload.op !== "post" && payload.op !== "update"))
    return { rejected: true, code: "provider_rejected" };
  const { marker, ts } = await readChooserMessageWitness(ctx.db, row, quote);
  if (!marker) return { rejected: true, code: "provider_rejected" };
  const content = quote
    ? {
        text: escapeSlackEntities(payload.text),
        blocks: [
          { type: "section", text: { type: "plain_text", text: payload.text } },
        ] as JsonValue[],
      }
    : await chooserRender(ctx.db, row);
  const root = "replacement" in content ? content.replacement : null;
  const write = async (
    body: { text: string; blocks: JsonValue[] },
    attempt: import("./client").SlackAttemptOptions,
  ): Promise<DispatchOutcome> => {
    const message = {
      channel: coordinates.channel,
      text: body.text,
      blocks: body.blocks,
      metadata: {
        event_type: "unc_outbox",
        event_payload: { marker },
      },
      maxRetries: 0,
    };
    if (payload.op === "update") {
      if (!ts) return { not_sent: true, retryable: true };
      await client.chatUpdate({ ...message, ts }, attempt);
      return {
        sent: true,
        providerMessageId: ts,
        receipt: slackOutboxReceipt(coordinates, ts),
      };
    }
    const sent = await client.chatPostMessage(
      { ...message, ...(coordinates.thread_ts ? { thread_ts: coordinates.thread_ts } : {}) },
      attempt,
    );
    return sent.ts
      ? {
          sent: true,
          providerMessageId: sent.ts,
          receipt: slackOutboxReceipt(coordinates, sent.ts),
        }
      : { ambiguous: true };
  };
  if (!root) return write(content, { signal: ctx.signal });
  try {
    return await write(content, {
      signal: ctx.signal,
      checkWrite: async (tx, deliveryId) => {
        if (deliveryId !== root.id || !(await replacementOpen(tx, root, true)))
          throw new StaleChooserRender();
      },
    });
  } catch (error) {
    // Only the pre-send fence can request a second render. Never replay ambiguous I/O.
    if (!(error instanceof StaleChooserRender)) throw error;
    return write(closedChooser, { signal: ctx.signal });
  }
}
export async function reconcileSlackDmChooserOutbox(input: {
  db: AppDb;
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  self: { botId: string | null; appId: string | null };
  signal: AbortSignal;
}): Promise<ReconcileOutcome | undefined> {
  const projection = await projectionForOp(input.db, input.op);
  if (!projection) return undefined;
  const { marker } = await readChooserMessageWitness(input.db, projection.row, projection.quote);
  if (!marker) return { unknown: true };
  const found = await reconcileSlackMessage({
    ...input,
    op: { ...input.op, marker },
  });
  if (!("found" in found) || input.op.op !== "update") return found;
  const result = await dispatchSlackDmChooserOutbox({
    ...input,
    ctx: {
      db: input.db,
      signal: input.signal,
      checkpoint: async () => {
        /* No provider-side preparation checkpoint for text writes. */
      },
    },
  });
  return result && "sent" in result ? found : { unknown: true };
}
