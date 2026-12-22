import { withWakeBotDelivery } from "./wake-bots";
import { and, eq, gt, isNull } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { integrationInbox, integrationInboxDeliveries } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { assertJsonbSafe } from "./jsonb-safe";
import {
  getIntegrationProvider,
  type InboxDelivery,
  type InboxOccurrence,
  type EnrichedOccurrenceProjection,
} from "./registry";
import { lockRoutingDelivery, RoutingDeferred, RoutingRefusal, RoutingRetry } from "./settlement";
import { CodeOwnershipObservationChanged } from "./code-ownership";

import { integrationActorSchema } from "./actor-schema";
import { prepareTagDelivery } from "../forge/tag-delivery";

const projectionSchema = z.strictObject({
  envelope: z.strictObject({
    ignoredReason: z.string().optional(),
    provider: z.string(),
    type: z.string(),
    subtype: z.string().optional(),
    actor: integrationActorSchema,
    text: z.string().optional(),
    url: z.string().optional(),
    subject: z.record(z.string(), z.json()),
    receivedAt: z.string(),
    command: z.record(z.string(), z.json()).optional(),
  }),
  payload: z.json(),
  attachments: z
    .array(
      z.strictObject({
        ref: z.string(),
        name: z.string(),
        size: z.number().int().nonnegative(),
        mime: z.string(),
      }),
    )
    .optional(),
  parentRootMarker: z.string().max(512).optional(),
  ownRootEcho: z.boolean().optional(),
});

/** Hydrate content and canonical delivery authority; transport identity stays in the inbox. */
export function effectiveInbox(
  inbox: InboxOccurrence,
  delivery: Pick<InboxDelivery, "preparedOccurrence"> & Partial<InboxDelivery>,
): InboxOccurrence {
  if (delivery.id && "wakeBotEntityId" in delivery)
    inbox = withWakeBotDelivery(inbox, delivery as InboxDelivery);
  const projection = delivery.preparedOccurrence;
  return projection
    ? {
        ...inbox,
        envelope: projection.envelope,
        payload: projection.payload,
        attachments: projection.attachments ?? null,
        parentRootMarker: projection.parentRootMarker,
        ownRootEcho: projection.ownRootEcho,
      }
    : inbox;
}

export async function loadEffectiveInbox(
  db: AppDb | Tx,
  delivery: InboxDelivery,
): Promise<InboxOccurrence | undefined> {
  const [inbox] = await db
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, delivery.inboxId))
    .limit(1);
  return inbox ? effectiveInbox(inbox, delivery) : undefined;
}

export async function loadEffectiveInboxByDeliveryId(
  db: AppDb | Tx,
  id: string,
): Promise<InboxOccurrence | undefined> {
  const [delivery] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, id))
    .limit(1);
  return delivery ? loadEffectiveInbox(db, delivery) : undefined;
}

/** Provider I/O never owns a transaction; a live DB-clock lease owns the durable projection. */
export async function prepareOccurrence(
  db: AppDb,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  senderLinkingUnavailable?: boolean,
): Promise<InboxOccurrence> {
  const provider = getIntegrationProvider(inbox.provider);
  const validate = (effective: InboxOccurrence) => {
    const result = provider.validatePreparedOccurrence?.(effective);
    if (result && "refused" in result) throw new RoutingRefusal(result.refused);
    return effective;
  };
  if (
    (inbox.eventType.endsWith(".tag") || inbox.eventType.endsWith(".release")) &&
    (await prepareTagDelivery(db, inbox, delivery))
  )
    return validate(inbox);
  if (delivery.preparedOccurrence) return validate(effectiveInbox(inbox, delivery));
  if (!provider.enrichOccurrence) return validate(inbox);
  let supplied: EnrichedOccurrenceProjection;
  try {
    const signal = AbortSignal.timeout(30_000);
    supplied = await Promise.race([
      provider.enrichOccurrence(db, {
        inbox: structuredClone(inbox),
        signal,
        senderLinkingUnavailable,
      }),
      new Promise<never>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error("enrichment_timeout"));
          },
          {
            once: true,
          },
        );
      }),
    ]);
  } catch (error) {
    if (error instanceof CodeOwnershipObservationChanged) throw error;
    if (error instanceof RoutingRefusal || error instanceof RoutingDeferred) throw error;
    throw new RoutingDeferred("enrichment_pending");
  }
  const parsed = projectionSchema.safeParse(supplied);
  if (!parsed.success) throw new RoutingRefusal("enrichment_invalid");
  const projection = parsed.data;
  try {
    assertJsonbSafe(projection);
  } catch {
    throw new RoutingRefusal("enrichment_invalid");
  }
  validate(effectiveInbox(inbox, { preparedOccurrence: projection }));
  // The projection is deliberately incapable of replacing account, connection, occurrence,
  // revision or routing keys. Envelope identity is checked independently of content.
  for (const key of [
    "ignoredReason",
    "provider",
    "type",
    "subtype",
    "actor",
    "subject",
    "receivedAt",
  ] as const)
    if (!isDeepStrictEqual(projection.envelope[key], inbox.envelope[key]))
      throw new RoutingRefusal("enrichment_invalid");
  if (!delivery.claimToken) throw new RoutingRetry("lost_lease");
  const [saved] = await db
    .update(integrationInboxDeliveries)
    .set({ preparedOccurrence: projection })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        eq(integrationInboxDeliveries.claimToken, delivery.claimToken),
        gt(integrationInboxDeliveries.claimUntil, dbNow()),
        isNull(integrationInboxDeliveries.preparedOccurrence),
        eq(integrationInboxDeliveries.status, delivery.status),
      ),
    )
    .returning();
  if (!saved) throw new RoutingRetry("lost_lease");
  delivery.preparedOccurrence = saved.preparedOccurrence;
  return validate(effectiveInbox(inbox, saved));
}

/** Only the current delivery lease may discard its frozen content for a fresh provider lookup. */
export async function resetPreparedOccurrence(db: AppDb, delivery: InboxDelivery): Promise<void> {
  await db.transaction(async (tx) => {
    await lockRoutingDelivery(tx, delivery);
    await tx
      .update(integrationInboxDeliveries)
      .set({ preparedOccurrence: null })
      .where(eq(integrationInboxDeliveries.id, delivery.id));
  });
  delivery.preparedOccurrence = null;
}
