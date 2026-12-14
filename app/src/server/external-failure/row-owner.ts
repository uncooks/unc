/* eslint-disable unc/no-owner-write-outside-task-boundary -- This helper accepts only the explicit non-task leaf owner allowlist. */
import { and, eq, getColumns, inArray, getTableName, sql, type SQL } from "drizzle-orm";
import type { PgColumn, PgTable, PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { registerExternalWorkKind, type ExternalCause, type BlockedExternalWork } from "./registry";
import { linkBlockedWork } from "./cause";
import { lockOwnersSkipLocked, markUnblockPending } from "./locking";

/** Leaf-only owners: do not use for task-owned work requiring a logical owner prefix. */
export function registerExternalRowOwner<T extends PgTable>(input: {
  kind: string;
  table: T;
  id: PgColumn;
  ownerKind: string;
  error: PgColumn;
  match(cause: ExternalCause): SQL;
  eligible: SQL;
  reviveEligible?: SQL;
  settle: PgUpdateSetSource<T>;
  revive: PgUpdateSetSource<T>;
}) {
  const table: PgTable = input.table;
  if (
    !["file_blobs", "email_outbox", "user_notifications", "integration_oauth_tokens"].includes(
      getTableName(table),
    )
  )
    throw new Error("Unsupported external leaf owner");
  const idKey = Object.entries(getColumns(table)).find(([, col]) => col === input.id)?.[0];
  if (!idKey) throw new Error("External owner id missing");
  const revive = (tx: AppDbOrTx, ids: string[]) =>
    tx
      .update(input.table)
      .set(input.revive)
      .where(
        and(
          inArray(input.id, ids),
          // Eligibility belongs to already-locked exact owners, not discovery.
          sql`(SELECT (${and(eq(input.error, "external_cause_blocked"), input.reviveEligible)})) IS TRUE`,
        ),
      );
  const lock = async (
    tx: Parameters<typeof lockOwnersSkipLocked>[0],
    links: readonly BlockedExternalWork[],
  ) => {
    const owned = links.filter((link) => link.workKind === input.ownerKind);
    const present = owned.length
      ? await tx
          .select()
          .from(table)
          .where(
            inArray(
              input.id,
              owned.map((link) => link.workId),
            ),
          )
      : [];
    const existing = new Set(present.map((row) => String(row[idKey])));
    const result = await lockOwnersSkipLocked(
      tx,
      table,
      owned.map((link) => link.workId),
      { idColumn: input.id },
    );
    return {
      locked: owned.filter(
        (link) => result.locked.includes(link.workId) || !existing.has(link.workId),
      ),
      skipped: owned.filter(
        (link) => existing.has(link.workId) && !result.locked.includes(link.workId),
      ),
    };
  };
  registerExternalWorkKind(input.kind, {
    settleOutstanding: async (tx, cause) => {
      const rows = await tx.select().from(table).where(input.match(cause));
      for (const row of rows)
        await linkBlockedWork(
          tx,
          cause.id,
          { workKind: input.ownerKind, workId: String(row[idKey]) },
          new Date(),
        );
      const ids = rows.map((row) => String(row[idKey]));
      const { locked } = await lockOwnersSkipLocked(tx, table, ids, { idColumn: input.id });
      if (locked.length)
        await tx
          .update(input.table)
          .set(input.settle)
          .where(and(input.match(cause), input.eligible, inArray(input.id, locked)));
    },
    unblock: async (tx, links) => {
      const result = await lock(tx, links);
      await markUnblockPending(tx, result.skipped);
      const ids = result.locked.map((link) => link.workId);
      if (ids.length) await revive(tx, ids);
    },
    lockUnblockOwners: lock,
  });
  return revive;
}
