import { sql, type SQL } from "drizzle-orm";
import {
  externalFailureCauses as causes,
  externalFailureBlockedWork as links,
} from "@/server/db/schema";
import type { ExternalCauseKey, ExternalWorkOwner } from "./types";

/** A selected credential/scope relation; extra columns are available as external_key. */
export interface ExternalSqlKeyProjection {
  sql: SQL;
}
export type ExternalAdmissionSource = ExternalCauseKey | ExternalSqlKeyProjection;
export type ExternalSqlCauseKey = { [K in keyof ExternalCauseKey]: ExternalCauseKey[K] | SQL };

export function externalCauseKeyIdentity(key: ExternalCauseKey): string {
  return JSON.stringify([key.accountId, key.system, key.scopeKey, key.workKind, key.credentialKey]);
}
export function externalCauseKeyPredicate(key: ExternalSqlCauseKey): SQL<boolean> {
  // Match the leading expression of the unique ledger key. The residual
  // comparison keeps NULL distinct from an empty account id.
  return sql<boolean>`coalesce(${causes.accountId}::text, '') = coalesce(${key.accountId}::text, '')
    AND ${causes.accountId} IS NOT DISTINCT FROM ${key.accountId}
    AND ${causes.system} = ${key.system} AND ${causes.scopeKey} = ${key.scopeKey}
    AND ${causes.workKind} = ${key.workKind} AND ${causes.credentialKey} = ${key.credentialKey}`;
}
/** A closed range on the complete ordered ledger key, not a credential-only scan. */
export function externalCauseKeySeekSql(key: ExternalSqlCauseKey): SQL<boolean> {
  const stored = sql`(coalesce(${causes.accountId}::text, ''), ${causes.system},
    ${causes.scopeKey}, ${causes.workKind}, ${causes.credentialKey})`;
  const sought = sql`(coalesce(${key.accountId}::text, ''), ${key.system}::text,
    ${key.scopeKey}::text, ${key.workKind}::text, ${key.credentialKey}::text)`;
  return sql<boolean>`${stored} >= ${sought} AND ${stored} <= ${sought}
    AND ${causes.accountId} IS NOT DISTINCT FROM ${key.accountId}`;
}
function causeBlocked(now?: Date | SQL): SQL<boolean> {
  const clock =
    now instanceof Date ? sql`${now}::timestamptz` : (now ?? sql`statement_timestamp()`);
  return sql<boolean>`(${causes.blockedAt} IS NOT NULL
    OR ${causes.firstFailedAt} + interval '24 hours' <= ${clock})`;
}
const causeHasFailure = sql<boolean>`(${causes.firstFailedAt} IS NOT NULL
  OR ${causes.blockedAt} IS NOT NULL OR ${causes.failureCount} > 0)`;

export function externalCauseBlockedSql(key: ExternalSqlCauseKey, now?: Date | SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${causes} WHERE ${externalCauseKeyPredicate(key)}
    AND ${causeBlocked(now)} OFFSET 0)`;
}
/** Observe a failure episode by exact operation key without folding a ledger-wide join. */
export function externalCauseHasFailureSql(key: ExternalSqlCauseKey): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${causes} WHERE ${externalCauseKeyPredicate(key)}
    AND ${causeHasFailure} OFFSET 0)`;
}
/** Single exact operation probe. A blocked cause always also has a failure. */
export function externalCauseClaimStateSql(key: ExternalSqlCauseKey, now?: Date | SQL): SQL {
  return sql`(SELECT CASE WHEN ${causeBlocked(now)} THEN 2 WHEN ${causeHasFailure} THEN 1 ELSE 0 END
    FROM ${causes} WHERE ${externalCauseKeyPredicate(key)} LIMIT 1)`;
}
/** Any retained link suppresses demand until the owner-first unblock sweep completes. */
export function externalBlockedWorkSql(workKind: SQL | string, workId: SQL | string): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${links}
    WHERE ${links.workKind} = ${workKind} AND ${links.workId} = (${workId})::text)`;
}
export function externalOwnerPendingSql(owner?: ExternalWorkOwner): SQL<boolean> {
  return owner ? externalBlockedWorkSql(owner.workKind, owner.workId) : sql<boolean>`false`;
}
