import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
import { OutboxError } from "../outbound/errors";
import { buildTaskTarget } from "@/server/routing/task-url";
import { eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { integrationOutbox, users } from "@/server/db/schema";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import type { OutboxRow } from "../routing/registry";
import { readSlackBreakout, readSlackOffer } from "./channel-offer-storage";
import { summaryBody } from "./summary-body";
import { renderSlackOutboxText } from "./outbox-render";
import { slackCapabilityActionId, slackCapabilityValue } from "./press-normalize";

function button(
  kind: string,
  label: string,
  id: string,
  taskId: string,
  generation: number,
): JsonObject {
  return {
    type: "button",
    action_id: slackCapabilityActionId(kind),
    text: { type: "plain_text", text: label },
    value: slackCapabilityValue({
      kind,
      targetId: id,
      taskId,
      generation,
      exp: Math.floor(Date.now() / 1000) + 30 * 86400,
    }),
  };
}
export async function renderSlackChannelOffer(
  db: AppDb,
  op: OutboxRow,
): Promise<{ text: string; blocks: JsonObject[]; providerMessageId?: string } | null> {
  const payload = op.payload;
  if (!("op" in payload)) return null;
  if (payload.op === "create_root" && payload.breakoutIntentId) {
    const row = await readSlackBreakout(db, payload.breakoutIntentId);
    if (!row || row.intent.channelId !== op.channelId || row.intent.state !== "attached")
      throw new OutboxError("destination_unauthorized");
    const buttons: JsonObject[] = [
      button(
        "breakout.revoke",
        "Close DM thread",
        row.intent.id,
        row.intent.taskId,
        row.intent.generation,
      ),
    ];
    const origin = resolveUsableExternalPublicOrigin();
    const target = origin ? await buildTaskTarget(db, row.intent.taskId) : null;
    if (origin && target)
      buttons.push({
        type: "button",
        action_id: "unc_breakout_link",
        text: { type: "plain_text", text: "Open task" },
        url: externalUrlFor(target, getUrlPolicy(), origin),
      });
    const text = renderSlackOutboxText(payload.text);
    return {
      text,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "actions", elements: buttons },
      ],
    };
  }
  if (!("offerId" in payload) || !payload.offerId) return null;
  const row = await readSlackOffer(db, payload.offerId);
  if (!row || row.offer.taskId !== op.taskId || row.offer.sourceChannelId !== op.channelId)
    throw new OutboxError("destination_unauthorized");
  let body = row.offer.draft;
  if (row.offer.kind === "summary") {
    const [owner] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, row.offer.ownerUserId ?? ""));
    if (!owner) throw new OutboxError("destination_unauthorized");
    body = summaryBody(row.offer.attribution ?? owner.name, body);
  }
  const text = renderSlackOutboxText(
    row.offer.state === "open"
      ? body
      : row.offer.state === "posted"
        ? "Summary shared with the original channel."
        : row.offer.state === "cancelled"
          ? "Summary cancelled; nothing was shared."
          : "Shared summary revoked.",
  );
  const controls =
    row.offer.state === "open"
      ? row.offer.kind === "breakout"
        ? [
            button(
              "breakout.open",
              "Continue in DM",
              row.offer.id,
              row.offer.taskId,
              row.offer.generation,
            ),
          ]
        : [
            button(
              "summary.post",
              "Post to channel",
              row.offer.id,
              row.offer.taskId,
              row.offer.generation,
            ),
            button("summary.edit", "Edit", row.offer.id, row.offer.taskId, row.offer.generation),
            button(
              "summary.cancel",
              "Cancel",
              row.offer.id,
              row.offer.taskId,
              row.offer.generation,
            ),
          ]
      : row.offer.state === "posted"
        ? [
            button(
              "summary.revoke",
              "Revoke shared summary",
              row.offer.id,
              row.offer.taskId,
              row.offer.generation,
            ),
          ]
        : [];
  if (row.offer.kind === "breakout") {
    const origin = resolveUsableExternalPublicOrigin();
    const target = origin ? await buildTaskTarget(db, row.offer.taskId) : null;
    if (origin && target)
      controls.push({
        type: "button",
        action_id: "unc_breakout_link",
        text: { type: "plain_text", text: "Open task" },
        url: externalUrlFor(target, getUrlPolicy(), origin),
      });
  }
  let providerMessageId: string | undefined;
  if (payload.op === "update") {
    const [posted] = row.offer.outboxId
      ? await db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, row.offer.outboxId))
      : [];
    if (!posted?.providerMessageId || !["sent", "unconfirmed"].includes(posted.status))
      throw new OutboxError("invalid_payload");
    providerMessageId = posted.providerMessageId;
  }
  return {
    text,
    blocks: [
      ...Array.from({ length: Math.ceil(text.length / 2900) }, (_, i) => ({
        type: "section",
        text: { type: "mrkdwn", text: text.slice(i * 2900, (i + 1) * 2900) },
      })),
      ...(controls.length ? [{ type: "actions", elements: controls }] : []),
    ],
    ...(providerMessageId ? { providerMessageId } : {}),
  };
}
