import { randomUUID } from "node:crypto";
import { uploads } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { lockPendingBlob, publishBlob } from "./blobs";

/** Destination authority/task fences precede this step. Object writes are complete before entering tx. */
export async function finalizePendingUpload(
  tx: Tx,
  input: {
    blobId: string;
    /** An id the caller already linked from text; a fresh one otherwise. */
    uploadId?: string;
    projectId: string;
    taskId: string;
    filename: string;
    mimeType: string;
  },
): Promise<{ uploadId: string; filename: string }> {
  const blob = await lockPendingBlob(tx, input.blobId);
  if (blob.kind !== "upload" || blob.sizeBytes === null || blob.sha256 === null)
    throw new Error("Pending upload has no verified object");
  const uploadId = input.uploadId ?? randomUUID();
  await tx.insert(uploads).values({
    id: uploadId,
    projectId: input.projectId,
    taskId: input.taskId,
    uploadedBy: null,
    filename: input.filename,
    mimeType: input.mimeType,
    blobId: blob.id,
    sizeBytes: blob.sizeBytes,
  });
  await publishBlob(tx, blob.id);
  return { uploadId, filename: input.filename };
}
