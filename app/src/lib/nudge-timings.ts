import { encodeTime } from "ulid";

/**
 * Timings for the scheduler-driven `long_idle_workers_nudge`.
 *
 * Lives in `lib/` rather than next to the nudge itself because
 * `scheduler/tick.ts` needs the cooldown and the pass interval for its
 * candidate scan, and importing an `engine/` module there would pull
 * `runtime/connection` (and its WebSocketServer) into every test that touches
 * the scheduler.
 */

/** How long a worker must have been reporting `idle` before it is worth mentioning. */
export const LONG_IDLE_WORKER_MIN_IDLE_MS = 10 * 60 * 1000;

/** Per-task cooldown between two `long_idle_workers_nudge` sends. */
export const LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS = 30 * 60 * 1000;

/**
 * Lowest ULID that can have been minted at `ms`. Event ids are ULIDs, so a time
 * window becomes a range on the `(task_id, id)` index instead of a scan of
 * everything a task ever wrote, which matters for the cooldown check, since it
 * runs against every candidate task on every pass.
 */
export function eventIdFloorForTime(ms: number): string {
  return encodeTime(ms, 10) + "0".repeat(16);
}

/**
 * Repeat guard between two `unsubmitted_result_nudge` sends on one task.
 *
 * A repeat guard only. The first reminder is never delayed: the nudge fires
 * from quiescence the moment the coordinator goes idle with everything else on
 * the task quiet. Without this a coordinator that reads the reminder, does
 * nothing and goes idle again would pull the same text on every agent state
 * change.
 */
export const UNSUBMITTED_RESULT_NUDGE_THROTTLE_MS = 30 * 60 * 1000;

/**
 * Repeat guard shared by the goalie's two quiescence reminders,
 * `goal_idle_nudge` and `goal_pending_decision_nudge`, each throttled on its
 * own kind. Both fire only when the goalie goes idle, so this spaces reminders
 * across idle episodes rather than scheduling them.
 */
export const GOAL_NUDGE_THROTTLE_MS = 5 * 60 * 1000;

/** How long a blocker addressed to the coordinator may stay open before `stale_blocker_nudge`. */
export const STALE_BLOCKER_MIN_AGE_MS = 10 * 60 * 1000;

/** Per-task cooldown between two `stale_blocker_nudge` sends. */
export const STALE_BLOCKER_NUDGE_THROTTLE_MS = 10 * 60 * 1000;

/**
 * How long an observed Idle may stay without a settled incomplete-todos
 * reminder before the runtime-scoped stranded-idle-todos scan settles it. The
 * live Idle signal normally settles it within milliseconds; the scan catches
 * every Idle that signal never delivered (reconnect snapshot, superseded
 * replay, lost postcommit). Shorter than the idle-rest TTL so a stranded agent
 * is reminded before it is rested.
 */
export const IDLE_TODOS_NUDGE_GRACE_MS = 30 * 1000;
