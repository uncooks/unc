import { and, eq, getColumns, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  externalFailureBlockedWork as links,
  externalFailureCauses as causes,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { getTableName } from "drizzle-orm";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { BlockedExternalWork } from "./registry";

/** Non-waiting lock of one owner-prefix level. Call once per level, in its canonical order. */
export async function lockOwnersSkipLocked(
  tx: AppDbOrTx,
  table: PgTable,
  ids: readonly string[],
  options: { idColumn?: PgColumn; rowLock?: "update" | "no key update" | "share" } = {},
): Promise<{ locked: string[]; skipped: string[] }> {
  const ordered = [...new Set(ids)].sort();
  if (!ordered.length) return { locked: [], skipped: [] };
  const id = options.idColumn ?? getColumns(table).id;
  if (!id) throw new Error("External owner requires an id column");
  const mode = options.rowLock ?? (getTableName(table) === "tasks" ? TASK_ROW_LOCK : "update");
  const rows = await tx.execute<{ id: string | number }>(sql`SELECT ${id} AS id FROM ${table}
    WHERE ${id} IN (${sql.join(
      ordered.map((value) => sql`${value}`),
      sql`, `,
    )}) ORDER BY ${id}
    ${mode === "share" ? sql`FOR SHARE` : mode === "no key update" ? sql`FOR NO KEY UPDATE` : sql`FOR UPDATE`} SKIP LOCKED`);
  const locked = rows.rows.map((row) => String(row.id));
  const found = new Set(locked);
  return { locked, skipped: ordered.filter((id) => !found.has(id)) };
}

export function blockedWorkIdentity(
  link: Pick<BlockedExternalWork, "causeId" | "workKind" | "workId">,
) {
  return and(
    eq(links.causeId, link.causeId),
    eq(links.workKind, link.workKind),
    eq(links.workId, link.workId),
  );
}

/** Cause-first unblock hooks retain skipped owners for the socket-free owner-first sweep. */
export async function markUnblockPending(
  tx: AppDbOrTx,
  pending: readonly BlockedExternalWork[],
  now?: Date,
): Promise<void> {
  if (!pending.length) return;
  const at = await dueWorkTime(tx, now);
  for (const link of pending) {
    await tx
      .update(links)
      .set({
        unblockPendingAt: at,
        unblockEpisode: sql`(SELECT ${causes.episode} FROM ${causes} WHERE ${causes.id} = ${link.causeId})`,
      })
      .where(blockedWorkIdentity(link));
  }
}
