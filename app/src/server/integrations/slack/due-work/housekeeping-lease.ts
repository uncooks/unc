import { sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { renewDueRowLease, type DueRowColumns } from "@/server/scheduler/due-work";

export const SLACK_HOUSEKEEPING_LEASE_MS = 300_000;
export class SlackHousekeepingLeaseLostError extends Error {}
export interface SlackHousekeepingLease {
  token: string;
  beforeAttempt: () => Promise<void>;
  assert: (tx: AppDbOrTx) => Promise<void>;
}

/** Owner mutations validate ownership while holding the same row lock as producers. */
export function housekeepingLease<T extends PgTable>(
  db: AppDb,
  columns: DueRowColumns<T>,
  id: string,
  token: string,
  now?: () => Date,
): SlackHousekeepingLease {
  return {
    token,
    beforeAttempt: async () => {
      if (!(await renewDueRowLease(db, columns, id, token, SLACK_HOUSEKEEPING_LEASE_MS, now?.())))
        throw new SlackHousekeepingLeaseLostError("Slack housekeeping lease lost");
    },
    assert: async (tx) => {
      const clock = now ? sql`${now()}::timestamptz` : dbNow();
      const owned = await tx.execute(sql`SELECT ${columns.idColumn} FROM ${columns.table}
        WHERE ${columns.idColumn} = ${id} AND ${columns.claimTokenColumn} = ${token}
          AND ${columns.claimUntilColumn} > ${clock} FOR UPDATE`);
      if (owned.rows.length !== 1)
        throw new SlackHousekeepingLeaseLostError("Slack housekeeping lease lost");
    },
  };
}
