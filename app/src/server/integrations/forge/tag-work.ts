import { endpointSql, matchesAutomationWinnerSql } from "@/server/git/remote-automation-winner";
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

// Demand and waiting claims run without a provider client. Require the exact
// original attachment and credential grant. OFFSET 0 plans the check once per use.
function liveAuthority(authority: SQL, condition: SQL) {
  return sql`exists(
    select from (select ${authority} as auth) a
    cross join lateral (select auth->'anchor' as pin) frozen_pin
    join project_git_remotes r on r.id=pin->>'remoteId' and r.project_id=pin->>'projectId'
    join projects p on p.id=r.project_id and p.canvas_deletion_started_at is null
    join accounts owner on owner.id=r.account_id and owner.deletion_started_at is null
    cross join lateral (select r.id remote_id, r.project_id, r.account_id, r.git_provider provider,
      r.repo_url,r.repo_url_key url_key,r.origin,r.forge_repo_id) t
    where r.account_id=integration_inbox.account_id and r.state='attached'
    and r.git_provider=integration_inbox.provider and ${endpointSql(sql`r.repo_url`, sql`r.origin`)}=pin->>'repoUrl'
    and r.origin=integration_inbox.access_target#>>'{frozen,target,origin}' and r.forge_repo_id=pin->>'forgeRepoId'
    and r.forge_automation_epoch=auth->>'activationEpoch'
    and ${matchesAutomationWinnerSql(sql`pin`)}
    and (${condition}) offset 0)`;
}

const sourceCondition = sql`
  case when ${stage}#>>'{source,kind}'='installation' then
    pin->>'installationId'=${stage}#>>'{source,installationId}' and pin->>'integrationId'=${stage}#>>'{source,integrationId}'
    and pin->>'accessRevision'=${stage}#>>'{source,accessRevision}'
    and pin->>'lifecycleRevision'=${stage}#>>'{source,lifecycleRevision}'
  else r.webhook_installed_generation::text=${stage}#>>'{source,installedGeneration}'
    and r.webhook_id=${stage}#>>'{source,hookId}' and r.webhook_callback_url=${stage}#>>'{source,callback,url}'
  end`;
const liveSource = liveAuthority(sql`${stage}->'authority'`, sourceCondition);

function destinationCondition(connectionKey: SQL) {
  return sql`
    r.forge_automation->>'connectionKey'=${connectionKey}
    and r.forge_automation->>'provider'=integration_inbox.provider
    and r.forge_automation->>'host'=auth#>>'{repository,host}'
    and r.forge_automation->>'repositoryId'=r.forge_repo_id
    and (${stage}->>'owner' is null or exists(select from tasks t
      where t.id=${stage}#>>'{owner,taskId}' and t.project_id=r.project_id
      and t.remote_id=r.id and t.code_target_epoch::text=${stage}#>>'{owner,epoch}' offset 0))`;
}

function followupDestinations(routing: SQL) {
  return sql`select dest, sub.connection_key from jsonb_array_elements(${routing}->'candidates') candidate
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
      else (case when sub.provider='github' then 'github_app:' else 'gitlab_bot:' end)||(dest#>>'{config,integrationId}') end`;
}

function liveFollowup(routing: SQL) {
  return sql`exists(select from (${followupDestinations(routing)}) d
    where ${liveAuthority(sql`d.dest`, destinationCondition(sql`d.connection_key`))})`;
}

export const tagProofLiveSql = sql`${liveSource} and (integration_inbox.payload->>'kind'='tag'
  or ${liveFollowup(sql`${stage}#>'{route,routing}'`)})`;
export const tagDeliverySql = sql`exists(select from integration_inbox tag_i where tag_i.id=integration_inbox_deliveries.inbox_id and tag_i.access_target#>'{frozen,routing,tagProof}' is not null)`;
// A delivery references a distinct signed observation. Seek its PK, then
// check canonical text equality before using any of the observation's authority.
function signedTagBindingSql(binding: SQL) {
  return sql`
      select * from integration_inbox tag_binding
      where id >= case when ${binding} ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then ${binding}::uuid end
      order by id limit 1`;
}

function liveBinding(routing: SQL) {
  return sql`exists(select from (select ${routing} as route offset 0) routed
    cross join lateral (select route#>>'{tagProof,binding}' as binding) proof
    cross join lateral (${signedTagBindingSql(sql`binding`)}) integration_inbox
    where integration_inbox.id::text=binding and ${liveSource}
      and ${liveFollowup(sql`routed.route`)})`;
}

/** Signed stage and delivery candidates share the exact source and follow-up checks. */
export function liveTagRuntimeDemandSql(candidates: SQL) {
  return sql`EXISTS (SELECT 1 FROM (${candidates}) proof
    CROSS JOIN LATERAL (${signedTagBindingSql(sql`proof.binding`)}) integration_inbox
    CROSS JOIN LATERAL (
      SELECT bool_or(binding_role.source) AS source, bool_or(NOT binding_role.source) AS destination
      FROM (
        SELECT true AS source, ${stage}->'authority' AS dest, NULL::text AS connection_key
        UNION ALL
        SELECT false, d.* FROM (${followupDestinations(sql`proof.routing`)}) d
        OFFSET 0
      ) binding_role
      WHERE ${liveAuthority(
        sql`binding_role.dest`,
        sql`CASE WHEN binding_role.source THEN ${sourceCondition} ELSE ${destinationCondition(sql`binding_role.connection_key`)} END`,
      )}
    ) viable
    WHERE integration_inbox.id::text=proof.binding AND viable.source
      AND (proof.direct AND integration_inbox.payload->>'kind'='tag' OR viable.destination))`;
}

export const joinedTagDeliveryLiveSql = liveBinding(
  sql`integration_inbox.access_target#>'{frozen,routing}'`,
);
export const tagDeliveryLiveSql = sql`exists(select from integration_inbox tag_i
 where tag_i.id=integration_inbox_deliveries.inbox_id and ${liveBinding(sql`tag_i.access_target#>'{frozen,routing}'`)})`;
