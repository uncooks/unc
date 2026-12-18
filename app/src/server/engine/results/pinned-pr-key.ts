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
export function adoptedGitlabMrHostSql(a: SQL) {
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
      FROM tasks atask JOIN projects ap ON ap.id=atask.project_id
      JOIN project_git_remotes ar ON ar.id=atask.remote_id AND ar.project_id=ap.id AND ar.account_id=ap.account_id
      WHERE atask.id=${a}.task_id AND atask.project_id=${a}.project_id AND atask.code_target IS NULL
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
          AND ${completed(sql`legacy`)})
        AND EXISTS (SELECT 1 FROM forge_self_operations adopted
          WHERE adopted.kind='pr_adopt' AND adopted.host=split_part(ar.origin,'://',2)
          AND adopted.owner_key=${PINNED_PR_PREFIX + "adopt:"} || adopted.id::text
          AND ${completed(sql`adopted`)})
    ) END`;
}

/** Task CI projections and their invalidations must select the same repository head. */
export function artifactCiHostSql(a: SQL) {
  return sql<string>`coalesce(${adoptedGitlabMrHostSql(a)}, ${a}.ref_data->'repository'->>'host')`;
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
