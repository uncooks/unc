import { forgeCiHeadStates, integrationInbox } from "@/server/db/schema";
import { sql } from "drizzle-orm";

type ForgeCiHeadState = typeof forgeCiHeadStates.$inferSelect;

export function legacyCiOutcomeOccurrenceId(row: ForgeCiHeadState, generation: number): string {
  return `ci-outcome:${row.host}:${row.forgeRepoId}:${row.headSha}:${generation}`;
}

export function ciOutcomeOccurrenceId(row: ForgeCiHeadState, generation: number): string {
  return `${legacyCiOutcomeOccurrenceId(row, generation)}:${row.id}`;
}

export function ciOutcomeOccurrenceSql(row: ForgeCiHeadState, generation: number) {
  return sql`(${integrationInbox.occurrenceId} = ${ciOutcomeOccurrenceId(row, generation)} OR
    (${integrationInbox.occurrenceId} = ${legacyCiOutcomeOccurrenceId(row, generation)}
      AND ${integrationInbox.createdAt} >= ${row.createdAt.toISOString()}::timestamptz))`;
}
