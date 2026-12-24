import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, gt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { fileBlobs, sessionExports } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { getFileStorage } from "@/server/storage";
import { lockPendingBlob, publishBlob, releaseBlob, reserveBlob } from "@/server/storage/blobs";
import type { StoredObject } from "@/server/storage/file-storage";
import type { PendingSessionExport } from "@/server/runtime/session-export-waiter";

export const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
export const EXPORT_DOWNLOAD_DEADLINE_MS = 60 * 60 * 1000;
export const EXPORT_CRASH_RELEASE_MS = 6 * 60 * 60 * 1000;
export async function registerExport(db: AppDb, meta: PendingSessionExport): Promise<void> {
  await db.insert(sessionExports).values({
    id: meta.exportId,
    accountId: meta.accountId,
    projectId: meta.projectId,
    taskId: meta.taskId,
    agentId: meta.agentId,
    requestedBy: meta.requestedBy,
    filename: meta.filename,
    pendingExpiresAt: sql`clock_timestamp() + interval '120 seconds'`,
  });
}
export async function getExport(db: AppDb, id: string) {
  const [row] = await db.select().from(sessionExports).where(eq(sessionExports.id, id)).limit(1);
  return row ?? null;
}
/** Only a socket policy's proven no-send can discard a pending export. */
export async function discardUnsentExport(db: AppDb, id: string): Promise<void> {
  await db
    .delete(sessionExports)
    .where(and(eq(sessionExports.id, id), eq(sessionExports.state, "pending")));
}
export async function failExport(db: AppDb, id: string): Promise<boolean> {
  const rows = await db
    .update(sessionExports)
    .set({ state: "failed" })
    .where(and(eq(sessionExports.id, id), eq(sessionExports.state, "pending")))
    .returning({ id: sessionExports.id });
  return rows.length > 0;
}
export function reserveExportBlob(db: AppDb, id: string) {
  return reserveBlob(db, {
    backend: getFileStorage().backend,
    kind: "session-export",
    key: `session-exports/${id}/${randomUUID()}`,
  });
}
/** The export CAS and pending-blob publication commit together. */
export async function completeExport(
  db: AppDb,
  id: string,
  blobId: string,
  result: StoredObject,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sessionExports)
      .where(eq(sessionExports.id, id))
      .for("update")
      .limit(1);
    if (!row) return false;
    await lockPendingBlob(tx, blobId);
    const updated = await tx
      .update(sessionExports)
      .set({ state: "completed", blobId, expiresAt: sql`clock_timestamp() + interval '1 hour'` })
      .where(
        and(
          eq(sessionExports.id, id),
          eq(sessionExports.state, "pending"),
          gt(sessionExports.pendingExpiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ id: sessionExports.id });
    if (!updated.length) return false;
    await publishBlob(tx, blobId, result);
    return true;
  });
}
/**
 * One-shot claim for the requester. Authorization lives in the same CAS: the
 * caller must be the requester, still a member of the export's account, and the
 * project must not be under deletion. Any refusal leaves the export completed.
 */
export async function consumeExport(db: AppDb, id: string, userId: string) {
  const [row] = await db
    .update(sessionExports)
    .set({ state: "consumed", consumedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(sessionExports.id, id),
        eq(sessionExports.requestedBy, userId),
        eq(sessionExports.state, "completed"),
        gt(sessionExports.expiresAt, sql`clock_timestamp()`),
        sql`EXISTS (
          SELECT 1 FROM members AS export_member
          WHERE export_member.organization_id = ${sessionExports.accountId}
            AND export_member.user_id = ${userId}
        )`,
        projectAccessSql(sessionExports.projectId),
      ),
    )
    .returning();
  return row ?? null;
}
export async function releaseExportBlob(tx: Tx, id: string, blobId: string): Promise<void> {
  const updated = await tx
    .update(sessionExports)
    .set({ blobId: null })
    .where(and(eq(sessionExports.id, id), eq(sessionExports.blobId, blobId)))
    .returning({ id: sessionExports.id });
  if (updated.length) await releaseBlob(tx, blobId);
}
export async function exportBlob(db: AppDb, blobId: string) {
  const [blob] = await db
    .select()
    .from(fileBlobs)
    .where(and(eq(fileBlobs.id, blobId), eq(fileBlobs.state, "live")))
    .limit(1);
  return blob ?? null;
}
/** The hint shortens a local wait; every outcome is verified against durable state. */
export async function waitForExport(
  db: AppDb,
  id: string,
  hint: Promise<void>,
  isConnected: () => boolean | Promise<boolean> = () => true,
): Promise<boolean> {
  const hintSignal = new AbortController();
  const wake = hint.then(
    () => {
      hintSignal.abort();
    },
    () => {
      hintSignal.abort();
    },
  );
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const row = await getExport(db, id);
    if (row?.state !== "pending") return Boolean(await getDownloadableExport(db, id));
    if (hintSignal.signal.aborted || !(await isConnected())) return false;
    await Promise.race([delay(500), wake]);
  }
  return Boolean(await getDownloadableExport(db, id));
}

/** Fallback has no runtime pending window: ownership and completion commit after bytes exist. */
export async function publishFallbackExport(
  db: AppDb,
  meta: PendingSessionExport,
  blobId: string,
  result: StoredObject,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockPendingBlob(tx, blobId);
    await tx.insert(sessionExports).values({
      id: meta.exportId,
      accountId: meta.accountId,
      projectId: meta.projectId,
      taskId: meta.taskId,
      agentId: meta.agentId,
      requestedBy: meta.requestedBy,
      filename: meta.filename,
      state: "completed",
      blobId,
      pendingExpiresAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp() + interval '1 hour'`,
    });
    await publishBlob(tx, blobId, result);
  });
}

export async function getDownloadableExport(db: AppDb, id: string) {
  const [row] = await db
    .select()
    .from(sessionExports)
    .where(
      and(
        eq(sessionExports.id, id),
        eq(sessionExports.state, "completed"),
        gt(sessionExports.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .limit(1);
  return row ?? null;
}
