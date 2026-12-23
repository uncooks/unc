import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { assertFinalCardStatementScope } from "@/server/db/transaction-scope";
import type { CardCursorIntent, CursorRef } from "./card-cursor-intents";
export {
  bindCardCursor,
  registerTaskCardDelete,
  registerCardFloor,
  type CursorRef,
} from "./card-cursor-intents";
import {
  bindCardCursor,
  taskCardTransactionState,
  registerTaskCardUpsert as registerUpsertIntent,
  mergeCardCursorOptions,
  registerCardFloor,
} from "./card-cursor-intents";
import { recordBrowserCommandCursor } from "./browser-command-context";
import { AsyncLocalStorage } from "node:async_hooks";
/**
 * Transactional project-card cursor allocation.
 *
 * The project counter row is locked by the upsert until commit. Consequently a
 * stalled allocator prevents a later allocator from committing a higher cursor
 * first, while rolling the transaction back also rolls the increment back.
 */
import { taskDueWorkValues } from "@/server/scheduler/due-work-producers";
import { noteOwnerCardCursor } from "@/server/scheduler/dispatch-collection";
import { sql } from "drizzle-orm";
import { PERSIST_MAX_AGE } from "@/lib/client-cache/policy";
import type { AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";

export interface CardCursorTarget {
  projectId: string;
  taskId: string;
}

export interface PendingCardCursorReservation extends CardCursorTarget {
  cursorRef: CursorRef;
}

interface TaskCardVersionCapture {
  taskId: string;
  version: number | null;
  /** The card transaction whose statement bound `version`. */
  statement?: object;
}
const taskCardVersionCaptures = new AsyncLocalStorage<TaskCardVersionCapture>();

/**
 * Run `run`, capturing the card revision `taskId` was stamped with by the
 * last transaction that upserted its card: the highest revision that
 * transaction's final statement assigned the task, which is the task's
 * `card_change_seq` once it committed. Null when none was stamped. A retried
 * transaction binds again from its own statement, so the attempt that
 * commits is the one reported.
 */
export async function captureTaskCardVersion<T>(
  taskId: string,
  run: () => Promise<T>,
): Promise<{ value: T; version: number | null }> {
  const capture: TaskCardVersionCapture = { taskId, version: null };
  const value = await taskCardVersionCaptures.run(capture, run);
  return { value, version: capture.version };
}

function captureTaskCardCursor(tx: AppDbOrTx, taskId: string, ref: CursorRef) {
  const capture = taskCardVersionCaptures.getStore();
  if (capture?.taskId !== taskId) return;
  const statement = taskCardTransactionState(tx);
  bindCardCursor(tx, ref, (version) => {
    if (capture.statement !== statement) {
      capture.statement = statement;
      capture.version = version;
    } else if (version !== null)
      capture.version = capture.version === null ? version : Math.max(capture.version, version);
  });
}

export function registerTaskCardUpsert(
  tx: AppDbOrTx,
  target: CardCursorTarget,
  options: CardCursorRecordOptions = {},
): CursorRef {
  const ref = registerUpsertIntent(tx, target, options);
  recordBrowserCommandCursor(tx as Tx, target.taskId, ref);
  captureTaskCardCursor(tx, target.taskId, ref);
  if (options.boundaryFrame !== true) noteOwnerCardCursor(tx, target.taskId);
  return ref;
}

export function recordPendingCardCursor(
  tx: Tx,
  reservation: PendingCardCursorReservation,
  options: CardCursorRecordOptions = {},
): CursorRef {
  mergeCardCursorOptions(tx, reservation.cursorRef, options);
  recordBrowserCommandCursor(tx, reservation.taskId, reservation.cursorRef);
  captureTaskCardCursor(tx, reservation.taskId, reservation.cursorRef);
  if (options.boundaryFrame !== true) noteOwnerCardCursor(tx, reservation.taskId);
  return reservation.cursorRef;
}

export interface CardCursorRecordOptions {
  /** False for a usage-only cursor that cannot change scheduler demand. */
  armDueWork?: boolean;
  /**
   * False keeps `tasks.updated_at`, the task activity clock the dormancy TTL
   * reads. Idle process rest bookkeeping passes false; it is not task activity.
   */
  touchUpdatedAt?: boolean;
  /**
   * True when the entity boundary publishes this cursor's frame from its own
   * diff. Any other owner cursor is published after commit by a full entity
   * refill, which also covers sources declared in the same transaction.
   */
  boundaryFrame?: boolean;
}

export function taskCardDeleteCandidatesSql(options: { now: Date; limit: number }, lock = true) {
  const cutoff = new Date(options.now.getTime() - PERSIST_MAX_AGE);
  return sql`
    SELECT project_id, card_change_seq
      FROM task_card_changes
     WHERE kind = 'delete' AND created_at < ${cutoff}::timestamptz
     ORDER BY created_at, project_id, card_change_seq
     LIMIT ${options.limit}
     ${lock ? sql`FOR UPDATE SKIP LOCKED` : sql``}
  `;
}

/**
 * Prune delete markers older than the persisted client cache lifetime and raise
 * each project's journal floor in the same transaction. Persisted cursors never
 * outlive `PERSIST_MAX_AGE`; an older in-memory cursor falls below the floor and
 * resyncs. Markers lock before their counters, the order project deletion uses;
 * the per-project floor updates take counter rows in project order.
 */
export async function pruneTaskCardDeleteMarkers(
  db: AppDb,
  options: { now: Date; limit: number; signal?: AbortSignal },
): Promise<number> {
  if (
    idleClaimProbe(db) &&
    !(await db.execute(taskCardDeleteCandidatesSql({ ...options, limit: 1 }, false))).rows.length
  )
    return 0;
  options.signal?.throwIfAborted();
  return db.transaction(async (tx) => {
    const victims = await tx.execute<{ project_id: string; card_change_seq: string | number }>(
      taskCardDeleteCandidatesSql(options),
    );
    if (victims.rows.length === 0) return 0;
    const floors = new Map<string, number>();
    for (const row of victims.rows) {
      const seq = Number(row.card_change_seq);
      floors.set(row.project_id, Math.max(floors.get(row.project_id) ?? 0, seq));
    }
    const projectIds = [...floors.keys()].sort();
    await tx.execute(sql`
      DELETE FROM task_card_changes c
       USING (VALUES ${sql.join(
         victims.rows.map(
           (row) => sql`(${row.project_id}, ${Number(row.card_change_seq)}::bigint)`,
         ),
         sql`, `,
       )}) AS v(project_id, card_change_seq)
       WHERE c.project_id = v.project_id AND c.card_change_seq = v.card_change_seq
    `);
    for (const projectId of projectIds)
      registerCardFloor(tx, projectId, floors.get(projectId) ?? 0);
    return victims.rows.length;
  });
}

/**
 * Root-only allocator. Owners must already be held; no owner SQL follows this statement.
 * Counter CTEs form a dependency chain in project order, including floor-only projects.
 */
function buildFinalCardCursorStatement(intents: readonly CardCursorIntent[]) {
  if (intents.length === 0) throw new Error("Empty final card statement");
  const input = sql.join(
    intents.map(
      (intent, ordinal) => sql`(
      ${ordinal}::integer, ${intent.projectId}::text,
      ${intent.kind === "floor" ? null : intent.taskId}::text, ${intent.kind}::text,
      ${intent.kind === "floor" ? intent.floor : 0}::bigint,
      ${intent.kind === "upsert" && intent.options.touchUpdatedAt !== false}::boolean,
      ${intent.kind === "upsert" && intent.options.armDueWork !== false}::boolean,
      ${intent.kind === "delete" && intent.privateDelete === true}::boolean
    )`,
    ),
    sql`, `,
  );
  const projects = [...new Set(intents.map((intent) => intent.projectId))].sort();
  const counters = projects.map((projectId, index) => {
    const name = sql.identifier(`card_counter_${index}`);
    // The zero threshold drains the preceding counter even when this project has no eligible rows.
    const threshold =
      index === 0
        ? sql`0`
        : sql`(SELECT count(*) FROM ${sql.identifier(`card_counter_${index - 1}`)}) * 0`;
    return sql`${name} AS (
      INSERT INTO project_task_card_counters (project_id, seq, journal_floor_seq)
      SELECT ${projectId}, count(*) FILTER (WHERE e.kind <> 'floor'),
        greatest(max(e.floor), CASE WHEN bool_or(e.private_delete) THEN count(*) FILTER (WHERE e.kind <> 'floor') ELSE 0 END)
        FROM card_eligible e
       WHERE e.project_id = ${projectId}
      HAVING count(*) > ${threshold}
      ON CONFLICT (project_id) DO UPDATE SET
        seq = project_task_card_counters.seq + EXCLUDED.seq,
        journal_floor_seq = greatest(project_task_card_counters.journal_floor_seq, EXCLUDED.journal_floor_seq,
          CASE WHEN (SELECT bool_or(e.private_delete) FROM card_eligible e WHERE e.project_id = ${projectId})
            THEN project_task_card_counters.seq + EXCLUDED.seq ELSE 0 END)
      RETURNING project_id, seq
    )`;
  });
  const allCounters = projects.map(
    (_, index) => sql`SELECT * FROM ${sql.identifier(`card_counter_${index}`)}`,
  );
  const due = taskDueWorkValues();
  const dueAssignments = intents.some(
    (intent) => intent.kind === "upsert" && intent.options.armDueWork !== false,
  )
    ? sql`, review_notify_due_at = CASE WHEN s.arm THEN ${due.reviewNotifyDueAt} ELSE tasks.review_notify_due_at END,
        condition_check_due_at = CASE WHEN s.arm THEN ${due.conditionCheckDueAt} ELSE tasks.condition_check_due_at END`
    : sql``;

  return sql`
    WITH card_input (ordinal, project_id, task_id, kind, floor, touch, arm, private_delete) AS MATERIALIZED (
      VALUES ${input}
    ), card_locked AS MATERIALIZED (
      -- Rows the transaction does not hold yet lock in every task locker's
      -- parent-first order before the stamp UPDATE takes them; held rows re-lock.
      SELECT tasks.id, tasks.project_id FROM tasks
      WHERE (tasks.id, tasks.project_id) IN (
        SELECT task_id, project_id FROM card_input WHERE kind = 'upsert'
      )
      ORDER BY CASE WHEN tasks.kind = 'collab' AND tasks.parent_task_id IS NULL AND tasks.goal_task_id IS NULL THEN 0 WHEN tasks.kind = 'goal' THEN 1 ELSE 2 END, tasks.id
      FOR NO KEY UPDATE
    ), card_eligible AS MATERIALIZED (
      SELECT i.* FROM card_input i
      LEFT JOIN card_locked t ON t.id = i.task_id AND t.project_id = i.project_id
      WHERE i.kind <> 'upsert' OR (t.id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM card_input d WHERE d.kind = 'delete'
          AND d.project_id = i.project_id AND d.task_id = i.task_id
      ))
    ), ${sql.join(counters, sql`, `)}, card_counters AS (
      ${sql.join(allCounters, sql` UNION ALL `)}
    ), card_assigned AS MATERIALIZED (
      SELECT i.*,
        c.seq - count(*) OVER (PARTITION BY i.project_id)
          + row_number() OVER (PARTITION BY i.project_id ORDER BY i.ordinal) AS assigned_seq
      FROM card_eligible i JOIN card_counters c USING (project_id)
      WHERE i.kind <> 'floor'
    ), card_task_stamps AS (
      SELECT project_id, task_id, max(assigned_seq) AS seq,
             bool_or(touch) AS touch, bool_or(arm) AS arm
      FROM card_assigned WHERE kind = 'upsert' GROUP BY project_id, task_id
    ), card_stamped AS (
      UPDATE tasks SET card_change_seq = s.seq,
        updated_at = CASE WHEN s.touch THEN ${dbNow()} ELSE tasks.updated_at END ${dueAssignments}
      FROM card_task_stamps s WHERE tasks.id = s.task_id AND tasks.project_id = s.project_id
    ), card_old_upserts AS (
      DELETE FROM task_card_changes c USING card_assigned d
      WHERE d.kind = 'delete' AND c.kind = 'upsert'
        AND c.project_id = d.project_id AND c.task_id = d.task_id
    ), card_journal AS (
      INSERT INTO task_card_changes (project_id, card_change_seq, task_id, kind)
      SELECT project_id, assigned_seq, task_id, kind FROM card_assigned WHERE NOT private_delete
    )
    SELECT i.ordinal, a.assigned_seq FROM card_input i
    LEFT JOIN card_assigned a USING (ordinal) WHERE i.kind <> 'floor'
    ORDER BY i.ordinal
  `;
}

/** Internal root executor; callers register demands instead of invoking this directly. */
export async function executeFinalCardCursorStatement(
  tx: Tx,
  intents: readonly CardCursorIntent[],
): Promise<ReadonlyMap<CursorRef, number | null>> {
  assertFinalCardStatementScope(tx);
  const values = new Map<CursorRef, number | null>();
  if (intents.length === 0) return values;
  const result = await tx.execute(buildFinalCardCursorStatement(intents));
  for (const row of result.rows as { ordinal: number; assigned_seq: string | number | null }[]) {
    const intent = intents[row.ordinal];
    if (!intent || intent.kind === "floor") throw new Error("Invalid final card cursor result");
    values.set(intent.ref, row.assigned_seq === null ? null : Number(row.assigned_seq));
  }
  const expected = intents.filter((intent) => intent.kind !== "floor").length;
  if (values.size !== expected) throw new Error("Incomplete final card cursor result");
  return values;
}
