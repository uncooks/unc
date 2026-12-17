import { SECRET_NAMES } from "@/server/kbs/secret-names";
import { sql, type SQL } from "drizzle-orm";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "./staged-fact-namespace";

export const TAG_READ = "repository-bound-reads-v1";
export function dueProofSql(clock: SQL) {
  return sql`integration_inbox.connection_key=${FORGE_STAGED_FACT_CONNECTION_KEY}
 and integration_inbox.access_target#>>'{frozen,version}'='2'
 and integration_inbox.access_target#>>'{frozen,state}'='admitted'
 and integration_inbox.access_target#>>'{frozen,completion}' is null
 and greatest((integration_inbox.access_target#>>'{frozen,due}')::numeric,(integration_inbox.access_target#>>'{frozen,claim,until}')::numeric)<=extract(epoch from ${clock}::timestamptz)*1000`;
}

const stage = sql`integration_inbox.access_target->'frozen'`;

// Demand and waiting claims run without a provider client. Check the original
// attachment and grant, never a replacement credential on the repository.
function liveAuthority(authority: SQL, condition: SQL) {
  return sql`exists(
    select from (select ${authority} as auth) a
    cross join lateral (select auth->'anchor' as pin) frozen_pin
    join project_git_remotes r on r.id=pin->>'remoteId' and r.project_id=pin->>'projectId'
    join projects p on p.id=r.project_id and p.canvas_deletion_started_at is null and p.git_upgrade is null
    join accounts owner on owner.id=r.account_id and owner.deletion_started_at is null
    join account_integrations c on c.account_id=r.account_id and c.id=pin->>'integrationId'
    where r.account_id=integration_inbox.account_id and r.state='attached'
    and r.git_provider=integration_inbox.provider and r.repo_url=pin->>'repoUrl'
    and r.origin=integration_inbox.access_target#>>'{frozen,target,origin}' and r.forge_repo_id=pin->>'forgeRepoId'
    and r.forge_automation_epoch=auth->>'activationEpoch'
    and c.disabled_at is null and c.health_error is null and c.teardown_pending_at is null
    and c.access_revision::text=pin->>'accessRevision' and c.lifecycle_revision::text=pin->>'lifecycleRevision'
    and (c.access_mode='all_projects' or exists(select from account_integration_projects g
      where g.account_integration_id=c.id and g.project_id=r.project_id))
    and (pin->>'expiresAt' is null or (pin->>'expiresAt')::timestamptz>statement_timestamp())
    and case when pin->>'kind'='github_app' then
      c.provider='github_app' and c.external_id=pin->>'installationId'
      and c.config->>'suspendedAt' is null
      and c.coverage @> jsonb_build_array(jsonb_build_object('repoId',r.forge_repo_id))
      and coalesce(c.config#>>'{capabilities,permissionsCheckedAt}',c.config#>>'{capabilities,checkedAt}')::timestamptz
        between statement_timestamp()-interval '24 hours' and statement_timestamp()
      and c.config#>>'{capabilities,permissions,contents}' in ('write','admin')
      and c.config#>>'{capabilities,permissions,workflows}' in ('write','admin')
      and c.config#>>'{capabilities,permissions,metadata}' in ('read','write','admin')
    else exists(select from secrets s join account_keys k on k.id=s.kid and k.account_id=s.account_id
      where s.account_id=c.account_id and s.scope='account' and s.scope_id=c.id
      and s.bind_purpose='git-token' and s.bind_label=''
      and k.retire_requested_at is null and k.status in ('active','retiring')
      and s.id=pin#>>'{slot,secretId}' and s.kid=pin#>>'{slot,kid}'
      and s.updated_at=(pin#>>'{slot,updatedAt}')::timestamptz
      and case when pin->>'kind'='pat' then c.provider='git_pat' and s.name=${SECRET_NAMES.gitPatToken}
        and c.config#>>'{verifiedSecret,id}'=s.id and c.config#>>'{verifiedSecret,updatedAt}'=pin#>>'{slot,updatedAt}'
        and c.coverage @> jsonb_build_array(jsonb_build_object('forgeRepoId',r.forge_repo_id,'repoUrlKey',r.repo_url_key))
      else c.provider='gitlab_bot' and s.name=${SECRET_NAMES.gitlabBotToken}
        and c.config#>>'{writeEvidence,canPush}'='true'
        and c.coverage @> jsonb_build_array(jsonb_build_object('kind',pin#>>'{grant,kind}','path',pin#>>'{grant,path}'))
      end)
    end and (${condition}))`;
}

const liveSource = liveAuthority(
  sql`${stage}->'authority'`,
  sql`
  case when ${stage}#>>'{source,kind}'='installation' then
    c.external_id=${stage}#>>'{source,installationId}' and c.id=${stage}#>>'{source,integrationId}'
    and c.access_revision::text=${stage}#>>'{source,accessRevision}'
    and c.lifecycle_revision::text=${stage}#>>'{source,lifecycleRevision}'
  else r.webhook_installed_generation::text=${stage}#>>'{source,installedGeneration}'
    and r.webhook_id=${stage}#>>'{source,hookId}' and r.webhook_callback_url=${stage}#>>'{source,callback,url}'
  end`,
);

function liveFollowup(routing: SQL) {
  const destination = liveAuthority(
    sql`dest`,
    sql`
    r.forge_automation->>'connectionKey'=sub.connection_key
    and r.forge_automation->>'provider'=sub.provider
    and r.forge_automation->>'host'=auth#>>'{repository,host}'
    and r.forge_automation->>'repositoryId'=r.forge_repo_id
    and (${stage}->>'owner' is null or exists(select from tasks t
      where t.id=${stage}#>>'{owner,taskId}' and t.project_id=r.project_id
      and t.remote_id=r.id and t.code_target_epoch::text=${stage}#>>'{owner,epoch}'))`,
  );
  return sql`exists(
    select from jsonb_array_elements(${routing}->'candidates') candidate
    join project_subscriptions sub on sub.id::text=candidate->>'subscriptionId'
    join project_loops l on l.id=sub.loop_id and l.project_id=sub.project_id
    cross join lateral jsonb_array_elements(${routing}->'destinations') dest
    where candidate->>'enabled'='true' and candidate->>'action'='follow_up'
    and sub.enabled and l.enabled and l.deleted_at is null and l.action='follow_up'
    and l.id::text=candidate->>'loopId' and l.current_revision_id::text=candidate->>'revisionId'
    and sub.project_id=candidate->>'projectId' and sub.project_id=dest#>>'{anchor,projectId}'
    and sub.account_id=integration_inbox.account_id and sub.provider=integration_inbox.provider
    and sub.authority_kind=sub.provider||'_repository'
    and ${stage}#>>'{route,envelope,type}'=any(sub.event_types)
    and (not (candidate ? 'routingKey') or sub.routing_key is not distinct from candidate->>'routingKey')
    and (sub.routing_key is null or ${stage}#>'{route,routingKeys}' @> jsonb_build_array(jsonb_build_object('key',sub.routing_key)))
    and sub.authority_config=(dest->'config') || jsonb_build_object('repository',
      jsonb_build_object('host',dest#>>'{repository,host}','id',dest#>>'{repository,id}'))
    and sub.connection_key=case dest#>>'{config,via}'
      when 'pat' then 'pat:'||sub.project_id
      when 'account_pat' then 'git_pat:'||(dest#>>'{config,integrationId}')
      else (case when sub.provider='github' then 'github_app:' else 'gitlab_bot:' end)||(dest#>>'{config,integrationId}') end
    and ${destination})`;
}

export const tagProofLiveSql = sql`${liveSource} and (integration_inbox.payload->>'kind'='tag'
  or ${liveFollowup(sql`${stage}#>'{route,routing}'`)})`;
export const tagDeliverySql = sql`exists(select from integration_inbox tag_i where tag_i.id=integration_inbox_deliveries.inbox_id and tag_i.access_target#>'{frozen,routing,tagProof}' is not null)`;
export const tagDeliveryLiveSql = sql`exists(select from integration_inbox tag_i join integration_inbox on integration_inbox.id::text=tag_i.access_target#>>'{frozen,routing,tagProof,binding}'
 where tag_i.id=integration_inbox_deliveries.inbox_id and ${liveSource}
 and ${liveFollowup(sql`tag_i.access_target#>'{frozen,routing}'`)})`;
