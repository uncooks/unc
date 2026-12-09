import { and, asc, eq, gt } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { events } from "@/server/db/schema";

/** Rows per keyset page. Bounds peak memory without making the scan chatty. */
const PAGE_SIZE = 1000;

/**
 * Stream one agent's entire event feed as NDJSON, one raw DB row per line.
 *
 * This is the archive format for the unified session export, and it is
 * deliberately LOSSLESS in three ways that the transcript-replay query
 * (`task.loadPreviousSession`) is not:
 *
 *  - **No verbosity filter.** The chat hides low-signal rows; an archive must
 *    not.
 *  - **No `ConversationReset` floor and no row cap.** Replay scopes itself to
 *    one session and stops at 2000 rows because it is filling a viewport. An
 *    export wants every row the agent ever produced.
 *  - **No `uiEventWireFromRowOrNull`.** That helper exists to DROP rows the
 *    strict wire schema rejects, so one unrenderable row degrades the
 *    transcript instead of blanking it. Dropping rows is exactly wrong here:
 *    the rows most likely to fail wire validation (old shapes, since-removed
 *    enum members) are the ones an archive is most valuable for. The raw
 *    `payload` jsonb goes out as stored.
 *
 * Keyset-paged on `events.id` rather than OFFSET: ids are ULIDs, so
 * lexicographic order IS insertion order, and `gt(id, cursor)` rides the
 * `events_task_id_idx` without re-scanning skipped rows. Concurrent inserts
 * during the walk simply appear at the end, which is correct for an append-only
 * feed.
 *
 * Yields chunks that are already newline-terminated, so a caller can enqueue
 * them straight into a `ReadableStream` without further framing.
 */
export async function* agentEventRowsNdjson(
  db: AppDb,
  taskId: string,
  agentId: number,
): AsyncGenerator<string, void, undefined> {
  let cursor: string | null = null;

  for (;;) {
    const where = [eq(events.taskId, taskId), eq(events.agentId, agentId)];
    if (cursor !== null) where.push(gt(events.id, cursor));

    const rows = await db
      .select()
      .from(events)
      .where(and(...where))
      .orderBy(asc(events.id))
      .limit(PAGE_SIZE);

    if (rows.length === 0) return;

    for (const row of rows) {
      yield JSON.stringify(row) + "\n";
    }

    // Short page ⇒ the table is exhausted; skip the extra round trip that would
    // return zero rows.
    if (rows.length < PAGE_SIZE) return;
    cursor = rows[rows.length - 1]?.id ?? null;
    if (cursor === null) return;
  }
}
