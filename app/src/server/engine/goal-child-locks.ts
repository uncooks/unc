import { rootCollabTaskSql } from "@/server/task-state/task-batch-locks";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import type { Tx } from "@/server/task-state/tx";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, sql } from "drizzle-orm";
import { agents, taskStates, tasks, type TaskKind } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Related-only collabs are roots; structurally owned collabs wait for the goal prefix. */
export async function lockRootCollabBeforeGoalPrefix(tx: AppDbOrTx, taskId: string): Promise<void> {
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), rootCollabTaskSql()))
    .for(TASK_ROW_LOCK);
}

/**
 * A related-only collab locks before the goal prefix. Structurally owned
 * collabs take their task lock after this prefix.
 */
export async function lockGoalOwnerPrefix(
  tx: AppDbOrTx,
  input: { goalTaskId: string; ownerTaskId: string },
) {
  const result = await tx.execute<{ owner_kind: TaskKind | null; goalie_agent_id: number | null }>(
    sql`SELECT
      (SELECT ${tasks.kind} FROM ${tasks} WHERE ${tasks.id} = ${input.ownerTaskId}) AS owner_kind,
      (SELECT ${agents.id} FROM ${agents}
        WHERE ${agents.taskId} = ${input.goalTaskId} AND ${agents.wireName} = 'coordinator'
        LIMIT 1) AS goalie_agent_id`,
  );
  const [row] = result.rows;
  if (row?.owner_kind === "collab") await lockRootCollabBeforeGoalPrefix(tx, input.ownerTaskId);
  return lockGoalChildParentRows(tx, {
    goalTaskId: input.goalTaskId,
    goalieAgentId: row?.goalie_agent_id ?? null,
  });
}

export interface GoalChildParentLockInput {
  goalTaskId: string;
  goalieAgentId: number | null;
}

/** Orchestration parents share the parent-first task owner lock chain. */
export function isOrchestrationParentKind(kind: TaskKind): boolean {
  return kind === "goal" || kind === "collab";
}

/**
 * Canonical parent-child lock chain: goal task, goal state, goalie, child task,
 * child state, then attempt/findings. Result acceptance writers join the
 * chain here before they take a child task lock. This includes command receipt
 * reservation: its authority-task and attempt FKs acquire row locks during the
 * insert, so the reservation must lock the parent rows before reaching them.
 */
export async function lockTaskParentRows(
  tx: AppDbOrTx,
  input: { parentTaskId: string; coordinatorAgentId: number | null },
  options: { noWait?: boolean } = {},
) {
  const [goal] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.parentTaskId))
    .for(TASK_ROW_LOCK, options.noWait ? { noWait: true } : undefined)
    .limit(1);
  const [goalState] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.parentTaskId))
    .for("update", options.noWait ? { noWait: true } : undefined)
    .limit(1);
  const [goalie] =
    input.coordinatorAgentId === null
      ? []
      : await tx
          .select()
          .from(agents)
          .where(eq(agents.id, input.coordinatorAgentId))
          .for("update", options.noWait ? { noWait: true } : undefined)
          .limit(1);
  return {
    goal,
    goalState,
    goalie,
    prefix: goal && goalState ? lifecycleTaskPrefixFromLockedRows(tx as Tx, goal, goalState) : null,
  };
}

/** Goal integration adapter; runtime/branch/validator callers retain goal identity. */
export async function lockGoalChildParentRows(
  tx: AppDbOrTx,
  input: GoalChildParentLockInput,
  options: { noWait?: boolean } = {},
) {
  return lockTaskParentRows(
    tx,
    { parentTaskId: input.goalTaskId, coordinatorAgentId: input.goalieAgentId },
    options,
  );
}
