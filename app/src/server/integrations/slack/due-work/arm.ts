import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dbNow } from "@/server/db/sql-clock";
import { accountIntegrations, documentSyncDrains, projectIntegrations } from "@/server/db/schema";
import { writeDocumentSyncDemand } from "./document-sync-collection";
export { flushDocumentSyncDrains } from "./document-sync-collection";

export type SlackDueAt = Date | SQL;
const deadline = (dueAt?: SlackDueAt): SQL =>
  dueAt instanceof Date ? sql`${dueAt}::timestamptz` : (dueAt ?? dbNow());

const cancelDeadline = sql`NULL::timestamptz`;

function producer<K extends string>(table: PgTable, id: PgColumn, due: PgColumn, key: K) {
  const values = (dueAt?: SlackDueAt): Record<K, SQL> =>
    ({ [key]: mergeDueDemandForColumn(due, deadline(dueAt)) }) as Record<K, SQL>;
  const write = async (
    tx: AppDbOrTx,
    ids: readonly string[],
    at: SQL,
    merge: boolean,
  ): Promise<void> => {
    if (ids.length === 0) return;
    const next = !merge && at === cancelDeadline ? at : mergeDueDemandForColumn(due, at, !merge);
    // Every producer locks its owner so the deadline expression sees a concurrent claim commit.
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Producer helpers update only due metadata; owner mutations merge values into their existing UPDATE.
    await tx.execute(sql`UPDATE ${table} SET ${sql.identifier(due.name)} = ${next}
      WHERE ${id} IN (${sql.join(
        [...new Set(ids)].map((ownerId) => sql`${ownerId}`),
        sql`, `,
      )})`);
  };
  return {
    values,
    arm: (tx: AppDbOrTx, ids: readonly string[], dueAt?: SlackDueAt) =>
      write(tx, ids, deadline(dueAt), true),
    cancel: (tx: AppDbOrTx, ids: readonly string[]) => write(tx, ids, cancelDeadline, false),
    replace: (tx: AppDbOrTx, ids: readonly string[], dueAt: SlackDueAt) =>
      write(tx, ids, deadline(dueAt), false),
  };
}

export const {
  values: rosterScanDueValues,
  arm: armRosterScan,
  cancel: cancelRosterScan,
  replace: replaceRosterScan,
} = producer(
  accountIntegrations,
  accountIntegrations.id,
  accountIntegrations.rosterScanDueAt,
  "rosterScanDueAt",
);

export const {
  values: bindingTeardownDueValues,
  arm: armBindingTeardown,
  cancel: cancelBindingTeardown,
  replace: replaceBindingTeardown,
} = producer(
  projectIntegrations,
  projectIntegrations.id,
  projectIntegrations.teardownNextAttemptAt,
  "teardownNextAttemptAt",
);

export const {
  values: installationTeardownDueValues,
  arm: armInstallationTeardown,
  cancel: cancelInstallationTeardown,
  replace: replaceInstallationTeardown,
} = producer(
  accountIntegrations,
  accountIntegrations.id,
  accountIntegrations.teardownNextAttemptAt,
  "teardownNextAttemptAt",
);

export const canvasSyncDrainDueValues = producer(
  documentSyncDrains,
  documentSyncDrains.documentId,
  documentSyncDrains.dueAt,
  "dueAt",
).values;
export const armCanvasSyncDrain = (
  tx: AppDbOrTx,
  ids: readonly string[],
  dueAt?: SlackDueAt,
): Promise<void> => writeDocumentSyncDemand(tx, ids, deadline(dueAt));
export const cancelCanvasSyncDrain = (tx: AppDbOrTx, ids: readonly string[]): Promise<void> =>
  writeDocumentSyncDemand(tx, ids, sql`NULL::timestamptz`, true);
export const replaceCanvasSyncDrain = (
  tx: AppDbOrTx,
  ids: readonly string[],
  dueAt: SlackDueAt,
): Promise<void> => writeDocumentSyncDemand(tx, ids, deadline(dueAt), true);
