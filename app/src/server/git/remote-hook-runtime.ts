import { sql, type SQL } from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import { replyDeletionDemand } from "@/server/integrations/forge/deletion-replies";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY as capability } from "@/server/runtime/protocol";
import { repositoryServingRuntimeSql } from "@/server/runtime/repository-reach";
import type { Tx } from "@/server/task-state/tx";
import { resolveRemoteHookCleanupWitness } from "./remote-hook-dispatch";
import { remoteHookRuntimeDemand } from "./remote-hook-jobs";
import { remoteHookReachRanges } from "./remote-hook-reach-sql";

const witness = { resolveCleanupWitness: resolveRemoteHookCleanupWitness };

// Keep due, recovery and live lease ranges separate so future retries do not
// enter owner discovery. Dispatch leases are evidence even on completed work.
function hookDemandRows(clock: SQL, quiet: boolean) {
  const sources = [];
  for (const [table, request] of [
    ["project_hook_reconciles", sql`NULL::text`],
    ["project_hook_cleanups", sql`h.deletion_request_id`],
  ] as const) {
    const source = sql`FROM ${sql.raw(table)} h WHERE h.remote_id IS NOT NULL`;
    const ranges = remoteHookReachRanges(table, clock, "h");
    for (const range of [ranges.ready, ranges.expired]) {
      sources.push(
        sql`SELECT h.remote_id, ${request} AS request, false AS busy ${source} AND ${range}`,
      );
    }
    sources.push(sql`SELECT h.remote_id, ${request} AS request, true AS busy
      ${source} AND ${quiet ? ranges.busy : ranges.live}`);
  }
  if (quiet) {
    sources.push(sql`SELECT h.remote_id, h.deletion_request_id, true
      FROM project_hook_cleanups h WHERE h.remote_id IS NOT NULL AND h.provider_dispatch_lease_until > ${clock}`);
    sources.push(sql`SELECT h.remote_id, NULL::text, true
      FROM project_webhook_registrations h WHERE h.remote_id IS NOT NULL AND h.provider_dispatch_lease_until > ${clock}`);
  }
  return sql.join(sources, sql` UNION ALL `);
}

// Do not walk an account's attachment catalog to discover a known remote.
const exactRemoteOwnerSql = sql`LATERAL (
  SELECT r.account_id, r.project_id, r.id FROM project_git_remotes r
  WHERE r.account_id = sender.account_id AND r.id = d.remote_id
  LIMIT 1
) owner`;

/** On the outer runtimes row, a negative skips credential and deletion-proof reads on ordinary hosted polls. */
export function remoteHookCandidateSql(now?: Date | SQL, quiet = false): SQL<boolean> {
  const clock = now === undefined ? sql`now()` : timestamptzArg(now);
  const due = (table: "project_hook_reconciles" | "project_hook_cleanups") => {
    const retry =
      table === "project_hook_reconciles" ? sql`AND retry_gave_up_at ISNULL ` : sql.empty();
    return sql`SELECT remote_id FROM ${sql.raw(table)} WHERE claim_until NOTNULL OR due_at NOTNULL AND claim_token ISNULL ${retry}AND greatest(due_at,coalesce(retry_not_before,due_at))<=${clock}`;
  };
  const leases = quiet
    ? sql` UNION ALL SELECT remote_id FROM project_hook_cleanups WHERE provider_dispatch_lease_until>${clock}
    UNION ALL SELECT remote_id FROM project_webhook_registrations WHERE provider_dispatch_lease_until>${clock}`
    : sql.empty();
  const work = sql`${due("project_hook_reconciles")} UNION ALL ${due("project_hook_cleanups")}${leases}`;
  const local = sql`SELECT id FROM project_git_remotes WHERE account_id=runtimes.account_id`;
  // Batch sparse work by ID. Past one batch check the local catalog before
  // switching: a single attachment merits a point lookup, a larger catalog
  // can still skip per-attachment probes for up to four batches.
  // Share the lazy catalog (a) between the size check and the local probe.
  // Inline r and w so the sparse lookup and queue samples can use indexes.
  const backlog = sql`EXISTS(SELECT FROM a,LATERAL(SELECT FROM w WHERE remote_id=id LIMIT 1))`;
  const sparse = sql`EXISTS(SELECT FROM r WHERE id=ANY(ARRAY(TABLE w)))`;
  const candidate = sql`WITH w AS NOT MATERIALIZED(${work}),r AS NOT MATERIALIZED(${local}),a AS(TABLE r)SELECT CASE WHEN EXISTS(TABLE w OFFSET 64)AND(NOT EXISTS(TABLE a OFFSET 1)OR EXISTS(TABLE w OFFSET 256))THEN ${backlog}ELSE ${sparse}END`;
  return sql<boolean>`(${capability}=ANY(capabilities)AND(${candidate})OR EXISTS(SELECT FROM hard_deletion_requests WHERE blocked_reason ISNULL AND account_id=runtimes.account_id))`;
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
      SELECT remote_id, request, bool_or(busy) AS busy
      FROM (${hookDemandRows(clock, quiet)}) work
      GROUP BY remote_id, request
    )
    SELECT owner.account_id AS "accountId", owner.project_id AS "projectId",
      owner.id AS "remoteId", d.request, d.busy
    FROM sender CROSS JOIN owners d CROSS JOIN ${exactRemoteOwnerSql}
    WHERE (${quiet} AND d.busy)
      OR ${repositoryServingRuntimeSql(sql`(SELECT account_id FROM sender)`, null, now, capability)} = ${runtimeId}
    ORDER BY d.busy DESC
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
