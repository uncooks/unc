import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { fileBlobs, storageMaintenance } from "@/server/db/schema";
import {
  runStorageMaintenance,
  seedStorageMaintenance,
  STORAGE_MAINTENANCE_ID,
  STORAGE_REFERENCE_RECHECK_MS,
} from "@/server/storage/maintenance";
import type { AppDb } from "@/server/db/client";
import { getFileStorage } from "@/server/storage";
import { resolveUploadSource } from "@/server/storage/uploads";
export async function readUploadText(
  db: AppDb,
  row: { blobId: string | null; storedPath: string | null; sizeBytes: number },
): Promise<string> {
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
