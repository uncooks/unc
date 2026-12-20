import { sql, type SQL } from "drizzle-orm";
import { effectiveDueAtSql } from "@/server/db/effective-due";

export type HookWorkTable = "project_hook_cleanups" | "project_hook_reconciles";

/** Keep each disjoint range usable by its partial index, including on an exact owner recheck. */
export function remoteHookReachRanges(table: HookWorkTable, clock: SQL, alias: string = table) {
  const column = (name: string) => sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
  const dueAt = column("due_at");
  const claimUntil = column("claim_until");
  const completed =
    table === "project_hook_cleanups" ? sql`${column("completed_at")} IS NULL` : sql`true`;
  const eligible = sql`${completed} AND ${column("retry_gave_up_at")} IS NULL
    ${table === "project_hook_cleanups" ? sql`AND ${column("retry_last_error")} IS DISTINCT FROM 'deletion_dispatch_unknown'` : sql.empty()}`;
  const dispatchLease = column("provider_dispatch_lease_until");
  const retry = column("retry_not_before");
  const due = sql`${dueAt} IS NOT NULL AND ${effectiveDueAtSql(dueAt, retry)} <= ${clock}
    ${
      table === "project_hook_cleanups"
        ? sql`AND (${dispatchLease} IS NULL OR ${dispatchLease} <= ${clock})
        AND coalesce(${retry}, '-infinity'::timestamptz) <= ${clock}`
        : sql.empty()
    }`;
  return {
    ready: sql`${column("claim_token")} IS NULL AND ${due} AND ${eligible}`,
    expired: sql`${claimUntil} <= ${clock} AND ${due} AND ${eligible}`,
    live: sql`${claimUntil} > ${clock} AND ${eligible}`,
    busy: sql`${claimUntil} > ${clock} AND ${completed}`,
  };
}
