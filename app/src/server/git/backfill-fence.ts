import { sql } from "drizzle-orm";
import { requireEvidence, type Tx } from "./backfill-evidence";

// The operator fence spans transactions. NOWAIT also refuses a concurrent writer
// at each checkpoint rather than waiting on a possibly live application.
export async function fence(tx: Tx) {
  await tx.execute(sql`set local time zone 'UTC'`);
  await tx.execute(sql`lock table projects, project_git_remotes, secrets, account_keys,
 account_integrations, account_integration_projects, tasks, task_states, task_results,
 task_effects, task_agent_resume_owners, agents, artifacts, git_push_requests,
 pr_reconciles, provider_event_receipts, result_member_merge_commands,
 project_hook_cleanups, project_hook_reconciles, project_webhook_registrations,
 project_webhook_reconciles, webhook_deliveries, integration_inbox, integration_inbox_deliveries,
 integration_outbox, forge_identity_prompts, forge_tag_confirmations, forge_ci_head_states, forge_self_operations
 in share row exclusive mode nowait`);
}

// Unresolved work is an empty-set invariant, not permission to rebind a queue entry.
export async function checkPending(tx: Tx) {
  const pending = await tx.execute<{ kind: string; id: string }>(sql`
 select 'hook cleanup' kind,id from project_hook_cleanups
 where completed_at is null or outcome='gave_up' or provider_dispatch_lease_until>now()
 union all select 'hook reconcile',project_id from project_hook_reconciles
 where due_at is not null or claim_token is not null or retry_gave_up_at is not null
 union all select 'webhook reconcile',project_id from project_webhook_reconciles
 where due_at is not null or claim_token is not null or retry_gave_up_at is not null
 union all select 'hook registration',id from project_webhook_registrations
 where state <> 'retired' or provider_dispatch_lease_until>now()
 union all select 'delivery recovery',id from webhook_deliveries
 where status<>'done' or recovery_claim_token is not null
 union all select 'forge delivery',d.id::text from integration_inbox_deliveries d
 join integration_inbox i on i.id=d.inbox_id where i.provider in ('github','gitlab') and d.status<>'settled'
 union all select 'forge send',id::text from integration_outbox
 where destination->>'provider' in ('github','gitlab') and
 ((status not in ('sent','superseded') and resolution is null) or provider_dispatch_lease_until>now())
 union all select 'forge identity prompt',id::text from forge_identity_prompts where state<>'sent'
 union all select 'tag confirmation',id from forge_tag_confirmations where outcome is null or claim_token is not null
 union all select 'forge CI',id::text from forge_ci_head_states
 where due_at is not null or claim_token is not null or pending_attempts <> '[]'::jsonb
 or runtime_unplaceable_since is not null or retry_gave_up_at is not null
 -- Match ci-settle's demandOutstanding; pending_since is a retained stall clock.
 or terminal_demand or covered_demand_revision is distinct from demand_revision
 or inventory_status is null or inventory_status in ('pending','unknown')
 union all select 'PR reconcile',id from pr_reconciles
 where generation<>reconciled_generation or due_at is not null or claim_token is not null or retry_gave_up_at is not null
 union all select 'provider receipt',id from provider_event_receipts
 where provider in ('github','gitlab') and (resolution='pending' or repair_due_at is not null
 or repair_claim_token is not null or repair_retry_gave_up_at is not null)
 union all select 'member merge',id from result_member_merge_commands
 where state in ('pending','reconciling') or provider_dispatch_lease_until>now()
 union all select 'PR operation',id::text from forge_self_operations
 where pr_evidence is not null and pr_evidence->>'completedAt' is null and pr_evidence->>'knownUnsent' is distinct from 'true'
 limit 1`);
  for (const row of pending.rows) requireEvidence(false, "unresolved " + row.kind, row.id);
}
