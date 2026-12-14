import { isRetryEnabledSql, quotaAutoResumeForProjectSql } from "@/server/db/agent-retry";
import type { AppDb } from "@/server/db/client";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { sql, type SQL } from "drizzle-orm";
import { compiledClockArg, timestamptzArg } from "@/server/db/clock-arg";
import { compiledSql, type SqlArgs } from "@/server/db/compiled-sql";
import type { SchedulerAdmissionHooks } from "./admission";
import { WakeupLeaseLostError } from "./wakeups";

import {
  eventIdFloorForTime,
  LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS,
  STALE_BLOCKER_MIN_AGE_MS,
  STALE_BLOCKER_NUDGE_THROTTLE_MS,
} from "@/lib/nudge-timings";
import { InvalidTaskStateProjectionError } from "@/server/task-state/query";
import { readStrandedIdleTodosCandidates } from "@/server/engine/incomplete-todos-nudge";

export const SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT = 500;

export interface SchedulerReviewCandidateRow extends Record<string, string | null | undefined> {
  taskId: string;
  cursor: string;
  stateTaskId?: string | null;
}

export interface SchedulerRetryResumeCandidateRow extends Record<
  string,
  string | number | boolean | null | undefined
> {
  agentId: number;
  taskId: string;
  runtimeId: string | null;
  cursor: string;
  stateTaskId?: string | null;
}

export function schedulerRetryResumeCandidatesSql(
  after: string | null | SQL,
  now: Date | SQL,
  runtimeId: string | SQL,
) {
  return sql<SchedulerRetryResumeCandidateRow>`
    SELECT agents.id AS "agentId",
              agents.task_id AS "taskId",
              agents.runtime_id AS "runtimeId",
              task_states.task_id AS "stateTaskId",
              agents.id::text AS cursor
         FROM agents
         JOIN tasks ON tasks.id = agents.task_id
         LEFT JOIN task_states ON task_states.task_id = tasks.id
        WHERE agents.runtime_id = ${runtimeId}
          AND agents.state IN ('errored', 'unknown')
          AND agents.error_type IS DISTINCT FROM 'execution_repo_invalidated'
          AND agents.error_type IS DISTINCT FROM 'nudge_loop'
          AND NOT (agents.stop_reason = 'retired' AND agents.intentional_stop_at IS NOT NULL)
          AND task_states.phase IN ('plan', 'execute', 'assess')
          AND agents.retry_not_before IS NOT NULL
          AND agents.retry_not_before <= ${timestamptzArg(now)}
          AND ${isRetryEnabledSql("agents", quotaAutoResumeForProjectSql(sql`tasks.project_id`))}
          AND (${after}::text IS NULL OR agents.id > ${after}::integer)
        ORDER BY agents.id
        LIMIT ${SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT}
  `;
}

/**
 * Long-idle-worker candidates whose coordinator belongs to this runtime.
 *
 * Three filters keep the batch honest. The two `EXISTS` clauses require both an
 * idle coordinator and a live idle non-validator worker, so a task nobody could
 * be nudged about never occupies a slot. The `NOT EXISTS` drops a task still
 * inside its cooldown, so a nudged task steps aside for the ones behind it
 * instead of being re-examined every pass. That last one is bounded by an event
 * id floor as well as `created_at`: event ids are ULIDs, so the window becomes a
 * range on `events_task_id_id_uidx` rather than a walk of the task's whole
 * history.
 *
 * The ten-minute idle threshold is deliberately NOT here. `maybeFireLongIdleWorkersNudge`
 * measures it per agent off the newest runtime state event. This scan only
 * decides who is worth looking at.
 */
export interface SchedulerNudgeCooldown {
  cooldownFrom: Date | SQL;
  cooldownIdFloor: string | SQL;
}

/** The long-idle nudge cooldown window ending at `now`, and its event id floor. */
export function longIdleWorkersCooldown(now: Date): {
  cooldownFrom: Date;
  cooldownIdFloor: string;
} {
  const cooldownFrom = new Date(now.getTime() - LONG_IDLE_WORKERS_NUDGE_THROTTLE_MS);
  return { cooldownFrom, cooldownIdFloor: eventIdFloorForTime(cooldownFrom.getTime()) };
}

const longIdleWorkerPosture = sql`worker.wire_name <> 'coordinator'
  AND (worker.state = 'idle' OR (worker.state = 'unknown' AND worker.pid IS NULL AND worker.stop_reason = 'idle_ttl'))
  AND worker.shutdown_requested_at IS NULL
  AND worker.dreaming_requested_at IS NULL
  AND worker.dreaming_queued_at IS NULL
  AND (SELECT NOT worker_role.is_validator FROM roles worker_role WHERE worker_role.id = worker.role_id) IS TRUE`;

const longIdleCoordinatorPosture = sql`coord.wire_name = 'coordinator'
  AND coord.state IN ('idle', 'unknown')
  AND (coord.state = 'idle' OR (coord.pid IS NULL AND coord.stop_reason = 'idle_ttl'))
  AND coord.dreaming_requested_at IS NULL`;

function schedulerNudgeOutsideCooldownSql(
  taskId: SQL,
  kind: "long_idle_workers_nudge" | "stale_blocker_nudge",
  { cooldownFrom, cooldownIdFloor }: SchedulerNudgeCooldown,
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM events WHERE events.task_id = ${taskId}
      AND events.id > ${cooldownIdFloor}
      AND events.event_type = 'SystemInput'
      AND events.payload->>'kind' = '${sql.raw(kind)}'
      AND events.created_at > ${timestamptzArg(cooldownFrom)}
    OFFSET 0)`;
}

export function schedulerLongIdleWorkersCandidatesSql(
  after: string | null | SQL,
  runtimeId: string | SQL,
  cooldown: SchedulerNudgeCooldown,
) {
  const eligible = sql`
    (
      task_states.task_id IS NULL
      OR task_states.phase = 'execute'
    )
    AND EXISTS (
      SELECT 1 FROM agents worker
       WHERE worker.task_id = coord.task_id
         AND ${longIdleWorkerPosture}
       OFFSET 0
    )
    AND ${schedulerNudgeOutsideCooldownSql(sql`coord.task_id`, "long_idle_workers_nudge", cooldown)}
  `;
  return sql<SchedulerReviewCandidateRow>`
    SELECT coord.task_id AS "taskId", coord.task_id AS cursor, task_states.task_id AS "stateTaskId"
      FROM (SELECT task_id FROM agents coord
      WHERE coord.runtime_id = ${runtimeId} AND ${longIdleCoordinatorPosture}
       ${after === null ? sql`` : sql`AND (${after}::text IS NULL OR coord.task_id > ${after})`}
       OFFSET 0) coord
      LEFT JOIN LATERAL (
        SELECT task_id, phase FROM task_states WHERE task_id = coord.task_id LIMIT 1
      ) task_states ON true
     WHERE ${eligible}
     ORDER BY coord.task_id
     LIMIT ${SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT}
  `;
}

/** Probe worker work before visiting the coordinator's closed task history. */
export function schedulerLongIdleWorkersDueSql(
  runtimeId: string | SQL,
  cooldown: SchedulerNudgeCooldown,
  taskRange: (column: SQL) => SQL,
): SQL {
  return sql`EXISTS (SELECT 1 FROM agents worker
    WHERE ${taskRange(sql`worker.task_id`)} AND ${longIdleWorkerPosture}
      AND EXISTS (SELECT 1 FROM agents coord WHERE coord.task_id = worker.task_id
        AND coord.runtime_id = ${runtimeId} AND ${longIdleCoordinatorPosture} OFFSET 0)
      AND coalesce((SELECT phase = 'execute' FROM task_states WHERE task_id = worker.task_id), true)
      AND ${schedulerNudgeOutsideCooldownSql(sql`worker.task_id`, "long_idle_workers_nudge", cooldown)})`;
}

/**
 * Stale-blocker candidates whose coordinator belongs to this runtime: a task
 * holding a blocker addressed to its coordinator, open past
 * `STALE_BLOCKER_MIN_AGE_MS` with no open child todo, outside the per-task
 * cooldown. `maybeFireStaleBlockerNudge` rechecks all of it under the task lock.
 */
export interface SchedulerStaleBlockersWindow extends SchedulerNudgeCooldown {
  staleBefore: Date | SQL;
}

/** The stale-blocker age cutoff and nudge cooldown window ending at `now`. */
export function staleBlockersWindow(now: Date): {
  staleBefore: Date;
  cooldownFrom: Date;
  cooldownIdFloor: string;
} {
  const cooldownFrom = new Date(now.getTime() - STALE_BLOCKER_NUDGE_THROTTLE_MS);
  return {
    staleBefore: new Date(now.getTime() - STALE_BLOCKER_MIN_AGE_MS),
    cooldownFrom,
    cooldownIdFloor: eventIdFloorForTime(cooldownFrom.getTime()),
  };
}

export function schedulerStaleBlockersCandidatesSql(
  after: string | null | SQL,
  runtimeId: string | SQL,
  window: SchedulerStaleBlockersWindow,
) {
  const eligible = sql`
    (
      task_states.task_id IS NULL
      OR task_states.phase IN ('plan', 'execute', 'assess')
    )
    AND EXISTS (
      SELECT 1 FROM todos blocker
       WHERE blocker.task_id = coord.task_id
         AND blocker.target_agent_id = coord.id AND ${staleBlockerPosture(window.staleBefore)}
       OFFSET 0
    )
    AND ${schedulerNudgeOutsideCooldownSql(sql`coord.task_id`, "stale_blocker_nudge", window)}
  `;
  return sql<SchedulerReviewCandidateRow>`
    SELECT coord.task_id AS "taskId", coord.task_id AS cursor, task_states.task_id AS "stateTaskId"
      FROM (SELECT id, task_id FROM agents coord
      WHERE coord.runtime_id = ${runtimeId} AND coord.wire_name = 'coordinator'
       AND coord.dreaming_requested_at IS NULL
       ${after === null ? sql`` : sql`AND (${after}::text IS NULL OR coord.task_id > ${after})`}
       OFFSET 0) coord
      LEFT JOIN LATERAL (
        SELECT task_id, phase FROM task_states WHERE task_id = coord.task_id LIMIT 1
      ) task_states ON true
     WHERE ${eligible}
     ORDER BY coord.task_id
     LIMIT ${SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT}
  `;
}

function staleBlockerPosture(staleBefore: Date | SQL): SQL {
  return sql`blocker.kind = 'blocker' AND blocker.completed = false AND blocker.target_type = 'agent'
    AND blocker.created_at <= ${timestamptzArg(staleBefore)}
    AND NOT EXISTS (SELECT 1 FROM todos child
      WHERE child.parent_todo_id = blocker.id AND child.completed = false OFFSET 0)`;
}

/** Probe open blockers before visiting the coordinator's closed task history. */
export function schedulerStaleBlockersDueSql(
  runtimeId: string | SQL,
  window: SchedulerStaleBlockersWindow,
  taskRange: (column: SQL) => SQL,
): SQL {
  return sql`EXISTS (SELECT 1 FROM todos blocker
    WHERE ${taskRange(sql`blocker.task_id`)} AND ${staleBlockerPosture(window.staleBefore)}
      AND EXISTS (SELECT 1 FROM agents coord WHERE coord.task_id = blocker.task_id
        AND coord.id = blocker.target_agent_id AND coord.runtime_id = ${runtimeId}
        AND coord.wire_name = 'coordinator' AND coord.dreaming_requested_at IS NULL OFFSET 0)
      AND coalesce((SELECT phase IN ('plan', 'execute', 'assess')
        FROM task_states WHERE task_id = blocker.task_id), true)
      AND ${schedulerNudgeOutsideCooldownSql(sql`blocker.task_id`, "stale_blocker_nudge", window)})`;
}
interface SchedulerCandidateSlots extends Record<string, string | Date | null> {
  after: string | null;
  runtimeId: string;
}

const retryResumeStatement = compiledSql(
  "readSchedulerRetryResumeCandidates",
  (_variant: null, args: SqlArgs<SchedulerCandidateSlots & { now: Date }>) =>
    schedulerRetryResumeCandidatesSql(args.after, compiledClockArg(args.now), args.runtimeId),
  () => "",
);

export async function readSchedulerRetryResumeCandidates(
  db: AppDb,
  input: { after: string | null; now: Date; runtimeId: string },
): Promise<SchedulerRetryResumeCandidateRow[]> {
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- A compiled read-only SELECT.
  const result = await db.execute<SchedulerRetryResumeCandidateRow>(
    retryResumeStatement(db, null, input),
  );
  assertSchedulerCandidateStates(result.rows);
  return result.rows;
}

export async function readSchedulerLongIdleWorkersCandidates(
  db: AppDb,
  input: { after: string | null; now: Date; runtimeId: string },
): Promise<SchedulerReviewCandidateRow[]> {
  const result = await db.execute<SchedulerReviewCandidateRow>(
    schedulerLongIdleWorkersCandidatesSql(
      input.after,
      input.runtimeId,
      longIdleWorkersCooldown(input.now),
    ),
  );
  assertSchedulerCandidateStates(result.rows);
  return result.rows;
}

export async function readSchedulerStaleBlockersCandidates(
  db: AppDb,
  input: { after: string | null; now: Date; runtimeId: string },
): Promise<SchedulerReviewCandidateRow[]> {
  const result = await db.execute<SchedulerReviewCandidateRow>(
    schedulerStaleBlockersCandidatesSql(
      input.after,
      input.runtimeId,
      staleBlockersWindow(input.now),
    ),
  );
  assertSchedulerCandidateStates(result.rows);
  return result.rows;
}

function assertSchedulerCandidateStates(
  rows: readonly { taskId: string; stateTaskId?: string | null }[],
): void {
  const missing = rows.find((row) => row.stateTaskId === null);
  if (missing !== undefined) throw new InvalidTaskStateProjectionError(missing.taskId);
}

export interface SchedulerRuntimeDeps {
  db: AppDb;
  runtimeId: string;
  admission?: SchedulerAdmissionHooks;
  now: () => Date;
  resumeRetryParked: (db: AppDb, opts: { agentId: number }) => Promise<void>;
  /**
   * One pass of the conversational dormancy sweep: dream, then park quiet
   * provider conversation tasks (`engine/dormancy.ts`). Optional so the
   * existing tick tests' explicit deps literals keep compiling; omitted means the
   * pass simply does not run.
   */
  sweepDormancy?: (db: AppDb, opts: { now: Date }) => Promise<void>;
  /**
   * Nudge one task's coordinator about workers that have been idle too long
   * (`engine/long-idle-workers.ts`). Optional for the same reason as
   * `sweepDormancy`: omitted means the pass does not run at all.
   */
  nudgeLongIdleWorkers?: (db: AppDb, opts: { taskId: string; now: Date }) => Promise<void>;
  /**
   * Nudge one task's coordinator about blockers left open too long
   * (`engine/stale-blocker-nudge.ts`). Optional: omitted means the pass does
   * not run at all.
   */
  nudgeStaleBlockers?: (db: AppDb, opts: { taskId: string; now: Date }) => Promise<void>;
  /**
   * Settle one idle agent's unsettled incomplete-todos reminder
   * (`engine/incomplete-todos-nudge.ts`). Optional: omitted means the scan
   * does not run at all.
   */
  nudgeStrandedIdleTodos?: (db: AppDb, opts: { agentId: number }) => Promise<void>;
  isRuntimeConnected: (runtimeId: string) => boolean;
  readRetryResumeCandidates?: typeof readSchedulerRetryResumeCandidates;
  readLongIdleWorkersCandidates?: typeof readSchedulerLongIdleWorkersCandidates;
  readStaleBlockersCandidates?: typeof readSchedulerStaleBlockersCandidates;
  readStrandedIdleTodosCandidates?: typeof readStrandedIdleTodosCandidates;
  log?: (message: string) => void;
}

export async function runRuntimeSlotReleasePass(
  deps: SchedulerRuntimeDeps,
  /** Scans a probe found empty; an omitted or true gate runs its scan. */
  gates: Partial<Record<"longIdleWorkers" | "staleBlockers" | "strandedIdleTodos", boolean>> = {},
): Promise<void> {
  const { db, runtimeId } = deps;
  const now = deps.now();
  const log = (message: string): void => {
    deps.log?.(message);
  };
  const nudgeLongIdleWorkers = deps.nudgeLongIdleWorkers;
  if (nudgeLongIdleWorkers && gates.longIdleWorkers !== false) {
    await scanRuntimeCandidates(
      (after) =>
        (deps.readLongIdleWorkersCandidates ?? readSchedulerLongIdleWorkersCandidates)(db, {
          after,
          now,
          runtimeId,
        }),
      (candidate) => nudgeLongIdleWorkers(db, { taskId: candidate.taskId, now }),
      log,
    );
  }
  const nudgeStaleBlockers = deps.nudgeStaleBlockers;
  if (nudgeStaleBlockers && gates.staleBlockers !== false) {
    await scanRuntimeCandidates(
      (after) =>
        (deps.readStaleBlockersCandidates ?? readSchedulerStaleBlockersCandidates)(db, {
          after,
          now,
          runtimeId,
        }),
      (candidate) => nudgeStaleBlockers(db, { taskId: candidate.taskId, now }),
      log,
    );
  }
  const nudgeStrandedIdleTodos = deps.nudgeStrandedIdleTodos;
  if (nudgeStrandedIdleTodos && gates.strandedIdleTodos !== false) {
    await scanRuntimeCandidates(
      (after) =>
        (deps.readStrandedIdleTodosCandidates ?? readStrandedIdleTodosCandidates)(db, {
          after,
          now,
          runtimeId,
          limit: SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT,
        }),
      (candidate) => nudgeStrandedIdleTodos(db, { agentId: candidate.agentId }),
      log,
    );
  }
  try {
    await deps.sweepDormancy?.(db, { now });
  } catch (error) {
    if (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
      throw error;
    log(
      `scheduler: dormancy sweep failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function runRuntimeRetryPass(deps: SchedulerRuntimeDeps): Promise<void> {
  const { db, runtimeId } = deps;
  const now = deps.now();
  const log = (message: string): void => {
    deps.log?.(message);
  };
  await scanRuntimeCandidates(
    (after) =>
      (deps.readRetryResumeCandidates ?? readSchedulerRetryResumeCandidates)(db, {
        after,
        now,
        runtimeId,
      }),
    async (candidate) => {
      if (candidate.runtimeId !== null && deps.isRuntimeConnected(candidate.runtimeId)) {
        try {
          await deps.resumeRetryParked(db, { agentId: candidate.agentId });
        } catch (err) {
          if (err instanceof WakeupLeaseLostError || err instanceof SessionSupersededError)
            throw err;
          log(
            `scheduler: resume quota-parked agent ${String(candidate.agentId)} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    },
    log,
  );
}

async function scanRuntimeCandidates<
  T extends { taskId: string; cursor?: string; agentId?: number },
>(
  read: (after: string | null) => Promise<T[]>,
  run: (candidate: T) => Promise<void>,
  log: (message: string) => void,
): Promise<void> {
  let after: string | null = null;
  for (;;) {
    const rows = await read(after);
    for (const candidate of rows) {
      try {
        await run(candidate);
      } catch (error) {
        if (error instanceof WakeupLeaseLostError || error instanceof SessionSupersededError)
          throw error;
        log(
          `scheduler: candidate ${candidate.taskId} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < SCHEDULER_HOUSEKEEPING_CANDIDATE_LIMIT) return;
    after = last.cursor ?? String(last.agentId ?? last.taskId);
  }
}
