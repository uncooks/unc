import { sql } from "drizzle-orm";
import type { Tx } from "../task-state/tx";
export function pendingWork(tx: Tx, scope: import("drizzle-orm").SQL) {
  return tx.execute<{ kind: string; id: string; owners: (string | null)[] | null }>(sql`${scope}

 select 'delivery recovery' kind,id,array[project_id] owners from webhook_deliveries
 where status='claimed' or (status='failed' and retry_gave_up_at is null) or recovery_claim_until>now()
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
 limit 1`);
}
