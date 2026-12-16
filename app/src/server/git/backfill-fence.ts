import { sql } from "drizzle-orm";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import type { ForgeAdoptionCopies } from "./backfill-forge";
import { requireEvidence, type Tx } from "./backfill-evidence";

// The operator fence spans transactions. NOWAIT also refuses a concurrent writer
// at each checkpoint rather than waiting on a possibly live application.
export async function fence(tx: Tx) {
  await tx.execute(sql`set local time zone 'UTC'`);
  await tx.execute(sql`set local unc.git_backfill = 'on'`);
  await tx.execute(sql`lock table projects, project_git_remotes, secrets, account_keys,
 account_integrations, account_integration_projects, tasks, task_states, task_results,
 github_app_installation_reconciles, integration_change_events, instance_settings, credential_accounts,
 task_effects, task_agent_resume_owners, events, agents, artifacts, git_push_requests,
 pr_reconciles, provider_event_receipts, result_member_merge_commands,
 project_hook_cleanups, project_hook_reconciles, project_webhook_registrations,
 project_webhook_reconciles, project_branch_rules, remote_branch_rules, remote_hook_reconciles,
 webhook_deliveries, webhook_installation_targets, webhook_effect_stages, integration_inbox, integration_inbox_deliveries,
 integration_outbox, forge_identity_prompts, forge_tag_confirmations, forge_ci_head_states, forge_self_operations
 in share row exclusive mode nowait`);
}

// Only these changes have a pre-cutover hook consumer. PAT changes wait for the remote switch.
const legacyHookChange = sql`provider in ('github_app','gitlab_bot')`;

// Unresolved work is an empty-set invariant, not permission to rebind a queue entry.
export async function checkPending(tx: Tx) {
  const pending = await pendingWork(tx);
  for (const row of pending.rows) requireEvidence(false, "unresolved " + row.kind, row.id);
}

export function pendingWork(tx: Tx, scope = sql.empty(), all = false) {
  return tx.execute<{ kind: string; id: string; owners: (string | null)[] | null }>(sql`${scope}

 select 'hook cleanup' kind,id,array[project_id,remote_project_id]::text[] owners from project_hook_cleanups
 where completed_at is null or outcome='gave_up' or provider_dispatch_lease_until>now() or claim_until>now()
 union all select 'installation reconcile',installation_id,null from github_app_installation_reconciles
 where generation<>reconciled_generation or due_at is not null or claim_token is not null
 or claim_until is not null or retry_gave_up_at is not null
 union all select 'hook eligibility change',id::text,null from integration_change_events
 where ${legacyHookChange} and consumed_at is null
 union all select 'hook reconcile',project_id,array[project_id] from project_hook_reconciles
 where due_at is not null or claim_token is not null or retry_gave_up_at is not null
 union all select 'webhook reconcile',project_id,array[project_id] from project_webhook_reconciles
 where due_at is not null or claim_token is not null or retry_gave_up_at is not null
 union all select 'remote hook reconcile',remote_id,array[project_id] from remote_hook_reconciles
 where due_at is not null or claim_token is not null or claim_until is not null or retry_gave_up_at is not null
 union all select 'hook registration',id,array[project_id] from project_webhook_registrations
 where state <> 'retired' or provider_dispatch_lease_until>now()
 or (manual_block is not null and (manual_block->>'generation') is distinct from (manual_resolution->>'generation'))
 union all select 'delivery recovery',id,array[project_id] from webhook_deliveries
 where status<>'done' or recovery_claim_token is not null or lease_until>now() or recovery_claim_until>now()
 union all select 'installation target admission',jsonb_build_array(receipt_id,remote_id)::text,null from webhook_installation_targets
 where outcome is null or claim_token is not null or claim_until is not null
 union all select 'forge delivery',d.id::text,array[d.destination_project_id,d.create_project_id,(select t.project_id from tasks t where t.id=d.task_id),(select t.project_id from tasks t where t.id=i.task_id)] from integration_inbox_deliveries d
 join integration_inbox i on i.id=d.inbox_id where i.provider in ('github','gitlab') and d.status<>'settled'
 union all select 'forge send',id::text,array[project_id,(select t.project_id from tasks t where t.id=integration_outbox.task_id)] from integration_outbox
 where destination->>'provider' in ('github','gitlab') and
 (provider_dispatch_lease_until>now() or (status not in ('sent','superseded') and not (
   status in ('failed','unconfirmed') and resolution is not distinct from 'dismissed'
   and resolved_at is not null and due_at is null and reconcile_due_at is null
   and claim_token is null and reconcile_claim_token is null)))
 union all select 'forge identity prompt',id::text,null from forge_identity_prompts where state<>'sent'
 union all select 'tag confirmation',id,array[(select t.project_id from tasks t where t.id=forge_tag_confirmations.task_id)] from forge_tag_confirmations where outcome is null or claim_token is not null
 union all select 'forge CI',id::text,project_ids from forge_ci_head_states
 where due_at is not null or claim_token is not null or pending_attempts <> '[]'::jsonb
 or runtime_unplaceable_since is not null or retry_gave_up_at is not null
 -- Match ci-settle's demandOutstanding; pending_since is a retained stall clock.
 or terminal_demand or covered_demand_revision is distinct from demand_revision
 or inventory_status is null or inventory_status in ('pending','unknown')
 union all select 'PR reconcile',id,array[project_id] from pr_reconciles
 where generation<>reconciled_generation or due_at is not null or claim_token is not null or retry_gave_up_at is not null
 union all select 'provider receipt',id,array[project_id] from provider_event_receipts
 where provider in ('github','gitlab') and (resolution='pending' or repair_due_at is not null
 or repair_claim_token is not null or repair_retry_gave_up_at is not null)
 union all select 'member merge',id,array[project_id] from result_member_merge_commands
 where state in ('pending','reconciling') or provider_dispatch_lease_until>now()
 union all select 'PR operation',id::text,array[pr_evidence->>'projectId',(select t.project_id from tasks t where t.id=forge_self_operations.task_id)] from forge_self_operations
 where pr_evidence is not null and pr_evidence->>'completedAt' is null and pr_evidence->>'knownUnsent' is distinct from 'true'
 ${all ? sql.empty() : sql`limit 1`}`);
}

// A drained queue still owns receipts, dispatch fences and recovery witnesses.
// Hash complete rows in PostgreSQL so payloads never enter the report or JS
// (including microsecond timestamps and JSON numbers beyond JS precision).
const unchangedTables = [
  "project_branch_rules",
  "remote_branch_rules",
  "project_webhook_registrations",
  "project_hook_cleanups",
  "project_hook_reconciles",
  "remote_hook_reconciles",
  "project_webhook_reconciles",
  "webhook_deliveries",
  "webhook_installation_targets",
  "webhook_effect_stages",
  "github_app_installation_reconciles",
  "forge_identity_prompts",
  "forge_tag_confirmations",
  "forge_ci_head_states",
  "forge_self_operations",
  "forge_posting_identities",
  "forge_channel_comments",
  "git_push_requests",
  "spawn_credential_witnesses",
  "code_ownership_records",
  "git_review_requests",
  "pr_reconciles",
  "result_member_merge_commands",
  "result_attempt_publications",
];

const forge = sql`provider in ('github','gitlab')`;
const gitIntegration = sql`provider in ('github_app','gitlab_bot','gitlab_instance')`;
const forgeDeliveries = sql`select d.* from integration_inbox_deliveries d
 join integration_inbox i on i.id=d.inbox_id where i.provider in ('github','gitlab')`;
const forgeOutbox = sql`select * from integration_outbox where destination->>'provider' in ('github','gitlab')`;
const botSlot = sql`scope='account' and name=${SECRET_NAMES.gitlabBotToken}`;

const scopedRows = {
  task_effects: sql`select * from task_effects where effect_kind in ('webhook_merge_conflict_notice','webhook_ci_completion')`,
  project_members: sql`select account_id,project_id,user_id,git_email from project_members where git_email is not null`,
  users: sql`select id,git_email from users where git_email is not null`,
  account_integrations: sql`select * from account_integrations where ${gitIntegration}`,
  account_integration_projects: sql`select g.* from account_integration_projects g join account_integrations i on i.id=g.account_integration_id where ${gitIntegration}`,
  // Keep deferred PAT events in the baseline without treating them as legacy work.
  integration_change_events: sql`select * from integration_change_events where ${legacyHookChange} or provider='git_pat'`,
  instance_settings: sql`select * from instance_settings where key in ('github_app','private_forge_hosts')`,
  credential_accounts: sql`select * from credential_accounts where provider_id in ('github','gitlab') or gitlab_instance_id is not null`,
  // Only PAT slots move. Their key references remain stable across checkpoints.
  secrets: sql`select * from secrets where ${botSlot}`,
  account_keys: sql`select * from account_keys where id in (select kid from secrets where ${botSlot}
    or (scope='project' and name=${SECRET_NAMES.gitToken})
    or (scope='account' and name=${SECRET_NAMES.gitPatToken}))`,
  provider_event_receipts: sql`select * from provider_event_receipts where ${forge}`,
  project_routing_keys: sql`select * from project_routing_keys where ${forge}`,
  project_subscriptions: sql`select * from project_subscriptions where ${forge}`,
  integration_loop_seed_states: sql`select * from integration_loop_seed_states where ${forge}`,
  // Exclude derived loop seed demands: moving a PAT enqueues an invalidation.
  // The subscriptions and seed states above retain the actual routing evidence.
  task_channels: sql`select * from task_channels where ${forge}`,
  integration_channel_context: sql`select * from integration_channel_context where ${forge}`,
  task_subscriptions: sql`select * from task_subscriptions where trigger_provider in ('github','gitlab') or channel_id in (select id from task_channels where ${forge})`,
  integration_connection_defaults: sql`select * from integration_connection_defaults where ${forge}`,
  integration_subjects: sql`select * from integration_subjects where ${forge}`,
  integration_receipts: sql`select * from integration_receipts where ${forge}`,
  integration_inbox: sql`select * from integration_inbox where ${forge}`,
  integration_inbox_deliveries: forgeDeliveries,
  integration_delivery_attachments: sql`select a.* from integration_delivery_attachments a join (${forgeDeliveries}) d on d.id=a.delivery_id`,
  integration_outbox: forgeOutbox,
  integration_delivery_failures: sql`select f.* from integration_delivery_failures f join (${forgeOutbox}) o on o.id=f.outbox_id`,
};

/** Freeze additional inventory sources for the one-transaction adoption pass. */
export async function fenceForgeAdoption(tx: Tx) {
  await fence(tx);
  const tables = [...unchangedTables, ...Object.keys(scopedRows), "accounts"];
  const identifiers = [...new Set(tables)].sort().map((table) => sql.identifier(table));
  await tx.execute(
    sql`lock table ${sql.join(identifiers, sql`, `)} in share row exclusive mode nowait`,
  );
}

export async function frozenInventory(tx: Tx, exclude?: ForgeAdoptionCopies) {
  const sources = [
    ...unchangedTables.map((name) => [name, sql`select * from ${sql.identifier(name)}`] as const),
    ...Object.entries(scopedRows).map(([name, rows]) => {
      const scoped =
        name === "integration_connection_defaults"
          ? exclude?.defaults
          : name === "integration_loop_seed_states"
            ? exclude?.states
            : undefined;
      if (!scoped?.length) return [name, rows] as const;
      const owner =
        name === "integration_connection_defaults"
          ? { column: sql.identifier("account_id"), field: sql`'accountId'` }
          : { column: sql.identifier("project_id"), field: sql`'projectId'` };
      return [
        name,
        sql`select original.* from (${rows}) original where not exists (
        select from jsonb_array_elements(${JSON.stringify(scoped)}::jsonb) copy
        where original.${owner.column} = copy ->> ${owner.field}
          and original.provider = copy ->> 'provider'
          and original.connection_key = copy ->> 'connectionKey'
      )`,
      ] as const;
    }),
  ];
  // Fixed-width row hashes sorted as bytea keep duplicates and ignore heap
  // order, text collation and the insertion order of a restored backup.
  const groups = sources.map(
    ([name, rows]) => sql`
    select ${name}::text as source, count(*)::text as entries,
      encode(sha256(string_agg(h, ''::bytea order by h)), 'hex') as fingerprint
    from (select sha256(convert_to(to_jsonb(r)::text, 'UTF8')) as h from (${rows}) r) hashes`,
  );
  const result = await tx.execute<{
    source: string;
    entries: string;
    fingerprint: string | null;
  }>(sql`
    select * from (${sql.join(groups, sql` union all `)}) inventory order by source collate "C"`);
  return result.rows;
}
