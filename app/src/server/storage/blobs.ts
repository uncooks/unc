import { randomUUID, createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { fileBlobs, type FileBlobKind, type FileStorageBackend } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { getFileStorage } from "./index";
import {
  assertObjectKey,
  writeSignal,
  type ObjectHeaders,
  type StoredObject,
} from "./file-storage";

export const PENDING_BLOB_TTL_MS = 60 * 60 * 1000;
export const STAGING_BLOB_TTL_MS = 24 * 60 * 60 * 1000;
export type FileBlob = typeof fileBlobs.$inferSelect;
export interface ReserveBlobOptions {
  backend: FileStorageBackend;
  kind: FileBlobKind;
  key: string;
  dedupeKey?: string;
  now?: Date;
}
/** Reserve through the autocommit root handle before doing any object I/O. */
export async function reserveBlob(
  rootDb: AppDb | Tx,
  options: ReserveBlobOptions,
): Promise<FileBlob> {
  if (!("$client" in rootDb)) throw new Error("reserveBlob requires a root database handle");
  assertObjectKey(options.key);
  const [row] = await rootDb
    .insert(fileBlobs)
    .values({
      id: randomUUID(),
      backend: options.backend,
      kind: options.kind,
      objectKey: options.key,
      dedupeKey: options.dedupeKey,
      expiresAt: options.now
        ? new Date(options.now.getTime() + PENDING_BLOB_TTL_MS)
        : sql`clock_timestamp() + interval '1 hour'`,
    })
    .returning();
  if (!row) throw new Error("Blob reservation failed");
  return row;
}
/** Hold this lock before inserting references; call publishBlob after every reference is inserted. */
export async function lockPendingBlob(tx: Tx, id: string, now?: Date): Promise<FileBlob> {
  const [row] = await tx
    .select()
    .from(fileBlobs)
    .where(
      and(
        eq(fileBlobs.id, id),
        eq(fileBlobs.state, "pending"),
        gt(fileBlobs.expiresAt, now ?? sql`clock_timestamp()`),
      ),
    )
    .for("update")
    .limit(1);
  if (!row) throw new Error("Blob reservation expired or is no longer pending");
  return row;
}
export async function recordBlobWrite(
  db: AppDb | Tx,
  id: string,
  result: StoredObject,
): Promise<void> {
  const rows = await db
    .update(fileBlobs)
    .set({ sizeBytes: result.size, sha256: result.sha256 })
    .where(
      and(
        eq(fileBlobs.id, id),
        eq(fileBlobs.state, "pending"),
        gt(fileBlobs.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: fileBlobs.id });
  if (!rows.length) throw new Error("Blob reservation expired during write");
}
export async function publishBlob(
  tx: Tx,
  id: string,
  result?: StoredObject,
  now?: Date,
): Promise<FileBlob> {
  const blob = await lockPendingBlob(tx, id, now);
  const size = result?.size ?? blob.sizeBytes;
  const sha256 = result?.sha256 ?? blob.sha256;
  if (size === null || sha256 === null)
    throw new Error("Blob must have a verified size and digest before publication");
  const [row] = await tx
    .update(fileBlobs)
    .set({
      state: "live",
      sizeBytes: size,
      sha256,
      expiresAt:
        blob.kind === "slack-staging"
          ? now
            ? new Date(now.getTime() + STAGING_BLOB_TTL_MS)
            : sql`clock_timestamp() + interval '24 hours'`
          : null,
    })
    .where(eq(fileBlobs.id, id))
    .returning();
  if (!row) throw new Error("Blob publication failed");
  return row;
}
export function blobHasNoReferences() {
  return sql`NOT EXISTS (SELECT 1 FROM uploads WHERE blob_id = ${fileBlobs.id})
    AND NOT EXISTS (SELECT 1 FROM diff_snapshots WHERE blob_id = ${fileBlobs.id})
    AND NOT EXISTS (SELECT 1 FROM artifacts WHERE blob_id = ${fileBlobs.id})
    AND NOT EXISTS (SELECT 1 FROM session_exports WHERE blob_id = ${fileBlobs.id})
    AND NOT EXISTS (SELECT 1 FROM images WHERE blob_id = ${fileBlobs.id})
    AND NOT EXISTS (SELECT 1 FROM integration_delivery_attachments
      WHERE storage_key = ${fileBlobs.objectKey} AND status = 'stored')`;
}
export function deletingBlobValues(now?: Date) {
  return {
    state: "deleting" as const,
    dedupeKey: null,
    // Initial deletion work tolerates a one-second backward database clock step.
    nextAttemptAt: now
      ? new Date(now.getTime() - 1000)
      : sql`clock_timestamp() - interval '1 second'`,
    leaseToken: null,
    leaseExpiresAt: null,
  };
}
export async function abandonBlob(db: AppDb | Tx, id: string): Promise<void> {
  await db
    .update(fileBlobs)
    .set(deletingBlobValues())
    .where(and(eq(fileBlobs.id, id), eq(fileBlobs.state, "pending")));
}
/** Caller removes its resource reference in this same transaction before release. */
export async function releaseBlob(tx: Tx, id: string): Promise<boolean> {
  const [blob] = await tx
    .select()
    .from(fileBlobs)
    .where(eq(fileBlobs.id, id))
    .for("update")
    .limit(1);
  if (!blob || blob.state === "deleting") return false;
  const rows = await tx
    .update(fileBlobs)
    .set(deletingBlobValues())
    .where(and(eq(fileBlobs.id, id), blobHasNoReferences()))
    .returning({ id: fileBlobs.id });
  return rows.length > 0;
}
export type StagingRefresh =
  | { status: "refreshed"; blob: FileBlob }
  | { status: "pending" | "mismatch" | "missing" };
export async function refreshStagingBlob(
  db: AppDb,
  stagingKey: string,
  size?: number,
  now?: Date,
): Promise<StagingRefresh> {
  return db.transaction(async (tx) => {
    const [blob] = await tx
      .select()
      .from(fileBlobs)
      .where(and(eq(fileBlobs.dedupeKey, stagingKey), eq(fileBlobs.kind, "slack-staging")))
      .for("update")
      .limit(1);
    if (!blob || blob.state === "deleting") return { status: "missing" };
    if (blob.state === "pending") return { status: "pending" };
    if (size !== undefined && blob.sizeBytes !== size) return { status: "mismatch" };
    const [refreshed] = await tx
      .update(fileBlobs)
      .set({
        expiresAt: now
          ? new Date(now.getTime() + STAGING_BLOB_TTL_MS)
          : sql`clock_timestamp() + interval '24 hours'`,
      })
      .where(eq(fileBlobs.id, blob.id))
      .returning();
    if (!refreshed) throw new Error("Staging refresh failed");
    return { status: "refreshed", blob: refreshed };
  });
}
export interface BlobSource {
  backend: FileStorageBackend;
  objectKey: string;
  sizeBytes: number;
  sha256?: string | null;
  headers?: ObjectHeaders;
}
export async function copyBlob(
  source: BlobSource,
  destinationBackend: FileStorageBackend,
  destinationKey: string,
): Promise<StoredObject> {
  const signal = writeSignal();
  const from = getFileStorage(source.backend);
  const to = getFileStorage(destinationBackend);
  if (source.backend !== destinationBackend) {
    return to.put(destinationKey, await from.read(source.objectKey, undefined, { signal }), {
      contentLength: source.sizeBytes,
      headers: source.headers,
      signal,
    });
  }
  await to.copyWithin(source.objectKey, destinationKey, { signal });
  if (source.sha256) return { size: source.sizeBytes, sha256: source.sha256 };
  const stream = await to.read(destinationKey, undefined, { signal });
  const abort = () => {
    stream.destroy(new Error("Storage copy aborted"));
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const bytes of stream as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      size += bytes.length;
      hash.update(bytes);
    }
    if (size !== source.sizeBytes) throw new Error("Storage copy size mismatch");
    return { size, sha256: hash.digest("hex") };
  } finally {
    signal.removeEventListener("abort", abort);
    stream.destroy();
  }
}
