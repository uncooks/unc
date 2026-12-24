import { lockExternalCauseMutation, externalMutationTransaction } from "./mutation-fence";
import type { JsonObject } from "@/lib/json-value";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { publishNoticesToConnectedMembers } from "@/server/engine/user-signals";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { alias } from "drizzle-orm/pg-core";
import {
  externalFailureCauses as causes,
  externalFailureBlockedWork as blockedWork,
  externalFailureCredentialEpochs as epochs,
  accountIntegrations,
  projects,
  projectGitRemotes,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  retryAfterFailure,
  RETRY_CAP_MS,
  RETRY_GIVE_UP_MS,
  type RetryDecision,
  type RetryState,
} from "@/server/retry-policy";
import { repositoryIdentityKey } from "@/server/git/repo-url";
import type { GitCredentialAuthority, ResolvedGitCredential } from "@/server/git/credentials";
import { classifyExternalFailure } from "./classify";
import { markUnblockPending } from "./locking";
import {
  hasExternalWorkHook,
  externalWorkRegistration,
  isRetiredExternalWorkKind,
  type ExternalCause,
} from "./registry";
import type {
  ExternalAdmission,
  ExternalCauseKey,
  ExternalFailureReport,
  ExternalWorkOwner,
  ExternalRepositoryScope,
  ExternalClearResult,
} from "./types";

import { invalidateExternalAdmission } from "./attempt-cache";
import {
  externalCauseKeyPredicate,
  externalOwnerPendingSql,
  externalCauseKeyIdentity,
  type ExternalSqlCauseKey,
  type ExternalAdmissionSource,
} from "./predicates";
export { externalCauseBlockedSql, externalBlockedWorkSql } from "./predicates";

export interface ExternalGateOptions {
  /** For multi-stage owners only the current operation's link can veto dispatch. */
  scopedOwnerLink?: boolean;
  now?: Date;
  firstFailedAt?: Date | SQL<Date | null> | null;
  rowContext?: SQL<JsonObject | null>;
  owner?: ExternalWorkOwner;
  projectId?: string | SQL<string | null> | null;
  integrationId?: string | SQL<string | null> | null;
  /** Alias-bound metadata evaluated by the admission SELECT, never retained as slow SQL. */
  selectedIntegrationId?: SQL<string | null>;
  expectedGeneration?: readonly {
    actual: SQL;
    expected: string | number | boolean | Date | null;
  }[];
  ownerPredicate?: SQL<boolean>;
  repositoryScope?: ExternalRepositoryScope | SQL<ExternalRepositoryScope | null>;
  slow?: { lockOwner(tx: AppDbOrTx, admission: ExternalAdmission): Promise<void> };
}
import { ExternalAdmissionSupersededError } from "./types";
export { ExternalAdmissionSupersededError } from "./types";
export function requireExternalCauseId(admission: ExternalAdmission): string {
  if (!admission.causeId) throw new Error("Persisted external cause required");
  return admission.causeId;
}
const integrationAssociation = Symbol.for("unc.external-failure.integration-association");
type AssociatedAdmission = ExternalAdmission & {
  [integrationAssociation]?: string | SQL<string | null> | null;
};
function retainIntegrationAssociation(
  admission: ExternalAdmission,
  value: string | SQL<string | null> | null,
): void {
  Object.defineProperty(admission, integrationAssociation, { value });
}
const taggedErrors = new WeakMap<Error, ExternalFailureReport>();
function keyPredicate(key: ExternalCauseKey): SQL {
  return sql`(${and(
    key.accountId === null ? isNull(causes.accountId) : eq(causes.accountId, key.accountId),
    eq(causes.system, key.system),
    eq(causes.scopeKey, key.scopeKey),
    eq(causes.workKind, key.workKind),
    eq(causes.credentialKey, key.credentialKey),
  )})`;
}
function checkKey(key: ExternalCauseKey): void {
  if (
    (key.accountId === null && !["storage", "email", "web_push"].includes(key.system)) ||
    (key.system === "storage" && key.accountId !== null)
  )
    throw new Error("External failure account scope mismatch");
  const registration = externalWorkRegistration(key.workKind);
  const operation = key.workKind.slice(key.workKind.indexOf(":") + 1);
  if (!key.workKind.includes(":") || !registration.operations.includes(operation))
    throw new Error("Undeclared external operation");
}
export function repositoryScopeKey(input: {
  provider: "github" | "gitlab";
  host?: string;
  repoId?: string | null;
  repoUrl: string;
}): string {
  const url = repositoryIdentityKey(input.repoUrl, input.provider);
  if (!url) throw new Error("Invalid external repository identity");
  return input.repoId
    ? `repo:${input.provider}:${input.host ?? new URL(input.repoUrl).host}:${input.repoId}`
    : `repo-url:${url}`;
}
const repositoryRemotes = alias(projectGitRemotes, "external_repository_remote");
/** Storage reserves case variants; provider identity keeps GitLab path casing. */
function repositoryIdentitySql(): SQL {
  const storedPath = sql`regexp_replace(regexp_replace(${repositoryRemotes.repoUrl}, '^https?://[^/]+', '', 'i'), '(\\.git)?/*$', '', 'i')`;
  return sql`substring(${repositoryRemotes.origin} from '^https?://([^/]+)')
    || CASE WHEN ${repositoryRemotes.gitProvider} = 'github' THEN lower(${storedPath}) ELSE ${storedPath} END`;
}
function repositoryRemotePredicate(
  key: ExternalSqlCauseKey,
  projectId?: string | SQL<string | null> | null,
): SQL {
  return sql`${repositoryRemotes.accountId} = ${key.accountId}
    AND (${repositoryRemotes.gitProvider} = ${key.system} OR ${key.system} = 'git')
    AND ${repositoryRemotes.repoUrlKey} = lower(substr(${key.scopeKey}, 10))
    AND ${repositoryIdentitySql()} = substr(${key.scopeKey}, 10)
    AND (${repositoryRemotes.state} = 'attached' OR
      (${repositoryRemotes.state} = 'quarantined' AND ${repositoryRemotes.forgeRepoId} IS NULL))
    AND ${repositoryRemotes.repositoryConflictRevision} IS NULL
    ${projectId != null ? sql`AND (${projectId}::text IS NULL OR ${repositoryRemotes.projectId} = ${projectId})` : sql``}`;
}
function repositoryProvenanceSql(
  key: ExternalSqlCauseKey,
  projectId?: string | SQL<string | null> | null,
): SQL {
  return sql`CASE WHEN ${key.scopeKey} LIKE 'repo-url:%' AND ${key.system} IN ('github', 'gitlab', 'git') THEN (SELECT coalesce(jsonb_agg(jsonb_build_object(
    'projectId', ${repositoryRemotes.projectId}, 'remoteId', ${repositoryRemotes.id}, 'accountId', ${repositoryRemotes.accountId},
    'provider', ${repositoryRemotes.gitProvider}, 'canonicalUrl', ${repositoryIdentitySql()},
    'remoteScopeGeneration', ${repositoryRemotes.forgeAutomationEpoch},
    'forgeRepoId', ${repositoryRemotes.forgeRepoId}) ORDER BY ${repositoryRemotes.projectId}, ${repositoryRemotes.id}), '[]'::jsonb)
    FROM ${projectGitRemotes} AS ${repositoryRemotes}
    WHERE ${repositoryRemotePredicate(key, projectId)}) ELSE NULL END`;
}
function repositoryWitnessSql(key: ExternalSqlCauseKey, options: ExternalGateOptions): SQL {
  if (options.repositoryScope === undefined) return repositoryProvenanceSql(key, options.projectId);
  if ("projectId" in options.repositoryScope)
    return sql`${JSON.stringify([options.repositoryScope])}::jsonb`;
  return sql`(SELECT CASE WHEN scope IS NULL THEN NULL ELSE jsonb_build_array(scope) END
    FROM (SELECT ${options.repositoryScope} AS scope) AS supplied_repository_scope)`;
}
/** Lock the project prefix, then refresh cross-table provenance in a new statement snapshot. */
async function lockRepositoryFailureProvenance(
  tx: AppDbOrTx,
  admission: ExternalAdmission,
): Promise<{ canonicalScope?: ExternalRepositoryScope } | null> {
  const captured =
    admission.repositoryWitness ??
    (admission.repositoryScope ? [admission.repositoryScope] : undefined);
  const key = admission.key;
  if (!captured || key.accountId === null) return null;
  const projectIds = captured.map((scope) => scope.projectId);
  const remoteIds = captured.map((scope) => scope.remoteId);
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, key.accountId),
        or(
          sql`EXISTS (SELECT 1 FROM ${projectGitRemotes} AS ${repositoryRemotes}
          WHERE ${repositoryRemotes.projectId} = ${projects.id} AND ${repositoryRemotePredicate(key, admission.projectId)})`,
          projectIds.length ? inArray(projects.id, projectIds) : undefined,
        ),
      ),
    )
    .orderBy(projects.id)
    .for("no key update");
  await tx
    .select({ id: repositoryRemotes.id })
    .from(repositoryRemotes)
    .where(
      and(
        eq(repositoryRemotes.accountId, key.accountId),
        or(
          repositoryRemotePredicate(key, admission.projectId),
          remoteIds.length ? inArray(repositoryRemotes.id, remoteIds) : undefined,
        ),
      ),
    )
    .orderBy(repositoryRemotes.projectId, repositoryRemotes.id)
    .for("no key update");
  const { rows } = await tx.execute<{ witness: ExternalRepositoryScope[] | null }>(
    sql`SELECT ${repositoryProvenanceSql(key, admission.projectId)} AS witness`,
  );
  const current = rows[0]?.witness;
  if (!current) return null;
  const unchanged = JSON.stringify(captured) === JSON.stringify(current);
  if (unchanged)
    return current.length === 1 && current[0]?.forgeRepoId ? { canonicalScope: current[0] } : {};
  // Only a NULL-to-immutable-id repair may change an admitted repository identity.
  if (
    captured.length !== current.length ||
    !current.every((scope, index) => {
      const prior = captured[index];
      return (
        prior &&
        prior.projectId === scope.projectId &&
        prior.remoteId === scope.remoteId &&
        prior.accountId === scope.accountId &&
        prior.provider === scope.provider &&
        prior.canonicalUrl === scope.canonicalUrl &&
        prior.remoteScopeGeneration === scope.remoteScopeGeneration &&
        (prior.forgeRepoId === scope.forgeRepoId || prior.forgeRepoId === null)
      );
    })
  )
    return null;
  const repaired = current.filter((scope) => scope.forgeRepoId !== null);
  return repaired.length === 1 ? { canonicalScope: repaired[0] } : null;
}
/** Slow URL writes serialize with identity repair before taking the credential epoch. */
async function lockRepositoryProvenance(tx: AppDbOrTx, admission: ExternalAdmission) {
  const scope = admission.repositoryScope;
  if (
    !scope ||
    admission.key.accountId !== scope.accountId ||
    (admission.key.system !== scope.provider && admission.key.system !== "git") ||
    admission.key.scopeKey !== `repo-url:${scope.canonicalUrl}`
  )
    return null;
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, scope.projectId), eq(projects.accountId, scope.accountId)))
    .for("no key update");
  if (!project) return null;
  const [remote] = await tx
    .select({
      repoUrl: repositoryRemotes.repoUrl,
      forgeRepoId: repositoryRemotes.forgeRepoId,
    })
    .from(repositoryRemotes)
    .where(
      and(
        eq(repositoryRemotes.id, scope.remoteId),
        eq(repositoryRemotes.projectId, scope.projectId),
        eq(repositoryRemotes.accountId, scope.accountId),
        eq(repositoryRemotes.gitProvider, scope.provider),
        sql`${repositoryIdentitySql()} = ${scope.canonicalUrl}`,
        eq(repositoryRemotes.forgeAutomationEpoch, scope.remoteScopeGeneration),
        eq(repositoryRemotes.state, "attached"),
        isNull(repositoryRemotes.repositoryConflictRevision),
        scope.forgeRepoId === null
          ? undefined
          : eq(repositoryRemotes.forgeRepoId, scope.forgeRepoId),
      ),
    )
    .for("no key update");
  return remote ? { ...remote, repositoryScope: scope } : null;
}
/** Authorization is independent of healthy success clearing and adds no statement. */
export function repositoryRepairAuthorizedSql(admission: ExternalAdmission): SQL<boolean> {
  return sql<boolean>`coalesce((SELECT ${epochs.epoch} FROM ${epochs}
    WHERE ${epochs.accountId} = ${admission.key.accountId} AND ${epochs.credentialKey} = ${admission.key.credentialKey}), 0) = ${admission.credentialEpoch}
    AND ${
      admission.causeId === null
        ? sql`NOT EXISTS (SELECT 1 FROM ${causes} WHERE ${keyPredicate(admission.key)})`
        : sql`EXISTS (SELECT 1 FROM ${causes} WHERE ${keyPredicate(admission.key)} AND ${causes.id} = ${admission.causeId}
        AND ${causes.episode} = ${admission.episode} AND ${causes.failureRevision} = ${admission.failureRevision})`
    }`;
}
/** Folded into the business UPDATE after its project lock; healthy repair needs no reconciliation statement. */
export function repositoryRepairWorkSql(input: {
  accountId: string;
  credentialKey: string;
  urlScopeKey: string;
  repositoryScopeKey: string;
}): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${causes}
    WHERE ${causes.accountId} = ${input.accountId} AND ${causes.credentialKey} = ${input.credentialKey}
      AND (${causes.scopeKey} = ${input.urlScopeKey} OR
        (${causes.scopeKey} = ${input.repositoryScopeKey} AND ${causes.errorClass} = 'repository_id_repair'))
      AND (${causes.firstFailedAt} IS NOT NULL OR ${causes.blockedAt} IS NOT NULL OR ${causes.failureCount} > 0
        OR EXISTS (SELECT 1 FROM ${blockedWork} WHERE ${blockedWork.causeId} = ${causes.id})))`;
}
export const integrationScopeKey = (id: string): string => `integration:${id}`;
export function credentialKeyFor(
  credential: GitCredentialAuthority | ResolvedGitCredential,
): string {
  if ("envelope" in credential) {
    if (credential.userFence) return `user:${credential.userFence.linkId}`;
    if (!credential.authority) throw new Error("Stored credential authority required");
    return credentialKeyFor(credential.authority);
  }
  return credential.kind === "pat"
    ? `pat:${credential.secretId}`
    : credential.kind === "app"
      ? `app:${credential.integrationId}`
      : `gitlab_bot:${credential.integrationId}`;
}
async function credentialEpoch(
  tx: AppDbOrTx,
  accountId: string | null,
  credentialKey: string,
  lock: "share" | "update" = "share",
): Promise<number> {
  await lockExternalCauseMutation(tx, accountId);
  if (accountId === null) return 0;
  await tx.insert(epochs).values({ accountId, credentialKey }).onConflictDoNothing();
  const [row] = await tx
    .select()
    .from(epochs)
    .where(and(eq(epochs.accountId, accountId), eq(epochs.credentialKey, credentialKey)))
    .for(lock);
  if (!row) throw new Error("Credential epoch missing");
  return row.epoch;
}
export async function bumpCredentialEpoch(
  tx: AppDbOrTx,
  accountId: string,
  credentialKey: string,
): Promise<void> {
  await lockExternalCauseMutation(tx, accountId);
  await tx
    .insert(epochs)
    .values({ accountId, credentialKey, epoch: 1, rotatedAt: sql`clock_timestamp()` })
    .onConflictDoUpdate({
      target: [epochs.accountId, epochs.credentialKey],
      set: { epoch: sql`${epochs.epoch} + 1`, rotatedAt: sql`clock_timestamp()` },
    });
}
export async function linkBlockedWork(
  tx: AppDbOrTx,
  causeId: string,
  owner: ExternalWorkOwner,
  now: Date,
): Promise<void> {
  await tx
    .insert(blockedWork)
    .values({ causeId, ...owner, blockedAt: now })
    .onConflictDoNothing();
}
/** Drop one owner's link to a blocked cause whose admission it did not act on. */
export async function unlinkBlockedWork(
  db: AppDbOrTx,
  admission: ExternalAdmission,
  owner: ExternalWorkOwner,
): Promise<void> {
  await db
    .delete(blockedWork)
    .where(
      and(
        eq(blockedWork.causeId, requireExternalCauseId(admission)),
        eq(blockedWork.workKind, owner.workKind),
        eq(blockedWork.workId, owner.workId),
      ),
    );
}
async function materializeBlock(
  tx: AppDbOrTx,
  cause: ExternalCause,
  now: Date,
): Promise<ExternalCause> {
  if (cause.blockedAt) return cause;
  const [blocked] = await tx
    .update(causes)
    .set({ blockedAt: now, updatedAt: now })
    .where(eq(causes.id, cause.id))
    .returning();
  if (!blocked) throw new Error("External cause disappeared");
  if (hasExternalWorkHook(cause.workKind, "settleOutstanding"))
    await externalWorkRegistration(cause.workKind).settleOutstanding(tx, blocked);
  const accountId = cause.accountId;
  if (accountId)
    collectPostcommitPublication(tx, `external-failure:${accountId}`, (db) =>
      publishNoticesToConnectedMembers(db, accountId),
    );
  console.warn("[external-failure] blocked", {
    causeId: cause.id,
    system: cause.system,
    workKind: cause.workKind,
  });
  return blocked;
}
export interface ExternalAdmissionObservation extends Record<
  string,
  string | number | boolean | ExternalRepositoryScope[] | JsonObject | null | undefined
> {
  account_id: string | null;
  system: ExternalCauseKey["system"];
  scope_key: string;
  work_kind: string;
  credential_key: string;
  cause_id: string | null;
  credential_epoch: number | string;
  episode: number | string;
  failure_revision: number | string;
  first_failed_at: string | null;
  blocked_at: string | null;
  reset_at: string | null;
  failure_count: number | string;
  observed_at: string;
  pending_unblock: boolean;
  owner_valid: boolean;
  generation_valid: boolean;
  repository_witness: ExternalRepositoryScope[] | null;
  selected_project_id: string | null;
  selected_integration_id: string | null;
  row_context?: JsonObject | null;
  first_failed_seed?: string | null;
}
function canSeed(
  cause: Pick<ExternalCause, "resetAt" | "firstFailedAt">,
  seed?: Date | null,
): seed is Date {
  return (
    !!seed &&
    (!cause.resetAt || seed > cause.resetAt) &&
    (!cause.firstFailedAt || seed < cause.firstFailedAt)
  );
}
async function ensureCause(
  tx: AppDbOrTx,
  key: ExternalCauseKey,
  projectId?: string | null,
  integrationId?: string | null,
): Promise<ExternalCause> {
  if (integrationId !== undefined)
    await tx.execute(sql`INSERT INTO ${causes}
      (id, account_id, system, scope_key, work_kind, credential_key, project_id, integration_id)
      VALUES (${ulid()}, ${key.accountId}, ${key.system}, ${key.scopeKey}, ${key.workKind},
        ${key.credentialKey}, ${projectId ?? null}, ${integrationId})
      ON CONFLICT ((coalesce(account_id::text, '')), system, scope_key, work_kind, credential_key)
      DO UPDATE SET integration_id = EXCLUDED.integration_id`);
  else
    await tx
      .insert(causes)
      .values({ id: ulid(), ...key, projectId })
      .onConflictDoNothing();
  const [cause] = await tx.select().from(causes).where(keyPredicate(key)).for("update");
  if (!cause) throw new Error("External cause missing");
  return cause;
}
/** @public Embed a complete fresh pre-I/O observation in an existing owner/credential SELECT. */
export function externalAdmissionObservationSql(
  key: ExternalSqlCauseKey,
  options: ExternalGateOptions = {},
): SQL<ExternalAdmissionObservation> {
  const generations = options.expectedGeneration?.map(
    ({ actual, expected }) => sql`${actual} IS NOT DISTINCT FROM ${expected}`,
  );
  const repository = repositoryWitnessSql(key, options);
  return sql<ExternalAdmissionObservation>`(SELECT to_jsonb(external_observation)
    FROM (SELECT ${key.accountId}::text AS account_id, ${key.system}::text AS system,
      ${key.scopeKey}::text AS scope_key, ${key.workKind}::text AS work_kind,
      ${key.credentialKey}::text AS credential_key, ${causes.id} AS cause_id,
      coalesce(${epochs.epoch}, 0) AS credential_epoch, coalesce(${causes.episode}, 0) AS episode,
      coalesce(${causes.failureRevision}, 0) AS failure_revision,
      ${causes.firstFailedAt}::text AS first_failed_at, ${causes.blockedAt}::text AS blocked_at,
      ${causes.resetAt}::text AS reset_at, coalesce(${causes.failureCount}, 0) AS failure_count,
      ${options.now ? sql`${options.now}::timestamptz` : sql`statement_timestamp()`}::text AS observed_at,
      ${options.scopedOwnerLink && options.owner ? sql`EXISTS (SELECT 1 FROM external_failure_blocked_work retained WHERE retained.work_kind=${options.owner.workKind} AND retained.work_id=${options.owner.workId} AND retained.cause_id=${causes.id})` : externalOwnerPendingSql(options.owner)} AS pending_unblock,
      ${options.ownerPredicate ?? sql`true`} AS owner_valid,
      ${generations?.length ? sql.join(generations, sql` AND `) : sql`true`} AS generation_valid,
      ${repository} AS repository_witness,
      ${options.projectId ?? sql`NULL::text`}::text AS selected_project_id,
      ${options.selectedIntegrationId ?? sql`NULL::text`}::text AS selected_integration_id,
      ${options.rowContext ?? sql`NULL::jsonb`} AS row_context,
      ${options.firstFailedAt instanceof Date ? sql`${options.firstFailedAt}::timestamptz` : (options.firstFailedAt ?? sql`NULL::timestamptz`)}::text AS first_failed_seed
    FROM (SELECT 1) AS external_singleton LEFT JOIN ${epochs}
      ON ${epochs.accountId} IS NOT DISTINCT FROM ${key.accountId}
      AND ${epochs.credentialKey} = ${key.credentialKey}
    LEFT JOIN ${causes} ON ${externalCauseKeyPredicate(key)}) AS external_observation)`;
}

/** A healthy operation captures its complete ledger observation in one lock-free statement. */
export async function externalCauseGate(
  db: AppDbOrTx,
  source: ExternalAdmissionSource,
  options: ExternalGateOptions = {},
): Promise<ExternalAdmission> {
  const projection =
    "sql" in source
      ? source.sql
      : sql`SELECT
    ${source.accountId}::text AS account_id, ${source.system}::text AS system,
    ${source.scopeKey}::text AS scope_key, ${source.workKind}::text AS work_kind,
    ${source.credentialKey}::text AS credential_key`;
  const selectedKey = {
    accountId: sql`external_key.account_id`,
    system: sql`external_key.system`,
    scopeKey: sql`external_key.scope_key`,
    workKind: sql`external_key.work_kind`,
    credentialKey: sql`external_key.credential_key`,
  };
  const generations = options.expectedGeneration?.map(
    ({ actual, expected }) => sql`${actual} IS NOT DISTINCT FROM ${expected}`,
  );
  const repository = repositoryWitnessSql(selectedKey, options);
  const observationQuery = sql`WITH external_key AS (${projection})
    SELECT external_key.account_id, external_key.system, external_key.scope_key,
      external_key.work_kind, external_key.credential_key,
      ${causes.id} AS cause_id, coalesce(${epochs.epoch}, 0) AS credential_epoch,
      coalesce(${causes.episode}, 0) AS episode, coalesce(${causes.failureRevision}, 0) AS failure_revision,
      ${causes.firstFailedAt}::text AS first_failed_at, ${causes.blockedAt}::text AS blocked_at,
      ${causes.resetAt}::text AS reset_at, coalesce(${causes.failureCount}, 0) AS failure_count,
      ${options.now ? sql`${options.now}::timestamptz` : sql`statement_timestamp()`}::text AS observed_at,
      ${options.scopedOwnerLink && options.owner ? sql`EXISTS (SELECT 1 FROM external_failure_blocked_work retained WHERE retained.work_kind=${options.owner.workKind} AND retained.work_id=${options.owner.workId} AND retained.cause_id=${causes.id})` : externalOwnerPendingSql(options.owner)} AS pending_unblock,
      ${options.ownerPredicate ?? sql`true`} AS owner_valid,
      ${generations?.length ? sql.join(generations, sql` AND `) : sql`true`} AS generation_valid,
      ${repository} AS repository_witness,
      ${options.projectId ?? sql`NULL::text`}::text AS selected_project_id,
      ${options.selectedIntegrationId ?? sql`NULL::text`}::text AS selected_integration_id,
      ${options.rowContext ?? sql`NULL::jsonb`} AS row_context,
      ${options.firstFailedAt instanceof Date ? sql`${options.firstFailedAt}::timestamptz` : (options.firstFailedAt ?? sql`NULL::timestamptz`)}::text AS first_failed_seed
    FROM external_key LEFT JOIN ${epochs}
      ON ${epochs.accountId} IS NOT DISTINCT FROM external_key.account_id
      AND ${epochs.credentialKey} = external_key.credential_key
    LEFT JOIN ${causes} ON ${externalCauseKeyPredicate(selectedKey)}`;
  const result = await db.execute<ExternalAdmissionObservation>(observationQuery);
  const row = result.rows[0];
  if (!row || result.rows.length !== 1) throw new ExternalAdmissionSupersededError("key");
  return finishExternalAdmission(
    db,
    row,
    options,
    async (tx) => (await tx.execute<ExternalAdmissionObservation>(observationQuery)).rows[0],
  );
}

/** @public Decode a fresh folded pre-I/O observation; slow paths revalidate owner and generation. */
export function admitExternalObservation(
  db: AppDbOrTx,
  observation: ExternalAdmissionObservation,
  options: ExternalGateOptions & { slow: NonNullable<ExternalGateOptions["slow"]> },
): Promise<ExternalAdmission> {
  return finishExternalAdmission(db, observation, options);
}
async function finishExternalAdmission(
  db: AppDbOrTx,
  row: ExternalAdmissionObservation,
  options: ExternalGateOptions,
  recheck?: (tx: AppDbOrTx) => Promise<ExternalAdmissionObservation | undefined>,
): Promise<ExternalAdmission> {
  if (!row.owner_valid) throw new ExternalAdmissionSupersededError("owner");
  if (!row.generation_valid) throw new ExternalAdmissionSupersededError("credential");
  const key: ExternalCauseKey = {
    accountId: row.account_id,
    system: row.system,
    scopeKey: row.scope_key,
    workKind: row.work_kind,
    credentialKey: row.credential_key,
  };
  checkKey(key);
  const now = options.now ?? new Date(row.observed_at);
  const firstFailedAt = row.first_failed_at ? new Date(row.first_failed_at) : null;
  const resetAt = row.reset_at ? new Date(row.reset_at) : null;
  const seed =
    options.firstFailedAt instanceof Date
      ? options.firstFailedAt
      : row.first_failed_seed
        ? new Date(row.first_failed_seed)
        : null;
  const observation: ExternalAdmission = {
    key,
    causeId: row.cause_id,
    credentialEpoch: Number(row.credential_epoch),
    episode: Number(row.episode),
    failureRevision: Number(row.failure_revision),
    firstFailedAt,
    blockedAt: row.blocked_at ? new Date(row.blocked_at) : null,
    resetAt,
    blocked: row.blocked_at !== null,
    observedFailure: !!firstFailedAt || row.blocked_at !== null || Number(row.failure_count) > 0,
    pendingUnblock: row.pending_unblock,
    now,
    ...(row.repository_witness
      ? {
          repositoryWitness: row.repository_witness,
          ...(row.repository_witness.length === 1
            ? { repositoryScope: row.repository_witness[0] }
            : {}),
        }
      : {}),
    rowFirstFailedAt: seed,
    ...(row.row_context ? { rowContext: row.row_context } : {}),
    projectId: row.selected_project_id,
    integrationId:
      options.selectedIntegrationId !== undefined
        ? row.selected_integration_id
        : typeof options.integrationId === "string"
          ? options.integrationId
          : undefined,
  };
  if (options.selectedIntegrationId !== undefined)
    retainIntegrationAssociation(observation, row.selected_integration_id);
  else if (options.integrationId !== undefined)
    retainIntegrationAssociation(observation, options.integrationId);
  if (
    !observation.observedFailure &&
    !observation.pendingUnblock &&
    !canSeed({ firstFailedAt, resetAt }, seed)
  )
    return observation;
  return externalMutationTransaction(db, async (tx) => {
    await lockExternalCauseMutation(tx, key.accountId);
    await options.slow?.lockOwner(tx, observation);
    const rechecked = recheck ? await recheck(tx) : row;
    if (!rechecked || !rechecked.owner_valid) throw new ExternalAdmissionSupersededError("owner");
    if (
      !rechecked.generation_valid ||
      externalCauseKeyIdentity({
        accountId: rechecked.account_id,
        system: rechecked.system,
        scopeKey: rechecked.scope_key,
        workKind: rechecked.work_kind,
        credentialKey: rechecked.credential_key,
      }) !== externalCauseKeyIdentity(key)
    )
      throw new ExternalAdmissionSupersededError("credential");
    const epoch = await credentialEpoch(tx, key.accountId, key.credentialKey);
    // A newly selected credential must never inherit a stale caller's seed or owner link.
    if (epoch !== observation.credentialEpoch)
      throw new ExternalAdmissionSupersededError("credential");
    let cause = await ensureCause(tx, key, observation.projectId);
    if (canSeed(cause, seed)) {
      const [seeded] = await tx
        .update(causes)
        .set({ firstFailedAt: seed, disposition: "transient", updatedAt: now })
        .where(eq(causes.id, cause.id))
        .returning();
      if (!seeded) throw new Error("External cause disappeared");
      cause = seeded;
    }
    if (
      !cause.blockedAt &&
      cause.firstFailedAt &&
      now.getTime() >= cause.firstFailedAt.getTime() + RETRY_GIVE_UP_MS
    )
      cause = await materializeBlock(tx, cause, now);
    if (cause.blockedAt && options.owner) await linkBlockedWork(tx, cause.id, options.owner, now);
    const admission = {
      ...observation,
      causeId: cause.id,
      episode: cause.episode,
      failureRevision: cause.failureRevision,
      firstFailedAt: cause.firstFailedAt,
      blockedAt: cause.blockedAt,
      resetAt: cause.resetAt,
      blocked: cause.blockedAt !== null,
      pendingUnblock: rechecked.pending_unblock,
      observedFailure:
        cause.firstFailedAt !== null || cause.blockedAt !== null || cause.failureCount > 0,
    };
    if (options.selectedIntegrationId !== undefined)
      retainIntegrationAssociation(admission, row.selected_integration_id);
    else if (options.integrationId !== undefined)
      retainIntegrationAssociation(admission, options.integrationId);
    return admission;
  });
}
export async function withExternalCause<T>(
  admission: ExternalAdmission,
  run: () => Promise<T>,
): Promise<T> {
  if (admission.pendingUnblock && !admission.blocked)
    throw new ExternalAdmissionSupersededError("owner");
  if (admission.blocked) throw new ExternalCauseBlockedError(admission);
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error)
      taggedErrors.set(error, {
        admission,
        failure: classifyExternalFailure(
          error,
          admission.key.workKind.split(":").slice(1).join(":"),
        ),
      });
    throw error;
  }
}
export class ExternalCauseBlockedError extends Error {
  constructor(readonly admission: ExternalAdmission) {
    super("External failure cause is blocked");
    this.name = "ExternalCauseBlockedError";
  }
}
export function externalFailureFromError(error: Error): ExternalFailureReport | undefined {
  return error instanceof ExternalCauseBlockedError
    ? {
        admission: error.admission,
        failure: {
          disposition: "access",
          errorClass: "external_cause_blocked",
          httpStatus: null,
          message: "External failure cause is blocked",
          hint: null,
        },
      }
    : taggedErrors.get(error);
}
export function externalFailureReport(
  admission: ExternalAdmission,
  error: object,
): ExternalFailureReport {
  return {
    admission,
    failure: classifyExternalFailure(error, admission.key.workKind.split(":").slice(1).join(":")),
  };
}
export async function recordExternalFailure(
  db: AppDbOrTx,
  report: ExternalFailureReport,
  options: { now?: Date; firstFailedAt?: Date | null; owner?: ExternalWorkOwner } = {},
): Promise<ExternalCause | null> {
  if (!["access", "transient"].includes(report.failure.disposition)) return null;
  const result = await externalMutationTransaction(db, async (tx) => {
    await lockExternalCauseMutation(tx, report.admission.key.accountId);
    const { admission: captured, failure } = report;
    let admission = captured;
    if (captured.key.scopeKey.startsWith("repo-url:")) {
      const provenance = await lockRepositoryFailureProvenance(tx, captured);
      if (!provenance) throw new ExternalAdmissionSupersededError("key");
      const scope = provenance.canonicalScope;
      if (scope?.forgeRepoId)
        admission = {
          ...captured,
          key: {
            ...captured.key,
            scopeKey: repositoryScopeKey({
              provider: scope.provider,
              repoUrl: `https://${scope.canonicalUrl}`,
              repoId: scope.forgeRepoId,
            }),
          },
        };
    }
    const epoch = await credentialEpoch(tx, admission.key.accountId, admission.key.credentialKey);
    if (epoch !== admission.credentialEpoch) return null;
    checkKey(admission.key);
    const association = Object.hasOwn(captured, integrationAssociation)
      ? (captured as AssociatedAdmission)[integrationAssociation]
      : (admission.integrationId ??
        (admission.key.system === "slack" && admission.key.scopeKey.startsWith("integration:")
          ? admission.key.scopeKey.slice("integration:".length)
          : undefined));
    // Lock optional FK metadata before the cause, matching integration deletion's FK order.
    const [integration] =
      association === undefined || association === null
        ? []
        : await tx
            .select({ id: accountIntegrations.id })
            .from(accountIntegrations)
            .where(
              and(
                eq(accountIntegrations.id, association),
                admission.key.accountId === null
                  ? sql`false`
                  : eq(accountIntegrations.accountId, admission.key.accountId),
                admission.key.system === "slack"
                  ? eq(accountIntegrations.provider, "slack")
                  : undefined,
              ),
            )
            .for("key share");
    const cause = await ensureCause(
      tx,
      admission.key,
      admission.projectId ?? options.owner?.projectId,
      association === undefined ? undefined : (integration?.id ?? null),
    );
    if (cause.episode !== admission.episode) return null;
    const now = await dueWorkTime(tx, options.now);
    if (admission.blocked && cause.blockedAt) {
      if (options.owner) await linkBlockedWork(tx, cause.id, options.owner, now);
      return cause;
    }
    const first =
      options.firstFailedAt &&
      (!cause.resetAt || options.firstFailedAt > cause.resetAt) &&
      (!cause.firstFailedAt || options.firstFailedAt < cause.firstFailedAt)
        ? options.firstFailedAt
        : (cause.firstFailedAt ?? now);
    const [updated] = await tx
      .update(causes)
      .set({
        firstFailedAt: first,
        lastFailedAt: now,
        disposition: failure.disposition === "access" ? "access" : "transient",
        errorClass: failure.errorClass,
        httpStatus: failure.httpStatus,
        message: failure.message.slice(0, 300),
        hint: failure.hint,
        failureCount: sql`${causes.failureCount} + 1`,
        failureRevision: sql`${causes.failureRevision} + 1`,
        updatedAt: now,
      })
      .where(eq(causes.id, cause.id))
      .returning();
    if (!updated) return null;
    const settled =
      failure.disposition === "access" || now.getTime() >= first.getTime() + RETRY_GIVE_UP_MS
        ? await materializeBlock(tx, updated, now)
        : updated;
    if (settled.blockedAt && options.owner)
      await linkBlockedWork(tx, settled.id, options.owner, now);
    return settled;
  });
  invalidateExternalAdmission(report.admission);
  return result;
}
/** Shortest uncharged retry: a runtime wait's first delay and a superseded admission's re-admission. */
const UNCHARGED_RETRY_MS = 5000;
export function externalRetryDecision(
  state: RetryState,
  report: ExternalFailureReport,
  cause: ExternalCause | null,
  now: Date,
  retryAfterMs?: number,
): RetryDecision {
  const first = [state.firstFailedAt, cause?.firstFailedAt, report.admission.firstFailedAt]
    .filter((value): value is Date => value instanceof Date)
    .reduce<Date | null>(
      (earliest, value) => (!earliest || value < earliest ? value : earliest),
      null,
    );
  if (report.failure.disposition === "wait") {
    // A runtime wait stays uncharged but runs on the episode clock: its delay grows
    // with the episode's age and the episode ends at the shared deadline.
    const firstFailedAt = first ?? now;
    const deadline = firstFailedAt.getTime() + RETRY_GIVE_UP_MS;
    if (now.getTime() >= deadline)
      return { attempts: state.attempts, firstFailedAt, notBefore: null, gaveUpAt: now };
    const age = now.getTime() - firstFailedAt.getTime();
    const delay = Math.min(Math.max(age, UNCHARGED_RETRY_MS), RETRY_CAP_MS);
    return {
      attempts: state.attempts,
      firstFailedAt,
      notBefore: new Date(Math.min(now.getTime() + delay, deadline)),
      gaveUpAt: null,
    };
  }
  // A superseded admission records no cause; it re-admits shortly, uncharged.
  if (
    ["access", "transient"].includes(report.failure.disposition) &&
    !cause &&
    !report.admission.blocked
  )
    return { ...state, notBefore: new Date(now.getTime() + UNCHARGED_RETRY_MS), gaveUpAt: null };
  const decision = retryAfterFailure({ attempts: state.attempts, firstFailedAt: first }, now);
  if (
    cause?.blockedAt ||
    report.admission.blocked ||
    report.failure.disposition === "access" ||
    report.failure.disposition === "unit"
  )
    return { ...decision, gaveUpAt: now, notBefore: null };
  if (!decision.gaveUpAt && retryAfterMs !== undefined && Number.isFinite(retryAfterMs))
    decision.notBefore = new Date(
      Math.min(
        now.getTime() + Math.max(1000, retryAfterMs),
        (decision.firstFailedAt ?? now).getTime() + RETRY_GIVE_UP_MS,
      ),
    );
  return decision;
}
async function resetCause(tx: AppDbOrTx, cause: ExternalCause, now: Date): Promise<void> {
  await tx
    .update(causes)
    .set({
      episode: sql`${causes.episode} + 1`,
      firstFailedAt: null,
      failureCount: 0,
      blockedAt: null,
      resetAt: now,
      updatedAt: now,
    })
    .where(eq(causes.id, cause.id));
  await tx
    .update(blockedWork)
    .set({ unblockPendingAt: null, unblockEpisode: null })
    .where(eq(blockedWork.causeId, cause.id));
  const links = await tx.select().from(blockedWork).where(eq(blockedWork.causeId, cause.id));
  if (links.length && !isRetiredExternalWorkKind(cause.workKind)) {
    if (hasExternalWorkHook(cause.workKind, "unblock"))
      await externalWorkRegistration(cause.workKind).unblock(tx, links);
    else await markUnblockPending(tx, links, now);
  }
  await tx
    .delete(blockedWork)
    .where(and(eq(blockedWork.causeId, cause.id), isNull(blockedWork.unblockPendingAt)));
  const accountId = cause.accountId;
  if (accountId)
    collectPostcommitPublication(tx, `external-failure:${accountId}`, (db) =>
      publishNoticesToConnectedMembers(db, accountId),
    );
}
export async function clearExternalFailureCause(
  db: AppDbOrTx,
  admission: ExternalAdmission,
  now?: Date,
): Promise<ExternalClearResult> {
  if (!admission.observedFailure) return { outcome: "healthy_noop" };
  const result = await externalMutationTransaction<ExternalClearResult>(db, async (tx) => {
    if (
      (await credentialEpoch(tx, admission.key.accountId, admission.key.credentialKey)) !==
      admission.credentialEpoch
    )
      return { outcome: "stale" };
    const [cause] = await tx.select().from(causes).where(keyPredicate(admission.key)).for("update");
    if (!cause || (admission.causeId !== null && cause.id !== admission.causeId))
      return { outcome: "stale" };
    if (cause.episode !== admission.episode || cause.failureRevision !== admission.failureRevision)
      return { outcome: "stale" };
    await resetCause(tx, cause, await dueWorkTime(tx, now));
    return { outcome: "cleared" };
  });
  invalidateExternalAdmission(admission);
  return result;
}
export async function clearExternalFailureCauses(
  db: AppDbOrTx,
  selector: {
    accountId: string | null;
    credentialKey?: string;
    projectId?: string;
    scopeKey?: string;
    errorClass?: string;
    causeId?: string;
  },
  _reason: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!selector.credentialKey && !selector.projectId && !selector.causeId)
    throw new Error("External reset requires an exact selector");
  await externalMutationTransaction(
    db,
    async (tx) => {
      await lockExternalCauseMutation(tx, selector.accountId);
      const selected = await tx
        .select()
        .from(causes)
        .where(
          and(
            selector.accountId === null
              ? isNull(causes.accountId)
              : eq(causes.accountId, selector.accountId),
            selector.credentialKey ? eq(causes.credentialKey, selector.credentialKey) : undefined,
            selector.projectId ? eq(causes.projectId, selector.projectId) : undefined,
            selector.scopeKey ? eq(causes.scopeKey, selector.scopeKey) : undefined,
            selector.errorClass ? eq(causes.errorClass, selector.errorClass) : undefined,
            selector.causeId ? eq(causes.id, selector.causeId) : undefined,
          ),
        )
        .orderBy(causes.id)
        .for("update");
      const now = await dueWorkTime(tx);
      for (const cause of selected) await resetCause(tx, cause, now);
    },
    undefined,
    signal,
  );
}

/** Promote URL evidence without losing an older failure clock or blocked owners. */
export async function promoteRepositoryUrlCauses(
  db: AppDbOrTx,
  input: {
    accountId: string;
    credentialKey: string;
    urlScopeKey: string;
    repositoryScopeKey: string;
    admission: ExternalAdmission;
  },
): Promise<boolean> {
  const authorized = await externalMutationTransaction(db, async (tx) => {
    await lockExternalCauseMutation(tx, input.accountId);
    const { admission } = input;
    const project = await lockRepositoryProvenance(tx, admission);
    if (
      !project?.repoUrl ||
      !project.forgeRepoId ||
      admission.key.workKind !== "forge_repository_id_repair:probe" ||
      admission.key.accountId !== input.accountId ||
      admission.key.credentialKey !== input.credentialKey ||
      admission.key.scopeKey !== input.urlScopeKey ||
      repositoryScopeKey({
        provider: project.repositoryScope.provider,
        repoUrl: project.repoUrl,
        repoId: project.forgeRepoId,
      }) !== input.repositoryScopeKey
    )
      return false;
    if (
      (await credentialEpoch(tx, input.accountId, input.credentialKey, "update")) !==
      admission.credentialEpoch
    )
      return false;
    const [repairCause] = await tx
      .select()
      .from(causes)
      .where(keyPredicate(admission.key))
      .for("update");
    if (
      repairCause
        ? repairCause.id !== admission.causeId ||
          repairCause.episode !== admission.episode ||
          repairCause.failureRevision !== admission.failureRevision
        : admission.causeId !== null
    )
      return false;
    const now = await dueWorkTime(tx);
    if (repairCause?.firstFailedAt || repairCause?.blockedAt || repairCause?.failureCount)
      await resetCause(tx, repairCause, now);
    const siblings = await tx
      .select()
      .from(causes)
      .where(
        and(
          eq(causes.accountId, input.accountId),
          eq(causes.credentialKey, input.credentialKey),
          sql`${causes.scopeKey} IN (${input.urlScopeKey}, ${input.repositoryScopeKey})`,
          eq(causes.errorClass, "repository_id_repair"),
        ),
      )
      .orderBy(causes.id)
      .for("update");
    for (const sibling of siblings)
      if (sibling.id !== repairCause?.id) await resetCause(tx, sibling, now);
    const rows = await tx
      .select()
      .from(causes)
      .where(
        and(
          eq(causes.accountId, input.accountId),
          eq(causes.credentialKey, input.credentialKey),
          eq(causes.scopeKey, input.urlScopeKey),
        ),
      )
      .orderBy(causes.id)
      .for("update");
    for (const row of rows) {
      const [target] = await tx
        .select()
        .from(causes)
        .where(
          and(
            eq(causes.accountId, input.accountId),
            eq(causes.credentialKey, input.credentialKey),
            eq(causes.scopeKey, input.repositoryScopeKey),
            eq(causes.system, row.system),
            eq(causes.workKind, row.workKind),
          ),
        )
        .for("update");
      if (!target) {
        await tx
          .update(causes)
          .set({ scopeKey: input.repositoryScopeKey, episode: sql`${causes.episode} + 1` })
          .where(eq(causes.id, row.id));
        continue;
      }
      const [merged] = await tx
        .update(causes)
        .set({
          firstFailedAt: sql`least(${causes.firstFailedAt}, ${row.firstFailedAt}::timestamptz)`,

          failureCount: sql`${causes.failureCount} + ${row.failureCount}`,
          failureRevision: sql`${causes.failureRevision} + 1`,
          episode: sql`${causes.episode} + 1`,
        })
        .where(eq(causes.id, target.id))
        .returning();
      if (!merged) throw new Error("External cause disappeared");
      const now = await dueWorkTime(tx);
      if (
        row.blockedAt ||
        (merged.firstFailedAt && now.getTime() >= merged.firstFailedAt.getTime() + RETRY_GIVE_UP_MS)
      )
        await materializeBlock(tx, merged, now);
      const links = await tx.select().from(blockedWork).where(eq(blockedWork.causeId, row.id));
      for (const link of links)
        await tx
          .insert(blockedWork)
          .values({ ...link, causeId: target.id })
          .onConflictDoNothing();
      await tx.delete(blockedWork).where(eq(blockedWork.causeId, row.id));
      // Retain the old key's tombstone to fence already admitted operations.
      await tx
        .update(causes)
        .set({
          firstFailedAt: null,
          blockedAt: null,
          failureCount: 0,
          episode: sql`${causes.episode} + 1`,
        })
        .where(eq(causes.id, row.id));
    }
    return true;
  });
  invalidateExternalAdmission(input.admission);
  return authorized;
}

/** Sweep calls this only after acquiring its full owner prefix. */
export async function lockExternalCauseForUnblock(
  tx: AppDbOrTx,
  snapshot: ExternalCause,
): Promise<ExternalCause | null> {
  await credentialEpoch(tx, snapshot.accountId, snapshot.credentialKey);
  const [cause] = await tx.select().from(causes).where(eq(causes.id, snapshot.id)).for("update");
  return cause ?? null;
}

/** Narrow repair success to callers that stopped specifically on this credential's identity preparation. */
export function repositoryRepairResetSelector(
  accountId: string,
  scopeKey: string,
  credentialKey: string,
) {
  return { accountId, scopeKey, credentialKey, errorClass: "repository_id_repair" };
}
