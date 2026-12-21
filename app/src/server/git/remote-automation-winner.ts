import { sql, type SQL } from "drizzle-orm";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import { githubAppCandidatesSql, gitlabBotCandidatesSql } from "./connection-candidates";
import { coverageIntegrationEligibleSql, type ConnectionTargetSql } from "./connection-target";
import { GITHUB_APP_CAPABILITY_TTL_MS } from "./github-app/capabilities";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "./github-app/operation-permissions";

// The stored TLS origin preserves an explicit HTTP :80 which URL parsing otherwise drops.
export function endpointSql(url: SQL, origin: SQL) {
  return sql`(case when ${url} like 'http://%' then ${origin} || substring(${url} from '^http://[^/]+(/.*)$') else ${url} end)`;
}

// t is the exact attachment or setup target in remote-connection.
const target = {
  projectId: sql`t.project_id`,
  accountId: sql`t.account_id`,
  repoUrl: sql`t.repo_url`,
  provider: sql`t.provider`,
  forgeRepoId: sql`t.forge_repo_id`,
};

function patCandidateWhere(t: ConnectionTargetSql, potential = false) {
  const patGranted = potential
    ? sql`p.account_id=${t.accountId} AND p.disabled_at IS NULL`
    : coverageIntegrationEligibleSql(
        {
          id: sql`p.id`,
          accountId: sql`p.account_id`,
          disabledAt: sql`p.disabled_at`,
          accessMode: sql`p.access_mode`,
        },
        t,
      );
  return sql`p.provider='git_pat' AND ${patGranted} AND p.config->>'provider'=t.provider
      AND p.config->>'origin'=t.origin
      AND p.coverage @> jsonb_build_array(jsonb_build_object('repoUrlKey',t.url_key))`;
}

/** A negative structural proof; deliberately ignore any competitor's grant,
 * secret, key and clock so those cannot turn a nonmatch into a winner. */
export function startPatDisjointSql(winner: SQL) {
  return sql`NOT EXISTS (
    SELECT 1 FROM (${githubAppCandidatesSql(target, true)}) app WHERE app.integration_id<>${winner}
    UNION ALL SELECT 1 FROM (${gitlabBotCandidatesSql(target, true, true)}) bot
      WHERE bot.integration_id<>${winner}
    UNION ALL SELECT 1 FROM account_integrations p
      WHERE ${patCandidateWhere(target, true)} AND p.id<>${winner}
  )`;
}

export function remoteCandidateJoins(integrationId?: string, gitlabOnly = false) {
  return sql`LEFT JOIN LATERAL (
 ${
   gitlabOnly
     ? sql.empty()
     : sql`SELECT 'github_app' kind,h.* FROM (${githubAppCandidatesSql(target)}) h
 UNION ALL`
 } SELECT 'gitlab_bot' kind,b.* FROM (${gitlabBotCandidatesSql(target, true)}) b
 UNION ALL SELECT 'pat',p.id,0,NULL,NULL,p.lifecycle_revision,p.access_revision FROM account_integrations p
 WHERE ${patCandidateWhere(target)}
 ) c ON (${integrationId ?? null}::text IS NULL OR c.integration_id=${integrationId ?? null})
 LEFT JOIN account_integrations i ON i.id=c.integration_id AND i.account_id=t.account_id
 LEFT JOIN secrets s ON s.account_id=t.account_id AND s.scope='account' AND s.scope_id=i.id
 AND s.name=CASE c.kind WHEN 'pat' THEN ${SECRET_NAMES.gitPatToken} WHEN 'gitlab_bot' THEN ${SECRET_NAMES.gitlabBotToken} END
 AND s.bind_purpose='git-token' AND s.bind_label=''
 LEFT JOIN account_keys k ON k.id=s.kid AND k.account_id=t.account_id`;
}

const pushPermissions = sql.join(
  Object.entries(GITHUB_APP_OPERATION_PERMISSIONS.push).map(
    ([name, level]) =>
      sql`i.config#>>array['capabilities','permissions',${name}::text] in (${level},'write','admin')`,
  ),
  sql` and `,
);

// Compare only after ranking. Filtering by the retained integration before the
// maximum would hide a tie or a native grant displacing a valid PAT.
// This is a negative fence: dispatch also validates the full selected envelope.
export function matchesAutomationWinnerSql(pin: SQL) {
  return sql`(select count(*)=1 and bool_and(winner.anchor = (${pin} - 'defaultBranch'))
    from (${rankedAutomationSql()}) winner)`;
}

/** GitLab automation has no separate App check-read permission. Project
 * only the presence of a unique reader; no credential leaves the query. */
export function gitlabReaderSql(remote: SQL) {
  return sql`(select count(*)=1 from (
    select r.account_id,r.project_id,r.id remote_id,r.repo_url,r.origin,r.git_provider provider,
      r.repo_url_key url_key,r.forge_repo_id
    from project_git_remotes r
    join projects p on p.id=r.project_id and p.account_id=r.account_id and p.canvas_deletion_started_at is null
    join accounts acc on acc.id=r.account_id and acc.deletion_started_at is null
    where r.id=${remote} and r.git_provider='gitlab' and r.state='attached' and r.repository_conflict_revision is null
  ) t cross join lateral (${rankedAutomationSql(true)}) winner)`;
}

// Use the canonical JSON array bytes of legacyOriginId and legacyPatId.
export const originalPatPrioritySql = sql`(c.kind='pat' and i.access_mode='selected_projects'
    and t.remote_id=encode(sha256(convert_to(concat('["legacy-origin-v1",',to_json(t.account_id),',',to_json(t.project_id),']'),'UTF8')),'hex')
    and i.id=encode(sha256(convert_to(concat('["legacy-pat-v1",',to_json(t.account_id),',',to_json(t.project_id),',',
      to_json(t.remote_id),',',to_json(s.id),',',to_json(to_char(s.updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),']'),'UTF8')),'hex'))`;

// After remoteCandidateJoins, an undated PAT is usable only on its original
// attachment with an explicit grant, even if All also matches the URL key.
export const patAttachmentEntrySql = sql`(entry->>'verifiedAt' is not null or (${originalPatPrioritySql} and jsonb_array_length(i.coverage)=1 and entry->>'repoUrl'=${endpointSql(sql`t.repo_url`, sql`t.origin`)}))
          and entry->>'forgeRepoId'=t.forge_repo_id and entry->>'repoUrlKey'=t.url_key`;

function rankedAutomationSql(gitlabOnly = false) {
  return sql`select jsonb_build_object(
        'accountId',t.account_id, 'projectId',t.project_id, 'remoteId',t.remote_id,
        'repoUrl',${endpointSql(sql`t.repo_url`, sql`t.origin`)}, 'provider',t.provider, 'forgeRepoId',t.forge_repo_id,
        'purpose','automation', 'kind',c.kind, 'integrationId',i.id,
        'accessRevision',i.access_revision, 'lifecycleRevision',i.lifecycle_revision,
        'installationId',case when c.kind='github_app' then i.external_id end,
        'slot',case when c.kind<>'github_app' then jsonb_build_object(
          'secretId',s.id,'updatedAt',stamp,'kid',s.kid) end,
        'grant',case when c.kind='gitlab_bot' then jsonb_build_object(
          'kind',entry->>'kind','path',entry->>'path','userId',i.config->>'botUserId',
          'expiry',membership) end,
        'patMembershipExpiresAt',case when c.kind='pat' then membership end,
        'expiresAt',case when token_expiry is null or membership::timestamptz < token_expiry::timestamptz
          then membership else token_expiry end
      ) anchor
      from (select 1) seed ${remoteCandidateJoins(undefined, gitlabOnly)}
      cross join lateral jsonb_array_elements(i.coverage) entry
      cross join lateral (select
        to_char(s.updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') stamp,
        entry->>'membershipExpiresAt' membership,
        case c.kind when 'pat' then i.config->>'expiresAt' when 'gitlab_bot' then i.config->>'tokenExpiresAt' end token_expiry
      ) deadlines
      where i.disabled_at is null and i.health_error is null and i.teardown_pending_at is null
      and (membership is null or membership::timestamptz > statement_timestamp())
      and (token_expiry is null or token_expiry::timestamptz > statement_timestamp())
      and case when c.kind='github_app' then
        entry->>'repoId'=t.forge_repo_id and entry->>'key'=substr(t.url_key,length('github.com/')+1)
        and lower(entry->>'fullName')=entry->>'key'
        and i.external_id ~ '^[1-9][0-9]*$'
        and coalesce(i.config#>>'{capabilities,permissionsCheckedAt}',i.config#>>'{capabilities,checkedAt}')::timestamptz
          between statement_timestamp()-${GITHUB_APP_CAPABILITY_TTL_MS} * interval '1 millisecond' and statement_timestamp()
        and ${pushPermissions}
      else k.retire_requested_at is null and k.status in ('active','retiring')
        -- Match gitTokenBinding on stored origins without changing authenticated binding bytes.
        and (s.bind_target=t.origin or (t.provider='github'
          and t.origin in ('https://github.com','https://www.github.com')
          and s.bind_target in ('https://github.com','https://www.github.com')))
        and s.ciphertext is not null
        and case when c.kind='pat' then
          i.config#>>'{verifiedSecret,id}'=s.id and i.config#>>'{verifiedSecret,updatedAt}'=stamp
          and ${patAttachmentEntrySql}
        else i.config#>>'{writeEvidence,canPush}'='true'
          and i.config#>>'{writeEvidence,secretId}'=s.id and i.config#>>'{writeEvidence,updatedAt}'=stamp
          and entry->>'kind'=c.label_parts->>'namespaceKind' and entry->>'path'=c.label_parts->>'path'
          and (entry->>'accessLevel')::int >= 30 and entry ? 'membershipExpiresAt'
          and (entry->>'kind'='group' or entry->>'projectId'=t.forge_repo_id)
        end
      end
      order by c.specificity desc, ${originalPatPrioritySql} desc nulls last fetch first 1 row with ties`;
}
