import { randomUUID } from "node:crypto";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { serverEnv } from "@/env/server";
import type { AppDb } from "@/server/db/client";
import { fileBlobs, uploads } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { reserveBlob, lockPendingBlob, publishBlob, abandonBlob, type BlobSource } from "./blobs";
import { getFileStorage } from "./index";
import { assertObjectKey } from "./file-storage";
import { storedObjectHeaders } from "./serve";

export interface WriteUploadInput {
  id?: string;
  projectId: string;
  taskId: string | null;
  draftId?: string | null;
  uploadedBy: string | null;
  filename: string;
  mimeType: string;
  body: Buffer;
}
export async function writeUpload(db: AppDb, input: WriteUploadInput): Promise<string> {
  const id = input.id ?? randomUUID();
  const storage = getFileStorage();
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind: "upload",
    key: `uploads/${randomUUID()}`,
  });
  try {
    const result = await storage.put(blob.objectKey, input.body, {
      contentLength: input.body.length,
      headers: storedObjectHeaders("upload", input),
    });
    await db.transaction(async (tx) => {
      await lockPendingBlob(tx, blob.id);
      await insertUploadReference(tx, {
        id,
        projectId: input.projectId,
        taskId: input.taskId,
        draftId: input.draftId ?? null,
        uploadedBy: input.uploadedBy,
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: result.size,
        blobId: blob.id,
      });
      await publishBlob(tx, blob.id, result);
    });
    return id;
  } catch (error) {
    await abandonBlob(db, blob.id).catch(() => undefined);
    throw error;
  }
}

/** Legacy locators remain confined to the local backend during registration. */
export function legacyLocalKey(storedPath: string): string {
  const key = path
    .relative(serverEnv().UPLOADS_DIR, path.resolve(storedPath))
    .split(path.sep)
    .join("/");
  assertObjectKey(key);
  return key;
}
export async function resolveUploadSource(
  db: AppDb | Tx,
  row: { blobId: string | null; storedPath: string | null; sizeBytes: number },
): Promise<BlobSource> {
  if (row.blobId) {
    const [blob] = await db.select().from(fileBlobs).where(eq(fileBlobs.id, row.blobId)).limit(1);
    if (blob?.state !== "live") throw new Error("Upload blob unavailable");
    // Lexically registered legacy blobs acquire their actual size on an authorized read.
    const sizeBytes =
      blob.sizeBytes ??
      (blob.backend === "local"
        ? (await getFileStorage("local").stat(blob.objectKey))?.size
        : null);
    if (sizeBytes == null) throw new Error("Upload blob unavailable");
    return {
      backend: blob.backend,
      objectKey: blob.objectKey,
      sizeBytes,
      sha256: blob.sha256,
    };
  }
  if (!row.storedPath) throw new Error("Upload locator unavailable");
  return { backend: "local", objectKey: legacyLocalKey(row.storedPath), sizeBytes: row.sizeBytes };
}

/** One transactional writer for upload references, shared by online writes and routing links. */
async function insertUploadReference(
  tx: Tx,
  input: typeof uploads.$inferInsert,
  ignoreConflict = false,
): Promise<void> {
  const insert = tx.insert(uploads).values(input);
  if (ignoreConflict) await insert.onConflictDoNothing();
  else await insert;
}

/** Caller owns destination authority and task locks; no object I/O runs inside this transaction. */
export async function linkStoredUpload(
  tx: Tx,
  input: {
    id: string;
    taskId: string;
    projectId: string;
    storageKey: string;
    filename: string;
    mimeType: string;
  },
): Promise<string | null> {
  const [blob] = await tx
    .select()
    .from(fileBlobs)
    .where(and(eq(fileBlobs.objectKey, input.storageKey), eq(fileBlobs.state, "live")))
    .limit(1)
    .for("share");
  if (!blob || blob.sizeBytes === null) return null;
  await insertUploadReference(
    tx,
    {
      id: input.id,
      taskId: input.taskId,
      projectId: input.projectId,
      uploadedBy: null,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: blob.sizeBytes,
      blobId: blob.id,
    },
    true,
  );
  return input.id;
}
