import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { publicAgentState, isReversibleIdleRest } from "./idle-agent-rest";
import { restedIdleSince } from "./idle-agent-park";
import { deliverOrQueueToAgent } from "./delivery";
import { insertPendingAgentInput } from "./pending-input-insert";
/**
 * `long_idle_workers_nudge`, the execution-time counterpart of the review-time
 * [`workers_idle_unstopped_nudge`](./quiescence-nudges.ts).
 *
 * A worker that calls `finish_assignment` goes `idle` and retains its assignment
 * until the coordinator calls `stop_agent`. `handleTaskQuiescence` only speaks up once
 * EVERY agent is settled and the task has flipped to review, so a task that is
 * still executing (coordinator working on its own branch, or held in execute by
 * the finish gate) never produces that reminder. The worker retains its worktree
 * until the coordinator requests shutdown.
 *
 * The runtime scheduler scans all scoped candidates in keyset pages of 500.
 * Idle threshold and cooldown deadlines arm the next runtime pass.
 *
 * Deliberately NOT in `COUNTED_SYSTEM_INPUT_KINDS`: the loop breaker errors the
 * agent, and "one of your workers has been idle a while" must never cost a
 * coordinator its task. Throttled per task instead.
 */
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import { runtimeCoordinatorStatesSql } from "@/server/db/runtime-coordinator-states";
import { ulid } from "ulid";
import { taskEventIdSql } from "@/server/engine/event-id";
import type { AppDb } from "@/server/db/client";
import { agents, events, roles, tasks, taskStates, todos } from "@/server/db/schema";
import { publishUiTaskEvent } from "@/server/ui/hub";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import { formatLongIdleWorkersNudge } from "@/server/engine/messages";
import { latestRuntimeIdleSince } from "@/server/engine/quiescence-nudges";
import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import {
  readTaskLifecycleState,
  taskLifecycleStateFromRow,
} from "@/server/engine/task-lifecycle-state";
import { restOwnsIgnoredReminders } from "@/server/engine/rest-reminders";
import {
  eventIdFloorForTime,
  LONG_IDLE_WORKER_MIN_IDLE_MS,
  LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS,
} from "@/lib/nudge-timings";

/**
 * Send the nudge for one task, or decide not to. Every guard short-circuits
 * without a side effect, so a task that is not ready simply gets re-examined on
 * the next pass.
 */
export async function maybeFireLongIdleWorkersNudge(
  db: AppDb,
  taskId: string,
  now: Date,
): Promise<boolean> {
  // Advisory only: the task/state/coordinator decision is repeated under the
  // task lock below. Release this one read before writer locks or runtime I/O.
  const [prepared] = await db
    .select({ task: tasks, state: taskStates, coordinator: agents })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .leftJoin(
      agents,
      and(
        eq(agents.taskId, tasks.id),
        eq(agents.wireName, "coordinator"),
        isNotNull(tasks.workflowId),
      ),
    )
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!prepared) return false;
  const { coordinator: known } = prepared;
  // A goalie owns workers too. `goal_idle_nudge` speaks only when no child is
  // live, so while children run this is the only reminder naming them.

  const state = prepared.state ? taskLifecycleStateFromRow(prepared.state) : null;
  // "Past the plan approval gate" is exactly `execute`: an approved plan has
  // been released, or the task never needed one.
  if (state?.phase !== "execute") return false;

  if (!known) return false;

  // EVERY eligibility fact is read inside this transaction, not just the
  // cooldown. Agent state moves on its own clock: between a read out here and
  // the insert, the coordinator can be handed work (the nudge would then land
  // mid-turn) or the worker can be reassigned or stopped (the nudge would name
  // an agent that is no longer idle). The task row serializes concurrent decisions.
  const decision = await db.transaction(async (tx) => {
    const lockedTask = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !lockedTask[0] ||
      (await readTaskExecutionPaused(tx, { taskId })) ||
      (await readTaskLifecycleState(tx, taskId))?.phase !== "execute"
    )
      return null;
    if (await restOwnsIgnoredReminders(tx, lockedTask[0])) return null;

    const cutoff = now.getTime() - LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS;
    const prior = await tx
      .select({ createdAt: events.createdAt })
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          eq(events.eventType, "SystemInput"),
          sql`${events.payload}->>'kind' = 'long_idle_workers_nudge'`,
          sql`${events.id} > ${eventIdFloorForTime(cutoff)}`,
        ),
      )
      .orderBy(desc(events.id))
      .limit(1);
    const last = prior[0]?.createdAt;
    if (last && last.getTime() > cutoff) return null;

    const coordRows = await tx.select().from(agents).where(eq(agents.id, known.id)).limit(1);
    const coordinator = coordRows[0];
    if (!coordinator) return null;
    if (publicAgentState(coordinator) !== "idle" || coordinator.dreamingRequestedAt != null)
      return null;
    const rid = coordinator.runtimeId;
    if (
      (!rid || !(await isRuntimeConnectedDb(tx, rid, { now }))) &&
      !isReversibleIdleRest(coordinator)
    )
      return null;
    // The `idle` column can be force-written on a working agent to reach a live
    // send, so the runtime's own last word decides whether we may interrupt.
    if (
      !isReversibleIdleRest(coordinator) &&
      !(await latestRuntimeIdleSince(tx, coordinator.id)).idle
    )
      return null;

    // Suppress while the coordinator is waiting on an answer: it is blocked on
    // someone else, and a nudge into that chat is noise. Same predicate as
    // `agentIsAwaitingResponse`, re-expressed here so it reads the transaction.
    const openQuestions = await tx
      .select({ id: todos.id })
      .from(todos)
      .where(
        and(
          eq(todos.createdByAgentId, coordinator.id),
          inArray(todos.kind, ["question", "blocker"]),
          eq(todos.completed, false),
        ),
      )
      .limit(1);
    if (openQuestions.length > 0) return null;

    // Candidate workers. Mirrors the live-un-stopped-worker predicate in
    // `review.ts`: validators are ephemeral and never stopped by the
    // coordinator, `shutdownRequestedAt` excludes one already on its way out,
    // and a fenced execution repo is a dead row a nudge cannot help. Dreaming
    // markers mean the worker IS wrapping up already.
    const workerRows = await tx
      .select({
        id: agents.id,
        wireName: agents.wireName,
        taskId: agents.taskId,
        runtimeId: agents.runtimeId,
        executionGeneration: agents.executionGeneration,
        turnIncarnationId: agents.turnIncarnationId,
        stopReason: agents.stopReason,
      })
      .from(agents)
      .innerJoin(roles, eq(agents.roleId, roles.id))
      .where(
        and(
          eq(agents.taskId, taskId),
          ne(agents.id, coordinator.id),
          eq(roles.isValidator, false),
          or(
            eq(agents.state, "idle"),
            sql`(${agents.state} = 'unknown' AND ${agents.pid} IS NULL AND ${agents.stopReason} = 'idle_ttl')`,
          ),
          isNull(agents.shutdownRequestedAt),
          isNull(agents.dreamingRequestedAt),
          isNull(agents.dreamingQueuedAt),
          sql`${agents.errorType} IS DISTINCT FROM ${EXECUTION_REPO_INVALIDATED}`,
        ),
      );
    if (workerRows.length === 0) return null;

    // A worker with an open todo has work waiting for it, not nothing to do.
    // This notice addresses the coordinator rather than prodding the worker.
    const busyRows = await tx
      .select({ targetAgentId: todos.targetAgentId })
      .from(todos)
      .where(
        and(
          inArray(
            todos.targetAgentId,
            workerRows.map((w) => w.id),
          ),
          eq(todos.completed, false),
        ),
      );
    const busy = new Set(busyRows.map((r) => r.targetAgentId));

    const idle: { wireName: string; idleMinutes: number }[] = [];
    for (const worker of workerRows) {
      if (busy.has(worker.id)) continue;
      let { idle: confirmed, since } = await latestRuntimeIdleSince(tx, worker.id);
      if (isReversibleIdleRest(worker)) {
        const frozen = await restedIdleSince(tx, worker);
        if (frozen) {
          confirmed = true;
          since = frozen;
        }
      }
      // No runtime state event means no provable idle clock. Trusting the
      // column here would nudge about a worker spawned a minute ago.
      if (!confirmed || since == null) continue;
      const idleMs = now.getTime() - since.getTime();
      if (idleMs < LONG_IDLE_WORKER_MIN_IDLE_MS) continue;
      idle.push({ wireName: worker.wireName, idleMinutes: Math.floor(idleMs / 60_000) });
    }
    if (idle.length === 0) return null;

    const nudgeText = formatLongIdleWorkersNudge(idle);
    const inserted = await tx
      .insert(events)
      .values({
        id: taskEventIdSql(taskId),
        taskId,
        agentId: coordinator.id,
        eventType: "SystemInput",
        source: "system",
        createdAt: now,
        payload: { type: "SystemInput", kind: "long_idle_workers_nudge", text: nudgeText },
      })
      .returning();
    const event = inserted[0];
    if (!event) return null;
    const pendingInputId = ulid();
    const notificationId = `long-idle-workers:${event.id}`;
    await insertPendingAgentInput(
      tx,
      {
        id: pendingInputId,
        taskId,
        targetAgentId: coordinator.id,
        payload: nudgeText,
        kind: "long_idle_workers_nudge",
        triggeringEventId: event.id,
        notificationId,
      },
      { coveredByEventId: event.id },
    );
    return { event, nudgeText, coordinator, pendingInputId, notificationId };
  });
  if (!decision) return false;

  await publishUiTaskEvent(db, decision.event);
  try {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      signals: [{ tag: "taskChanged" }],
    });
  } catch (err) {
    console.warn("[long-idle-workers] user-signal publish failed:", err);
  }

  // The reserved notice follows delivery's final agent and claim fence through rest.
  try {
    await deliverOrQueueToAgent(db, {
      taskId,
      targetAgentId: decision.coordinator.id,
      payload: decision.nudgeText,
      interruptAfterInput: false,
      kind: "long_idle_workers_nudge",
      recordSystemInput: false,
      triggeringEventId: decision.event.id,
      pendingInputId: decision.pendingInputId,
      reservedNotificationId: decision.notificationId,
      expectedExecutionGeneration: decision.coordinator.executionGeneration,
    });
  } catch (err) {
    console.warn(
      `[long-idle-workers] nudge to coordinator ${String(decision.coordinator.id)}:`,
      err,
    );
    // The throttle event and reserved pending input survive delivery failure,
    // and the drain delivers the row.
  }
  // Recorded is spoken: the dormancy sweep must not treat a queued reminder
  // as silence and dream past it.
  return true;
}

/** Idle threshold and cooldown are facts recomputed by the runtime pass. */
export async function nextLongIdleWorkersDeadline(
  db: AppDb,
  runtimeId: string,
  now: Date,
): Promise<Date | null> {
  const rows = await db.execute<{ due: string | null }>(longIdleWorkersDeadlineSql(runtimeId, now));
  return rows.rows[0]?.due ? new Date(rows.rows[0].due) : null;
}

/** The earliest future long-idle nudge due among this runtime's tasks, as `due` text. */
export function longIdleWorkersDeadlineSql(
  runtimeId: string | SQL,
  now: Date | SQL,
  coordinatorStates = sql`(${runtimeCoordinatorStatesSql(runtimeId)})`,
): SQL {
  return sql`
    SELECT min(due)::text AS due FROM (
      SELECT greatest(coalesce(rest.since, CASE WHEN idle.payload->'state'->>'newState' = 'idle' THEN idle.created_at END) + interval '10 minutes',
        coalesce(nudge.created_at + interval '30 minutes', coalesce(rest.since, CASE WHEN idle.payload->'state'->>'newState' = 'idle' THEN idle.created_at END) + interval '10 minutes')) AS due
      FROM (SELECT s.task_id FROM ${coordinatorStates} s WHERE s.phase = 'execute'
        AND EXISTS (SELECT 1 FROM agents coordinator
          WHERE coordinator.task_id = s.task_id
            AND coordinator.runtime_id = ${runtimeId} AND coordinator.wire_name = 'coordinator'
            AND coordinator.state IN ('idle','unknown') AND coordinator.dreaming_requested_at IS NULL
          OFFSET 0)
        OFFSET 0) coordinator
      CROSS JOIN LATERAL (SELECT worker.* FROM agents worker
        WHERE worker.task_id = coordinator.task_id AND worker.wire_name <> 'coordinator'
          AND worker.state IN ('idle','unknown') AND worker.shutdown_requested_at IS NULL
          AND worker.dreaming_requested_at IS NULL AND worker.dreaming_queued_at IS NULL
          AND (SELECT NOT is_validator FROM roles WHERE id = worker.role_id) IS TRUE
        OFFSET 0) worker
      LEFT JOIN LATERAL (SELECT events.created_at, events.payload FROM events
        WHERE events.agent_id = worker.id AND events.event_type = 'AgentStateChanged' AND events.source = 'runtime'
        ORDER BY events.created_at DESC, events.id DESC LIMIT 1) idle ON true
      LEFT JOIN LATERAL (SELECT (task_effects.payload->'idleRest'->>'idleSince')::timestamptz AS since FROM task_effects
        WHERE worker.stop_reason = 'idle_ttl' AND task_effects.task_id = worker.task_id
          AND task_effects.agent_id = worker.id::text AND task_effects.runtime_id = worker.runtime_id
          AND task_effects.execution_generation = worker.execution_generation
          AND task_effects.spawn_incarnation_id = worker.turn_incarnation_id
          AND task_effects.effect_kind = 'runtime_stop' AND task_effects.state <> 'dead'
          AND task_effects.payload->>'reason' = 'idle_ttl'
        ORDER BY task_effects.created_at DESC, task_effects.id DESC LIMIT 1) rest ON true
      LEFT JOIN LATERAL (SELECT events.created_at FROM events
        WHERE events.task_id = coordinator.task_id AND events.event_type = 'SystemInput'
          AND events.payload->>'kind' = 'long_idle_workers_nudge'
        ORDER BY events.id DESC NULLS LAST LIMIT 1) nudge ON true
    ) deadlines WHERE due > ${timestamptzArg(now)}
  `;
}
