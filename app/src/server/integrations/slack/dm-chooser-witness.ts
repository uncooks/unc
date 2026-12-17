import { and, eq } from "drizzle-orm";
import { isJsonObject } from "@/lib/json-value";
import { integrationInboxDeliveries, slackDmChooserProjections } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { OutboxRow } from "../routing/registry";

/** A refresh orders expiry; only the confirmed create identifies the message to close. */
export async function canCloseAfterFailedSlackDmRefresh(
  tx: Tx,
  op: OutboxRow,
  refresh: OutboxRow,
): Promise<boolean> {
  if (
    op.destination.provider !== "slack" ||
    op.subjectKind !== "pre_task" ||
    op.op !== "update" ||
    !op.deliveryId ||
    !op.idempotencyKey.endsWith(":settled:expired") ||
    refresh.op !== "update" ||
    refresh.deliveryId !== op.deliveryId
  )
    return false;
  const projection = slackDmChooserProjections;
  const root = integrationInboxDeliveries;
  const [witness] = await tx
    .select({
      id: projection.id,
      ts: projection.createTs,
      marker: projection.createMarker,
      state: root.decisionState,
    })
    .from(root)
    .innerJoin(
      projection,
      and(
        eq(projection.rootDeliveryId, root.id),
        eq(projection.generation, root.decisionGeneration),
      ),
    )
    .where(eq(root.id, op.deliveryId));
  if (!witness?.ts || !witness.marker || witness.state?.failure !== "decision_expired")
    return false;
  const prefix = `dm-chooser:${witness.id}:`;
  return (
    witness.state.phase === "settled" &&
    op.idempotencyKey === `${prefix}${witness.state.renderRevision}:settled:expired` &&
    refresh.idempotencyKey.startsWith(prefix)
  );
}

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
