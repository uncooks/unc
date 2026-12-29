import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { fileBlobs } from "@/server/db/schema";
import { STAGING_BLOB_TTL_MS, type FileBlob } from "@/server/storage/blobs";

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
