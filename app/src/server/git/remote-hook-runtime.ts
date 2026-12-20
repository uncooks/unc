import { sql, type SQL } from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import { dbNow } from "@/server/db/sql-clock";
import { replyDeletionDemand } from "@/server/integrations/forge/deletion-replies";
import { runtimeInAccountSql } from "@/server/runtime/ownership";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY as capability } from "@/server/runtime/protocol";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import type { Tx } from "@/server/task-state/tx";
import { resolveRemoteHookCleanupWitness } from "./remote-hook-dispatch";
import { remoteHookRuntimeDemand } from "./remote-hook-jobs";

const witness = { resolveCleanupWitness: resolveRemoteHookCleanupWitness };

/** A negative skips credential and deletion-proof reads on ordinary hosted polls. */
export function remoteHookCandidateSql(runtimeId: string | SQL, now?: Date | SQL): SQL<boolean> {
  const clock = now === undefined ? dbNow() : timestamptzArg(now);
  return sql<boolean>`EXISTS (SELECT 1 FROM runtimes sender WHERE sender.id = ${runtimeId}
    AND ((${capability} = ANY(sender.capabilities) AND (
      EXISTS (SELECT 1 FROM project_hook_reconciles h JOIN project_git_remotes r ON r.id = h.remote_id
        WHERE (h.due_at <= ${clock} OR h.claim_token IS NOT NULL) AND ${runtimeInAccountSql("sender", sql`r.account_id`)})
      OR EXISTS (SELECT 1 FROM project_hook_cleanups h JOIN project_git_remotes r ON r.id = h.remote_id
        WHERE ((h.completed_at IS NULL AND (h.due_at <= ${clock} OR h.claim_token IS NOT NULL))
          OR h.provider_dispatch_lease_until > ${clock}) AND ${runtimeInAccountSql("sender", sql`r.account_id`)})
      OR EXISTS (SELECT 1 FROM project_webhook_registrations h JOIN project_git_remotes r ON r.id = h.remote_id
        WHERE h.provider_dispatch_lease_until > ${clock} AND ${runtimeInAccountSql("sender", sql`r.account_id`)})
    )) OR EXISTS (SELECT 1 FROM hard_deletion_requests d WHERE d.blocked_reason IS NULL
      AND ${runtimeInAccountSql("sender", sql`d.account_id`)})))`;
}

export async function remoteHookDemand(tx: Tx, runtimeId: string, now: Date, quiet: boolean) {
  const candidates = await tx.execute<{
    accountId: string;
    projectId: string;
    remoteId: string;
    request: string | null;
    busy: boolean;
  }>(sql`
    with demand as (
      select remote_id, null::text request, claim_until > ${now} busy
        from project_hook_reconciles where remote_id is not null and (due_at is not null or claim_token is not null)
      union all select remote_id,deletion_request_id, greatest(claim_until,provider_dispatch_lease_until) > ${now}
        from project_hook_cleanups where remote_id is not null and (completed_at is null or provider_dispatch_lease_until > ${now})
      union all select remote_id,null::text,true from project_webhook_registrations
        where remote_id is not null and provider_dispatch_lease_until > ${now}
    )
    select r.account_id "accountId",r.project_id "projectId",r.id "remoteId",d.request,d.busy
    from demand d join project_git_remotes r on r.id=d.remote_id join projects p on p.id=r.project_id
    where (${repositoryServingRuntimeSql(sql`r.account_id`, null, now, capability)}=${runtimeId})
      or (${quiet} and d.busy and exists (select from runtimes sender
          where sender.id=${runtimeId} and ${runtimeInAccountSql("sender", sql`r.account_id`)}
          and ${capability}=any(sender.capabilities)))
  `);
  for (const { accountId, projectId, remoteId, request, busy } of candidates.rows) {
    if (quiet && busy) return true;
    if (
      await remoteHookRuntimeDemand(tx, { accountId, projectId, remoteId }, now, {
        ...witness,
        deletionRequestId: request ?? undefined,
      })
    )
      return true;
  }
  return replyDeletionDemand(tx, runtimeId, now, quiet);
}
