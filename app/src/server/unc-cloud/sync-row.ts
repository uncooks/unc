import { eq } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import { uncCloudSync } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const uncCloudSyncKey = eq(uncCloudSync.id, "sync");

export async function seedUncCloudSync(db: AppDbOrTx, signal?: AbortSignal): Promise<boolean> {
  const [row] = await db.select({ id: uncCloudSync.id }).from(uncCloudSync).where(uncCloudSyncKey);
  if (row) return false;
  signal?.throwIfAborted();
  const [inserted] = await db
    .insert(uncCloudSync)
    .values({ dueAt: dbNow() })
    .onConflictDoNothing()
    .returning();
  return inserted !== undefined;
}
