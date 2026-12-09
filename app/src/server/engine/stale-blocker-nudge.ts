import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
/**
 * `stale_blocker_nudge`: a blocker addressed to the coordinator has been open
 * past `STALE_BLOCKER_MIN_AGE_MS` and nothing is handling it.
 *
 * A worker that raised a blocker sits blocked until the coordinator acts. A
 * coordinator busy relaying new work, or holding its replies for some other
 * reason, otherwise strands every blocked worker with nothing saying so.
 *
 * A blocker with an open child todo is being handled: the coordinator
 * delegated the fix (`assign` with `parent_id`) or escalated it (`ask_user`
 * with `parent_id`), so it does not count as stale.
 *
 * Delivered as queued input whether the coordinator is idle or working, never
 * with an interrupt. Throttled per task and deliberately NOT in
 * `COUNTED_SYSTEM_INPUT_KINDS`: a slow blocker must never error the coordinator.
 */
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import { runtimeCoordinatorStatesSql } from "@/server/db/runtime-coordinator-states";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agents, events, tasks } from "@/server/db/schema";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { deliverOrQueueToAgent } from "./delivery";
import { insertPendingAgentInput } from "./pending-input-insert";
import { isReversibleIdleRest } from "./idle-agent-rest";
import {
  readOpenCoordinatorQuestions,
  readUnhandledBlockers,
  renderStaleBlockerNudgeText,
} from "./stale-blocker-text";
import {
  eventIdFloorForTime,
  STALE_BLOCKER_MIN_AGE_MS,
  STALE_BLOCKER_NUDGE_THROTTLE_MS,
} from "@/lib/nudge-timings";

/** Phases in which workers can hold a blocker on the coordinator. */
const STALE_BLOCKER_PHASES: ReadonlySet<string> = new Set(["plan", "execute", "assess"]);

/**
 * Send the nudge for one task, or decide not to. Every eligibility fact is read
 * under the task row lock, which serializes concurrent decisions; a task that
 * is not ready is re-examined on the next pass.
 */
export async function maybeFireStaleBlockerNudge(
  db: AppDb,
  taskId: string,
  now: Date,
): Promise<boolean> {
  const state = await readTaskLifecycleState(db, taskId);
  if (!state || !STALE_BLOCKER_PHASES.has(state.phase)) return false;
  const known = await getCoordinatorAgentForTask(db, taskId);
  if (!known) return false;

  const decision = await db.transaction(async (tx) => {
    const lockedTask = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!lockedTask[0] || (await readTaskExecutionPaused(tx, { taskId }))) return null;
    const lockedState = await readTaskLifecycleState(tx, taskId);
    if (!lockedState || !STALE_BLOCKER_PHASES.has(lockedState.phase)) return null;

    const cutoff = now.getTime() - STALE_BLOCKER_NUDGE_THROTTLE_MS;
    const prior = await tx
      .select({ createdAt: events.createdAt })
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          eq(events.eventType, "SystemInput"),
          sql`${events.payload}->>'kind' = 'stale_blocker_nudge'`,
          sql`${events.id} > ${eventIdFloorForTime(cutoff)}`,
        ),
      )
      .orderBy(desc(events.id))
      .limit(1);
    const last = prior[0]?.createdAt;
    if (last && last.getTime() > cutoff) return null;

    const coordRows = await tx.select().from(agents).where(eq(agents.id, known.id)).limit(1);
    const coordinator = coordRows[0];
    if (!coordinator || coordinator.dreamingRequestedAt != null) return null;
    const rested = isReversibleIdleRest(coordinator);
    if (!rested) {
      if (coordinator.state !== "idle" && coordinator.state !== "working") return null;
      const rid = coordinator.runtimeId;
      if (!rid || !(await isRuntimeConnectedDb(tx, rid, { now }))) return null;
    }

    const blockers = await readUnhandledBlockers(tx, {
      taskId,
      coordinatorId: coordinator.id,
      cutoff: new Date(now.getTime() - STALE_BLOCKER_MIN_AGE_MS),
    });
    if (blockers.length === 0) return null;

    const questions = await readOpenCoordinatorQuestions(tx, taskId, coordinator.id);
    const nudgeText = renderStaleBlockerNudgeText(blockers, questions, now);
    const inserted = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: coordinator.id,
        eventType: "SystemInput",
        source: "system",
        createdAt: now,
        payload: { type: "SystemInput", kind: "stale_blocker_nudge", text: nudgeText },
      })
      .returning();
    const event = inserted[0];
    if (!event) return null;
    const pendingInputId = ulid();
    const notificationId = `stale-blocker:${event.id}`;
    await insertPendingAgentInput(
      tx,
      {
        id: pendingInputId,
        taskId,
        targetAgentId: coordinator.id,
        payload: nudgeText,
        kind: "stale_blocker_nudge",
        triggeringEventId: event.id,
        notificationId,
        // Delivery re-checks these and lists only the ones still unhandled.
        dispatchGuard: { kind: "stale_blocker", blockerTodoIds: blockers.map((b) => b.id) },
      },
      { coveredByEventId: event.id },
    );
    return { event, nudgeText, coordinator, pendingInputId, notificationId };
  });
  if (!decision) return false;

  await publishInsertedTaskEvent(db, decision.event);

  try {
    await deliverOrQueueToAgent(db, {
      taskId,
      targetAgentId: decision.coordinator.id,
      payload: decision.nudgeText,
      interruptAfterInput: false,
      kind: "stale_blocker_nudge",
      recordSystemInput: false,
      triggeringEventId: decision.event.id,
      pendingInputId: decision.pendingInputId,
      reservedNotificationId: decision.notificationId,
      // The reminder observes; it never owns the assess -> execute edge.
      assessmentOwnershipPrepared: true,
      expectedExecutionGeneration: decision.coordinator.executionGeneration,
    });
  } catch (err) {
    console.warn(`[stale-blocker] nudge to coordinator ${String(decision.coordinator.id)}:`, err);
    // The throttle event and reserved pending input survive delivery failure,
    // and the drain delivers the row.
  }
  return true;
}

/**
 * Earliest future moment a blocker on this runtime's coordinators turns stale
 * or a task's cooldown ends with a stale blocker still open.
 */
export async function nextStaleBlockersDeadline(
  db: AppDb,
  runtimeId: string,
  now: Date,
): Promise<Date | null> {
  const rows = await db.execute<{ due: string | null }>(staleBlockersDeadlineSql(runtimeId, now));
  return rows.rows[0]?.due ? new Date(rows.rows[0].due) : null;
}

/** The earliest future stale-blocker nudge due among this runtime's tasks, as `due` text. */
export function staleBlockersDeadlineSql(
  runtimeId: string | SQL,
  now: Date | SQL,
  coordinatorStates = sql`(${runtimeCoordinatorStatesSql(runtimeId)})`,
): SQL {
  return sql`
    SELECT min(due)::text AS due FROM (
      SELECT greatest(
               blocker.created_at + ${`${String(STALE_BLOCKER_MIN_AGE_MS)} milliseconds`}::interval,
               coalesce(nudge.created_at + ${`${String(STALE_BLOCKER_NUDGE_THROTTLE_MS)} milliseconds`}::interval,
                        blocker.created_at)) AS due
        FROM ${coordinatorStates} active
        CROSS JOIN LATERAL (SELECT coordinator.id, coordinator.task_id FROM agents coordinator
          WHERE coordinator.task_id = active.task_id AND coordinator.runtime_id = ${runtimeId}
            AND coordinator.wire_name = 'coordinator' AND coordinator.dreaming_requested_at IS NULL
          OFFSET 0) coordinator
        CROSS JOIN LATERAL (SELECT todo.id, todo.created_at FROM todos todo
          WHERE todo.task_id = coordinator.task_id AND todo.target_agent_id = coordinator.id
            AND todo.kind = 'blocker' AND todo.completed = false AND todo.target_type = 'agent'
          OFFSET 0) blocker
        LEFT JOIN LATERAL (SELECT events.created_at FROM events
          WHERE events.task_id = coordinator.task_id AND events.event_type = 'SystemInput'
            AND events.payload->>'kind' = 'stale_blocker_nudge'
          ORDER BY events.id DESC NULLS LAST LIMIT 1) nudge ON true
       WHERE NOT EXISTS (
           SELECT 1 FROM todos child
            WHERE child.parent_todo_id = blocker.id AND child.completed = false OFFSET 0
         )
    ) deadlines WHERE due > ${timestamptzArg(now)}
  `;
}
