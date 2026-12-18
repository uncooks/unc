import { sql, type SQL } from "drizzle-orm";
import type { ExternalFailureReport } from "@/server/external-failure/types";

// Only admission identity, never actor data, provider responses or a token value.
// Recording the operation that actually needed I/O also covers conditional
// enrichment and a mailbox witness for a different entry than its FIFO head.
const prefix = "forge_runtime_wait";
const encodedPrefix = '["' + prefix + '",';
export const isForgeRuntimeWaitCode = (value: string | null) =>
  value?.startsWith(encodedPrefix) === true;

/** Scheduler evidence contains the private cause key; Events and traces expose only the reason. */
export function publicRoutingRetryReason(reason: string): string {
  return isForgeRuntimeWaitCode(reason) ? "deferred:runtime_offline" : reason;
}

export function forgeRuntimeWaitCode(report: ExternalFailureReport | undefined): string | null {
  if (report?.failure.disposition !== "wait") return null;
  const { system, workKind, credentialKey, scopeKey } = report.admission.key;
  if (system !== "github" && system !== "gitlab") return null;
  return JSON.stringify([prefix, system, workKind, credentialKey, scopeKey]);
}

export type RoutingOwner = "task_input_mailbox" | "integration_inbox_deliveries";

/** Necessary, not sufficient: only the exact check parses and admits the recorded operation. */
const waitCandidate = (error: SQL) => sql`starts_with(${error}, ${encodedPrefix})`;
export const routingWaitCandidateSql = waitCandidate(sql`retry_last_error`);

/** Local availability, preparation and actor checks choose the next operation.
 * Only an admitted call that actually needed a socket may hold a later claim. */
export function routingWaitSql(
  table: RoutingOwner,
  account: SQL,
  clock: SQL,
  owner = sql.empty(),
): SQL {
  const error = sql`${owner}retry_last_error`;
  const recorded = sql`CASE WHEN ${waitCandidate(error)}
      AND ${error} IS JSON ARRAY THEN ${error}::jsonb END`;
  return sql`(SELECT ${table === "integration_inbox_deliveries" ? sql`receipt_id IS NOT NULL AND status <> 'awaiting_identity' AND` : sql``} k IS NOT NULL AND (${owner}retry_first_failed_at IS NULL OR ${owner}retry_first_failed_at + interval '24 hours' > ${clock})
    AND NOT EXISTS (SELECT 1 FROM external_failure_causes c
      WHERE coalesce(c.account_id,'') = ${account} AND c.system = k->>1 AND c.work_kind = k->>2
        AND c.credential_key = k->>3 AND c.scope_key = k->>4
        AND (c.blocked_at IS NOT NULL OR c.first_failed_at + interval '24 hours' <= ${clock}) OFFSET 0)
    FROM (SELECT ${recorded} AS k OFFSET 0) operation)`;
}

export function mailboxHeadSql(forClaim = false): SQL<boolean> {
  const earlier = sql`SELECT 1 FROM task_input_mailbox AS earlier
    WHERE earlier.task_id = task_input_mailbox.task_id AND earlier.drained_at IS NULL
      AND earlier.sequence < task_input_mailbox.sequence
    ORDER BY earlier.sequence DESC LIMIT 1`;
  // Keep the claim on its due/lease ranges, not the partial undrained index.
  return forClaim
    ? sql<boolean>`(SELECT task_input_mailbox.drained_at IS NULL OFFSET 0) AND (${earlier}) IS NULL`
    : sql<boolean>`(SELECT task_input_mailbox.drained_at IS NULL AND NOT EXISTS (${earlier} OFFSET 0) OFFSET 0)`;
}
