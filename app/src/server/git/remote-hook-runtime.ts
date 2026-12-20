import { sql, type SQL } from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { dbNow } from "@/server/db/sql-clock";
import { replyDeletionDemand } from "@/server/integrations/forge/deletion-replies";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY as capability } from "@/server/runtime/protocol";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import type { Tx } from "@/server/task-state/tx";
import { resolveRemoteHookCleanupWitness } from "./remote-hook-dispatch";
import { remoteHookRuntimeDemand } from "./remote-hook-jobs";

const witness = { resolveCleanupWitness: resolveRemoteHookCleanupWitness };

function effectiveDue(clock: SQL) {
  return sql`h.due_at IS NOT NULL AND ${effectiveDueAtSql(sql`h.due_at`, sql`h.retry_not_before`)} <= ${clock}`;
}

// Keep due, recovery and live lease ranges separate so future retries do not
// enter owner discovery. Dispatch leases are evidence even on completed work.
function hookDemandRows(clock: SQL, quiet: boolean) {
  const sources = [];
  for (const [table, request, open] of [
    ["project_hook_reconciles", sql`NULL::text`, sql`true`],
    [
      "project_hook_cleanups",
      sql`h.deletion_request_id`,
      sql`h.completed_at IS NULL AND h.retry_last_error IS DISTINCT FROM 'deletion_dispatch_unknown'`,
    ],
  ] as const) {
    const source = sql`FROM ${sql.raw(table)} h WHERE h.remote_id IS NOT NULL`;
    const eligible = sql`${open} AND h.retry_gave_up_at IS NULL`;
    const notDispatched =
      table === "project_hook_cleanups"
        ? sql`AND (h.provider_dispatch_lease_until IS NULL OR h.provider_dispatch_lease_until <= ${clock})`
        : sql.empty();
    for (const range of [
      sql`h.claim_token IS NULL AND ${effectiveDue(clock)}`,
      sql`h.claim_until <= ${clock} AND ${effectiveDue(clock)}`,
    ]) {
      sources.push(sql`SELECT h.remote_id, ${request} AS request, false AS busy
        ${source} AND ${eligible} AND ${range} ${notDispatched}`);
    }
    sources.push(sql`SELECT h.remote_id, ${request} AS request, true AS busy
      ${source} AND h.claim_until > ${clock}
      AND ${quiet ? (table === "project_hook_cleanups" ? sql`h.completed_at IS NULL` : sql`true`) : eligible}`);
  }
  if (quiet) {
    sources.push(sql`SELECT h.remote_id, h.deletion_request_id, true
      FROM project_hook_cleanups h WHERE h.remote_id IS NOT NULL AND h.provider_dispatch_lease_until > ${clock}`);
    sources.push(sql`SELECT h.remote_id, NULL::text, true
      FROM project_webhook_registrations h WHERE h.remote_id IS NOT NULL AND h.provider_dispatch_lease_until > ${clock}`);
  }
  return sql.join(sources, sql` UNION ALL `);
}

/** A negative skips credential and deletion-proof reads on ordinary hosted polls. */
export function remoteHookCandidateSql(
  runtimeId: string | SQL,
  now?: Date | SQL,
  quiet = false,
): SQL<boolean> {
  const clock = now === undefined ? dbNow() : timestamptzArg(now);
  return sql<boolean>`EXISTS (SELECT 1 FROM runtimes sender WHERE sender.id = ${runtimeId}
    AND ((${capability} = ANY(sender.capabilities) AND EXISTS (SELECT 1 FROM (${hookDemandRows(clock, quiet)}) d
      JOIN project_git_remotes r ON r.id = d.remote_id AND r.account_id = sender.account_id))
      OR EXISTS (SELECT 1 FROM hard_deletion_requests d
        WHERE d.blocked_reason IS NULL AND d.account_id = sender.account_id)))`;
}

export async function remoteHookDemand(tx: Tx, runtimeId: string, now: Date, quiet: boolean) {
  const clock = timestamptzArg(now);
  const candidates = await tx.execute<{
    accountId: string;
    projectId: string;
    remoteId: string;
    request: string | null;
    busy: boolean;
  }>(sql`
    WITH sender AS MATERIALIZED (
      SELECT account_id FROM runtimes WHERE id = ${runtimeId} AND ${capability} = ANY(capabilities)
    ), owners AS (
      SELECT r.account_id, r.project_id, r.id, d.request, bool_or(d.busy) AS busy
      FROM (${hookDemandRows(clock, quiet)}) d
      JOIN project_git_remotes r ON r.id = d.remote_id
      JOIN sender ON sender.account_id = r.account_id
      GROUP BY r.account_id, r.project_id, r.id, d.request
    )
    SELECT owners.account_id AS "accountId", owners.project_id AS "projectId",
      owners.id AS "remoteId", owners.request, owners.busy
    FROM owners
    WHERE (${quiet} AND owners.busy)
      OR ${repositoryServingRuntimeSql(sql`(SELECT account_id FROM sender)`, null, now, capability)} = ${runtimeId}
    ORDER BY owners.busy DESC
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
