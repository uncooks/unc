import { and, count, eq, inArray, max, notInArray, or, sql, type SQL } from "drizzle-orm";

import type { getDb } from "@/server/db/client";
import { events } from "@/server/db/schema";

/**
 * Event types whose replay is thinned to the few rows per agent their UI folds
 * read — the newest row, except where noted.
 *
 * - `WorktreeChanged` is a full manifest of the uncommitted tree, re-emitted on
 *   every change at a ~5 s poll. Its only consumer,
 *   `latestWorktreeChangedFromUiEvents`, is a last-wins fold — every older row
 *   is decoded and thrown away. Before the bodies were dropped from it this was
 *   8.9 MB of an 11 MB catch-up on a real coding task.
 * - `ContextLength` / `TokenUsage` are cumulative gauges that NO client
 *   component reads off the event stream at all; the sidebar sources them from
 *   the `task.snapshot` `contextLength`/`usage` slices
 *   (`task-views.ts::loadLatestContextLengths`, `resolveUsageBundle`). They are
 *   collapsed rather than dropped outright so the wire stays a faithful (if
 *   thinned) prefix of the events table.
 * - `AgentStateChanged` is the one CONDITIONAL member: only its `working` rows
 *   collapse, and catch-up readers keep the few the working-activity fold
 *   needs. See {@link loadLatestWorkingAgentStateEventIds}.
 *
 * Collapsing happens in SQL so superseded rows never leave Postgres; the
 * unconditional pre-pass reads no payload, so fat rows are never
 * TOAST-detoasted. The persisted rows themselves are
 * untouched; this is a read-path filter, and both readers of the events table
 * that page over history apply it through {@link loadCollapsedReplayFilter}.
 */
export const COLLAPSED_LATEST_ONLY_EVENT_TYPES = [
  "WorktreeChanged",
  "ContextLength",
  "TokenUsage",
  "AgentStateChanged",
] as const;

/**
 * `max(id)` per `(eventType, agentId)` for the unconditionally-collapsible types
 * within `range`. Touches no `payload` column, so it stays cheap however fat
 * those rows are.
 *
 * `droppedCount` — how many collapsible rows the filter suppressed — rides along
 * from the same `GROUP BY` for free, and is the regression signal on the span:
 * if it sits at zero while `ws.catchup.bytes` climbs, some type OTHER than the
 * ones listed above has gone fat.
 */
async function loadLatestCollapsibleEventIds(
  db: ReturnType<typeof getDb>,
  taskId: string,
  range: SQL | undefined,
): Promise<{ keepIds: string[]; droppedCount: number }> {
  const rows = await db
    .select({ id: max(events.id), total: count() })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        notInArray(events.eventType, ["AgentStateChanged"]),
        inArray(events.eventType, [...COLLAPSED_LATEST_ONLY_EVENT_TYPES]),
        range,
      ),
    )
    .groupBy(events.eventType, events.agentId);
  return summarize(rows);
}

/**
 * Which `working` `AgentStateChanged` rows per agent a reader keeps.
 *
 * - `"status"` keeps what `latestWorkingActivityFromUiEvents` needs to fold the
 *   thinned range to the same snapshot as the full one. Every catch-up reader
 *   (the `/ws/ui` replay, an `?after=` resume, the journal warm-up) feeds that
 *   fold, which drives the status line's activity, stub word and counter.
 * - `"latest"` keeps only the newest row per agent. Previous-session history
 *   renders a finished transcript, never the live status line, and every extra
 *   row spends its row cap.
 */
export type WorkingRetention = "status" | "latest";

const hasWorkingActivity = sql`jsonb_typeof(${events.payload}->'state'->'activity') = 'object'`;

/**
 * The `working` `AgentStateChanged` rows per agent that survive the collapse.
 *
 * State-aware on purpose. The runtime emits one of these per tool call — ~80% of
 * a task's rows of this type — and the folds that read them
 * (`latestWorkingActivityFromUiEvents`, `latestAgentStateFromUiEvents`) resolve
 * most repeated `working` samples away. But a blanket newest-per-`(eventType,
 * agentId)` collapse would take the non-`working` rows with them, and
 * `chat-transcript-events.ts` renders a permanent error rail row for EVERY
 * `errored` state change. Collapsing by state instead — newest per `(agentId,
 * newState)` — has the same defect one level down: it keeps only the newest
 * `errored`. So only `working` rows collapse here, and every other state is
 * exempted outright by {@link nonWorkingAgentStateWhere}.
 *
 * `"status"` retention keeps, per agent, up to three rows:
 * - N, the newest row: the snapshot's `since`.
 * - A, the newest row carrying an activity. An activity row resets the fold, so
 *   nothing below it matters, and without it a bare N inherits the `held` tool
 *   of rows the client already holds below the range.
 * - R, the first row above A (the first in range when there is no A). The
 *   first bare row after a tool retracts it, and its id is `held.key`; bare
 *   rows after it only carry the hold forward, so dropping them changes nothing
 *   N does not supersede.
 * Surviving deltas, conversation resets and non-working states are never
 * collapsed, so every boundary that clears the fold stays in place between
 * those rows. R is the first eligible row: it becomes `held.key` only when the
 * fold actually retracts a holdable activity there.
 *
 * `payload->'state'->>'newState'` is the RAW runtime signal shape, which is what
 * `insertAgentSignalEventInTransaction` persists. `wireSignalShortFromPayload`
 * flattens it to a top-level `newState` on READ; there is no flat `newState` in
 * the payload column to key on.
 *
 * Unlike the helper above this does read `payload` — but these rows average
 * ~190 bytes, so they are never TOASTed and the read is inline.
 */
async function loadLatestWorkingAgentStateEventIds(
  db: ReturnType<typeof getDb>,
  taskId: string,
  range: SQL | undefined,
  retention: WorkingRetention,
): Promise<{ keepIds: string[]; droppedCount: number }> {
  const workingInRange = and(
    eq(events.taskId, taskId),
    eq(events.eventType, "AgentStateChanged"),
    sql`${events.payload}->'state'->>'newState' = 'working'`,
    range,
  );
  if (retention === "latest") {
    const rows = await db
      .select({ id: max(events.id), total: count() })
      .from(events)
      .where(workingInRange)
      .groupBy(events.agentId);
    return summarize(rows);
  }
  const working = db
    .select({
      agentId: events.agentId,
      id: events.id,
      lastActivityId: sql<
        string | null
      >`max(${events.id}) filter (where ${hasWorkingActivity}) over (partition by ${events.agentId})`.as(
        "last_activity_id",
      ),
    })
    .from(events)
    .where(workingInRange)
    .as("working");
  const rows = await db
    .select({
      newest: max(working.id),
      activity: max(working.lastActivityId),
      retraction: sql<
        string | null
      >`min(${working.id}) filter (where ${working.id} > coalesce(${working.lastActivityId}, ''))`,
      total: count(),
    })
    .from(working)
    .groupBy(working.agentId);
  const keepIds = new Set<string>();
  for (const row of rows) {
    for (const id of [row.newest, row.activity, row.retraction]) if (id) keepIds.add(id);
  }
  const total = rows.reduce((sum, r) => sum + r.total, 0);
  return { keepIds: [...keepIds], droppedCount: total - keepIds.size };
}

function summarize(rows: readonly { id: string | null; total: number }[]): {
  keepIds: string[];
  droppedCount: number;
} {
  const keepIds = rows.map((r) => r.id).filter((id): id is string => id !== null);
  const total = rows.reduce((sum, r) => sum + r.total, 0);
  return { keepIds, droppedCount: total - keepIds.length };
}

/**
 * Keeps every `AgentStateChanged` row that is NOT `working`, exempting it from
 * the collapse the type is otherwise subject to.
 *
 * `IS DISTINCT FROM` rather than `<> 'working'`, because `<>` against NULL
 * yields NULL and a `WHERE` reads that as false — a row with no
 * `state.newState` would be silently dropped instead of kept.
 *
 * Defensive rather than load-bearing today: every writer of this event type
 * (the runtime path and `appendAgentStateEvent`) emits the nested
 * `state: { newState }` shape, and a row without it fails `runtimeSignalSchema`
 * and is dropped by `uiEventWireFromRowOrNull` before it could reach a client
 * anyway. Kept because the correct operator costs nothing and the failure mode
 * of the wrong one is invisible.
 */
function nonWorkingAgentStateWhere(): SQL | undefined {
  return and(
    eq(events.eventType, "AgentStateChanged"),
    sql`${events.payload}->'state'->>'newState' IS DISTINCT FROM 'working'`,
  );
}

/**
 * The `WHERE` conjunct that collapses superseded rows, for a reader paging over
 * `range` of one task's events.
 *
 * `range` MUST be the same predicate the caller's own query applies. The keep
 * set is computed over exactly that window, which is what makes the filter
 * correct on a `?after=` resume: the kept rows are the ones the client has not
 * seen, folded on top of the prefix it already holds. Widen the pre-pass beyond
 * the caller's window and it can name an id outside it, dropping every row the
 * caller would have returned.
 *
 * Note for anything that computes a catch-up TARGET (`resolveLatestEventId`):
 * the globally-newest row of a collapsed type is always kept — if it is
 * `working` it is by construction the newest `working` for its agent, and
 * otherwise the escape conjunct keeps it — so a target can never name a row this
 * filter suppresses.
 */
export async function loadCollapsedReplayFilter(
  db: ReturnType<typeof getDb>,
  taskId: string,
  range: SQL | undefined,
  { workingRetention = "status" }: { workingRetention?: WorkingRetention } = {},
): Promise<{ where: SQL | undefined; droppedCount: number }> {
  const [collapsible, workingStates] = await Promise.all([
    loadLatestCollapsibleEventIds(db, taskId, range),
    loadLatestWorkingAgentStateEventIds(db, taskId, range, workingRetention),
  ]);
  return {
    // `inArray(col, [])` compiles to `false` in drizzle, which is exactly the
    // semantics we want when the range holds no collapsible rows: the `or`
    // then reduces to "any non-collapsible type". Covered by a test rather
    // than left as an implicit dependency on that behaviour.
    where: or(
      notInArray(events.eventType, [...COLLAPSED_LATEST_ONLY_EVENT_TYPES]),
      inArray(events.id, [...collapsible.keepIds, ...workingStates.keepIds]),
      nonWorkingAgentStateWhere(),
    ),
    droppedCount: collapsible.droppedCount + workingStates.droppedCount,
  };
}
