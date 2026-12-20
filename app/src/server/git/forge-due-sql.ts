import type { PgColumn } from "drizzle-orm/pg-core";
import { getColumns, getTableName, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import * as schema from "@/server/db/schema";
import { repositoryScopeKeySql } from "./repository-scope-sql";
import {
  externalBlockedWorkSql,
  externalCauseBlockedSql,
  externalCauseClaimStateSql,
  externalCauseHasFailureSql,
  type ExternalSqlCauseKey,
  type ExternalSqlKeyProjection,
} from "@/server/external-failure/predicates";
import type { DueExternalClaimState } from "@/server/scheduler/due-external-policy";

export interface Descriptor {
  table: PgTable;
  kind: string;
  operation: string;
  operations?: string[];
  id?: string;
  prefix?: string;
  due?: string;
  authority?: boolean;
  project?: string;
  installation?: boolean;
}
export const descriptors: Descriptor[] = [
  {
    table: schema.forgeCiHeadStates,
    kind: "forge_ci_read",
    operation: "readCommitChecks",
    operations: ["readCommitChecks", "getPullRequestTarget"],
    authority: true,
  },
  {
    table: schema.githubAppInstallationReconciles,
    kind: "github_app_installation",
    operation: "getInstallation",
    operations: ["getInstallation", "listRepositories"],
    id: "installation_id",
    installation: true,
  },
  {
    table: schema.webhookDeliveries,
    kind: "github_app_hook_redelivery",
    operation: "getDelivery",
    operations: ["getDelivery", "redeliver"],
    prefix: "",
    due: "next_attempt_at",
    installation: true,
    project: "project_id",
  },
];
export const descriptor = (table: string) => {
  const found = descriptors.find((d) => getTableName(d.table) === table);
  if (!found) throw new Error("Unknown forge retry owner");
  return found;
};
export const physical = (d: Descriptor, name: string) =>
  sql.raw(`${getTableName(d.table)}.${name}`);
export const idColumn = (d: Descriptor) => physical(d, d.id ?? "id");
/** Match the installation:v1 digest of [installationId, deliveryId, sorted binding].
 * Quote each string as JSON; jsonb::text inserts spaces that canonical JSON omits.
 * Filter before LIMIT so inert receipts cannot starve the next live recovery. */
export function liveRecoveryBinding(row: SQL = sql`${schema.webhookDeliveries}`) {
  return sql`(${row}.scope <> 'installation' or exists (
    select from account_integrations binding join accounts a on a.id=binding.account_id
    where binding.provider='github_app' and binding.external_id=${row}.installation_id
      and a.deletion_started_at is null and ${row}.retry_payload = to_jsonb('installation:v1:' ||
        encode(sha256(convert_to(concat('[',to_json(${row}.installation_id),',',to_json(${row}.delivery_id),
          ',{"accountId":',to_json(binding.account_id),',"epoch":',
          coalesce((select e.epoch from external_failure_credential_epochs e
            where e.account_id=binding.account_id and e.credential_key='app:'||binding.id),0),
          ',"integrationId":',to_json(binding.id),'}]'),'UTF8')),'hex'))))`;
}
export function ownerQuery(
  d: Descriptor,
  id: SQL,
  now?: Date,
  ownerInScope = false,
  keysOnly = false,
): SQL {
  const table = getTableName(d.table);
  const p = d.prefix ?? "";
  const column = (name: string): SQL => sql.raw(`forge_owner_source.${name}`);
  const installReceipt =
    table === "webhook_deliveries"
      ? sql` AND ${column("scope")} = 'installation' AND ${liveRecoveryBinding(sql`forge_owner_source`)}`
      : sql.empty();
  const from = sql`FROM ${ownerInScope ? sql`(SELECT ${d.table}.*)` : d.table} AS forge_owner_source
    ${ownerInScope ? sql`WHERE TRUE` : sql`WHERE ${column(d.id ?? "id")} = ${id}`}${installReceipt}`;
  if (keysOnly) return sql`SELECT ${column(d.authority ? "authority" : "installation_id")} ${from}`;
  const columns = Object.values(getColumns(d.table));
  const generation = columns.find((c) =>
    ["demand_generation", "mergeability_retry_head_sha", "generation"].includes(c.name),
  );
  return sql`SELECT ${column(d.id ?? "id")}::text AS id,
    ${d.authority ? column("account_id") : sql`NULL::text`} AS account_id,
    ${d.project ? column(d.project) : sql`NULL::text`} AS project_id,
    NULL::text AS task_id,
    ${column(`${p}retry_first_failed_at`)}::text AS first,
    ${column(table === "webhook_deliveries" ? "recovery_claim_token" : `${p}claim_token`)} AS "leaseToken",
    ${generation ? column(generation.name) : sql`NULL::text`}::text AS generation,
    ${table === "webhook_deliveries" ? sql`${column("status")}='failed' AND` : sql.empty()}
    coalesce(${column(table === "webhook_deliveries" ? "recovery_claim_until" : `${p}claim_until`)} > ${now ? sql`${now}::timestamptz` : sql`clock_timestamp()`}, false) AS live,
    ${d.authority ? column("authority") : sql`NULL::jsonb`} AS authority,
    ${d.installation ? column("installation_id") : sql`NULL::text`} AS installation_id
    ${from}`;
}
export type ForgeKeySource = "standalone" | "demand";

/** Key metadata is selected in the admission/claim statement, without issuing credentials. */
export function forgeDueKeyProjection(
  table: string,
  id: string | SQL,
  operation?: string,
  credentialKeyOverride?: string,
  now?: Date,
  ownerInScope = false,
  projection: "admission" | ForgeKeySource = "admission",
): ExternalSqlKeyProjection {
  const d = descriptor(table);
  const op = operation ?? d.operation;
  const keysOnly = projection !== "admission";
  const source = ownerQuery(
    d,
    typeof id === "string" ? sql`${id}` : id,
    now,
    ownerInScope,
    keysOnly,
  );
  const row = sql.raw("forge_owner");
  const context = sql`to_jsonb(forge_owner) || jsonb_build_object(
    'credentialFingerprint', credential_fingerprint)`;
  const admissionContext = keysOnly
    ? sql``
    : sql`, ${row}.first::timestamptz AS owner_first_failed_at, ${context} AS row_context`;
  if (d.authority) {
    const authority = sql`${row}.authority`;
    const credential = sql`CASE WHEN ${authority}->'config'->>'via' = 'pat'
      THEN 'pat:' || coalesce(${authority}->>'secretId', 'none')
      ELSE CASE WHEN ${authority}->>'provider' = 'github' THEN 'app:' ELSE 'gitlab_bot:' END
        || (${authority}->'config'->>'integrationId') END`;
    return {
      sql: sql`SELECT ${authority}->>'accountId' AS account_id,
      ${authority}->>'provider' AS system,
      ${repositoryScopeKeySql({ provider: sql`${authority}->>'provider'`, repoUrl: sql`${authority}->'repository'->>'url'`, host: sql`${authority}->'repository'->>'host'`, repoId: sql`${authority}->'repository'->>'id'` })} AS scope_key,
      ${`${d.kind}:${op}`}::text AS work_kind,
      ${credentialKeyOverride ?? credential}::text AS credential_key${admissionContext}
      FROM (${source}) forge_owner
      ${
        keysOnly
          ? sql``
          : sql`CROSS JOIN LATERAL (SELECT jsonb_build_array(
        CASE WHEN ${authority}->'config'->>'via' = 'pat' THEN 'pat'
          WHEN ${authority}->>'provider' = 'github' THEN 'github_app' ELSE 'gitlab_bot' END,
        CASE WHEN ${authority}->'config'->>'via' <> 'pat' THEN ${authority}->'config'->>'integrationId' END,
        ${authority}->'lifecycleRevision', ${authority}->'accessRevision',
        ${authority}->>'secretId',
        ${credentialTimestamp(sql`(${authority}->>'secretUpdatedAt')::timestamptz`, sql`${authority}->>'secretUpdatedAt'`)}) AS credential_fingerprint) forge_credential`
      }`,
    };
  }
  if (d.installation) {
    return {
      sql: sql`SELECT ai.account_id, 'github'::text AS system,
      'integration:' || ai.id AS scope_key, ${`${d.kind}:${op}`}::text AS work_kind,
      ${credentialKeyOverride ? sql`${credentialKeyOverride}::text` : sql`'app:' || ai.id`} AS credential_key${admissionContext}
      FROM (${source}) forge_owner JOIN account_integrations ai
        ON ai.provider = 'github_app' AND ai.external_id = ${row}.installation_id
      ${
        keysOnly
          ? sql``
          : sql`CROSS JOIN LATERAL (SELECT jsonb_build_array(ai.lifecycle_revision, ai.access_revision)
        AS credential_fingerprint) forge_credential`
      }`,
    };
  }
  throw new Error("Forge due work requires an exact owner");
}

function forgeOwnerCauseSource(
  table: string,
  id: SQL,
  ownerInScope: boolean,
  keySource: ForgeKeySource = "standalone",
  required?: readonly string[],
) {
  const d = descriptor(table);
  const projection = forgeDueKeyProjection(
    table,
    id,
    undefined,
    undefined,
    undefined,
    ownerInScope,
    keySource,
  );
  const selected = required ?? d.operations;
  const operations = selected
    ? sql`CROSS JOIN (VALUES ${sql.join(
        selected.map((operation) => sql`(${`${d.kind}:${operation}`}::text)`),
        sql`, `,
      )}) ops(work_kind)`
    : sql``;
  // Operation changes only the ledger key, not which credential represents the owner.
  const key = projectedKey();
  if (selected) key.workKind = sql`ops.work_kind`;
  return { source: sql`FROM (${projection.sql}) external_key ${operations}`, key };
}

function forgeOwnerCauseSql(
  table: string,
  id: SQL,
  ownerInScope: boolean,
  matches: (key: ExternalSqlCauseKey) => SQL<boolean>,
  keySource: ForgeKeySource = "standalone",
): SQL<boolean> {
  const { source, key } = forgeOwnerCauseSource(table, id, ownerInScope, keySource);
  return sql<boolean>`(${externalBlockedWorkSql(table, id)} OR EXISTS (
    SELECT 1 ${source} WHERE ${matches(key)}))`;
}

/** The claim needs both decisions; resolve the selected credential and each operation once. */
export function forgeDueClaimStateSql(
  table: string,
  id: SQL,
  now?: Date | SQL,
  required?: readonly string[],
): SQL<DueExternalClaimState> {
  const { source, key } = forgeOwnerCauseSource(table, id, true, "standalone", required);
  return sql<DueExternalClaimState>`CASE WHEN ${externalBlockedWorkSql(table, id)} THEN 2
    ELSE coalesce((SELECT max(${externalCauseClaimStateSql(key, now)}) ${source}), 0) END`;
}

/** Pure folded observation shared by ordinary claim and runtime-demand SQL. */
export function forgeDueSuppressedSql(
  table: string,
  id: SQL,
  now?: Date | SQL,
  ownerInScope = false,
  keySource: ForgeKeySource = "standalone",
): SQL<boolean> {
  return forgeOwnerCauseSql(
    table,
    id,
    ownerInScope,
    (key) => externalCauseBlockedSql(key, now),
    keySource,
  );
}

function projectedKey(): ExternalSqlCauseKey {
  return {
    accountId: sql`external_key.account_id`,
    system: sql`external_key.system`,
    scopeKey: sql`external_key.scope_key`,
    workKind: sql`external_key.work_kind`,
    credentialKey: sql`external_key.credential_key`,
  };
}
/** Failure and attributable legacy seed observation; never a pre-I/O admission. */
export function forgeDueObservationSql(
  table: string,
  id: SQL | PgColumn,
  ownerInScope = false,
): SQL<boolean> {
  return forgeOwnerCauseSql(table, sql`${id}`, ownerInScope, externalCauseHasFailureSql);
}

// Remote secret slots retain PostgreSQL microseconds; scalar credentials use JS milliseconds.
function credentialTimestamp(value: SQL, witness: SQL) {
  return sql`to_char(${value} AT TIME ZONE 'UTC',
    CASE WHEN (${witness}) ~ '[.][0-9]{6}Z$' THEN 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
         ELSE 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"' END)`;
}

/** Compare a held send credential's revision inside the admission statement. */
export function forgeHeldCredentialCurrentSql(key: string, fingerprint: string): SQL<boolean> {
  const updatedAt = credentialTimestamp(sql`s.updated_at`, sql`${fingerprint}::jsonb->>5`);
  const id = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("pat:"))
    return sql<boolean>`EXISTS (SELECT 1 FROM secrets s WHERE s.id = ${id}
    AND s.account_id = external_key.account_id AND jsonb_build_array('pat', NULL, NULL, NULL, s.id,
      ${updatedAt}) = ${fingerprint}::jsonb)`;
  if (key.startsWith("app:") || key.startsWith("gitlab_bot:")) {
    const bot = key.startsWith("gitlab_bot:");
    return sql<boolean>`EXISTS (SELECT 1 FROM account_integrations ai LEFT JOIN secrets s
      ON ${bot} AND s.account_id = ai.account_id AND s.scope = 'account' AND s.scope_id = ai.id AND s.name = 'gitlab_bot_token'
      WHERE ai.id = ${id} AND ai.account_id = external_key.account_id AND ai.provider = ${bot ? "gitlab_bot" : "github_app"}
      AND jsonb_build_array(${bot ? "gitlab_bot" : "github_app"}, ai.id, ai.lifecycle_revision, ai.access_revision,
        ${bot ? sql`s.id` : sql`NULL::text`}, ${bot ? updatedAt : sql`NULL::text`}) = ${fingerprint}::jsonb)`;
  }
  return sql<boolean>`false`;
}

/** DB/Tx unions expose the zero-argument overload; delegate to Drizzle's selected RETURNING. */
export function returningForgeDueObservation(
  query: { returning(): PromiseLike<object[]> },
  table: string,
  id: PgColumn,
): PromiseLike<{ id: string; observed: boolean }[]> {
  const selected = query as typeof query & {
    returning(fields: {
      id: PgColumn;
      observed: SQL<boolean>;
    }): PromiseLike<{ id: string; observed: boolean }[]>;
  };
  return selected.returning({ id, observed: forgeDueObservationSql(table, id, true) });
}
