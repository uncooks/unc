import { agentExecutionStatusSql } from "./agent-execution-status";
import { sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "./tx";

export class TaskExecutionPausedError extends Error {
  constructor() {
    super("Task paused by user.");
    this.name = "TaskExecutionPausedError";
  }
}

export interface TaskPauseApplicability {
  taskId: SQL;
  agentId?: SQL;
  sourceTaskId?: SQL;
}

/** Advisory SQL and locked admission share the same own/source/validation/goal applicability. */
function pauseApplicabilityTaskIdsSql(input: TaskPauseApplicability, ownAgentTask = false): SQL {
  const seeds = [sql`SELECT ${input.taskId}::text AS id`];
  if (input.sourceTaskId) seeds.push(sql`SELECT ${input.sourceTaskId}::text`);
  if (input.agentId) {
    if (!ownAgentTask)
      seeds.push(
        sql`SELECT pause_agent.task_id FROM agents pause_agent WHERE pause_agent.id=${input.agentId}`,
      );
    seeds.push(sql`SELECT task_id FROM validations WHERE validator_agent_id=${input.agentId}
      AND status IN ('queued','running')`);
    seeds.push(sql`SELECT scope.task_id FROM (SELECT owner.id FROM task_agent_resume_owners owner
      WHERE owner.agent_id=${input.agentId} OFFSET 0) owner
      CROSS JOIN LATERAL (SELECT scope.task_id FROM task_agent_pause_scopes scope
        WHERE scope.resume_owner_id=owner.id OFFSET 0) scope`);
  }
  return pauseAncestrySql(seeds, seeds.length === 1);
}

// Parent pause ancestry admits goal parents; collaboration semantics extend this seam.
function pauseAncestrySql(seeds: SQL[], singleSeed = false): SQL {
  return sql`WITH RECURSIVE applicable(id) AS (
      ${sql.join(seeds, sql` UNION `)} ${singleSeed ? sql`LIMIT 1` : sql``}
    ),
    ancestry(id, parent_task_id, goal_task_id, related_task_id, promoted_to_backlog_at, kind, path) AS (
      SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,t.kind,ARRAY[t.id]
      FROM applicable a CROSS JOIN LATERAL (
        SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,t.kind
        FROM tasks t WHERE t.id=a.id LIMIT 1
      ) t
      UNION ALL
      SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,p.kind,a.path || p.id
      FROM ancestry a JOIN LATERAL (
        SELECT DISTINCT id FROM unnest(ARRAY[a.parent_task_id,a.goal_task_id,a.related_task_id]) parent(id)
        WHERE id IS NOT NULL LIMIT 3
      ) parent ON NOT parent.id=ANY(a.path)
      CROSS JOIN LATERAL (
        SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,p.kind
        FROM tasks p WHERE p.id=parent.id LIMIT 1
      ) p
      WHERE a.promoted_to_backlog_at IS NULL
        AND cardinality(a.path)<65
    ) SELECT DISTINCT a.id FROM ancestry a
      WHERE a.id IN (SELECT id FROM applicable) OR a.kind='goal'`;
}

export function taskExecutionUnpausedSql(input: TaskPauseApplicability): SQL<boolean> {
  return executionUnpausedSql(input, false);
}

/** The supplied row already supplies its own task seed; retain validator/scope ancestry. */
export function agentOwnTaskUnpausedSql(agent: SQL, ownState?: SQL): SQL<boolean> {
  return executionUnpausedSql(
    { taskId: sql`${agent}.task_id`, agentId: sql`${agent}.id` },
    true,
    ownState,
  );
}

function executionUnpausedSql(
  input: TaskPauseApplicability,
  ownAgentTask: boolean,
  ownState?: SQL,
): SQL<boolean> {
  return sql<boolean>`(
    ${
      ownState
        ? sql`${ownState}.task_id=${input.taskId} AND ${ownState}.paused_at IS NULL`
        : sql`(SELECT true FROM task_states required_state WHERE required_state.task_id=${input.taskId} LIMIT 1) IS TRUE`
    }
    AND (SELECT true FROM (${pauseApplicabilityTaskIdsSql(input, ownAgentTask)}) applicable
      CROSS JOIN LATERAL (SELECT 1 FROM task_states paused
        WHERE paused.task_id=applicable.id AND paused.paused_at IS NOT NULL LIMIT 1) paused
      LIMIT 1) IS NOT TRUE
  )`;
}

/** Discover before owner acquisition, then repeat after locks and retry the transaction on growth. */
export async function readTaskPauseApplicabilityTaskIds(
  db: AppDb | Tx,
  input: { taskId: string; agentId?: number; sourceTaskId?: string },
): Promise<string[]> {
  const result = await db.execute<{ id: string }>(
    pauseApplicabilityTaskIdsSql({
      taskId: sql`${input.taskId}`,
      ...(input.agentId === undefined ? {} : { agentId: sql`${input.agentId}` }),
      ...(input.sourceTaskId === undefined ? {} : { sourceTaskId: sql`${input.sourceTaskId}` }),
    }),
  );
  return result.rows.map((row) => row.id).sort();
}

/** Includes validators paused through a target task even while their own goal stays running. */
export function agentExecutionPausedSql(agentId: SQL): SQL<boolean> {
  return sql<boolean>`coalesce(${agentExecutionStatusSql(agentId)} = 'paused', true)`;
}

/** Early checks are advisory. Final callers must hold every applicable owner and re-read after locks. */
export async function readTaskExecutionPaused(
  db: AppDb | Tx,
  input: { taskId: string; agentId?: number; sourceTaskId?: string },
): Promise<boolean> {
  const [row] = (
    await db.execute<{ unpaused: boolean }>(
      sql`SELECT ${taskExecutionUnpausedSql({
        taskId: sql`${input.taskId}`,
        ...(input.agentId === undefined ? {} : { agentId: sql`${input.agentId}` }),
        ...(input.sourceTaskId === undefined ? {} : { sourceTaskId: sql`${input.sourceTaskId}` }),
      })} AS unpaused`,
    )
  ).rows;
  return row?.unpaused !== true;
}

/** Fresh per-owner results; callers retain the same owner locks as scalar admission. */
export async function readTaskExecutionPausedBatch(
  db: AppDb | Tx,
  inputs: readonly { taskId: string; agentId: number }[],
): Promise<{ taskId: string; agentId: number; paused: boolean }[]> {
  const requested = new Map(
    inputs.map((input) => [JSON.stringify([input.taskId, input.agentId]), input]),
  );
  if (requested.size === 0) return [];
  const values = sql.join(
    [...requested.values()].map((input) => sql`(${input.taskId}::text, ${input.agentId}::integer)`),
    sql`, `,
  );
  const { rows } = await db.execute<{ taskId: string; agentId: number; unpaused: boolean }>(sql`
    SELECT requested_pause_owner.task_id AS "taskId", requested_pause_owner.agent_id AS "agentId",
      ${taskExecutionUnpausedSql({
        taskId: sql`requested_pause_owner.task_id`,
        agentId: sql`requested_pause_owner.agent_id`,
      })} AS unpaused
    FROM (VALUES ${values}) AS requested_pause_owner(task_id, agent_id)`);
  return rows.map((row) => ({
    taskId: row.taskId,
    agentId: row.agentId,
    paused: !row.unpaused,
  }));
}

/** No acquisition: callers supply fresh, complete task/source/validation/goal rows they already hold. */
export function assertTaskExecutionUnpaused(
  heldStates: readonly { pausedAt: Date | null }[],
): void {
  if (heldStates.length === 0 || heldStates.some((state) => state.pausedAt !== null))
    throw new TaskExecutionPausedError();
}

/** Same closure as scalar admission, with one union for the whole discovered owner set. */
export async function readTaskPauseApplicabilityTaskIdsBatch(
  db: AppDb | Tx,
  taskIds: readonly string[],
  agentIds: readonly number[],
): Promise<string[]> {
  const seeds = [
    sql`SELECT unnest(ARRAY[${sql.join(
      [...new Set(taskIds)].map((id) => sql`${id}`),
      sql`, `,
    )}]::text[]) AS id`,
  ];
  if (agentIds.length) {
    const ids = sql`ARRAY[${sql.join(
      [...new Set(agentIds)].map((id) => sql`${id}`),
      sql`, `,
    )}]::integer[]`;
    seeds.push(sql`SELECT task_id FROM agents WHERE id=ANY(${ids})`);
    seeds.push(sql`SELECT task_id FROM validations WHERE validator_agent_id=ANY(${ids})
      AND status IN ('queued','running')`);
    seeds.push(sql`SELECT scope.task_id FROM task_agent_pause_scopes scope
      JOIN task_agent_resume_owners owner ON owner.id=scope.resume_owner_id
      WHERE owner.agent_id=ANY(${ids})`);
  }
  const result = await db.execute<{ id: string }>(pauseAncestrySql(seeds));
  return result.rows.map((row) => row.id).sort();
}
