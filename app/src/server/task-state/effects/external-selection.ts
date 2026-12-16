import { sql, type SQL } from "drizzle-orm";
import { selectedCredentialRelation } from "@/server/git/connection-candidates";
import { repositoryScopeKeySql } from "@/server/git/repository-scope-sql";
import { pinnedArchiveEffectSql } from "@/server/git/pinned-archive-provenance";
import {
  externalCauseKeyPredicate,
  externalCauseBlockedSql,
  externalBlockedWorkSql,
} from "@/server/external-failure/predicates";
import {
  legacyTaskRepositoryLaunchAllowedSql,
  taskRepositoryExecutionEnabled,
  taskRepositoryLaunchAllowedSql,
} from "@/server/git/task-repository";
import type { TaskEffectKind } from "@/lib/task-state/effects";

export const externalEffectKinds: Partial<Record<TaskEffectKind, string>> = {
  result_member_merge: "forge_merge",
  base_branch_provision: "forge_branch_write",
  result_publish: "forge_publish",
  pr_close: "forge_publish",
  repository_mergeability_probe: "repository_mergeability_probe",
  repository_lineage_probe: "repository_lineage_probe",
  provider_merge_reconcile: "provider_merge_reconcile",
  commit_artifact_reconcile: "commit_artifact_reconcile",
};
const operations = [
  ["result_member_merge", "forge_merge", "getPullRequest", false],
  ["result_member_merge", "forge_merge", "mergePullRequest", false],
  ["base_branch_provision", "forge_branch_write", "checkBranch", false],
  ["base_branch_provision", "forge_branch_write", "pushBranch", false],
  ...["push", "findPullRequests", "createPullRequest", "updatePullRequest", "getPullRequest"].map(
    (op) => ["result_publish", "forge_publish", op, false] as const,
  ),
  ...["findPullRequests", "getPullRequest", "updatePullRequest"].map(
    (op) => ["pr_close", "forge_publish", op, false] as const,
  ),
  ["repository_mergeability_probe", "repository_mergeability_probe", "VerifyMergeability", true],
  ["repository_lineage_probe", "repository_lineage_probe", "VerifyRepositoryLineage", true],
  ["provider_merge_reconcile", "provider_merge_reconcile", "getPullRequest", false],
  ["commit_artifact_reconcile", "commit_artifact_reconcile", "ListBranchCommits", true],
] as const;
const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const json = (column: SQL) => sql`coalesce(to_json(${column})::text, 'null')`;
const userVersion = sql`encode(sha256(convert_to('[' || ${sql.join(
  [
    sql`linked.user_id`,
    sql`linked.provider_id`,
    sql`linked.account_id`,
    sql`linked.forge_login`,
    sql`linked.access_token_ciphertext`,
    sql`linked.refresh_token_ciphertext`,
    sql`linked.scope`,
    iso(sql`linked.access_token_expires_at`),
    iso(sql`linked.refresh_token_expires_at`),
  ].map(json),
  sql` || ',' || `,
)} || ']', 'UTF8')), 'hex')`;

/**
 * One DB-only selection, also usable as a correlated owner predicate. No credential issuance.
 * A `pat:` key forces PAT selection unless `forcePat` is false (verify against live selection).
 */
export function externalEffectKeysSql(
  effectId: SQL,
  operation?: string,
  credentialKey?: string,
  keysOnly = false,
  forcePat = credentialKey?.startsWith("pat:") ?? false,
): SQL {
  return externalEffectKeysFromOwnerSql(
    sql`SELECT ee.task_id, ee.effect_kind, ee.payload FROM task_effects ee WHERE ee.id = ${effectId} LIMIT 1`,
    operation,
    credentialKey,
    keysOnly,
    forcePat,
  );
}

function externalEffectKeysFromOwnerSql(
  owner: SQL,
  operation?: string,
  credentialKey?: string,
  keysOnly = false,
  forcePat = credentialKey?.startsWith("pat:") ?? false,
): SQL {
  const userRequested = credentialKey?.startsWith("user:");
  // The actual remote credential (including its slot generation) is chosen
  // by remote authority. Never project a scalar credential for bound provision.

  const target = {
    projectId: sql`ep.id`,
    accountId: sql`ep.account_id`,
    provider: sql`ep.git_provider`,
    repoUrl: sql`ep.repo_url`,
    forgeRepoId: sql`ep.forge_repo_id`,
  };
  const host = sql`lower(split_part(split_part(ep.repo_url, '://', 2), '/', 1))`;
  const scopeKey = repositoryScopeKeySql({
    provider: target.provider,
    repoUrl: target.repoUrl,
    repoId: target.forgeRepoId,
  });
  const legacy = sql`SELECT ep.account_id, CASE WHEN ops.raw_git THEN 'git' ELSE ep.git_provider END AS system,
    ${scopeKey} AS scope_key, ops.audit || ':' || ops.operation AS work_kind,
    CASE WHEN identities.use_user THEN 'user:' || linked.id ELSE selected.credential_key END AS credential_key,
    ${
      keysOnly
        ? sql`NULL::text AS project_id`
        : sql`ep.id AS project_id,
      CASE WHEN identities.use_user THEN NULL::text ELSE selected.integration_id END AS integration_id,
      CASE WHEN identities.use_user THEN jsonb_build_array('user', linked.id, ${userVersion},
        encode(sha256(convert_to(to_json(linked.access_token_ciphertext)::text, 'UTF8')), 'hex'))
        ELSE selected.credential_fingerprint END AS credential_fingerprint`
    }
    FROM (SELECT owner_project.*, ee.effect_kind FROM (${owner}) ee
      CROSS JOIN LATERAL (
        SELECT et.created_by, et.remote_id, project.* FROM tasks et
        CROSS JOIN LATERAL (
          SELECT id, account_id, git_provider, repo_url, forge_repo_id
          FROM projects WHERE id = et.project_id LIMIT 1
        ) project
        WHERE et.id = ee.task_id
          AND NOT ${pinnedArchiveEffectSql(sql`ee.effect_kind`, sql`ee.payload`)}
          AND NOT (ee.effect_kind IN ('base_branch_provision','result_publish','result_member_merge','pr_close','repository_lineage_probe','provider_merge_reconcile') AND et.remote_id IS NOT NULL)
          AND (ee.effect_kind <> 'commit_artifact_reconcile'
            OR ${legacyTaskRepositoryLaunchAllowedSql(sql`et.id`)})
        LIMIT 1
      ) owner_project LIMIT 1) ep
    JOIN (VALUES ${sql.join(
      operations.map(
        ([kind, audit, op, raw]) => sql`(${kind}::text,${audit}::text,${op}::text,${raw}::boolean)`,
      ),
      sql`, `,
    )}) ops(effect_kind,audit,operation,raw_git) ON ops.effect_kind = ep.effect_kind
    CROSS JOIN LATERAL (${selectedCredentialRelation(target, { forcePat, identityOnly: keysOnly })}) selected
    LEFT JOIN LATERAL (SELECT ${keysOnly ? sql`ca.id` : sql`ca.*`} FROM credential_accounts ca WHERE ca.user_id = ep.created_by
      AND ca.provider_id = CASE WHEN ep.git_provider = 'github' AND ${host} IN ('github.com','www.github.com') THEN 'github'
        WHEN ep.git_provider = 'gitlab' AND ${host} = 'gitlab.com' THEN 'gitlab'
        WHEN ep.git_provider = 'gitlab' THEN (SELECT 'gitlab:' || ai.id FROM account_integrations ai
          WHERE ai.account_id = ep.account_id AND ai.provider = 'gitlab_instance' AND ai.external_id = ${host} LIMIT 1) END
      AND (${userRequested ?? false} OR ca.forge_login <> '') AND ca.account_id ~ '^[1-9][0-9]*$' LIMIT 1) linked ON ops.operation IN ('push','pushBranch')
    CROSS JOIN LATERAL (SELECT false AS use_user UNION ALL SELECT true WHERE linked.id IS NOT NULL) identities
    WHERE ep.repo_url IS NOT NULL AND ep.git_provider IS NOT NULL AND NOT (ep.effect_kind='result_publish' AND ep.remote_id IS NOT NULL)
    ${
      operation
        ? sql`AND ops.operation = ${operation}`
        : // Owner-wide admission omits Result push keys; scoped push admission owns them.
          sql`AND NOT (ops.effect_kind = 'result_publish' AND ops.operation = 'push')`
    }
    ${credentialKey ? sql`AND (CASE WHEN identities.use_user THEN 'user:' || linked.id ELSE selected.credential_key END) = ${credentialKey}` : sql``}
    ${operation && !credentialKey ? sql`AND identities.use_user = (linked.id IS NOT NULL)` : sql``}
    ${userRequested ? sql`AND identities.use_user` : sql``} OFFSET 0`;
  if (!taskRepositoryExecutionEnabled() || (operation && operation !== "ListBranchCommits"))
    return legacy;
  const bound = sql`(${legacy}) UNION ALL (${pinnedReconcileKeysSql(owner, credentialKey, keysOnly)})`;
  if (operation || credentialKey) return bound;
  // Scope owner-wide recovery to existing causes only. The operation admission
  // resolves live credentials and gates new work separately from transport.
  return sql`${bound} UNION ALL (
    SELECT c.account_id,c.system,c.scope_key,c.work_kind,c.credential_key,
      ${keysOnly ? sql`NULL::text AS project_id` : sql`t.project_id,c.integration_id,NULL::jsonb AS credential_fingerprint`}
    FROM (${owner}) e JOIN tasks t ON t.id=e.task_id
    JOIN project_git_remotes r ON r.id=t.remote_id AND r.project_id=t.project_id
    JOIN external_failure_causes c ON c.account_id=r.account_id AND c.project_id=t.project_id
    WHERE ((e.effect_kind IN ('result_publish','goal_reached_publish','git_push') AND c.work_kind IN ('forge_publish:getPullRequest','forge_publish:findPullRequests','forge_publish:createPullRequest'))
      OR (e.effect_kind='result_member_merge' AND c.work_kind LIKE 'forge_merge:%')
      OR (e.effect_kind='pr_close' AND c.work_kind IN ('forge_publish:updatePullRequest','forge_publish:getPullRequest','forge_publish:findPullRequests')
        AND EXISTS(SELECT 1 FROM forge_self_operations op WHERE op.id::text=e.payload#>>'{request,id}'
          AND op.owner_key NOT LIKE 'pinned-pr-v1:reserved:%')))
    AND ${pinnedPrCauseSql()})`;
}
/**
 * A local walk never issues a token. Its recorded key comes from the exact
 * remote automation winner observed at arm; never infer it from project PATs.
 * Owner admission and recovery use the same pinned repository scope.
 */
function pinnedReconcileKeysSql(owner: SQL, credentialKey?: string, keysOnly = false) {
  const scopeKey = repositoryScopeKeySql({
    provider: sql`r.git_provider`,
    repoUrl: sql`r.repo_url`,
    repoId: sql`r.forge_repo_id`,
  });
  const key = sql`ee.payload #>> '{pinned,credentialKey}'`;
  return sql`SELECT p.account_id, 'git' AS system,
    ${scopeKey} AS scope_key, 'commit_artifact_reconcile:ListBranchCommits' AS work_kind,
    ${key} AS credential_key,
    ${
      keysOnly
        ? sql`NULL::text AS project_id`
        : sql`p.id AS project_id,
          CASE WHEN ${key} ~ '^(app|gitlab_bot):' THEN split_part(${key}, ':', 2) END AS integration_id,
          NULL::jsonb AS credential_fingerprint`
    }
    FROM (${owner}) ee
    JOIN tasks t ON t.id = ee.task_id
    JOIN projects p ON p.id = t.project_id
    JOIN project_git_remotes r ON r.id = t.remote_id AND r.project_id = p.id AND r.account_id = p.account_id
    WHERE ee.effect_kind = 'commit_artifact_reconcile' AND r.state = 'attached'
      AND r.forge_repo_id = ee.payload #>> '{repository,verifiedOwner,repositoryId}'
      AND r.git_provider::text = ee.payload #>> '{repository,verifiedOwner,provider}'
      AND r.origin = ee.payload #>> '{repository,verifiedOwner,forgeOrigin}'
      AND ${key} IS NOT NULL
      ${credentialKey ? sql`AND ${key} = ${credentialKey}` : sql``}`;
}

function commitReconcileRepositoryNotHeldSql(): SQL<boolean> {
  return sql<boolean>`(task_effects.effect_kind <> 'commit_artifact_reconcile'
    OR ${taskRepositoryLaunchAllowedSql(sql`task_effects.task_id`)})`;
}

const selectedKey = {
  accountId: sql`ek.account_id`,
  system: sql`ek.system`,
  scopeKey: sql`ek.scope_key`,
  workKind: sql`ek.work_kind`,
  credentialKey: sql`ek.credential_key`,
};
const externalKind = sql`task_effects.effect_kind IN (${sql.join(
  Object.keys(externalEffectKinds).map((kind) => sql`${kind}`),
  sql`, `,
)}) AND NOT ${pinnedArchiveEffectSql(sql`task_effects.effect_kind`, sql`task_effects.payload`)}`;
/** Claims and demand exclude retained links; fresh causes are authoritative only at pre-I/O admission. */
const pinnedTransport = sql`task_effects.effect_kind IN ('result_publish','pr_close','result_member_merge','repository_lineage_probe','provider_merge_reconcile') AND EXISTS (SELECT 1 FROM tasks pinned_owner WHERE pinned_owner.id=task_effects.task_id AND pinned_owner.remote_id IS NOT NULL)`;

export function externalEffectSuppressedSql(): SQL<boolean> {
  return sql<boolean>`CASE WHEN ${pinnedTransport} THEN false WHEN ${externalKind} THEN (
    NOT ${commitReconcileRepositoryNotHeldSql()} OR ${externalBlockedWorkSql("task_effects", sql`task_effects.id`)}
  ) ELSE false END`;
}
/** Only a declared exact-operation marker attributes the row clock to external work. */
function attributableEffectRetrySql(): SQL<boolean> {
  return sql<boolean>`(task_effects.retry_first_failed_at IS NOT NULL AND (${sql.join(
    operations.map(
      ([kind, audit, operation]) =>
        sql`(task_effects.effect_kind = ${kind} AND task_effects.retry_last_error = ${`external_operation:${audit}:${operation}`})`,
    ),
    sql` OR `,
  )}))`;
}
const activeFailureCause = (alias: SQL) =>
  sql`(${alias}.first_failed_at IS NOT NULL OR ${alias}.blocked_at IS NOT NULL OR ${alias}.failure_count > 0)`;

/** Select the unique cause by its index key before testing whether its episode is active. */
function observedExactCauseSql(): SQL {
  const effectKeys = externalEffectKeysFromOwnerSql(
    sql`SELECT task_effects.task_id, task_effects.effect_kind, task_effects.payload`,
    undefined,
    undefined,
    true,
  );
  return sql`EXISTS (
    SELECT 1 FROM (${effectKeys}) ek
    CROSS JOIN LATERAL (
      SELECT first_failed_at, blocked_at, failure_count FROM external_failure_causes
      WHERE coalesce(external_failure_causes.account_id::text, '') = coalesce(ek.account_id::text, '')
        AND ${externalCauseKeyPredicate(selectedKey)}
      LIMIT 1
    ) observed
    WHERE ${activeFailureCause(sql`observed`)}
  )`;
}

/** Fold failure-only work detection into the existing claim probe. */
export function externalEffectObservationSql(): SQL<boolean> {
  return sql<boolean>`CASE WHEN ${externalKind} THEN (${attributableEffectRetrySql()}
    OR ${externalBlockedWorkSql("task_effects", sql`task_effects.id`)} OR ${observedExactCauseSql()}) ELSE false END`;
}

/** Cheap superset for the claim probe; exact matching belongs to the bounded candidate read. */
export function externalEffectCoarseObservationSql(): SQL<boolean> {
  const audit = sql`CASE task_effects.effect_kind ${sql.join(
    Object.entries(externalEffectKinds).map(
      ([kind, audit]) => sql`WHEN ${kind} THEN ${`${audit}:`}`,
    ),
    sql` `,
  )} END`;
  const accountId = sql`(
    SELECT (SELECT owner_project.account_id FROM projects owner_project
      WHERE owner_project.id = owner_task.project_id LIMIT 1)
    FROM tasks owner_task WHERE owner_task.id = task_effects.task_id LIMIT 1
  )`;
  // Match the owner account and complete audit prefix without preparing an exact credential.
  return sql<boolean>`CASE WHEN ${externalKind} THEN (${attributableEffectRetrySql()}
    OR ${externalBlockedWorkSql("task_effects", sql`task_effects.id`)} OR coalesce((
      SELECT true FROM external_failure_causes
      WHERE external_failure_causes.account_id = ${accountId}
        AND left(external_failure_causes.work_kind, strpos(external_failure_causes.work_kind, ':')) = (${audit})
        AND strpos(external_failure_causes.work_kind, ':') > 0
        AND ${activeFailureCause(sql`external_failure_causes`)}
      LIMIT 1
    ), false)) ELSE false END`;
}

// Compare the retained provider generation, not a linked user's transport key.
// The provider still resolves the current winner before every operation.
function pinnedPrCauseSql() {
  const slot = sql`CASE WHEN i.provider='github_app' THEN 'null' ELSE
    '{"kid":'||to_json(s.kid)::text||',"secretId":'||to_json(s.id)::text||',"updatedAt":'||
    to_json(to_char(s.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text||'}' END`;
  return sql`c.system=r.git_provider AND c.account_id=r.account_id AND c.project_id=t.project_id
    AND c.scope_key='["pinned-pr",'||to_json(t.project_id)::text||','||to_json(r.id)::text||','||
      to_json(regexp_replace(r.repo_url,'^http://','https://'))::text||','||to_json(r.forge_repo_id)::text||']'
    AND c.work_kind IN ('forge_publish:getPullRequest','forge_publish:createPullRequest',
      'forge_publish:findPullRequests','forge_publish:updatePullRequest','forge_merge:mergePullRequest','forge_merge:getPullRequest')
    AND EXISTS (SELECT 1 FROM account_integrations i LEFT JOIN secrets s ON s.account_id=i.account_id
      AND s.scope='account' AND s.scope_id=i.id AND s.bind_purpose='git-token' AND s.bind_label=''
      WHERE i.id=c.integration_id AND i.account_id=r.account_id AND i.disabled_at IS NULL
      AND c.credential_key='pinned-pr:'||encode(sha256(convert_to(
        '['||to_json(CASE i.provider WHEN 'git_pat' THEN 'pat' WHEN 'github_app' THEN 'github_app' ELSE 'gitlab_bot' END)::text||
        ','||to_json(i.id)::text||','||i.lifecycle_revision||','||i.access_revision||','||${slot}||']','UTF8')),'hex'))`;
}

/** Retained links are owner-wide on scalar publication, operation-specific for pinned transport. */
export function recoveryLinkSql(effectId: SQL, causeId: SQL): SQL<boolean> {
  const repository = repositoryScopeKeySql({
    provider: sql`r.git_provider`,
    repoUrl: sql`r.repo_url`,
    repoId: sql`r.forge_repo_id`,
  });
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM task_effects e JOIN tasks t ON t.id=e.task_id
    JOIN project_git_remotes r ON r.id=t.remote_id
    JOIN external_failure_causes c ON c.id=${causeId}
    WHERE e.id=${effectId} AND e.effect_kind IN ('result_publish','result_member_merge','pr_close','git_push','goal_reached_publish')
      AND NOT coalesce((${pinnedPrCauseSql()}),false)
      AND (c.work_kind <> 'forge_publish:push' OR c.scope_key <> ${repository}
        OR c.system <> r.git_provider OR c.credential_key IS DISTINCT FROM coalesce((
          SELECT p.credential_identity->>'key' FROM git_push_requests p
          WHERE p.owner_effect_id=e.id AND p.credential_identity IS NOT NULL AND p.credential_fence ? 'checkout'
          ORDER BY p.created_at DESC,p.id DESC LIMIT 1
        ),c.credential_key))
  )`;
}

/** Read-only recovery projection; retained links alone do not mean their cause is still blocked. */
export function externalEffectRecoveryBlockedSql(effectId: SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM external_failure_blocked_work linked
    JOIN external_failure_causes linked_cause ON linked_cause.id = linked.cause_id
    WHERE linked.work_kind = 'task_effects' AND linked.work_id = (${effectId})::text
      AND ${recoveryLinkSql(effectId, sql`linked.cause_id`)}
      AND (linked_cause.blocked_at IS NOT NULL
        OR linked_cause.first_failed_at + interval '24 hours' <= statement_timestamp())
  ) OR EXISTS (
    SELECT 1 FROM (${externalEffectKeysSql(effectId, undefined, undefined, true)}) ek
    WHERE ${externalCauseBlockedSql(selectedKey)}
      OR (NOT EXISTS (SELECT 1 FROM external_failure_causes WHERE ${externalCauseKeyPredicate(selectedKey)})
        AND EXISTS (SELECT 1 FROM task_effects recovery_owner WHERE recovery_owner.id = ${effectId}
          AND recovery_owner.retry_last_error = 'external_operation:' || ek.work_kind
          AND recovery_owner.retry_first_failed_at + interval '24 hours' <= statement_timestamp()))
  )`;
}

/**
 * The exact cause key of a recorded credential, independent of live selection: a command
 * sealed for that credential is gated by its own cause even after selection moved on.
 */
export function externalEffectRecordedKeySql(
  effectId: SQL,
  operation: string,
  credentialKey: string,
  push?: { id: string; fingerprint?: string },
): SQL {
  if (operation === "ListBranchCommits")
    return externalEffectKeysSql(effectId, operation, credentialKey, false, false);
  const scopeKey = repositoryScopeKeySql({
    provider: sql`ep.git_provider`,
    repoUrl: sql`ep.repo_url`,
    repoId: sql`ep.forge_repo_id`,
  });
  return sql`SELECT ep.account_id, CASE WHEN ops.raw_git THEN 'git' ELSE ep.git_provider END AS system,
    ${scopeKey} AS scope_key, ops.audit || ':' || ops.operation AS work_kind,
    ${credentialKey}::text AS credential_key, ep.id AS project_id,
    CASE WHEN ${credentialKey}::text ~ '^(app|gitlab_bot):' THEN split_part(${credentialKey}::text, ':', 2) END
      AS integration_id, ${push?.fingerprint ?? null}::jsonb AS credential_fingerprint
    FROM (${
      push
        ? sql`SELECT p.id, p.account_id, r.git_provider,r.repo_url,r.forge_repo_id, ee.effect_kind, false AS bound
      FROM task_effects ee JOIN tasks et ON et.id = ee.task_id JOIN projects p ON p.id = et.project_id
      JOIN git_push_requests r ON r.owner_effect_id=ee.id AND r.task_id=et.id AND r.project_id=p.id AND r.id=${push.id} AND r.credential_fence ? 'checkout'
      WHERE ee.id = ${effectId}`
        : sql`SELECT p.id, p.account_id,
      CASE WHEN pinned.bound THEN r.git_provider ELSE p.git_provider END AS git_provider,
      CASE WHEN pinned.bound THEN r.repo_url ELSE p.repo_url END AS repo_url,
      CASE WHEN pinned.bound THEN r.forge_repo_id ELSE p.forge_repo_id END AS forge_repo_id,
      ee.effect_kind, pinned.bound
      FROM task_effects ee JOIN tasks et ON et.id = ee.task_id JOIN projects p ON p.id = et.project_id
      CROSS JOIN LATERAL (SELECT ee.effect_kind = 'base_branch_provision' AND et.remote_id IS NOT NULL AS bound) pinned
      LEFT JOIN project_git_remotes r ON pinned.bound
        AND r.id = et.remote_id AND r.account_id = p.account_id AND r.project_id = p.id AND r.state = 'attached'
        AND r.id = ee.payload->'bound'->>'remoteId'
        AND r.repo_url = ee.payload->>'repoUrl' AND et.base_branch = ee.payload->>'branch'
        AND r.git_provider::text = ee.payload->'bound'->'repositoryOwner'->>'provider'
        AND r.origin = ee.payload->'bound'->'repositoryOwner'->>'forgeOrigin'
        AND r.forge_repo_id = ee.payload->'bound'->'repositoryOwner'->>'repositoryId'
      WHERE ee.id = ${effectId}
        AND NOT ${pinnedArchiveEffectSql(sql`ee.effect_kind`, sql`ee.payload`)}
        AND (et.remote_id IS NULL OR pinned.bound)
      `
    } LIMIT 1) ep
    JOIN (VALUES ${sql.join(
      [
        ...operations,
        ["base_branch_provision", "forge_branch_write", "branch_rules", false] as const,
      ].map(
        ([kind, audit, op, raw]) => sql`(${kind}::text,${audit}::text,${op}::text,${raw}::boolean)`,
      ),
      sql`, `,
    )}) ops(effect_kind,audit,operation,raw_git) ON ops.effect_kind = ep.effect_kind
    WHERE ops.operation = ${operation} AND ep.repo_url IS NOT NULL AND ep.git_provider IS NOT NULL
      AND (ops.operation <> 'branch_rules' OR ep.bound) OFFSET 0`;
}

/** Whether the recorded credential's own cause blocks sending a command sealed for it. */
export function externalEffectRecordedBlockedSql(
  effectId: SQL,
  operation: string,
  credentialKey: string,
  push?: { id: string },
): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM (${externalEffectRecordedKeySql(effectId, operation, credentialKey, push)}) ek
    WHERE ${externalCauseBlockedSql(selectedKey)})`;
}
