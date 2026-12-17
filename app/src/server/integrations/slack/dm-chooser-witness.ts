import { eq } from "drizzle-orm";
import { isJsonObject } from "@/lib/json-value";
import { slackDmChooserProjections } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { OutboxRow } from "../routing/registry";

/** Checkpoint the actual sent message in the same transaction as its outbox settlement. */
export async function recordSlackDmChooserWitness(tx: Tx, op: OutboxRow, ts: string) {
  if (op.op !== "post" || op.destination.provider !== "slack" || op.subjectKind !== "pre_task")
    return;
  const marker = op.marker ?? op.idempotencyKey;
  if (op.idempotencyKey.startsWith("dm-chooser:"))
    await tx
      .update(slackDmChooserProjections)
      .set({ createMarker: marker, createTs: ts })
      .where(eq(slackDmChooserProjections.createOpId, op.id));
  if (op.idempotencyKey.startsWith("dm-quote:")) {
    const coordinates = op.destination.coordinates;
    if (!isJsonObject(coordinates)) return;
    await tx
      .update(slackDmChooserProjections)
      .set({
        quoteCreateMarker: marker,
        quoteCreateTs: ts,
        quoteChannelId: typeof coordinates.channel === "string" ? coordinates.channel : null,
        quoteThreadTs: typeof coordinates.thread_ts === "string" ? coordinates.thread_ts : null,
      })
      .where(eq(slackDmChooserProjections.quoteCreateOpId, op.id));
  }
}
