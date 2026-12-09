import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import { artifacts, fileBlobs, uploads, type FileBlobKind } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { legacyLocalKey } from "./uploads";

export interface LegacyRegistrationOptions {
  dryRun?: boolean;
  dedupeKey?: string;
  sizeBytes?: number;
  resourceId?: string;
}
export type LegacyRegistrationResult = "registered" | "existing" | "unsafe";

/** The blob lock serializes shared-path registration and reference attachment. */
export async function registerLegacyPath(
  tx: Tx,
  storedPath: string,
  kind: FileBlobKind,
  options: LegacyRegistrationOptions = {},
): Promise<LegacyRegistrationResult> {
  if (!confinedLegacyPath(storedPath)) {
    console.warn(
      "[storage] Skipping unsafe legacy locator for row",
      options.resourceId ?? "unknown",
    );
    return "unsafe";
  }
  const key = legacyLocalKey(storedPath);
  if (options.dryRun) return "existing";
  if (options.dedupeKey) {
    const [active] = await tx
      .select()
      .from(fileBlobs)
      .where(and(eq(fileBlobs.dedupeKey, options.dedupeKey), ne(fileBlobs.state, "deleting")))
      .for("update")
      .limit(1);
    if (active?.state === "pending")
      throw new Error("Staging blob is unavailable for registration");
    if (active) return "existing";
  }
  // A concurrent CLI, maintenance pass or delete may reserve the same physical path.
  const inserted = await tx
    .insert(fileBlobs)
    .values({
      id: randomUUID(),
      backend: "local",
      kind,
      objectKey: key,
      state: "live",
      sizeBytes: options.sizeBytes,
      dedupeKey: options.dedupeKey,
      expiresAt: kind === "slack-staging" ? sql`clock_timestamp() + interval '24 hours'` : null,
    })
    .onConflictDoNothing()
    .returning();
  const [blob] = await tx
    .select()
    .from(fileBlobs)
    .where(and(eq(fileBlobs.backend, "local"), eq(fileBlobs.objectKey, key)))
    .for("update")
    .limit(1);
  if (blob?.state !== "live") throw new Error("Local blob is unavailable for registration");
  await tx
    .update(uploads)
    .set({ blobId: blob.id })
    .where(and(isNull(uploads.blobId), eq(uploads.storedPath, storedPath)));
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Blob locator registration preserves artifact content and task-visible metadata.
  await tx
    .update(artifacts)
    .set({ blobId: blob.id })
    .where(and(isNull(artifacts.blobId), sql`${artifacts.refData}->>'storedPath' = ${storedPath}`));
  return inserted.length ? "registered" : "existing";
}

/** Unconfined locators never authorize filesystem access or managed deletion. */
export function confinedLegacyPath(storedPath: string): boolean {
  try {
    legacyLocalKey(storedPath);
    return true;
  } catch {
    return false;
  }
}

export interface LegacyPathRow {
  id: string;
  storedPath: string;
  kind: "upload" | "artifact";
}

function textArray(values: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

/**
 * Batch form of registerLegacyPath for upload and artifact locators. Keys are
 * inserted or row-locked one by one in sorted order inside a single statement,
 * the same lock discipline as a sorted sequential loop. Throws, rolling back the
 * caller, when any physical key belongs to a pending or deleting blob.
 */
export async function registerLegacyPaths(tx: Tx, rows: LegacyPathRow[]): Promise<void> {
  const byKey = new Map<string, { kind: FileBlobKind; storedPaths: Set<string> }>();
  for (const row of [...rows].sort((a, b) => a.storedPath.localeCompare(b.storedPath))) {
    if (!confinedLegacyPath(row.storedPath)) {
      console.warn("[storage] Skipping unsafe legacy locator for row", row.id);
      continue;
    }
    const key = legacyLocalKey(row.storedPath);
    const entry = byKey.get(key) ?? { kind: row.kind, storedPaths: new Set<string>() };
    entry.storedPaths.add(row.storedPath);
    byKey.set(key, entry);
  }
  const keys = [...byKey.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  // Sorted chunks keep the global lock order and bound statement parameters.
  for (let start = 0; start < keys.length; start += LEGACY_REGISTRATION_CHUNK)
    await registerLegacyKeys(tx, keys.slice(start, start + LEGACY_REGISTRATION_CHUNK), byKey);
}

const LEGACY_REGISTRATION_CHUNK = 500;

async function registerLegacyKeys(
  tx: Tx,
  keys: string[],
  byKey: Map<string, { kind: FileBlobKind; storedPaths: Set<string> }>,
): Promise<void> {
  // A false update predicate still locks each conflicting row without writing it.
  await tx
    .insert(fileBlobs)
    .values(
      keys.map((key) => ({
        id: randomUUID(),
        backend: "local" as const,
        kind: byKey.get(key)?.kind ?? "upload",
        objectKey: key,
        state: "live" as const,
      })),
    )
    .onConflictDoUpdate({
      target: [fileBlobs.backend, fileBlobs.objectKey],
      set: { state: sql`${fileBlobs.state}` },
      setWhere: sql`false`,
    });
  const pairs = keys.flatMap((key) =>
    [...(byKey.get(key)?.storedPaths ?? [])].map((storedPath) => ({ key, storedPath })),
  );
  // A fresh snapshot after the locks: rows committed by a conflicting inserter are visible.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Blob locator registration preserves artifact content and task-visible metadata.
  const blobs = await tx
    .execute<{ object_key: string; state: string }>(
      sql`WITH paths AS (
          SELECT * FROM unnest(${textArray(pairs.map((p) => p.storedPath))},
            ${textArray(pairs.map((p) => p.key))}) AS p(stored_path, object_key)
        ), blobs AS (
          SELECT id, object_key, state FROM file_blobs
          WHERE backend = 'local' AND object_key = ANY(${textArray(keys)})
        ), live AS (
          SELECT paths.stored_path, blobs.id FROM paths
          JOIN blobs ON blobs.object_key = paths.object_key AND blobs.state = 'live'
        ), attached_uploads AS (
          UPDATE uploads SET blob_id = live.id FROM live
          WHERE uploads.blob_id IS NULL AND uploads.stored_path = live.stored_path
          RETURNING uploads.id
        ), attached_artifacts AS (
          UPDATE artifacts SET blob_id = live.id FROM live
          WHERE artifacts.blob_id IS NULL AND artifacts.ref_data->>'storedPath' = live.stored_path
          RETURNING artifacts.id
        )
        SELECT object_key, state FROM blobs`,
    )
    .then((r) => r.rows);
  const live = new Set(blobs.filter((b) => b.state === "live").map((b) => b.object_key));
  if (keys.some((key) => !live.has(key)))
    throw new Error("Local blob is unavailable for registration");
}

/**
 * Delete only captured rows, preserving a durable owner for their legacy bytes.
 * Returns the number of rows the DELETE removed.
 */
export async function deleteUploadsWithLegacyRegistration(
  tx: Tx,
  condition: SQL | undefined,
): Promise<number> {
  if (!condition) throw new Error("Upload deletion requires a scope");
  const rows = await tx
    .select({ id: uploads.id, storedPath: uploads.storedPath, blobId: uploads.blobId })
    .from(uploads)
    .where(condition)
    .orderBy(uploads.id);
  await registerLegacyPaths(
    tx,
    rows.flatMap((row) =>
      !row.blobId && row.storedPath !== null
        ? [{ id: row.id, storedPath: row.storedPath, kind: "upload" as const }]
        : [],
    ),
  );
  if (!rows.length) return 0;
  const deleted = await tx
    .delete(uploads)
    .where(
      and(
        condition,
        inArray(
          uploads.id,
          rows.map((row) => row.id),
        ),
      ),
    )
    .returning();
  return deleted.length;
}

/** Call under the task/project deletion fence before its FK cascades remove locators. */
export async function registerLegacyFilesBeforeCascade(
  tx: Tx,
  scope: { taskId: string } | { projectIds: string[] },
): Promise<void> {
  if ("projectIds" in scope && !scope.projectIds.length) return;
  const uploadRows = await tx
    .select({ id: uploads.id, storedPath: uploads.storedPath })
    .from(uploads)
    .where(
      and(
        isNull(uploads.blobId),
        sql`${uploads.storedPath} IS NOT NULL`,
        "taskId" in scope
          ? eq(uploads.taskId, scope.taskId)
          : inArray(uploads.projectId, scope.projectIds),
      ),
    );
  const artifactRows = await tx
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        isNull(artifacts.blobId),
        sql`jsonb_typeof(${artifacts.refData}->'storedPath') = 'string'`,
        "taskId" in scope
          ? eq(artifacts.taskId, scope.taskId)
          : inArray(artifacts.projectId, scope.projectIds),
      ),
    );
  await registerLegacyPaths(tx, [
    ...uploadRows.flatMap((row) =>
      row.storedPath !== null
        ? [{ id: row.id, storedPath: row.storedPath, kind: "upload" as const }]
        : [],
    ),
    ...artifactRows.flatMap((row) =>
      typeof row.refData.storedPath === "string"
        ? [{ id: row.id, storedPath: row.refData.storedPath, kind: "artifact" as const }]
        : [],
    ),
  ]);
}
