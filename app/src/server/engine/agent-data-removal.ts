import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { and, eq, sql } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import { agentDataRemovals, agents, runtimes, tasks } from "@/server/db/schema";
import { requestDispatch } from "@/server/scheduler/dispatch-demand";
import type { Tx } from "@/server/task-state/tx";
import { AgentDataRemovalPendingError, nextRemovalRecheckAt } from "./agent-data-removal-state";

export {
  AGENT_DATA_REMOVAL_FAILURE_CODE,
  AgentDataRemovalPendingError,
  DOCUMENT_REPAIR_REMOVAL_WAIT,
  isAgentDataRemovalPendingError,
  nextRemovalRecheckAt,
  noAgentDataRemovalSql,
  removalHoldOpen,
  removalPending,
  REMOVAL_FORK_HOLD_MS,
  REMOVAL_WAIT_MESSAGE,
} from "./agent-data-removal-state";

type RemovalRow = typeof agentDataRemovals.$inferSelect;
export type RemovalRequest = Pick<RemovalRow, "agentId" | "runtimeId" | "scope">;
const REMOVAL_PRIORITY_INTERVAL_SECONDS = 60;
/** Call under the affected agent locks; an absent agent has no row to lock. */
export async function requestAgentDataRemoval(
  tx: Tx,
  requests: readonly RemovalRequest[],
): Promise<void> {
  if (!requests.length) return;
  const { rows } = await tx.execute<{ runtime_id: string }>(sql`
    INSERT INTO ${agentDataRemovals} (runtime_id, agent_id, scope)
    SELECT input."runtimeId", input."agentId",
           CASE WHEN bool_or(input.scope = 'agent') THEN 'agent' ELSE 'checkout' END
    FROM jsonb_to_recordset(${JSON.stringify(requests)}::jsonb)
         AS input("runtimeId" text, "agentId" integer, scope text)
    JOIN ${runtimes} ON ${runtimes.id} = input."runtimeId"
    GROUP BY input."runtimeId", input."agentId"
    ORDER BY input."runtimeId", input."agentId"
    ON CONFLICT (runtime_id, agent_id) DO UPDATE
    SET id = excluded.id, scope = excluded.scope, retry_at = excluded.retry_at,
        attempted_at = NULL, last_error = NULL
    WHERE ${agentDataRemovals.scope} = 'checkout' AND excluded.scope = 'agent'
    RETURNING runtime_id
  `);
  await requestDispatch(
    tx,
    rows.map((row) => row.runtime_id),
    { lane: "service" },
  );
}

type LaunchDecision =
  | { kind: "clear" }
  | { kind: "wait"; until: Date }
  | { kind: "failed"; error: string };

/** Classify under one database clock. The send guard only reads, since it rolls back on refusal. */
export async function agentDataLaunchDecision(
  tx: Tx,
  runtimeId: string,
  agentId: number,
  { prioritize = true }: { prioritize?: boolean } = {},
): Promise<LaunchDecision> {
  const eligible = sql<boolean>`(${agentDataRemovals.attemptedAt} IS NULL OR ${agentDataRemovals.attemptedAt} <= ${dbNow()} - make_interval(secs => ${REMOVAL_PRIORITY_INTERVAL_SECONDS}::integer))`;
  const query = tx
    .select({ row: agentDataRemovals, eligible })
    .from(agentDataRemovals)
    .where(and(eq(agentDataRemovals.runtimeId, runtimeId), eq(agentDataRemovals.agentId, agentId)));
  const [current] = await (prioritize ? query.for("update") : query);
  if (!current) return { kind: "clear" };
  const { row } = current;
  if (row.lastError !== null && !current.eligible) return { kind: "failed", error: row.lastError };
  if (!prioritize) return { kind: "wait", until: row.retryAt };
  const [updated] = await tx
    .update(agentDataRemovals)
    .set({
      wanted: true,
      retryAt: sql`CASE WHEN ${eligible} THEN least(${agentDataRemovals.retryAt}, ${dbNow()}) ELSE ${agentDataRemovals.retryAt} END`,
    })
    .where(
      and(
        eq(agentDataRemovals.id, row.id),
        sql`(NOT ${agentDataRemovals.wanted} OR (${eligible} AND ${agentDataRemovals.retryAt} > ${dbNow()}))`,
      ),
    )
    .returning();
  if (updated) await requestDispatch(tx, runtimeId, { lane: "service", dueAt: updated.retryAt });
  return { kind: "wait", until: (updated ?? row).retryAt };
}

/** Call with the agent lock retained through the socket send. */
export async function assertAgentDataRemovalCleared(
  tx: Tx,
  runtimeId: string | null,
  agentId: number,
) {
  if (runtimeId === null) return;
  const decision = await agentDataLaunchDecision(tx, runtimeId, agentId, { prioritize: false });
  if (decision.kind !== "clear")
    throw new AgentDataRemovalPendingError(decision.kind === "failed" ? decision.error : null);
}

/** Lock the same owner as removal settlement through release of a waiter claim. */
export async function lockedFollowupRemovalRetryAt(
  tx: Tx,
  taskId: string,
  hasExactWake: boolean,
): Promise<Date> {
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK);
  const [agent] = task
    ? await tx
        .select({ id: agents.id, runtimeId: agents.runtimeId })
        .from(agents)
        .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")))
        .for("share")
    : [];
  const now = await dueWorkTime(tx);
  if (!agent?.runtimeId) return now;
  const decision = await agentDataLaunchDecision(tx, agent.runtimeId, agent.id, {
    prioritize: false,
  });
  if (decision.kind !== "wait") return now;
  return nextRemovalRecheckAt(now, hasExactWake ? decision.until : now);
}
