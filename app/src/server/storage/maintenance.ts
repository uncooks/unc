import type { PlanCase } from "@/server/scheduler/due-work";
import { randomUUID } from "node:crypto";
import { and, eq, getColumns, gt, inArray, isNull, lte, sql, WithSubquery } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  externalFailureReport,
  externalAdmissionObservationSql,
  admitExternalObservation,
  ExternalAdmissionSupersededError,
  recordExternalFailure,
  linkBlockedWork,
  externalRetryDecision,
  clearExternalFailureCause,
} from "@/server/external-failure";
import {
  gateStorageDelete,
  resetChangedStorageFailures,
  storageFailureKey,
  storageDeleteObservationSql,
  storageDeleteSuppressedSql,
} from "./failure-policy";
import type { Tx } from "@/server/task-state/tx";
import {
  artifacts,
  diffSnapshots,
  presentedArtifactFailures,
  fileBlobs,
  storageMaintenance,
  uploads,
} from "@/server/db/schema";
import { registerLegacyPaths } from "./legacy-registration";
import { getFileStorage } from "./index";
import { blobHasNoReferences, deletingBlobValues, type FileBlob } from "./blobs";

export const STORAGE_MAINTENANCE_ID = "files";
export const STORAGE_TRANSITION_LIMIT = 200;
export const STORAGE_DELETE_LIMIT = 50;
export const STORAGE_IDLE_MS = 10 * 60 * 1000;
export const STORAGE_REFERENCE_RECHECK_MS = 10 * 60 * 1000;
export const STORAGE_BACKLOG_MS = 5000;
export const STORAGE_DELETE_LEASE_MS = 5 * 60 * 1000;
export interface MaintenanceClaim {
  token: string;
  now?: Date;
}
export interface ExportMaintenanceResult {
  transitioned: number;
  pruned: number;
}
export type ExportMaintenanceHook = (
  tx: Tx,
  now: Date,
  limit: number,
) => Promise<ExportMaintenanceResult>;
let exportMaintenanceHook: ExportMaintenanceHook | null = null;
/** Export registration installs its bounded DB-only transitions here. */
export function setExportMaintenanceHook(hook: ExportMaintenanceHook | null): void {
  exportMaintenanceHook = hook;
}
/**
 * Due at the claim clock's precision: a claim compares `due_at` with its
 * millisecond-truncated transaction start, so a microsecond stamp from the
 * same millisecond would not be due for any replica.
 */
export async function seedStorageMaintenance(db: AppDbOrTx): Promise<void> {
  await resetChangedStorageFailures(db);
  await db
    .insert(storageMaintenance)
    .values({ id: STORAGE_MAINTENANCE_ID, dueAt: dbNow() })
    .onConflictDoNothing();
}
/** The database clock at JS Date precision; due and retry stamps never use the process clock. */
async function storageClock(db: AppDbOrTx): Promise<Date> {
  const [clock] = await db
    .execute<{ at: string }>(sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS at`)
    .then((r) => r.rows);
  if (!clock) throw new Error("database clock returned no row");
  return new Date(clock.at);
}
export interface StorageMaintenanceLock {
  now: Date;
  legacyUploadCursor: string | null;
  legacyArtifactCursor: string | null;
}
/** One statement validates the lease, locks the singleton and reads the clock. */
export async function lockStorageMaintenance(
  tx: Tx,
  claim: MaintenanceClaim,
): Promise<StorageMaintenanceLock> {
  const [owner] = await tx
    .select({
      legacyUploadCursor: storageMaintenance.legacyUploadCursor,
      legacyArtifactCursor: storageMaintenance.legacyArtifactCursor,
      // Rounded up to the millisecond a JS Date holds, so a row stamped with
      // clock_timestamp() earlier in the same millisecond is due.
      at: sql<
        string | Date
      >`date_trunc('milliseconds', clock_timestamp() + interval '999 microseconds')`,
    })
    .from(storageMaintenance)
    .where(
      and(
        eq(storageMaintenance.id, STORAGE_MAINTENANCE_ID),
        eq(storageMaintenance.claimToken, claim.token),
        gt(storageMaintenance.claimUntil, claim.now ?? sql`clock_timestamp()`),
      ),
    )
    .for("update")
    .limit(1);
  if (!owner) throw new Error("Storage maintenance lease lost");
  return {
    now: claim.now ?? new Date(owner.at),
    legacyUploadCursor: owner.legacyUploadCursor,
    legacyArtifactCursor: owner.legacyArtifactCursor,
  };
}
/** Persisted keysets let missing-volume and unsafe rows yield to later resources. */
export async function registerStorageLegacyFiles(
  db: AppDb,
  claim: MaintenanceClaim,
): Promise<number> {
  return db.transaction(async (tx) =>
    registerLegacyPhase(tx, await lockStorageMaintenance(tx, claim)),
  );
}
function storageLegacyPageSql(
  owner: Pick<StorageMaintenanceLock, "legacyUploadCursor" | "legacyArtifactCursor">,
) {
  const uploadCursor = owner.legacyUploadCursor
    ? sql`AND ${uploads.id} > ${owner.legacyUploadCursor}`
    : sql``;
  const artifactCursor = owner.legacyArtifactCursor
    ? sql`AND ${artifacts.id} > ${owner.legacyArtifactCursor}`
    : sql``;
  // Both keysets in one statement. The artifact page is limited to the space the upload
  // page leaves, so a full upload page skips the artifact scan (LIMIT 0 runs no child).
  return sql`WITH upload_page AS MATERIALIZED (
          SELECT ${uploads.id} AS id, ${uploads.storedPath} AS stored_path
          FROM ${uploads}
          WHERE ${uploads.blobId} IS NULL AND ${uploads.storedPath} IS NOT NULL ${uploadCursor}
          ORDER BY ${uploads.id} LIMIT ${STORAGE_TRANSITION_LIMIT}
        )
        SELECT branch, id, stored_path FROM (
          SELECT 0 AS branch, id, stored_path FROM upload_page
          UNION ALL
          (SELECT 1 AS branch, ${artifacts.id} AS id, ${artifacts.refData}->>'storedPath' AS stored_path
            FROM ${artifacts}
            WHERE ${artifacts.blobId} IS NULL
              AND jsonb_typeof(${artifacts.refData}->'storedPath') = 'string' ${artifactCursor}
            ORDER BY ${artifacts.id}
            LIMIT ${STORAGE_TRANSITION_LIMIT} - (SELECT count(*) FROM upload_page))
        ) legacy ORDER BY branch, id`;
}

async function registerLegacyPhase(tx: Tx, owner: StorageMaintenanceLock): Promise<number> {
  const scanned = await tx
    .execute<{ branch: number; id: string; stored_path: string }>(storageLegacyPageSql(owner))
    .then((r) => r.rows);
  const uploadRows = scanned.filter((row) => row.branch === 0);
  const remaining = STORAGE_TRANSITION_LIMIT - uploadRows.length;
  const artifactRows = scanned.filter((row) => row.branch === 1);
  await registerLegacyPaths(tx, [
    ...uploadRows.map((row) => ({
      id: row.id,
      storedPath: row.stored_path,
      kind: "upload" as const,
    })),
    ...artifactRows.map((row) => ({
      id: row.id,
      storedPath: row.stored_path,
      kind: "artifact" as const,
    })),
  ]);
  const legacyUploadCursor =
    uploadRows.length === STORAGE_TRANSITION_LIMIT ? (uploadRows.at(-1)?.id ?? null) : null;
  const legacyArtifactCursor = remaining
    ? artifactRows.length === remaining
      ? (artifactRows.at(-1)?.id ?? null)
      : null
    : owner.legacyArtifactCursor;
  if (
    legacyUploadCursor !== owner.legacyUploadCursor ||
    legacyArtifactCursor !== owner.legacyArtifactCursor
  )
    await tx
      .update(storageMaintenance)
      .set({ legacyUploadCursor, legacyArtifactCursor })
      .where(eq(storageMaintenance.id, STORAGE_MAINTENANCE_ID));
  return uploadRows.length + artifactRows.length;
}
export interface StorageTransitions {
  references: number;
  /** More reference checks were due than this batch processed. */
  referenceBacklog: boolean;
  pending: number;
  staging: number;
  exports: ExportMaintenanceResult;
}
export async function transitionStorageBlobs(
  db: AppDb,
  claim: MaintenanceClaim,
): Promise<StorageTransitions> {
  return db.transaction(async (tx) =>
    transitionPhase(tx, (await lockStorageMaintenance(tx, claim)).now),
  );
}
function storageBlobReferenceDueQuery(db: AppDbOrTx, now: Date) {
  return db
    .select({ id: fileBlobs.id })
    .from(fileBlobs)
    .where(
      and(
        sql`${fileBlobs.state} = 'live'`,
        sql`${fileBlobs.kind} <> 'slack-staging'`,
        sql`coalesce(${fileBlobs.referenceCheckedAt}, '-infinity'::timestamptz) <= ${new Date(now.getTime() - STORAGE_REFERENCE_RECHECK_MS)}::timestamptz`,
      ),
    )
    .orderBy(sql`coalesce(${fileBlobs.referenceCheckedAt}, '-infinity'::timestamptz)`, fileBlobs.id)
    .limit(STORAGE_TRANSITION_LIMIT + 1)
    .for("update", { skipLocked: true });
}

function pruneExpiredStorageMetadataSql(now: Date) {
  return sql`
    WITH snapshots AS MATERIALIZED (
      SELECT ctid FROM ${diffSnapshots}
      WHERE ${diffSnapshots.supersededAt} < ${now}::timestamptz - interval '10 minutes'
      ORDER BY ${diffSnapshots.supersededAt}, ${diffSnapshots.id}
      LIMIT ${STORAGE_TRANSITION_LIMIT} FOR UPDATE SKIP LOCKED
    ), failures AS MATERIALIZED (
      SELECT ctid FROM ${presentedArtifactFailures}
      WHERE ${presentedArtifactFailures.createdAt} < ${now}::timestamptz - interval '1 day'
      ORDER BY ${presentedArtifactFailures.createdAt}, ${presentedArtifactFailures.presentId}
      LIMIT ${STORAGE_TRANSITION_LIMIT} FOR UPDATE SKIP LOCKED
    ), pruned_snapshots AS (
      DELETE FROM ${diffSnapshots} WHERE ctid = ANY(ARRAY(SELECT ctid FROM snapshots))
    )
    DELETE FROM ${presentedArtifactFailures} WHERE ctid = ANY(ARRAY(SELECT ctid FROM failures))
  `;
}

async function transitionPhase(tx: Tx, now: Date): Promise<StorageTransitions> {
  // Independent bounded retention passes share one maintenance round trip.
  await tx.execute(pruneExpiredStorageMetadataSql(now));

  // One row past the bound tells real backlog from a batch that was exactly full.
  const due = await storageBlobReferenceDueQuery(tx, now);
  const ids = due.slice(0, STORAGE_TRANSITION_LIMIT).map((row) => row.id);
  // A separate statement so the reference check's snapshot follows the row locks:
  // publishers and legacy registration attach references under the blob lock.
  if (ids.length) {
    const removed = tx
      .update(fileBlobs)
      .set(deletingBlobValues(now))
      .where(
        and(
          inArray(fileBlobs.id, ids),
          sql`${fileBlobs.createdAt} < ${now}::timestamptz - interval '10 minutes'`,
          blobHasNoReferences(),
        ),
      )
      .returning({ id: fileBlobs.id });
    const checked = tx
      .update(fileBlobs)
      .set({ referenceCheckedAt: now })
      .where(and(inArray(fileBlobs.id, ids), sql`${fileBlobs.id} NOT IN (SELECT id FROM removed)`));
    await tx.execute(sql`WITH removed AS (${removed.getSQL()}) ${checked.getSQL()}`);
  }
  const { pending, staging } = await expire(tx, now);
  const exports = exportMaintenanceHook
    ? await exportMaintenanceHook(tx, now, STORAGE_TRANSITION_LIMIT)
    : { transitioned: 0, pruned: 0 };
  return {
    references: ids.length,
    referenceBacklog: due.length > STORAGE_TRANSITION_LIMIT,
    pending,
    staging,
    exports,
  };
}
function expireStorageBlobsSql(db: AppDbOrTx, now: Date) {
  const candidates = (state: "pending" | "live") =>
    db
      .select({ rowCtid: sql`${fileBlobs}.ctid`.as("row_ctid"), id: fileBlobs.id })
      .from(fileBlobs)
      .where(
        and(
          state === "live"
            ? sql`${fileBlobs.state} = 'live' AND ${fileBlobs.kind} = 'slack-staging'`
            : sql`${fileBlobs.state} = 'pending'`,
          lte(fileBlobs.expiresAt, now),
        ),
      )
      .orderBy(fileBlobs.expiresAt, fileBlobs.id)
      .limit(STORAGE_TRANSITION_LIMIT)
      .for("update", { skipLocked: true });
  const moved = db
    .update(fileBlobs)
    .set(deletingBlobValues(now))
    .where(sql`${fileBlobs}.ctid = ANY(ARRAY(SELECT row_ctid FROM pending))`);
  return sql`WITH pending AS (${candidates("pending")}), staging AS (${candidates("live")}),
        moved AS (${moved.getSQL()})
        SELECT (SELECT count(*) FROM pending) AS pending,
          ARRAY(SELECT id FROM staging)::text[] AS staging_ids`;
}

/**
 * Locked expired staging blobs settle in a separate statement whose snapshot follows the
 * row locks, so references linkers attached under the blob lock are visible. Referenced
 * blobs become ordinary reference-managed uploads and leave the staging candidate set.
 */
async function settleExpiredStaging(tx: Tx, ids: string[], now: Date): Promise<void> {
  const reclaimed = tx
    .update(fileBlobs)
    .set(deletingBlobValues(now))
    .where(and(inArray(fileBlobs.id, ids), blobHasNoReferences()))
    .returning({ id: fileBlobs.id });
  const adopted = tx
    .update(fileBlobs)
    .set({ kind: "upload", expiresAt: null, dedupeKey: null })
    .where(and(inArray(fileBlobs.id, ids), sql`${fileBlobs.id} NOT IN (SELECT id FROM reclaimed)`));
  await tx.execute(sql`WITH reclaimed AS (${reclaimed.getSQL()}) ${adopted.getSQL()}`);
}

/** Expired pending blobs move to deleting; expired Slack staging blobs settle by reference. */
async function expire(tx: Tx, now: Date): Promise<{ pending: number; staging: number }> {
  const [counts] = await tx
    .execute<{
      pending: number | string;
      staging_ids: string[] | null;
    }>(expireStorageBlobsSql(tx, now))
    .then((r) => r.rows);
  const stagingIds = counts?.staging_ids ?? [];
  if (stagingIds.length) await settleExpiredStaging(tx, stagingIds, now);
  return { pending: Number(counts?.pending ?? 0), staging: stagingIds.length };
}
export async function claimBlobDeletes(db: AppDb, claim: MaintenanceClaim): Promise<FileBlob[]> {
  const rows = await db.transaction(async (tx) =>
    claimDeletesPhase(tx, (await lockStorageMaintenance(tx, claim)).now),
  );
  return settleDeleteObservations(db, rows, claim.now);
}
async function settleDeleteObservations(
  db: AppDb,
  rows: (FileBlob & { externalObservation: boolean })[],
  now?: Date,
): Promise<FileBlob[]> {
  const ready: FileBlob[] = [];
  for (const row of rows) {
    const earliest =
      rows
        .filter((candidate) => candidate.backend === row.backend)
        .map((candidate) => candidate.deleteFirstFailedAt)
        .filter((date): date is Date => date !== null)
        .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
    if (!row.externalObservation && !earliest) {
      if (row.leaseToken) ready.push(row);
      continue;
    }
    const admission = await db.transaction(async (tx) => {
      const [owned] = await tx
        .select()
        .from(fileBlobs)
        .where(
          and(
            eq(fileBlobs.id, row.id),
            eq(fileBlobs.state, "deleting"),
            row.leaseToken
              ? eq(fileBlobs.leaseToken, row.leaseToken)
              : isNull(fileBlobs.leaseToken),
          ),
        )
        .for("update", { skipLocked: true });
      if (!owned) return null;
      const admitted = await gateStorageDelete(
        tx,
        { ...owned, deleteFirstFailedAt: earliest },
        now,
      );
      if (admitted.blocked)
        await tx
          .update(fileBlobs)
          .set({
            state: "delete_failed",
            nextAttemptAt: null,
            lastError: "external_cause_blocked",
            leaseToken: null,
            leaseExpiresAt: null,
            deleteFirstFailedAt: admitted.firstFailedAt,
          })
          .where(eq(fileBlobs.id, row.id));
      return admitted;
    });
    if (admission && !admission.blocked && !admission.pendingUnblock && row.leaseToken)
      ready.push(row);
  }
  return ready;
}
function claimDeletesPhase(tx: AppDbOrTx, now: Date) {
  const candidateTid = sql`${fileBlobs}.ctid`.as("candidate_tid");
  const candidateRows = tx
    .select({ candidateTid })
    .from(fileBlobs)
    .where(sql`${fileBlobs.state} = 'deleting'
      AND ${fileBlobs.nextAttemptAt} <= ${now}::timestamptz
      AND (${fileBlobs.leaseToken} IS NULL OR ${fileBlobs.leaseExpiresAt} <= ${now}::timestamptz)`)
    .orderBy(fileBlobs.nextAttemptAt, fileBlobs.id)
    .limit(STORAGE_DELETE_LIMIT)
    .for("update", { skipLocked: true });
  // Freeze the limited lock set before the update can change row eligibility.
  const candidates = new WithSubquery(
    candidateRows.getSQL(),
    { candidateTid },
    "storage_delete_candidates",
    true,
  );
  candidates._.materialized = true;

  return tx
    .with(candidates)
    .update(fileBlobs)
    .set({
      leaseToken: sql`CASE WHEN ${storageDeleteSuppressedSql(now)} THEN NULL ELSE ${randomUUID()} END`,
      leaseExpiresAt: sql`CASE WHEN ${storageDeleteSuppressedSql(now)} THEN NULL ELSE ${new Date(now.getTime() + STORAGE_DELETE_LEASE_MS)}::timestamptz END`,
    })
    .where(sql`${fileBlobs}.ctid = ANY(ARRAY(SELECT candidate_tid FROM ${candidates}))`)
    .returning({ ...getColumns(fileBlobs), externalObservation: storageDeleteObservationSql() });
}
function deletionFence(blob: FileBlob) {
  return and(
    eq(fileBlobs.id, blob.id),
    eq(fileBlobs.state, "deleting"),
    eq(fileBlobs.leaseToken, blob.leaseToken ?? ""),
    gt(fileBlobs.leaseExpiresAt, sql`clock_timestamp()`),
  );
}
/** Deletes are retryable with a terminal blob state and immutable physical key. */
export async function deleteClaimedBlob(db: AppDb, blob: FileBlob): Promise<boolean> {
  if (!(await deleteClaimedBlobBytes(db, blob))) return false;
  return (await finalizeDeletedBlobs(db, [blob])) > 0;
}
/**
 * Checks the lease immediately before backend I/O: sequential deletes can outlive later
 * leases, so one upfront check per batch would not fence them. Failures are recorded
 * under the same fence. True when the backend bytes are gone.
 */
async function deleteClaimedBlobBytes(db: AppDb, blob: FileBlob): Promise<boolean> {
  const [active] = await db
    .select({
      ...getColumns(fileBlobs),
      observation: externalAdmissionObservationSql(storageFailureKey(blob.backend), {
        firstFailedAt: sql`${fileBlobs.deleteFirstFailedAt}`,
        owner: { workKind: "file_blobs", workId: blob.id },
      }),
    })
    .from(fileBlobs)
    .where(deletionFence(blob))
    .limit(1);
  if (!active) return false;
  const admission = await admitExternalObservation(db, active.observation, {
    firstFailedAt: active.deleteFirstFailedAt,
    owner: { workKind: "file_blobs", workId: blob.id },
    slow: {
      lockOwner: async (tx) => {
        const [current] = await tx
          .select({ id: fileBlobs.id })
          .from(fileBlobs)
          .where(deletionFence(blob))
          .for("update");
        if (!current) throw new ExternalAdmissionSupersededError("owner");
        if (storageFailureKey(blob.backend).credentialKey !== active.observation.credential_key)
          throw new ExternalAdmissionSupersededError("credential");
      },
    },
  });
  if (admission.pendingUnblock && !admission.blocked) return false;
  if (admission.blocked) {
    await db
      .update(fileBlobs)
      .set({
        state: "delete_failed",
        deleteFirstFailedAt: admission.firstFailedAt,
        nextAttemptAt: null,
        lastError: "external_cause_blocked",
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(deletionFence(blob));
    return false;
  }
  try {
    await getFileStorage(blob.backend).delete(blob.objectKey);
    if (!admission.observedFailure) return true;
    return await db.transaction(async (tx) => {
      const [live] = await tx.select().from(fileBlobs).where(deletionFence(blob)).for("update");
      if (!live) return false;
      await clearExternalFailureCause(tx, admission);
      return true;
    });
  } catch (error) {
    await db.transaction(async (tx) => {
      const [live] = await tx.select().from(fileBlobs).where(deletionFence(blob)).for("update");
      if (!live) return;
      const now = await storageClock(tx);
      const report = externalFailureReport(
        admission,
        error instanceof Error ? error : new Error("Storage delete failed"),
      );
      if (report.failure.disposition === "unknown")
        report.failure = {
          ...report.failure,
          disposition: "transient",
          errorClass: "transient",
          message: "Storage backend temporarily unavailable",
        };
      const cause = await recordExternalFailure(tx, report, {
        now,
        firstFailedAt: live.deleteFirstFailedAt,
        owner: { workKind: "file_blobs", workId: live.id },
      });
      if (cause?.blockedAt)
        console.warn("[external-failure] blocked storage_delete", {
          backend: blob.backend,
          errorName: report.failure.errorClass,
        });
      const retry = externalRetryDecision(
        { attempts: live.attempts, firstFailedAt: live.deleteFirstFailedAt },
        report,
        cause,
        now,
      );
      if (retry.gaveUpAt)
        console.warn("[external-failure] blocked storage_delete", {
          backend: blob.backend,
          errorName: report.failure.errorClass,
        });
      if (cause?.blockedAt)
        await linkBlockedWork(tx, cause.id, { workKind: "file_blobs", workId: live.id }, now);
      const code =
        error instanceof Error && /^[A-Za-z0-9_]{1,80}$/.test(error.name)
          ? error.name
          : "StorageDeleteError";
      await tx
        .update(fileBlobs)
        .set({
          state: retry.gaveUpAt ? "delete_failed" : "deleting",
          attempts: retry.attempts,
          deleteFirstFailedAt: retry.firstFailedAt,
          nextAttemptAt: retry.notBefore,
          lastError: cause?.blockedAt ? "external_cause_blocked" : code,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(deletionFence(blob));
    });
    return false;
  }
}
/**
 * One DELETE for blobs whose bytes are gone, each row fenced by its exact token and an
 * unexpired lease. A reclaimed or expired row stays deleting for an idempotent retry.
 */
async function finalizeDeletedBlobs(db: AppDb, blobs: FileBlob[]): Promise<number> {
  if (!blobs.length) return 0;
  const done = sql.join(
    blobs.map((blob) => sql`(${blob.id}::uuid, ${blob.leaseToken ?? ""}::text)`),
    sql`, `,
  );
  const rows = await db
    .execute<{ id: string }>(
      sql`DELETE FROM ${fileBlobs} USING (VALUES ${done}) AS done(id, lease_token)
        WHERE file_blobs.id = done.id
          AND file_blobs.state = 'deleting'
          AND file_blobs.lease_token = done.lease_token
          AND file_blobs.lease_expires_at > clock_timestamp()
        RETURNING file_blobs.id`,
    )
    .then((r) => r.rows);
  return rows.length;
}
export async function runStorageMaintenance(db: AppDb, claim: MaintenanceClaim): Promise<Date> {
  // One singleton-locked transaction for every DB phase; backend deletes run after it commits.
  const { registered, transitions, deletes } = await db.transaction(async (tx) => {
    const owner = await lockStorageMaintenance(tx, claim);
    return {
      registered: await registerLegacyPhase(tx, owner),
      transitions: await transitionPhase(tx, owner.now),
      deletes: await claimDeletesPhase(tx, owner.now),
    };
  });
  const ready = await settleDeleteObservations(db, deletes, claim.now);
  const deleted: FileBlob[] = [];
  for (const blob of ready) if (await deleteClaimedBlobBytes(db, blob)) deleted.push(blob);
  await finalizeDeletedBlobs(db, deleted);
  const backlog =
    registered === STORAGE_TRANSITION_LIMIT ||
    transitions.referenceBacklog ||
    transitions.pending === STORAGE_TRANSITION_LIMIT ||
    transitions.staging === STORAGE_TRANSITION_LIMIT ||
    transitions.exports.transitioned === STORAGE_TRANSITION_LIMIT ||
    transitions.exports.pruned === STORAGE_TRANSITION_LIMIT ||
    deletes.length === STORAGE_DELETE_LIMIT;
  const at = claim.now ?? (await storageClock(db));
  return new Date(at.getTime() + (backlog ? STORAGE_BACKLOG_MS : STORAGE_IDLE_MS));
}

export function storageMaintenancePlanCases(): PlanCase[] {
  return [
    ...[false, true].flatMap((resumeUpload) =>
      [false, true].map((resumeArtifact) => ({
        key: `file-storage-maintenance:legacy:${resumeUpload ? "resume-upload" : "first-upload"}:${resumeArtifact ? "resume-artifact" : "first-artifact"}`,
        selectiveOn: ["blob_id"],
        build: () =>
          storageLegacyPageSql({
            legacyUploadCursor: resumeUpload ? "plan-upload" : null,
            legacyArtifactCursor: resumeArtifact ? "plan-artifact" : null,
          }),
      })),
    ),
    {
      key: "file-storage-maintenance:prune-metadata",
      selectiveOn: ["diff_snapshots.superseded_at", "presented_artifact_failures.created_at"],
      build: () => pruneExpiredStorageMetadataSql(new Date()),
    },
    {
      key: "file-storage-maintenance:references",
      selectiveOn: ["reference_checked_at"],
      build: (db) => storageBlobReferenceDueQuery(db, new Date()).getSQL(),
    },
    {
      key: "file-storage-maintenance:expire",
      selectiveOn: ["state", "expires_at"],
      build: (db) => expireStorageBlobsSql(db, new Date()),
    },
    {
      key: "file-storage-maintenance:delete",
      selectiveOn: ["state", "next_attempt_at"],
      build: (db) => claimDeletesPhase(db, new Date()).getSQL(),
    },
  ];
}
