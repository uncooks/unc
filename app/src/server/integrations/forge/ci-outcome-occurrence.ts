import { forgeCiHeadStates, integrationInbox } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { forgeCiPayloadSchema } from "./contracts";
import { and, eq, sql } from "drizzle-orm";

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

/** An unmarked occurrence proves only its own generation. */
export async function pinnedEpisodeStart(tx: Tx, row: ForgeCiHeadState) {
  const [current] = await tx
    .select({ payload: integrationInbox.payload })
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, row.accountId),
        eq(integrationInbox.provider, row.provider),
        eq(integrationInbox.occurrenceId, ciOutcomeOccurrenceId(row, row.generation)),
      ),
    );
  const receipt = forgeCiPayloadSchema.safeParse(current?.payload);
  const mark = receipt.data?.settlement;
  return mark?.headStateId === row.id &&
    mark.generation === row.generation &&
    mark.episodeStart &&
    mark.episodeStart <= row.generation
    ? mark.episodeStart
    : row.generation;
}
