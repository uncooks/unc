import { sql, type SQL } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import { effectiveDueAtSql } from "@/server/db/effective-due";
import { runtimes } from "@/server/db/schema";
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
  const clock = now === undefined ? dbNow() : timestamptzArg(now);
  // One lookahead beyond the largest sparse batch. Keep the due and claim
  // ranges separate so their index heads skip leading retry history.
  // Inline the same queue projection into the bounded index scans and the
  // exact remote probe. Materializing it would read the entire backlog.
  // Share the deadline (d) and ready flag (b) to keep both clocks within
  // the rendered poll byte budget. The claim deadline (c) is independent.
  const queue = (table: "project_hook_reconciles" | "project_hook_cleanups") => {
    const project = table === "project_hook_reconciles" ? sql`project_id` : sql`NULL`;
    const retry =
      table === "project_hook_reconciles" ? sql`AND retry_gave_up_at ISNULL` : sql.empty();
    const deadline = effectiveDueAtSql(sql`due_at`, sql`retry_not_before`);
    return sql`NOT MATERIALIZED(SELECT remote_id r,${project} p,claim_until c,d,
      due_at NOTNULL AND claim_token ISNULL ${retry} AND d<=${clock} b
      FROM (SELECT *,${deadline} d FROM ${sql.raw(table)}) q)`;
  };
  const due = (name: "x" | "y", sample: boolean) => {
    const source = sql.raw(name);
    if (!sample) return sql`SELECT r FROM ${source} WHERE c NOTNULL OR b`;
    return sql`(SELECT r,p FROM ${source} WHERE b ORDER BY d LIMIT 257)
      UNION ALL (SELECT r,p FROM ${source} WHERE c NOTNULL ORDER BY c LIMIT 257)`;
  };
  const leases = (sample: boolean) =>
    quiet
      ? sql` UNION ALL SELECT remote_id${sample ? sql`,NULL` : sql.empty()} FROM project_hook_cleanups WHERE provider_dispatch_lease_until>${clock}
    UNION ALL SELECT remote_id${sample ? sql`,project_id` : sql.empty()} FROM project_webhook_registrations WHERE provider_dispatch_lease_until>${clock}`
      : sql.empty();
  const work = (sample: boolean) =>
    sql`${due("x", sample)} UNION ALL ${due("y", sample)}${leases(sample)}`;
  // s samples (remote, project); l is the local catalog. Limit its lookahead
  // c to two rows so determining cardinality cannot build a catalog bitmap.
  // One attachment switches to point probes past 64 rows. Larger catalogs
  // can batch up to 256 IDs. Reuse both lazy reads; the exact remote probe
  // must still see eligible work beyond the sample.
  // Reconciles and registrations have a (project_id, remote_id) FK. Cleanup
  // can outlive its project, so a NULL project bypasses project screening.
  // Seek small sets by account + project before filtering remote IDs.
  // For wide samples the descending lookahead rules out later projects.
  // Bound the exact ID scan by the sample maximum to reject earlier ones.
  // A separate overlap seek costs blocks; putting both bounds on the ID
  // scan can make PostgreSQL build a bitmap of every scattered remote.
  return sql<boolean>`(${capability} = ANY(${runtimes.capabilities}) AND (
    WITH x AS ${queue("project_hook_reconciles")},y AS ${queue("project_hook_cleanups")},
      s AS (${work(true)}),
      l AS NOT MATERIALIZED(
        SELECT id,project_id j FROM project_git_remotes WHERE account_id=${runtimes.accountId}
      ), c AS (TABLE l ORDER BY j DESC LIMIT 2)
    SELECT CASE WHEN EXISTS(TABLE s OFFSET 64)
      AND (NOT EXISTS(TABLE c OFFSET 1) OR EXISTS(TABLE s OFFSET 256))
      THEN EXISTS(SELECT FROM (TABLE c UNION ALL SELECT * FROM l
        WHERE EXISTS(TABLE c OFFSET 1) AND id NOT IN(SELECT id FROM c)) a,LATERAL (
        SELECT FROM (${work(false)}) d(r) WHERE r=a.id LIMIT 1
      ) h)
      WHEN EXISTS(SELECT FROM s WHERE p ISNULL)
      THEN EXISTS(SELECT FROM l WHERE id=ANY(ARRAY(SELECT r FROM s)))
      WHEN NOT EXISTS(TABLE s OFFSET 9)
      THEN EXISTS(SELECT FROM (SELECT id FROM l WHERE j=ANY(ARRAY(SELECT p FROM s)) OFFSET 0) a,s WHERE id=r)
      ELSE (SELECT min(p) FROM s)<=(SELECT max(j) FROM c)
        AND EXISTS(SELECT FROM l WHERE j<=(SELECT max(p) FROM s)
          AND id=ANY(ARRAY(SELECT r FROM s))) END)
    OR EXISTS(SELECT FROM hard_deletion_requests WHERE blocked_reason ISNULL AND account_id = ${runtimes.accountId}))`;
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
