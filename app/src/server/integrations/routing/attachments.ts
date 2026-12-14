import { RoutingRefusal } from "./settlement-errors";
import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  fileBlobs,
  integrationDeliveryAttachments,
  integrationInboxDeliveries,
  pendingAgentInputs,
  taskInputMailbox,
  tasks,
} from "@/server/db/schema";
import { fenceUntrusted, withUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import { linkStoredUpload } from "@/server/storage/uploads";
import { extractUploadIds } from "@/lib/upload-refs";
import type { RenderedSegment } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { assertDestinationAccess } from "./access-fence";
import { getAttachmentPreparer } from "./registry";
import { registerRoutingStage, type RoutingStageContext } from "./processor";
import { lockRoutingDelivery } from "./settlement";

export type DeliveryAttachmentTarget =
  | { taskId: string }
  | { pendingInputId: string }
  | { mailboxEntryId: string };
export const ATTACHMENT_MAX_ATTEMPTS = 3;

async function checkpoints(tx: AppDb | Tx, deliveryId: string) {
  return tx
    .select()
    .from(integrationDeliveryAttachments)
    .where(eq(integrationDeliveryAttachments.deliveryId, deliveryId))
    .orderBy(asc(integrationDeliveryAttachments.index));
}

/** Preparation is checkpointed before routing and performs provider I/O only on the root handle. */
export async function prepareDeliveryAttachments(
  db: AppDb,
  context: RoutingStageContext,
): Promise<boolean> {
  const descriptors = context.inbox.attachments;
  if (!descriptors?.length) return false;
  await db.transaction(async (tx) => {
    await lockRoutingDelivery(tx, context.delivery);
    await tx
      .insert(integrationDeliveryAttachments)
      .values(
        descriptors.map((descriptor, index) => ({
          deliveryId: context.delivery.id,
          descriptor,
          index,
        })),
      )
      .onConflictDoNothing();
  });
  const preparer = getAttachmentPreparer(context.inbox.provider);
  const rows = await checkpoints(db, context.delivery.id);
  for (const row of rows) {
    if (row.status !== "pending") continue;
    const descriptor = row.descriptor;
    const rejected =
      !preparer ||
      !Number.isSafeInteger(descriptor.size) ||
      descriptor.size < 0 ||
      descriptor.size > preparer.policy.maxBytes ||
      (preparer.policy.allowedMimeTypes &&
        !preparer.policy.allowedMimeTypes.includes(descriptor.mime));
    if (rejected || row.attempts >= ATTACHMENT_MAX_ATTEMPTS) {
      await db.transaction(async (tx) => {
        await lockRoutingDelivery(tx, context.delivery);
        await tx
          .update(integrationDeliveryAttachments)
          .set({
            status: "failed",
            lastError: rejected ? "attachment_policy_rejected" : "attachment_preparation_failed",
          })
          .where(eq(integrationDeliveryAttachments.id, row.id));
      });
      continue;
    }
    await db.transaction(async (tx) => {
      await lockRoutingDelivery(tx, context.delivery);
      await tx
        .update(integrationDeliveryAttachments)
        .set({ attempts: row.attempts + 1 })
        .where(eq(integrationDeliveryAttachments.id, row.id));
    });
    try {
      const blob = await preparer.prepare(descriptor);
      await db.transaction(async (tx) => {
        await lockRoutingDelivery(tx, context.delivery);
        const [stored] = await tx
          .select()
          .from(fileBlobs)
          .where(and(eq(fileBlobs.objectKey, blob.storageKey), eq(fileBlobs.state, "live")))
          .limit(1)
          .for("share");
        const valid =
          stored?.sizeBytes !== null &&
          stored?.sizeBytes !== undefined &&
          stored.sizeBytes <= preparer.policy.maxBytes;
        await tx
          .update(integrationDeliveryAttachments)
          .set(
            valid
              ? {
                  status: "stored",
                  storageKey: blob.storageKey,
                  lastError: null,
                }
              : { status: "failed", lastError: "attachment_blob_unavailable" },
          )
          .where(eq(integrationDeliveryAttachments.id, row.id));
      });
    } catch (error) {
      await db.transaction(async (tx) => {
        await lockRoutingDelivery(tx, context.delivery);
        await tx
          .update(integrationDeliveryAttachments)
          .set({
            status:
              error instanceof RoutingRefusal || row.attempts + 1 >= ATTACHMENT_MAX_ATTEMPTS
                ? "failed"
                : "pending",
            lastError:
              error instanceof RoutingRefusal && error.reason === "external_cause_blocked"
                ? "external_cause_blocked"
                : "attachment_preparation_failed",
          })
          .where(eq(integrationDeliveryAttachments.id, row.id));
      });
    }
  }
  return db.transaction(async (tx) => {
    await lockRoutingDelivery(tx, context.delivery);
    const pending = (await checkpoints(tx, context.delivery.id)).filter(
      (row) => row.status === "pending",
    );
    const next = pending.length
      ? new Date(
          (await dueWorkTime(tx)).getTime() +
            Math.min(60_000, 1_000 * 2 ** Math.max(...pending.map((row) => row.attempts))),
        )
      : null;
    await tx
      .update(integrationInboxDeliveries)
      .set({
        ...(next ? { dueAt: next } : {}),
        retryNotBefore: next,
      })
      .where(eq(integrationInboxDeliveries.id, context.delivery.id));
    return pending.length > 0;
  });
}

/** Notes for attachments `text` doesn't already link. */
async function deliveryAttachmentNotes(
  tx: Tx,
  deliveryId: string,
  text: string,
): Promise<string[]> {
  const rows = await checkpoints(tx, deliveryId);
  const linked = new Set(extractUploadIds(text));
  const notes: string[] = [];
  for (const row of rows) {
    if (row.status === "stored" && linked.has(row.attachmentId ?? row.id)) continue;
    if (row.status === "stored") {
      const [blob] = await tx
        .select({ id: fileBlobs.id })
        .from(fileBlobs)
        .where(and(eq(fileBlobs.objectKey, row.storageKey ?? ""), eq(fileBlobs.state, "live")))
        .limit(1);
      if (!blob) {
        await tx
          .update(integrationDeliveryAttachments)
          .set({ status: "failed", lastError: "attachment_blob_unavailable" })
          .where(eq(integrationDeliveryAttachments.id, row.id));
        notes.push(`Attachment unavailable: ${row.descriptor.name}`);
      } else
        notes.push(`Attachment: ${row.descriptor.name}\nupload://${row.attachmentId ?? row.id}`);
    } else if (row.status === "failed")
      notes.push(`Attachment unavailable: ${row.descriptor.name}`);
  }
  return notes;
}

/** Decorate once, before freezing an input and its transcript event. */
export async function decorateDeliveryAttachmentInput(
  tx: Tx,
  deliveryId: string,
  text: string,
): Promise<string> {
  const notes = await deliveryAttachmentNotes(tx, deliveryId, text);
  const suffix = notes.length
    ? `\n\n${fenceUntrusted(notes.join("\n"), "integration-attachments")}`
    : "";
  return suffix && !text.endsWith(suffix) ? withUntrustedNotice(text + suffix) : text;
}

/** Caller owns destination authority and task/input locks; this seam never reacquires the fence. */
export async function linkDeliveryAttachments(
  tx: Tx,
  deliveryId: string,
  target: DeliveryAttachmentTarget,
): Promise<void> {
  const rows = await checkpoints(tx, deliveryId);
  if (!rows.length) return;
  let taskId: string | undefined;
  if ("taskId" in target) taskId = target.taskId;
  else if ("pendingInputId" in target) {
    const [row] = await tx
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.id, target.pendingInputId),
          eq(pendingAgentInputs.integrationDeliveryId, deliveryId),
        ),
      )
      .limit(1);
    taskId = row?.taskId;
  } else {
    const [row] = await tx
      .select()
      .from(taskInputMailbox)
      .where(
        and(
          eq(taskInputMailbox.id, target.mailboxEntryId),
          eq(taskInputMailbox.deliveryId, deliveryId),
        ),
      )
      .limit(1);
    taskId = row?.taskId;
  }
  const [task] = taskId ? await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1) : [];
  if (!task) throw new Error("Attachment destination is missing");
  assertDestinationAccess(tx, task.projectId);
  for (const row of rows) {
    if (row.status !== "stored" || !row.storageKey) continue;
    const id = await linkStoredUpload(tx, {
      id: row.attachmentId ?? row.id,
      taskId: task.id,
      projectId: task.projectId,
      storageKey: row.storageKey,
      filename: row.descriptor.name,
      mimeType: row.descriptor.mime,
    });
    await tx
      .update(integrationDeliveryAttachments)
      .set(
        id ? { attachmentId: id } : { status: "failed", lastError: "attachment_blob_unavailable" },
      )
      .where(eq(integrationDeliveryAttachments.id, row.id));
  }
  if ("taskId" in target) {
    const notes = await deliveryAttachmentNotes(tx, deliveryId, task.content);
    const suffix = notes.length ? `\n\n${notes.join("\n")}` : "";
    const content = task.content + suffix;
    const original = task.integrationProvenance?.content;
    const segments: RenderedSegment[] =
      original && original.map((segment) => segment.text).join("") === task.content
        ? original
        : [{ text: task.content, trusted: false }];
    const integrationProvenance = {
      ...task.integrationProvenance,
      content: [...segments, ...(suffix ? [{ text: suffix, trusted: false }] : [])],
    };
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Called only by the lifecycle constructor before its initial event, inside the fenced create transaction.
    await tx.update(tasks).set({ content, integrationProvenance }).where(eq(tasks.id, task.id));
  }
}

let registered = false;
export function registerAttachmentRoutingStage(): void {
  if (registered) return;
  registerRoutingStage("attachments", prepareDeliveryAttachments);
  registered = true;
}
