import { liveCiAttemptSql } from "@/server/integrations/forge/ci-attempt-liveness";
import { sql, type SQL } from "drizzle-orm";

/**
 * Owner liveness for timer-driven due rows: a row that exists for tasks which
 * have all closed is retired at claim time without running, and is never
 * runtime wake demand. Keyed by table name so every claim of the table
 * (`claimDueRowsQuery`) and every repository demand arm reads the same test.
 */

/** The task exists and is closed. */
export function closedTaskSql(taskId: SQL): SQL<boolean> {
  return sql<boolean>`((SELECT owner_ts.phase = 'closed' FROM task_states owner_ts
    WHERE owner_ts.task_id = ${taskId} LIMIT 1) IS TRUE)`;
}

/**
 * A CI head belongs to the tasks of its pending Result attempts, of PR artifacts
 * it witnessed by number (which survive the PR advancing to another head), and of
 * PR/branch-pushed artifacts at its sha. Yields one `task_id` per linked task.
 * Closed-owner retirement uses all links; polling filters pending links to live attempts.
 */
function forgeCiHeadOwnerLinksSql(pendingFilter = sql``): SQL {
  return sql`SELECT owner_pa->>'taskId' AS task_id
        FROM jsonb_array_elements(forge_ci_head_states.pending_attempts) owner_pa ${pendingFilter}
      UNION
      SELECT owner_a.task_id
      FROM jsonb_array_elements(forge_ci_head_states.pr_witnesses) owner_w
      CROSS JOIN LATERAL (
        SELECT candidate.task_id
        FROM artifacts candidate
        WHERE candidate.type = 'pr'
          AND candidate.pr_number = (owner_w->>'prNumber')::integer
          AND candidate.ref_data->'repository'->>'forgeRepoId' = forge_ci_head_states.forge_repo_id
        OFFSET 0
      ) owner_a
      CROSS JOIN LATERAL (
        SELECT 1 FROM tasks owner_t
        WHERE owner_t.id = owner_a.task_id
          AND owner_t.project_id = ANY(forge_ci_head_states.project_ids)
        OFFSET 0
      ) owner_pr
      UNION
      SELECT owner_a.task_id FROM artifacts owner_a
        WHERE owner_a.type IN ('pr', 'branch-pushed')
          AND ${artifactHeadShaSql(sql`owner_a`)} = forge_ci_head_states.head_sha
          AND owner_a.ref_data->'repository'->>'forgeRepoId' = forge_ci_head_states.forge_repo_id
          AND (SELECT owner_t.project_id FROM tasks owner_t
            WHERE owner_t.id = owner_a.task_id LIMIT 1) = ANY(forge_ci_head_states.project_ids)`;
}

/** A shared head is closed only when every linked task is; an ownerless head (NULL) is not. */
function forgeCiHeadOwnersClosedSql(): SQL<boolean> {
  return sql<boolean>`((SELECT bool_and(owner_ts.phase = 'closed') FROM (
      ${forgeCiHeadOwnerLinksSql()}
    ) owner_links
    CROSS JOIN LATERAL (SELECT ts.phase FROM task_states ts
      WHERE ts.task_id = owner_links.task_id LIMIT 1) owner_ts) IS TRUE)`;
}

/** The `forge_ci_head_states` row in scope links at least one task. */
export function forgeCiHeadHasOwnerSql(): SQL<boolean> {
  const livePending = liveCiAttemptSql(
    {
      taskId: sql`owner_pa->>'taskId'`,
      attemptId: sql`owner_pa->>'attemptId'`,
      projectId: sql`owner_pa->>'projectId'`,
    },
    sql`forge_ci_head_states.head_sha`,
  );
  return sql<boolean>`EXISTS (${forgeCiHeadOwnerLinksSql(sql`WHERE ${livePending}`)})`;
}

/** Frozen request owners, independent of the current credential or runtime. */
export function liveRequestOwnerSql(i: SQL): SQL<boolean> {
  const sha = sql`${i}.payload->>'sha'`;
  return sql<boolean>`(
    (${i}.payload->>'artifactId' IS NULL OR EXISTS (
      SELECT 1 FROM artifacts pr WHERE pr.task_id = ${i}.task_id AND pr.type = 'pr'
        AND pr.id = ${i}.payload->>'artifactId' AND ${artifactHeadShaSql(sql`pr`)} = ${sha}
    )) AND
    (${i}.payload->>'designationId' IS NULL OR EXISTS (
      SELECT 1 FROM result_attempt_publications rp
      WHERE rp.id = ${i}.payload->>'designationId' AND rp.task_id = ${i}.task_id
        AND rp.submitted_head_sha = ${sha}
        AND ${liveCiAttemptSql(
          {
            attemptId: sql`rp.attempt_id`,
            taskId: sql`rp.task_id`,
            projectId: sql`rp.project_id`,
          },
          sha,
        )}
    ))
  )`;
}

/** Lowercased head of a `pr` or `branch-pushed` artifact; matches `artifacts_forge_head_sha_idx`. */
export function artifactHeadShaSql(alias: SQL): SQL {
  return sql`lower(CASE WHEN ${alias}.type = 'pr' THEN ${alias}.ref_data->>'headSha' ELSE ${alias}.ref_data->>'sha' END)`;
}

/**
 * A closed task's pending receipt gets one revival of its reconcile: once its repair
 * episode has started (or a matched receipt's episode is exhausted) the receipt is
 * fenced. Retirement keeps the retry columns, so the fence survives any re-arm, and
 * retention settles a fenced pending receipt.
 */
function providerReceiptOwnersClosedSql(): SQL<boolean> {
  return sql<boolean>`(${closedTaskSql(sql`provider_event_receipts.task_id`)}
    AND (provider_event_receipts.repair_retry_last_error = 'retry_exhausted_24h'
      OR (provider_event_receipts.resolution = 'pending'
        AND provider_event_receipts.repair_retry_first_failed_at IS NOT NULL)))`;
}

/** Row-side twin of the receipt fence in `providerReceiptOwnersClosedSql` (task closure checked separately). */
export function closedTaskReceiptFenced(receipt: {
  resolution: string;
  repairRetryLastError: string | null;
  repairRetryFirstFailedAt: Date | null;
}): boolean {
  return (
    receipt.repairRetryLastError === "retry_exhausted_24h" ||
    (receipt.resolution === "pending" && receipt.repairRetryFirstFailedAt !== null)
  );
}

const OWNERS_CLOSED: Record<string, () => SQL<boolean>> = {
  forge_ci_head_states: forgeCiHeadOwnersClosedSql,
  artifacts: () => closedTaskSql(sql`artifacts.task_id`),
  provider_event_receipts: providerReceiptOwnersClosedSql,
};

/** True (never NULL) when every owner of the row is a closed task; `null` for tables without owners. */
export function dueOwnersClosedSql(table: string): SQL<boolean> | null {
  const owners = OWNERS_CLOSED[table];
  return owners ? sql<boolean>`((${owners()}) IS TRUE)` : null;
}
