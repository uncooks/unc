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
export const tagSourceSql = sql`exists(select from project_git_remotes r
 join projects p on p.id=r.project_id and p.canvas_deletion_started_at is null
 join accounts a on a.id=r.account_id and a.deletion_started_at is null
 join account_integrations c on c.account_id=r.account_id and c.id=integration_inbox.access_target#>>'{frozen,authority,anchor,integrationId}'
 where r.account_id=integration_inbox.account_id and r.state='attached'
 and r.id=integration_inbox.access_target#>>'{frozen,target,remoteId}'
 and r.origin=integration_inbox.access_target#>>'{frozen,target,origin}'
 and r.forge_repo_id=integration_inbox.access_target#>>'{frozen,target,forgeRepoId}'
 and r.forge_automation_epoch=integration_inbox.access_target#>>'{frozen,authority,activationEpoch}'
 and (integration_inbox.access_target#>>'{frozen,source,kind}'='installation'
 or r.webhook_installed_generation::text=integration_inbox.access_target#>>'{frozen,source,installedGeneration}'))`;
export const tagDeliverySql = sql`exists(select from integration_inbox tag_i where tag_i.id=integration_inbox_deliveries.inbox_id and tag_i.access_target#>'{frozen,routing,tagProof}' is not null)`;
export const tagDeliveryLiveSql = sql`exists(select from integration_inbox tag_i join integration_inbox on integration_inbox.id::text=tag_i.access_target#>>'{frozen,routing,tagProof,binding}'
 where tag_i.id=integration_inbox_deliveries.inbox_id and ${tagSourceSql})`;
