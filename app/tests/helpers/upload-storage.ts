import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { fileBlobs, storageMaintenance, type FileBlobKind } from "@/server/db/schema";
import {
  runStorageMaintenance,
  seedStorageMaintenance,
  STORAGE_MAINTENANCE_ID,
  STORAGE_REFERENCE_RECHECK_MS,
} from "@/server/storage/maintenance";
import type { AppDb } from "@/server/db/client";
import { getFileStorage } from "@/server/storage";
import { resolveUploadSource } from "@/server/storage/uploads";
import { publishBlob, reserveBlob } from "@/server/storage/blobs";

/** Store bytes as a live blob without references and return its id for row fixtures. */
export async function storeTestBlob(
  db: AppDb,
  body: Buffer | string = "test file",
  kind: FileBlobKind = "upload",
): Promise<string> {
  const bytes = Buffer.from(body);
  const storage = getFileStorage();
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind,
    key: `${kind === "artifact" ? "artifacts" : "uploads"}/${randomUUID()}`,
  });
  const result = await storage.put(blob.objectKey, bytes, { contentLength: bytes.length });
  await db.transaction((tx) => publishBlob(tx, blob.id, result));
  return blob.id;
}

/** Whether a blob row is still present with its stored object. */
export async function storedBlobExists(db: AppDb, blobId: string): Promise<boolean> {
  const [blob] = await db.select().from(fileBlobs).where(eq(fileBlobs.id, blobId));
  if (!blob) return false;
  return (await getFileStorage(blob.backend).stat(blob.objectKey)) !== null;
}

export async function readUploadText(db: AppDb, row: { blobId: string }): Promise<string> {
  const source = await resolveUploadSource(db, row);
  const stream = await getFileStorage(source.backend).read(source.objectKey);
  const chunks: Buffer[] = [];
  for await (const chunk of stream as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** Age publication and reference checks, then run the real maintenance passes. */
export async function reclaimStoredFiles(db: AppDb): Promise<void> {
  const now = Date.now();
  await db.update(fileBlobs).set({
    createdAt: new Date(now - 11 * 60_000),
    referenceCheckedAt: new Date(now - STORAGE_REFERENCE_RECHECK_MS),
  });
  await seedStorageMaintenance(db);
  const token = randomUUID();
  await db
    .update(storageMaintenance)
    .set({ claimToken: token, claimUntil: new Date(Date.now() + 60 * 60_000) })
    .where(eq(storageMaintenance.id, STORAGE_MAINTENANCE_ID));
  await runStorageMaintenance(db, { token });
}
