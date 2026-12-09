import { and, eq, inArray, isNotNull, lte, or, sql } from "drizzle-orm";
import { sessionExports } from "@/server/db/schema";
import type { ExportMaintenanceHook } from "@/server/storage/maintenance";
import { releaseExportBlob } from "./session-export-store";

/** Called inside the singleton-locked maintenance transaction. */
export const maintainSessionExports: ExportMaintenanceHook = async (tx, now, limit) => {
  const rows = await tx
    .select()
    .from(sessionExports)
    .where(
      or(
        and(eq(sessionExports.state, "pending"), lte(sessionExports.pendingExpiresAt, now)),
        and(eq(sessionExports.state, "completed"), lte(sessionExports.expiresAt, now)),
        and(
          eq(sessionExports.state, "consumed"),
          isNotNull(sessionExports.blobId),
          sql`${sessionExports.consumedAt} <= ${now}::timestamptz - interval '6 hours'`,
        ),
      ),
    )
    .orderBy(sessionExports.createdAt, sessionExports.id)
    .limit(limit)
    .for("update", { skipLocked: true });
  for (const row of rows) {
    if (row.state === "pending")
      await tx.update(sessionExports).set({ state: "failed" }).where(eq(sessionExports.id, row.id));
    else {
      if (row.state === "completed")
        await tx
          .update(sessionExports)
          .set({ state: "expired" })
          .where(eq(sessionExports.id, row.id));
      if (row.blobId) await releaseExportBlob(tx, row.id, row.blobId);
    }
  }
  const final = await tx
    .select({ id: sessionExports.id })
    .from(sessionExports)
    .where(
      and(
        inArray(sessionExports.state, ["failed", "expired", "consumed"]),
        sql`${sessionExports.blobId} IS NULL`,
        sql`${sessionExports.createdAt} <= ${now}::timestamptz - interval '24 hours'`,
      ),
    )
    .orderBy(sessionExports.createdAt, sessionExports.id)
    .limit(limit)
    .for("update", { skipLocked: true });
  if (final.length)
    await tx.delete(sessionExports).where(
      inArray(
        sessionExports.id,
        final.map((row) => row.id),
      ),
    );
  return { transitioned: rows.length, pruned: final.length };
};
