import { gitlabReaderSql } from "@/server/git/remote-automation-winner";
import { sql, type SQL } from "drizzle-orm";
import type { RemoteAnchor } from "@/server/git/remote-credential-contract";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";

/** Dispatch and recovery use the selected endpoint, including its effective port. */
export function pinnedPrCauseCoordinates(a: RemoteAnchor) {
  return {
    accountId: a.accountId,
    system: a.provider,
    scopeKey: JSON.stringify(["pinned-pr", a.projectId, a.remoteId, a.repoUrl, a.forgeRepoId]),
    credentialKey:
      "pinned-pr:" +
      hashTaskStatePayload([
        a.kind,
        a.integrationId,
        a.lifecycleRevision,
        a.accessRevision,
        a.slot,
      ]),
  };
}

export const PINNED_PR_PREFIX = "pinned-pr-v1:";
export function pinnedKey(phase: "reserved" | "possible" | "adopt", id: string) {
  return PINNED_PR_PREFIX + phase + ":" + id;
}
export function prMarker(id: string) {
  return "<!-- unc:pr:" + id + " -->\n";
}

/** Only the exact saved HTTP :80 pin loses its port in the scalar URL.host stamp. */
export function legacyGitlabHost(provider: string, repoUrl: string, effectiveHost: string) {
  return provider === "gitlab" &&
    effectiveHost.endsWith(":80") &&
    repoUrl.startsWith("http://" + effectiveHost + "/")
    ? effectiveHost.slice(0, -3)
    : null;
}

/**
 * Projection and pinned CI share the same identity proof. Only the exact HTTP
 * :80 selection and both completed journal records can bridge a scalar stamp.
 * Caller still owns task visibility, live grants, lifecycle and head fences.
 */
export function adoptedGitlabMrHostSql(a: SQL, owner?: SQL) {
  const logical = sql`${a}.ref_data#>>'{repository,host}'`;
  const completed = (op: SQL) => sql`
    ${op}.task_id=atask.id AND ${op}.account_id=ar.account_id
    AND ${op}.provider='gitlab' AND ${op}.repo_id=ar.forge_repo_id
    AND ${op}.target=${a}.ref_data->>'headBranch'
    AND nullif(${op}.pr_evidence->>'completedAt','') IS NOT NULL
    AND ${op}.pr_evidence->>'knownUnsent' IS DISTINCT FROM 'true'
    AND ${op}.pr_evidence @> jsonb_build_object(
      'projectId',atask.project_id,'repoUrl',ar.repo_url,
      'baseBranch',atask.base_branch,'headBranch',${op}.target,
      'request',jsonb_build_object('id',${a}.ref_data->>'providerId','number',${a}.pr_number,
        'url',${a}.pr_url,'sourceRepositoryId',ar.forge_repo_id,'targetRepositoryId',ar.forge_repo_id))`;
  return sql<string | null>`CASE WHEN ${a}.type='pr' AND ${a}.pr_number>0
    AND ${a}.pr_url LIKE 'https://%:80/%' AND jsonb_typeof(${a}.ref_data->'providerId')='string'
    AND ${a}.ref_data->>'providerId'<>''
    THEN (
      SELECT split_part(ar.origin,'://',2)
      FROM (${
        owner
          ? sql`SELECT ${owner}.id, ${owner}.project_id, ${owner}.remote_id,
          ${owner}.code_target, ${owner}.delivery_code, ${owner}.base_branch
          WHERE ${owner}.id=${a}.task_id`
          : sql`SELECT * FROM tasks WHERE id=${a}.task_id LIMIT 1`
      }) atask
      JOIN projects ap ON ap.id=atask.project_id
      JOIN project_git_remotes ar ON ar.id=atask.remote_id AND ar.project_id=ap.id AND ar.account_id=ap.account_id
      WHERE atask.project_id=${a}.project_id AND atask.code_target IS NULL
        AND atask.delivery_code='required' AND atask.base_branch IS NOT NULL
        AND ar.state='attached' AND ar.repository_conflict_revision IS NULL
        AND ar.git_provider='gitlab' AND ar.forge_repo_id IS NOT NULL
        AND ar.origin='https://' || (${logical}) || ':80'
        AND starts_with(ar.repo_url,'http://' || (${logical}) || ':80/')
        AND starts_with(${a}.pr_url,ar.origin || '/')
        AND ${a}.ref_data->'repository'=jsonb_build_object('provider','gitlab','host',${logical},'forgeRepoId',ar.forge_repo_id)
        AND EXISTS (SELECT 1 FROM forge_self_operations legacy
          WHERE legacy.kind IN ('pr_open','pr_adopt') AND legacy.host=${logical}
          AND coalesce(legacy.owner_key,'') NOT LIKE ${PINNED_PR_PREFIX + "%"}
          AND ${completed(sql`legacy`)} OFFSET 0)
        AND EXISTS (SELECT 1 FROM forge_self_operations adopted
          WHERE adopted.kind='pr_adopt' AND adopted.host=split_part(ar.origin,'://',2)
          AND adopted.owner_key=${PINNED_PR_PREFIX + "adopt:"} || adopted.id::text
          AND ${completed(sql`adopted`)} OFFSET 0)
    ) END`;
}

/** Routing guard only. Missing evidence must not downgrade an adoption
 * to badge-based review, even when the task has no repository pin. */
export function retainedGitlabMrSql(a: SQL, owner?: SQL) {
  return sql`${a}.type='pr' AND ${a}.pr_url ~ '^https://[^/]+:80/'
    AND ${a}.ref_data#>>'{repository,provider}'='gitlab'
    AND ${a}.ref_data#>>'{repository,host}' NOT LIKE '%:80'
    AND ${owner ? sql`${owner}.id=${a}.task_id` : sql`EXISTS (SELECT FROM tasks rt WHERE rt.id=${a}.task_id)`}`;
}

// Correlated projections already have this task. Reuse it instead of
// planning another scan of tasks and its indexes for each CI fact.
function ciTaskSource(owner?: SQL) {
  return owner
    ? sql`(SELECT ${owner}.id, ${owner}.project_id, ${owner}.remote_id, ${owner}.base_branch)`
    : sql`tasks`;
}

/** Task CI projections and invalidations share structural ownership. Only
 * current badges and Preparing additionally require a live reader. */
export function artifactCiHostSql(
  a: SQL,
  mode: "structural" | "live" | "ordinary" = "structural",
  owner?: SQL,
  reader?: SQL,
) {
  const host = sql`${a}.ref_data#>>'{repository,host}'`;
  const provider = sql`${a}.ref_data#>>'{repository,provider}'`;
  const repo = sql`${a}.ref_data#>>'{repository,forgeRepoId}'`;
  return sql<string | null>`(SELECT CASE
    WHEN cr.git_provider=${provider} AND cr.forge_repo_id=${repo} THEN CASE
      WHEN split_part(cr.origin,'://',2)=${host} THEN ${host}
      ${
        mode === "ordinary"
          ? sql.empty()
          : sql`WHEN ${adoptedGitlabMrHostSql(a, owner)} IS NOT NULL
        ${mode === "live" ? sql`AND ${adoptedReaderSql(a, sql`ct`, reader)}` : sql.empty()} THEN split_part(cr.origin,'://',2)`
      }
    END END FROM ${ciTaskSource(owner)} ct JOIN projects cp ON cp.id=ct.project_id
    JOIN project_git_remotes cr ON cr.id=ct.remote_id AND cr.project_id=cp.id AND cr.account_id=cp.account_id
      AND cr.state='attached' AND cr.repository_conflict_revision IS NULL
    WHERE ct.id=${a}.task_id AND cp.id=${a}.project_id)`;
}

export function adoptedReaderSql(a: SQL, task: SQL, reader?: SQL) {
  return sql`(coalesce(${a}.ref_data->>'providerTargetBranch',${task}.base_branch)=${task}.base_branch
    AND ${reader ?? gitlabReaderSql(sql`${task}.remote_id`)})`;
}

export function adoptedProgressSql(a: SQL, owner?: SQL, reader?: SQL) {
  const proof = sql`${a}.ref_data->'gitlabCiProof'`;
  return sql<boolean>`EXISTS (SELECT FROM ${ciTaskSource(owner)} mt
    JOIN project_git_remotes mr ON mr.id=mt.remote_id AND mr.project_id=mt.project_id
    JOIN forge_ci_head_states mh ON mh.account_id=mr.account_id AND mh.provider='gitlab'
      AND mh.host=split_part(mr.origin,'://',2) AND mh.forge_repo_id=mr.forge_repo_id
      AND mh.head_sha=lower(${a}.ref_data->>'headSha')
    WHERE mt.id=${a}.task_id AND mh.id::text=${proof}->>'head'
      AND ${proof}->>'mr'=${a}.pr_number::text AND ${proof}->>'requestId'=${a}.ref_data->>'providerId'
      AND ${proof}->>'revision'=mh.demand_revision::text
      AND (${proof}->>'status' IN ('passed','failed','cancelled','empty')
        OR (${proof}->>'status'='pending' AND ${proof}->>'clockId'=${a}.ref_data#>>'{ciRun,pipelineId}'))
      AND ${adoptedReaderSql(a, sql`mt`, reader)})`;
}

/** The retry row is not the lifetime of a possible remote write. Alias the journal as op. */
export function pinnedWritePendingSql() {
  return sql`(op.owner_key like ${PINNED_PR_PREFIX + "%"} and op.kind in ('pr_open','pr_adopt')
    and op.pr_evidence->>'knownUnsent' is distinct from 'true'
    and (op.pr_evidence->>'completedAt' is null or op.pr_evidence->'request'->>'id' is null or exists (
      select 1 from tasks t join task_states s on s.task_id=t.id
      where t.id=op.task_id and s.phase='closed' and
        (s.outcome='abandoned' or (s.outcome='error' and t.error_archived_at is not null))
        and not coalesce((
          op.pr_evidence#>>'{cleanup,cycle}'=s.cycle::text
          and op.pr_evidence#>>'{cleanup,kind}'=case when s.outcome='abandoned' then 'abandoned' else 'error_archived' end
          and op.pr_evidence#>>'{cleanup,disposition}' in ('terminal','shared')
          and op.pr_evidence#>>'{cleanup,stamp}'=to_char((case when s.outcome='abandoned' then s.phase_changed_at else t.error_archived_at end) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ),false)
    )))`;
}
