import { adoptedGitlabMrHostSql } from "@/server/engine/results/pinned-pr-key";
import { liveCiAttemptForOpenTaskSql } from "@/server/integrations/forge/ci-attempt-liveness";
import { loopHeadSql } from "@/server/integrations/forge/ci-loop-heads";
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
 */
function forgeCiHeadOwnerLinksSql(): SQL {
  return sql`SELECT owner_pa->>'taskId' AS task_id
        FROM jsonb_array_elements(forge_ci_head_states.pending_attempts) owner_pa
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

/**
 * A shared head is closed only when every linked task is; an ownerless head (NULL) is not.
 * A create loop still reads a commit whose tasks all closed, such as a fast-forwarded one.
 */
function forgeCiHeadOwnersClosedSql(): SQL<boolean> {
  return sql<boolean>`((SELECT bool_and(owner_ts.phase = 'closed') FROM (
      ${forgeCiHeadOwnerLinksSql()}
    ) owner_links
    CROSS JOIN LATERAL (SELECT ts.phase FROM task_states ts
      WHERE ts.task_id = owner_links.task_id LIMIT 1) owner_ts) IS TRUE
    AND NOT ${loopHeadSql(sql`forge_ci_head_states`)})`;
}

/** Frozen request owners, independent of the current credential or runtime.
 * Task projections supply rt (task), rm (attached remote) and the phase check
 * inside the request lookup. The matching publication proves the attempt's
 * head; ci_open checks the submitted attempt independently of the candidate.
 * Linked handoffs cannot use an artifact owner.
 */
export function liveRequestOwnerSql(i: SQL, projection?: "linked" | "review"): SQL<boolean> {
  const r = sql`${i}.payload`;
  const sha = sql`${r}->>'sha'`;
  const linked = sql`publication.id IS NOT NULL AND lower(rt.code_target_remote_head_sha)=${sha}
        AND rt.code_target->>'branch'=${r}->>'branch' AND rt.code_target->>'baseBranch'=rt.base_branch
        AND rt.code_target#>>'{repository,forgeRepoId}'=rm.forge_repo_id
        AND EXISTS (SELECT 1 FROM (
          SELECT * FROM integration_inbox_deliveries WHERE id=rt.inbox_delivery_id LIMIT 1
        ) link
        WHERE link.task_id=rt.id AND link.status='settled' AND link.decision='created'
          AND (SELECT src.payload#>>'{target,number}' FROM integration_inbox src
            WHERE src.id=link.inbox_id LIMIT 1)=${r}->>'number' OFFSET 0)`;
  // A publication replaces just its matching artifact poll. Do not copy
  // a changed task base into an adopted request without provider evidence.
  // OFFSET 0 plans each nested EXISTS once, not also as a hashed subplan.
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${
      projection
        ? sql`(SELECT 1) request_seed`
        : sql`tasks rt
    JOIN task_states rs ON rs.task_id=rt.id AND rs.phase<>'closed'
    JOIN project_git_remotes rm ON rm.id=rt.remote_id AND rm.project_id=rt.project_id`
    }
    LEFT JOIN LATERAL (
      SELECT rp.id,rp.base_branch FROM result_attempt_publications rp
      WHERE rp.task_id=rt.id AND rp.project_id=rt.project_id AND rp.provider=rm.git_provider
        AND rp.submitted_head_sha=${sha} AND rp.head_branch=${r}->>'branch'
        AND rp.provider_pull_request_number::text=${r}->>'number'
        AND rp.provider_pull_request_id=${r}->>'requestId'
        AND rp.provider_pull_request_url=${r}->>'url'
        AND ${
          projection
            ? sql`rp.attempt_id=(SELECT current_attempt_id FROM ci_open WHERE submitted)`
            : liveCiAttemptForOpenTaskSql(sql`rp.attempt_id`, sql`rt.id`, sha)
        }
      OFFSET 0
    ) publication ON true
    WHERE rt.id=${i}.task_id AND rt.id=${r}->>'taskId' AND rt.project_id=${r}->>'projectId'
      AND rt.base_branch=${r}->>'base' AND rm.id=${r}->>'remoteId'
      AND rm.state='attached' AND rm.forge_repo_id=${r}->>'repoId'
      AND rm.account_id=${i}.account_id AND rm.git_provider=${i}.provider
      AND publication.id IS NOT DISTINCT FROM (${r}->>'designationId')
      AND (publication.id IS NULL OR publication.base_branch=rt.base_branch)
      AND ${
        projection === "linked"
          ? sql`(${r}->>'artifactId' IS NULL AND ${linked})`
          : sql`CASE WHEN ${r}->>'artifactId' IS NULL THEN ${linked}
      ELSE EXISTS (
        SELECT 1 FROM (
          SELECT * FROM artifacts WHERE id=${r}->>'artifactId' AND task_id=rt.id LIMIT 1
        ) pr WHERE pr.project_id=rt.project_id
          AND pr.type='pr' AND ${artifactHeadShaSql(sql`pr`)}=${sha}
          AND pr.pr_number::text=${r}->>'number' AND pr.pr_url=${r}->>'url'
          AND pr.ref_data->>'providerId'=${r}->>'requestId' AND pr.ref_data->>'headBranch'=${r}->>'branch'
          AND pr.ref_data#>>'{repository,forgeRepoId}'=rm.forge_repo_id
          AND pr.ref_data#>>'{repository,provider}'=rm.git_provider
          AND (pr.ref_data#>>'{repository,host}'=split_part(rm.origin,'://',2) OR ${adoptedGitlabMrHostSql(sql`pr`, projection ? sql`rt` : undefined)}=split_part(rm.origin,'://',2))
          AND coalesce(pr.ref_data->>'providerTargetBranch',rt.base_branch)=rt.base_branch
          AND (publication.id IS NOT NULL OR rt.base_branch=coalesce(pr.ref_data->>'providerTargetBranch',(
            SELECT CASE WHEN count(DISTINCT op.pr_evidence->>'baseBranch')=1 THEN min(op.pr_evidence->>'baseBranch') END
            FROM forge_self_operations op
            WHERE op.task_id=rt.id AND op.account_id=rm.account_id AND op.provider=rm.git_provider
              AND op.host=pr.ref_data#>>'{repository,host}' AND op.repo_id=rm.forge_repo_id
              AND op.kind IN ('pr_open','pr_adopt') AND op.target=${r}->>'branch'
              AND op.pr_evidence->>'completedAt' IS NOT NULL
              AND op.pr_evidence->>'projectId'=rt.project_id AND op.pr_evidence->>'repoUrl'=rm.repo_url
              AND op.pr_evidence->>'headBranch'=op.target
              AND op.pr_evidence#>>'{request,id}'=${r}->>'requestId'
              AND op.pr_evidence#>>'{request,number}'=${r}->>'number'
              AND op.pr_evidence#>>'{request,url}'=${r}->>'url'
              AND op.pr_evidence#>>'{request,sourceRepositoryId}'=rm.forge_repo_id
              AND op.pr_evidence#>>'{request,targetRepositoryId}'=rm.forge_repo_id
          )))
        OFFSET 0
      ) END`
      }
    OFFSET 0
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
