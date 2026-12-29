import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { sql, type SQL } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dbNow } from "@/server/db/sql-clock";
import { accountIntegrations } from "@/server/db/schema";
import { writeDocumentSyncDemand } from "./document-sync-collection";
export { flushDocumentSyncDrains } from "./document-sync-collection";

export type SlackDueAt = Date | SQL;
const deadline = (dueAt?: SlackDueAt): SQL =>
  dueAt instanceof Date ? sql`${dueAt}::timestamptz` : (dueAt ?? dbNow());

export async function armRosterScan(
  tx: AppDbOrTx,
  ids: readonly string[],
  dueAt?: SlackDueAt,
): Promise<void> {
  if (ids.length === 0) return;
  const due = accountIntegrations.rosterScanDueAt;
  const next = mergeDueDemandForColumn(due, deadline(dueAt));
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- This producer updates only due metadata.
  await tx.execute(sql`UPDATE ${accountIntegrations} SET ${sql.identifier(due.name)} = ${next}
    WHERE ${accountIntegrations.id} IN (${sql.join(
      [...new Set(ids)].map((ownerId) => sql`${ownerId}`),
      sql`, `,
    )})`);
}

export const armCanvasSyncDrain = (
  tx: AppDbOrTx,
  ids: readonly string[],
  dueAt?: SlackDueAt,
): Promise<void> => writeDocumentSyncDemand(tx, ids, deadline(dueAt));
