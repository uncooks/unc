import { and, eq, sql } from "drizzle-orm";
import { agentDataRemovals, runtimes } from "@/server/db/schema";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { Tx } from "@/server/task-state/tx";

type RemovalRow = typeof agentDataRemovals.$inferSelect;
type RemovalRequest = Pick<RemovalRow, "agentId" | "runtimeId" | "scope">;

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
  tx: Tx,
  runtimeId: string,
  agentId: number,
): Promise<RemovalRow | undefined> {
  const [row] = await tx
    .select()
    .from(agentDataRemovals)
    .where(and(eq(agentDataRemovals.runtimeId, runtimeId), eq(agentDataRemovals.agentId, agentId)));
  return row;
}
