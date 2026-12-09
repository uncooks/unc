import { sql, type SQL } from "drizzle-orm";
import type { agents, taskStates, tasks } from "@/server/db/schema";

/**
 * How long an idle review coordinator keeps its preview dev server before idle
 * rest may stop it. Past the cap the process stops, the server goes with it and
 * the dormancy hold below lifts, so the runtime can rest again.
 */
export const REVIEW_PREVIEW_IDLE_CAP_MS = 30 * 60_000;
export const REVIEW_PREVIEW_IDLE_CAP_SECONDS = REVIEW_PREVIEW_IDLE_CAP_MS / 1000;

/**
 * A task in review with Run dev server on keeps its coordinator alive while the
 * coordinator's preview server runs, so the user can open it.
 */
export function reviewPreviewHolds(
  task: Pick<typeof tasks.$inferSelect, "runDevServer">,
  state: Pick<typeof taskStates.$inferSelect, "phase">,
  agent: Pick<typeof agents.$inferSelect, "wireName" | "devServerUrl">,
): boolean {
  return (
    task.runDevServer &&
    state.phase === "assess" &&
    agent.wireName === "coordinator" &&
    agent.devServerUrl !== null
  );
}

/**
 * Task-scoped hold for the dormancy sweep, correlated to the outer `tasks` row.
 * A dream in flight lifts it so the sweep can still time that dream out. The
 * CASE skips both agent probes for tasks without the flag; `OFFSET 0` keeps
 * each a per-task lookup instead of a hashed scan over every coordinator.
 */
export function taskReviewPreviewHoldSql(phase: SQL): SQL {
  return sql`(CASE WHEN ${phase} = 'assess' AND tasks.run_dev_server
    THEN EXISTS (SELECT 1 FROM agents preview_agent
      WHERE preview_agent.task_id = tasks.id AND preview_agent.wire_name = 'coordinator'
        AND preview_agent.dev_server_url IS NOT NULL OFFSET 0)
      AND NOT EXISTS (SELECT 1 FROM agents dreaming_agent
        WHERE dreaming_agent.task_id = tasks.id
          AND dreaming_agent.dreaming_requested_at IS NOT NULL OFFSET 0)
    ELSE false END)`;
}

/** Agent-scoped hold for idle rest, correlated to the outer `agents` row. */
export function agentReviewPreviewHoldSql(): SQL {
  return sql`(agents.wire_name = 'coordinator' AND agents.dev_server_url IS NOT NULL
    AND EXISTS (SELECT 1 FROM tasks preview_task
      JOIN task_states preview_state ON preview_state.task_id = preview_task.id
      WHERE preview_task.id = agents.task_id AND preview_task.run_dev_server
        AND preview_state.phase = 'assess' OFFSET 0))`;
}

/** Idle-rest interval for the outer `agents` row: the runtime's, raised to the cap while the preview holds. */
export function reviewPreviewIdleIntervalSql(base: SQL): SQL {
  return sql`(CASE WHEN ${agentReviewPreviewHoldSql()}
    THEN greatest(${base}, ${REVIEW_PREVIEW_IDLE_CAP_SECONDS} * interval '1 second')
    ELSE ${base} END)`;
}

/**
 * `idleSince <= clock - interval` for the outer `agents` row, the interval
 * raised to the cap while the preview holds. The base comparison stays a
 * plain range so it can drive the idle index.
 */
export function reviewPreviewIdleElapsedSql(idleSince: SQL, clock: SQL, base: SQL): SQL {
  return sql`(${idleSince} <= ${clock} - ${base}
    AND CASE WHEN ${agentReviewPreviewHoldSql()}
      THEN ${idleSince} <= ${clock} - greatest(${base}, ${REVIEW_PREVIEW_IDLE_CAP_SECONDS} * interval '1 second')
      ELSE true END)`;
}

/** Idle-rest timeout for one agent: the runtime's, raised to the cap while the preview holds. */
export function reviewPreviewIdleTimeoutSeconds(base: number, holds: boolean): number {
  return holds ? Math.max(base, REVIEW_PREVIEW_IDLE_CAP_SECONDS) : base;
}
