import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { fileBlobs, integrationDeliveryAttachments } from "@/server/db/schema";
import type { RenderedField } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { getFileStorage } from "@/server/storage";
import {
  abandonBlob,
  publishBlob,
  recordBlobWrite,
  releaseBlob,
  reserveBlob,
} from "@/server/storage/blobs";
import { storedObjectHeaders } from "@/server/storage/serve";
import type { InboxDelivery } from "./registry";
import { lockRoutingDelivery } from "./settlement";
import { RoutingDeferred } from "./settlement-errors";
import { render, type RenderOptions, type RenderedTemplate } from "./template-language/render";
import type { TemplateEnvironment } from "./template-language/paths";

// Provider attachment indexes start at zero; this slot belongs only to core-rendered text.
const FULL_TEXT_INDEX = -1;
const FULL_TEXT_NAME = "integration-event-text.txt";
const fullTextRef = (text: string) =>
  `core:event.text:${createHash("sha256").update(text).digest("hex")}`;

export class MessageTextAttachmentRequired extends RoutingDeferred {
  constructor(
    readonly deliveryId: string,
    readonly text: string,
  ) {
    super("message_text_attachment_pending");
  }
}

/** A clipped continuation cannot commit until its complete source has a durable checkpoint. */
export async function renderDeliveryMessage(
  tx: Tx,
  deliveryId: string,
  template: string,
  environment: TemplateEnvironment,
  options: RenderOptions,
): Promise<RenderedField> {
  return completeDeliveryMessage(tx, deliveryId, render(template, environment, options), options);
}

export async function completeDeliveryMessage(
  tx: Tx,
  deliveryId: string,
  rendered: RenderedTemplate,
  options: Pick<RenderOptions, "maxLength"> = {},
): Promise<RenderedField> {
  const { overflowEventText, text, segments } = rendered;
  if (overflowEventText === undefined) return { text, segments };
  const [attachment] = await tx
    .select({ descriptor: integrationDeliveryAttachments.descriptor })
    .from(integrationDeliveryAttachments)
    .innerJoin(fileBlobs, eq(fileBlobs.objectKey, integrationDeliveryAttachments.storageKey))
    .where(
      and(
        eq(integrationDeliveryAttachments.deliveryId, deliveryId),
        eq(integrationDeliveryAttachments.index, FULL_TEXT_INDEX),
        eq(integrationDeliveryAttachments.status, "stored"),
        eq(fileBlobs.state, "live"),
      ),
    );
  if (attachment?.descriptor.ref !== fullTextRef(overflowEventText))
    throw new MessageTextAttachmentRequired(deliveryId, overflowEventText);
  const maxLength = Math.min(options.maxLength ?? 20_000, 20_000);
  const notice = `\n\n[Inline excerpt; the full text is attached as ${FULL_TEXT_NAME}.]`.slice(
    0,
    maxLength,
  );
  let remaining = Math.max(0, maxLength - notice.length);
  const excerpt = segments.flatMap((segment) => {
    const kept = segment.text.slice(0, remaining);
    remaining -= kept.length;
    return kept ? [{ ...segment, text: kept }] : [];
  });
  const result = [...excerpt, { text: notice, trusted: true }];
  return { text: result.map((segment) => segment.text).join(""), segments: result };
}

/** Object I/O runs only after the routing transaction rolls back, under the same delivery lease. */
export async function prepareMessageTextAttachment(
  db: AppDb,
  delivery: InboxDelivery,
  text: string,
  fence: (tx: Tx) => Promise<void> = async (tx) => {
    await lockRoutingDelivery(tx, delivery);
  },
): Promise<void> {
  const storage = getFileStorage();
  const body = Buffer.from(text, "utf8");
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind: "upload",
    key: `uploads/${randomUUID()}`,
  });
  try {
    const stored = await storage.put(blob.objectKey, body, {
      contentLength: body.length,
      headers: storedObjectHeaders("upload", { filename: FULL_TEXT_NAME, mimeType: "text/plain" }),
    });
    await recordBlobWrite(db, blob.id, stored);
    await db.transaction(async (tx) => {
      await fence(tx);
      const [previous] = await tx
        .select({ blobId: fileBlobs.id })
        .from(integrationDeliveryAttachments)
        .innerJoin(fileBlobs, eq(fileBlobs.objectKey, integrationDeliveryAttachments.storageKey))
        .where(
          and(
            eq(integrationDeliveryAttachments.deliveryId, delivery.id),
            eq(integrationDeliveryAttachments.index, FULL_TEXT_INDEX),
          ),
        );
      await publishBlob(tx, blob.id);
      await tx
        .insert(integrationDeliveryAttachments)
        .values({
          deliveryId: delivery.id,
          index: FULL_TEXT_INDEX,
          descriptor: {
            ref: fullTextRef(text),
            name: FULL_TEXT_NAME,
            size: body.length,
            mime: "text/plain",
          },
          status: "stored",
          storageKey: blob.objectKey,
        })
        .onConflictDoUpdate({
          target: [integrationDeliveryAttachments.deliveryId, integrationDeliveryAttachments.index],
          set: {
            storageKey: blob.objectKey,
            status: "stored",
            descriptor: {
              ref: fullTextRef(text),
              name: FULL_TEXT_NAME,
              size: body.length,
              mime: "text/plain",
            },
            attachmentId: null,
            lastError: null,
          },
        });
      if (previous) await releaseBlob(tx, previous.blobId);
    });
  } catch (error) {
    await abandonBlob(db, blob.id);
    throw error;
  }
}
