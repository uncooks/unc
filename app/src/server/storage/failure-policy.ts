import { blobHasNoReferences } from "./blobs";
import { createHash } from "node:crypto";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { serverEnv } from "@/env/server";
import { fileBlobs, externalFailureCauses, externalFailureBlockedWork } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import {
  externalCauseGate,
  clearExternalFailureCauses,
  type ExternalCauseKey,
  externalCauseKeyPredicate,
} from "@/server/external-failure";
import { registerExternalRowOwner } from "@/server/external-failure/row-owner";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export function storageFailureKey(backend: "local" | "s3"): ExternalCauseKey {
  const env = serverEnv();
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const config =
    backend === "local"
      ? { backend, root: env.UPLOADS_DIR }
      : {
          backend,
          endpoint: env.S3_ENDPOINT,
          region: env.S3_REGION,
          bucket: env.S3_BUCKET,
          forcePathStyle: env.S3_FORCE_PATH_STYLE,
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKeyHash: hash(env.AWS_SECRET_ACCESS_KEY ?? ""),
        };
  return {
    accountId: null,
    system: "storage",
    scopeKey: `storage:${backend}`,
    credentialKey: `storagecfg:${hash(JSON.stringify(config))}`,
    workKind: "storage_delete:DeleteObject",
  };
}
const reviveStorageDeletes = registerExternalRowOwner({
  kind: "storage_delete",
  table: fileBlobs,
  id: fileBlobs.id,
  ownerKind: "file_blobs",
  error: fileBlobs.lastError,
  match: (cause) =>
    sql`(${and(eq(fileBlobs.backend, cause.scopeKey === "storage:s3" ? "s3" : "local"), eq(fileBlobs.state, "deleting"))})`,
  eligible: sql`${fileBlobs.leaseToken} IS NULL OR ${fileBlobs.leaseExpiresAt} <= clock_timestamp()`,
  settle: {
    state: "delete_failed",
    nextAttemptAt: null,
    lastError: "external_cause_blocked",
    leaseToken: null,
    leaseExpiresAt: null,
  },
  reviveEligible: sql`${fileBlobs.state} = 'delete_failed' AND (${blobHasNoReferences()})`,
  revive: {
    state: "deleting",
    attempts: 0,
    deleteFirstFailedAt: null,
    nextAttemptAt: dbNow(),
    lastError: null,
    leaseToken: null,
    leaseExpiresAt: null,
  },
});

export function storageDeleteRevivalPlan(db: AppDbOrTx) {
  return reviveStorageDeletes(db, ["00000000-0000-0000-0000-000000000000"]).getSQL();
}
export function gateStorageDelete(db: AppDbOrTx, blob: typeof fileBlobs.$inferSelect, now?: Date) {
  return externalCauseGate(db, storageFailureKey(blob.backend), {
    firstFailedAt: blob.deleteFirstFailedAt,
    now,
    owner: { workKind: "file_blobs", workId: blob.id },
  });
}
/** A deployment with the same configuration preserves the durable block. */
export async function resetChangedStorageFailures(db: AppDbOrTx, signal?: AbortSignal) {
  const rows = await db
    .select({
      cause: externalFailureCauses,
      linked: sql<boolean>`EXISTS (SELECT 1 FROM ${externalFailureBlockedWork} WHERE ${externalFailureBlockedWork.causeId} = ${externalFailureCauses.id})`,
    })
    .from(externalFailureCauses)
    .where(eq(externalFailureCauses.system, "storage"));
  for (const { cause: row, linked } of rows) {
    signal?.throwIfAborted();
    const current = storageFailureKey(row.scopeKey === "storage:s3" ? "s3" : "local");
    if (
      (row.firstFailedAt || row.blockedAt || linked) &&
      row.credentialKey !== current.credentialKey
    )
      await clearExternalFailureCauses(
        db,
        { accountId: null, causeId: row.id },
        "storage_config_changed",
        signal,
      );
  }
}

function storageDeleteCauseSql(predicate: SQL) {
  // Each backend has one configured key, independent of the claimed blob.
  // Use two exact probes that PostgreSQL can evaluate once instead of a scan
  // against a credential and scope computed from each candidate.
  const cause = externalFailureCauses;
  const orderedKey = sql`coalesce(${cause.accountId}::text, ''), ${cause.system},
    ${cause.scopeKey}, ${cause.workKind}, ${cause.credentialKey}`;
  const backendCause = (backend: "local" | "s3") => {
    const key = storageFailureKey(backend);
    // An ordered lower bound reads at most one index entry; match the full
    // key in the projection so the successor cannot become a false witness.
    return sql`COALESCE((
      SELECT (${externalCauseKeyPredicate(key)}) AND (${predicate})
      FROM ${cause}
      WHERE (${orderedKey}) >= ('', ${key.system}, ${key.scopeKey}, ${key.workKind}, ${key.credentialKey})
      ORDER BY ${orderedKey} LIMIT 1
    ), false)`;
  };
  return sql<boolean>`CASE ${fileBlobs.backend}
    WHEN 's3' THEN ${backendCause("s3")}
    WHEN 'local' THEN ${backendCause("local")}
    ELSE false END`;
}

function storageBlockedWorkSql() {
  const link = externalFailureBlockedWork;
  const owner = sql`${link.workKind}, ${link.workId}`;
  const blob = sql`'file_blobs', ${fileBlobs.id}::text`;
  return sql<boolean>`COALESCE((
    SELECT (${owner}) = (${blob}) FROM ${link}
    WHERE (${owner}) >= (${blob}) ORDER BY ${owner} LIMIT 1
  ), false)`;
}

export function storageDeleteObservationSql() {
  const cause = storageDeleteCauseSql(sql`${externalFailureCauses.firstFailedAt} IS NOT NULL
    OR ${externalFailureCauses.blockedAt} IS NOT NULL`);
  return sql<boolean>`${cause} OR ${storageBlockedWorkSql()}`;
}
export function storageDeleteSuppressedSql(now: Date) {
  const cause = storageDeleteCauseSql(sql`${externalFailureCauses.blockedAt} IS NOT NULL OR
    ${externalFailureCauses.firstFailedAt} + interval '24 hours' <= ${now}::timestamptz`);
  return sql<boolean>`${cause} OR ${storageBlockedWorkSql()}`;
}
