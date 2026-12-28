import type { Tx } from "@/server/task-state/tx";
import { projectHandoffEvents } from "@/server/engine/handoff-authority";
import { and, asc, desc, eq, gt, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { encodeTime } from "ulid";
import type { AppDb } from "@/server/db/client";
import { events, tasks } from "@/server/db/schema";
import { CUTOVER_EVENT_ID_PREFIX } from "@/server/engine/event-id";
import { isSystemInputKind } from "@/lib/is-system-input-kind";
import {
  excludeInternalTaskEventsWhere,
  excludeLifecycleOnlyEventsWhere,
  isUiHiddenJournalEvent,
  ALL_UI_WIRE_CAPABILITIES,
  NO_UI_WIRE_CAPABILITIES,
  uiEventWireFromRowOrNull,
  type UiWireCapabilities,
} from "@/server/ui/event-wire";
import { loadCollapsedReplayFilter } from "@/server/ui/event-collapse";
import { verbosityWhere } from "@/server/ui/verbosity-sql";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";

/**
 * The transcript catch-up read shared by the `/ws/ui` connect replay and the
 * `/api/task-events/<taskId>` warm-up fetch. Callers authorize the task first.
 */

/**
 * `responseId`s of the task's finalized `AgentMessage`s, used to drop the
 * `AgentResponseDelta` rows they supersede.
 *
 * Projects `payload->>'responseId'` instead of the whole payload (no message
 * bodies cross the wire from Postgres) and applies the replay floor. Ids follow
 * DB clocks, not commit order, so a finalizer can sort BELOW its delta. Below a
 * certified cursor it already reached the client, whose merge strips the delta
 * (`stripSupersededDeltasFromWireEvents`). Below a reset floor or a `tail=1`
 * evidence bound it is not replayed, so the delta is sent and the client
 * strips it only if its own history holds the finalizer; otherwise the delta
 * renders as a streaming bubble. The replay's `head` still covers a delta it
 * sends or suppresses, so a snapshot target naming it is reached.
 */
async function loadFinalizedAgentResponseIdsSet(
  db: AppDb,
  taskId: string,
  range: SQL | undefined,
): Promise<Set<string>> {
  const rows = await db
    .select({ responseId: sql<string | null>`${events.payload}->>'responseId'` })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.eventType, "AgentMessage"),
        eq(events.source, "runtime"),
        range,
      ),
    );
  const set = new Set<string>();
  for (const r of rows) {
    if (r.responseId !== null) set.add(r.responseId);
  }
  return set;
}

function filterDeltaRowsSupersededByAgentMessage(
  rows: (typeof events.$inferSelect)[],
  finalized: Set<string>,
): (typeof events.$inferSelect)[] {
  return rows.filter((row) => {
    if (row.eventType !== "AgentResponseDelta" || row.source !== "runtime") return true;
    if (row.payload.type === "AgentResponseDelta") {
      if (finalized.has(String(row.payload.responseId))) return false;
    }
    return true;
  });
}

export interface UiCatchUpEvents {
  rows: (typeof events.$inferSelect)[];
  /** Rows the latest-wins collapse filter left out, for tracing. */
  collapsedDropped: number;
  /**
   * Certified resume cursor: every row that is or ever becomes visible with an
   * id at or below it was visible to this read. Null when it cannot be
   * certified (see `readResumeHorizon`) or the task has no events.
   */
  horizon: string | null;
  /** The task's newest event id (cutover sentinels excluded) before the read. */
  head: string | null;
  /** The task's version at the read; null for a missing task. */
  version: number | null;
}

/** The task's newest event id below the lifecycle-cutover sentinel range. */
async function readTaskEventHead(db: AppDb, taskId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, taskId), lt(events.id, CUTOVER_EVENT_ID_PREFIX)))
    .orderBy(desc(events.id))
    .limit(1);
  return row?.id ?? null;
}

interface ActivitySample {
  track: string;
  /** Some client backend's activity is hidden from this role or untracked. */
  blind: boolean | null;
  /** `least(now(), min(xact_start))` over client backends, epoch ms. */
  horizonMs: string | null;
}

/** Pure rule behind `readResumeHorizon`, exported for tests. */
export function resumeHorizonFromActivity(sample: ActivitySample): string | null {
  if (sample.track !== "on" || sample.blind !== false || sample.horizonMs === null) return null;
  const ms = Number(sample.horizonMs);
  if (!Number.isSafeInteger(ms) || ms <= 0) return null;
  return encodeTime(ms - 1, 10) + "Z".repeat(16);
}

let warnedUncertified = false;
let horizonOverrideForTests: ((db: AppDb) => Promise<string | null>) | null = null;

/** Test seam: replace the horizon read (null restores it). */
export function setResumeHorizonReaderForTests(
  reader: ((db: AppDb) => Promise<string | null>) | null,
): void {
  horizonOverrideForTests = reader;
}

/**
 * The resume horizon H: an id cursor below every id a still-open transaction
 * can write. Event ids take their time from the inserting statement's DB clock
 * (`taskEventIdSql`), which is at or after its transaction's `xact_start`, so
 * no row committing later can land at or below `time(min open xact_start) - 1`.
 *
 * Null (nothing certified, clients fully replay) when activity tracking is off,
 * or when any client backend of this database is hidden from the app role
 * (`state IS NULL`) or turned tracking off itself (`state = 'disabled'`).
 * Its own autocommit statement: PostgreSQL snapshots `pg_stat_activity` once
 * per transaction.
 */
export async function readResumeHorizon(db: AppDb): Promise<string | null> {
  if (horizonOverrideForTests) return horizonOverrideForTests(db);
  const result = await db.execute<{
    track: string;
    blind: boolean | null;
    horizon_ms: string | null;
  }>(sql`SELECT current_setting('track_activities') AS track,
      bool_or(state IS NULL OR state = 'disabled') AS blind,
      floor(extract(epoch from least(now(), min(xact_start))) * 1000)::bigint::text AS horizon_ms
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND backend_type IN ('client backend', 'standalone backend')`);
  const row = result.rows[0];
  const horizon = row
    ? resumeHorizonFromActivity({ track: row.track, blind: row.blind, horizonMs: row.horizon_ms })
    : null;
  if (horizon === null && !warnedUncertified) {
    warnedUncertified = true;
    console.warn(
      "[ui-catch-up] resume horizon unavailable (track_activities off or backends hidden from the app role); clients fall back to full replays",
    );
  }
  return horizon;
}

/**
 * The catch-up window of one task: the `WHERE` over rows above
 * `max(after, eventsVisibleAfterId)` (collapse, verbosity and internal-document
 * filters included) and the finalized `responseId`s that supersede deltas.
 * `readUiCatchUpEvents` and `hasUndeliveredUiEvents` both read through it, so
 * the stale check answers exactly what the catch-up would deliver.
 */
interface PreparedUiCatchUp {
  where: SQL | undefined;
  finalized: Set<string>;
  collapsedDropped: number;
}

interface UiCatchUpWindow {
  taskId: string;
  after: string | null;
  eventsVisibleAfterId: string | null;
  verbosity: ChatVerbosity;
}

function replayFloor(after: string | null, eventsVisibleAfterId: string | null): string | null {
  return (
    [after, eventsVisibleAfterId]
      .filter((v): v is string => v != null && v.length > 0)
      .sort()
      .pop() ?? null
  );
}

async function prepareUiCatchUp(
  db: AppDb,
  { taskId, after, eventsVisibleAfterId, verbosity }: UiCatchUpWindow,
): Promise<PreparedUiCatchUp> {
  const floor = replayFloor(after, eventsVisibleAfterId);

  // The replay window, and the SAME predicate the collapse pre-pass is
  // scoped to — that is what keeps the filter correct on a `?after=` resume.
  const replayRange = floor !== null ? gt(events.id, floor) : undefined;
  const [finalized, collapsed] = await Promise.all([
    loadFinalizedAgentResponseIdsSet(db, taskId, replayRange),
    loadCollapsedReplayFilter(db, taskId, and(eq(events.taskId, taskId), replayRange)),
  ]);

  // The verbosity predicate is an independent conjunct: the collapse filter
  // decides which of a repeated event type is worth keeping, this decides
  // whether the reader is shown that type at all.
  const where = and(
    eq(events.taskId, taskId),
    replayRange,
    collapsed.where,
    verbosityWhere(verbosity),
    excludeInternalTaskEventsWhere(),
  );
  return { where, finalized, collapsedDropped: collapsed.droppedCount };
}

/**
 * Event rows above `max(after, tasks.eventsVisibleAfterId)` in id order, after
 * the collapse, verbosity, internal-document and superseded-delta filters.
 */
export async function readUiCatchUpEvents(
  db: AppDb,
  {
    taskId,
    after,
    verbosity,
    viewerUserId,
  }: { taskId: string; after: string | null; verbosity: ChatVerbosity; viewerUserId?: string },
  deliver?: (tx: Tx, rows: (typeof events.$inferSelect)[]) => Promise<void>,
): Promise<UiCatchUpEvents> {
  // Observation order: head, then H, then the replay reads. A row the replay
  // misses was either inserted after the head read (the per-task id ceiling
  // puts it above head) or was in a transaction still open when H was sampled
  // (its id time is at or after that transaction's start, so above H).
  const head = await readTaskEventHead(db, taskId);
  const resumeHorizon = await readResumeHorizon(db);
  const horizon =
    head === null || resumeHorizon === null ? null : head < resumeHorizon ? head : resumeHorizon;
  const [task] = await db
    .select({ eventsVisibleAfterId: tasks.eventsVisibleAfterId, version: tasks.cardChangeSeq })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  const prepared = await prepareUiCatchUp(db, {
    taskId,
    after,
    eventsVisibleAfterId: task?.eventsVisibleAfterId ?? null,
    verbosity,
  });
  const rows = filterDeltaRowsSupersededByAgentMessage(
    await db.select().from(events).where(prepared.where).orderBy(asc(events.id)),
    prepared.finalized,
  );
  return {
    rows: await projectHandoffEvents(db, rows, viewerUserId, deliver),
    collapsedDropped: prepared.collapsedDropped,
    horizon,
    head,
    version: task?.version ?? null,
  };
}

/**
 * Live rows a held `/ws/ui` subscriber recorded by id while its replay ran,
 * re-read and delivered through the same authorization and handoff projection
 * as the replay. Verbosity, internal-document, hidden-journal and
 * superseded-delta filters apply; the collapse filter does not (live rows).
 */
export async function readUiCatchUpEventsByIds(
  db: AppDb,
  {
    taskId,
    ids,
    verbosity,
    viewerUserId,
  }: { taskId: string; ids: readonly string[]; verbosity: ChatVerbosity; viewerUserId?: string },
  deliver: (tx: Tx, rows: (typeof events.$inferSelect)[]) => Promise<void>,
): Promise<(typeof events.$inferSelect)[]> {
  const [lowest] = [...ids].sort();
  if (lowest === undefined) return [];
  const [rows, finalized] = await Promise.all([
    db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          inArray(events.id, [...ids]),
          verbosityWhere(verbosity),
          excludeInternalTaskEventsWhere(),
        ),
      )
      .orderBy(asc(events.id)),
    loadFinalizedAgentResponseIdsSet(db, taskId, gte(events.id, lowest)),
  ]);
  const visible = filterDeltaRowsSupersededByAgentMessage(rows, finalized).filter(
    (row) =>
      !isUiHiddenJournalEvent(row.payload) &&
      !(row.payload.type === "SystemInput" && !isSystemInputKind(row.payload.kind)),
  );
  if (visible.length === 0) return [];
  return projectHandoffEvents(db, visible, viewerUserId, deliver);
}

/** Rows per page of the newest-first walk in `hasUndeliveredUiEvents`. */
const UNDELIVERED_PAGE_SIZE = 16;

/**
 * Whether the catch-up for `after` would deliver at least one event, without
 * reading the whole window. The caller authorizes the task and passes the
 * `eventsVisibleAfterId` it already selected.
 *
 * A one-id probe answers the common case: no row above the floor that the
 * verbosity shows and whose type can render at all means nothing to deliver.
 * Otherwise the prepared catch-up window is walked newest first, with the same
 * superseded-delta filter and wire mapper the catch-up uses, until one row maps
 * to a wire event, under every capability a current client negotiates.
 * `WorktreeChanged` and `CommitDetected` carry both lifecycle
 * and renderable shapes, so only the mapper can tell them apart, and a
 * presentation row the collapse filter replaced with a newer lifecycle row of
 * the same agent is never a candidate.
 */
export async function hasUndeliveredUiEvents(db: AppDb, window: UiCatchUpWindow): Promise<boolean> {
  const floor = replayFloor(window.after, window.eventsVisibleAfterId);
  const probe = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, window.taskId),
        floor !== null ? gt(events.id, floor) : undefined,
        verbosityWhere(window.verbosity),
        excludeInternalTaskEventsWhere(),
        excludeLifecycleOnlyEventsWhere(),
      ),
    )
    .limit(1);
  if (probe.length === 0) return false;

  const prepared = await prepareUiCatchUp(db, window);
  let before: string | null = null;
  for (;;) {
    const page = await db
      .select()
      .from(events)
      .where(and(prepared.where, before !== null ? lt(events.id, before) : undefined))
      .orderBy(desc(events.id))
      .limit(UNDELIVERED_PAGE_SIZE);
    for (const row of filterDeltaRowsSupersededByAgentMessage(page, prepared.finalized)) {
      if (uiEventWireFromRowOrNull(row, ALL_UI_WIRE_CAPABILITIES) !== null) return true;
    }
    const last = page.at(-1);
    if (page.length < UNDELIVERED_PAGE_SIZE || last === undefined) return false;
    before = last.id;
  }
}

/**
 * One `EventBatch` message holding every row that has a wire form. Byte-equal
 * to `JSON.stringify(... satisfies UiEventBatchMessage)`, so the client parses
 * it with `parseUiEventBatchMessage`.
 */
export function serializeUiEventBatch(
  rows: (typeof events.$inferSelect)[],
  capabilities: UiWireCapabilities = NO_UI_WIRE_CAPABILITIES,
): string {
  const members: string[] = [];
  for (const row of rows) {
    const wire = uiEventWireFromRowOrNull(row, capabilities);
    if (wire) members.push(JSON.stringify(wire));
  }
  return `{"type":"EventBatch","events":[${members.join(",")}]}`;
}
