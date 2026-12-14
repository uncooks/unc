import { sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgUpdateSetSource } from "drizzle-orm/pg-core";
import { agents } from "@/server/db/schema";
import { mergeDueDemandForColumn } from "./retry-demand";
import { dbNow } from "@/server/db/sql-clock";

type OccurrenceChanges = Pick<
  PgUpdateSetSource<typeof agents>,
  | "executionGeneration"
  | "intentionalStopAt"
  | "validatorRecycleToken"
  | "validatorRecycleStopConfirmedAt"
>;

/** Owner writes start an episode only when the process generation or stop markers change. */
export function strandedRepairEpisodeValues(changes: OccurrenceChanges) {
  const predicates: SQL[] = [];
  for (const key of [
    "executionGeneration",
    "intentionalStopAt",
    "validatorRecycleToken",
    "validatorRecycleStopConfirmedAt",
  ] as const) {
    if (changes[key] !== undefined)
      predicates.push(sql`${agents[key]} IS DISTINCT FROM ${changes[key]}`);
  }
  if (predicates.length === 0) return {};
  const changed = sql`(${sql.join(predicates, sql` OR `)})`;
  const reset = (column: PgColumn, value: SQL) =>
    sql`CASE WHEN ${changed} THEN ${value} ELSE ${column} END`;
  return {
    strandedRepairAt: sql`CASE WHEN ${changed} THEN ${dbNow()} ELSE ${mergeDueDemandForColumn(agents.strandedRepairAt, dbNow())} END`,
    strandedRepairRetryAttempts: reset(agents.strandedRepairRetryAttempts, sql`0`),
    strandedRepairRetryFirstFailedAt: reset(
      agents.strandedRepairRetryFirstFailedAt,
      sql`NULL::timestamptz`,
    ),
    strandedRepairRetryNotBefore: reset(
      agents.strandedRepairRetryNotBefore,
      sql`NULL::timestamptz`,
    ),
    strandedRepairRetryGaveUpAt: reset(agents.strandedRepairRetryGaveUpAt, sql`NULL::timestamptz`),
    strandedRepairRetryLastError: reset(agents.strandedRepairRetryLastError, sql`NULL::text`),
    strandedRepairClaimToken: reset(agents.strandedRepairClaimToken, sql`NULL::text`),
    strandedRepairClaimUntil: reset(agents.strandedRepairClaimUntil, sql`NULL::timestamptz`),
  };
}
