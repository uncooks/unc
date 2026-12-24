import { and, eq, sql } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import { agentDataRemovals, runtimes } from "@/server/db/schema";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { SessionSupersededError, type AppDbOrTx } from "@/server/runtime/session-authority";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { Tx } from "@/server/task-state/tx";

type RemovalRow = typeof agentDataRemovals.$inferSelect;
type RemovalRequest = Pick<RemovalRow, "agentId" | "runtimeId" | "scope">;
const REMOVAL_PRIORITY_INTERVAL_SECONDS = 60;
const REMOVAL_WAIT_MESSAGE = "Agent data removal is pending; try again";

export class AgentDataRemovalPendingError extends SessionSupersededError {
  constructor(lastError: string | null) {
    super(lastError ?? REMOVAL_WAIT_MESSAGE);
    this.name = "AgentDataRemovalPendingError";
  }
}
registerRuntimePolicyError("AgentDataRemovalPendingError", AgentDataRemovalPendingError.prototype);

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

export async function removalPending(
  tx: AppDbOrTx,
  runtimeId: string,
  agentId: number,
): Promise<RemovalRow | undefined> {
  const [row] = await tx
    .select()
    .from(agentDataRemovals)
    .where(and(eq(agentDataRemovals.runtimeId, runtimeId), eq(agentDataRemovals.agentId, agentId)));
  return row;
}

export function noAgentDataRemovalSql(
  runtimeId: string | ReturnType<typeof sql>,
  agentId: ReturnType<typeof sql>,
) {
  return sql`NOT EXISTS (SELECT 1 FROM ${agentDataRemovals}
    WHERE ${agentDataRemovals.runtimeId} = ${runtimeId}
      AND ${agentDataRemovals.agentId} = ${agentId})`;
}

/** Call with the agent lock retained through the socket send. */
export async function assertAgentDataRemovalCleared(
  tx: Tx,
  runtimeId: string | null,
  agentId: number,
) {
  const row = runtimeId === null ? undefined : await removalPending(tx, runtimeId, agentId);
  if (row) throw new AgentDataRemovalPendingError(row.lastError);
}

/** Prioritize a waiting start without postponing a removal that is already due. */
export async function prioritizeAgentDataRemoval(
  tx: Tx,
  runtimeId: string,
  agentId: number,
): Promise<RemovalRow | undefined> {
  const [row] = await tx
    .select()
    .from(agentDataRemovals)
    .where(and(eq(agentDataRemovals.runtimeId, runtimeId), eq(agentDataRemovals.agentId, agentId)))
    .for("update");
  if (!row) return;
  const eligible = sql`(${agentDataRemovals.attemptedAt} IS NULL OR ${agentDataRemovals.attemptedAt} <= ${dbNow()} - make_interval(secs => ${REMOVAL_PRIORITY_INTERVAL_SECONDS}::integer))`;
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
  return updated ?? row;
}
