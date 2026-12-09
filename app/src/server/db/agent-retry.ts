/**
 * Quota marker, enabled-retry and task-health predicates shared by SQL and TS.
 * A retained reset marker with reason NULL represents a legacy quota park.
 * Every current writer records a reason, so both forms remain readable.
 */

import { eq, sql, type SQL } from "drizzle-orm";
import { agents, projects, tasks } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Postgres identifiers this module is willing to interpolate. */
const ALIAS_PATTERN = /^[a-z_][a-z0-9_]*$/;

function qualify(alias: string, column: string): SQL {
  if (!ALIAS_PATTERN.test(alias)) {
    throw new Error(`agent-retry: refusing to interpolate alias ${JSON.stringify(alias)}`);
  }
  return sql.raw(`${alias}.${column}`);
}

/** All quota readers include the legacy NULL reason. */
function quotaReasonSql(alias: string): SQL {
  return sql`(${qualify(alias, "retry_reason")} = 'quota_exceeded' OR ${qualify(alias, "retry_reason")} IS NULL)`;
}

/**
 * A quota park is blocking capacity or the UI **right now**.
 *
 * Shared by runtime capacity and the quota-paused owner fact.
 * A reset time that has passed blocks nothing — the resume pass owns that row.
 *
 * `now` is a `Date` binding at most sites and `sql\`now()\`` where the predicate
 * is a correlated subquery evaluated per row.
 */
export function isQuotaBlockingNowSql(alias: string, now: Date | SQL): SQL {
  const marker = qualify(alias, "retry_not_before");
  const clock = now instanceof Date ? sql`${now}::timestamptz` : now;
  return sql`(${marker} IS NOT NULL AND ${marker} > ${clock} AND ${quotaReasonSql(alias)})`;
}

/** A retained quota reset fact, including reset times that have passed. */
export function hasQuotaMarkerSql(alias: string): SQL {
  return sql`(${qualify(alias, "retry_not_before")} IS NOT NULL AND ${quotaReasonSql(alias)})`;
}

/** Project policy read shared by candidate, deadline and health SQL. */
export function quotaAutoResumeForProjectSql(projectId: SQL): SQL {
  return sql`coalesce((SELECT quota_policy.auto_resume_on_quota FROM projects quota_policy WHERE quota_policy.id = ${projectId}), false)`;
}

/** Non-quota retries always retain their recovery owner. */
export function isRetryEnabledSql(alias: string, autoResumeOnQuota: boolean | SQL): SQL {
  return sql`(NOT ${hasQuotaMarkerSql(alias)} OR ${autoResumeOnQuota})`;
}

export function hasQuotaMarker(
  row: Pick<typeof agents.$inferSelect, "retryNotBefore" | "retryReason">,
): boolean {
  return (
    row.retryNotBefore !== null &&
    (row.retryReason === "quota_exceeded" || row.retryReason === null)
  );
}

/** Read policy on the target agent's task, including foreign-task inputs. */
export async function quotaAutoResumeForAgent(
  db: AppDbOrTx,
  agent: Pick<typeof agents.$inferSelect, "taskId" | "retryNotBefore" | "retryReason">,
): Promise<boolean> {
  if (!hasQuotaMarker(agent)) return true;
  const [policy] = await db
    .select({ enabled: projects.autoResumeOnQuota })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, agent.taskId))
    .limit(1);
  return policy?.enabled ?? false;
}

export function isRetryEnabled(
  row: Pick<typeof agents.$inferSelect, "retryNotBefore" | "retryReason">,
  autoResumeOnQuota: boolean,
): boolean {
  return !hasQuotaMarker(row) || autoResumeOnQuota;
}

/** A disabled quota park needs user recovery even while retaining its reset fact. */
export function isErroredWithoutEnabledRetrySql(
  alias: string,
  autoResumeOnQuota: boolean | SQL,
): SQL {
  const state = qualify(alias, "state");
  return sql`((${state} = 'errored' AND ${qualify(alias, "retry_not_before")} IS NULL)
    OR (${state} IN ('errored', 'unknown') AND ${hasQuotaMarkerSql(alias)} AND NOT ${autoResumeOnQuota}))`;
}

export function isErroredWithoutEnabledRetry(
  row: Pick<typeof agents.$inferSelect, "state" | "retryNotBefore" | "retryReason">,
  autoResumeOnQuota: boolean,
): boolean {
  return (
    (row.state === "errored" && row.retryNotBefore === null) ||
    ((row.state === "errored" || row.state === "unknown") &&
      hasQuotaMarker(row) &&
      !autoResumeOnQuota)
  );
}

/** Column alias for the `agents` table when it is queried unaliased. */
export const AGENTS_SQL_ALIAS = "agents";

/**
 * TypeScript twin of {@link isQuotaBlockingNowSql}, for the one reader that
 * evaluates the predicate over an already-fetched row rather than in SQL: the
 * `quotaBlocked` owner fact in `task-state/owners.ts`, which feeds
 * `mode: quota_paused`. Same three clauses, same legacy NULL arm.
 */
export function isQuotaBlockingNow(
  row: Pick<typeof agents.$inferSelect, "retryNotBefore" | "retryReason">,
  nowMs: number,
): boolean {
  if (row.retryNotBefore === null || row.retryNotBefore.getTime() <= nowMs) return false;
  return row.retryReason === "quota_exceeded" || row.retryReason === null;
}

/**
 * What the two retry columns become when the agent's PROCESS is lost.
 *
 * Two callers, both in `server/runtime/signals.ts`: the `AgentExited` handler
 * and `handleRuntimeSocketClosed`. They are the same decision and they used to
 * be two copies of it, which is how the socket-close path came to skip the
 * columns entirely and strand a row.
 *
 * A non-quota marker is normally dropped on unexpected process loss, which
 * hands the dead row to reconnect recovery. The scheduler's deliberate retry
 * replacement flow is the exception at its signal writer: any durable stop for
 * that exact process retains the marker through AgentExited, and the retry scan
 * owns the unknown row once the old process is gone.
 *
 * A quota park is KEPT, and so is a legacy reason-NULL one, which is quota by
 * definition. There the unexpired marker IS the reconnect fence: clear it and a
 * quota-parked worker whose process happened to die is eligible on the very
 * next reconnect, sent straight back at a provider still saying no.
 */
export function retryMarkerAfterProcessLoss(
  row: Pick<typeof agents.$inferSelect, "retryNotBefore" | "retryReason">,
): Pick<typeof agents.$inferSelect, "retryNotBefore" | "retryReason"> {
  const quotaPark = row.retryReason === "quota_exceeded" || row.retryReason === null;
  return quotaPark
    ? { retryNotBefore: row.retryNotBefore, retryReason: row.retryReason }
    : { retryNotBefore: null, retryReason: null };
}
