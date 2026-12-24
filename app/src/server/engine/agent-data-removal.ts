import { and, eq, sql } from "drizzle-orm";
import { dbNow } from "@/server/db/sql-clock";
import { agentDataRemovals, runtimes } from "@/server/db/schema";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { requestDispatch } from "@/server/scheduler/wakeups";
import type { Tx } from "@/server/task-state/tx";

type RemovalRow = typeof agentDataRemovals.$inferSelect;
export type RemovalRequest = Pick<RemovalRow, "agentId" | "runtimeId" | "scope">;
const REMOVAL_PRIORITY_INTERVAL_SECONDS = 60;
export const REMOVAL_FORK_HOLD_MS = 15 * 60_000;

export const AGENT_DATA_REMOVAL_FAILURE_CODE = "agent_data_removal_failed";
export const REMOVAL_WAIT_MESSAGE = "Agent data removal is pending; try again";
export const DOCUMENT_REPAIR_REMOVAL_WAIT =
  "Post-merge document repair waits for agent data removal";
const REMOVAL_RECHECK_MIN_MS = 60_000;

export function nextRemovalRecheckAt(now: Date, until: Date): Date {
  return new Date(Math.max(now.getTime() + REMOVAL_RECHECK_MIN_MS, until.getTime()));
}

/** Check at the socket boundary, including time spent waiting for owner locks. */
export async function removalHoldOpen(db: AppDbOrTx, expiresAt: Date): Promise<boolean> {
  const { rows } = await db.execute<{ open: boolean }>(
    sql`SELECT ${expiresAt}::timestamptz > clock_timestamp() AS open`,
  );
  return rows[0]?.open === true;
}

export class AgentDataRemovalPendingError extends CommandNotDispatchedError {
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

export function isAgentDataRemovalPendingError(
  // oxlint-disable-next-line typescript/no-restricted-types -- Accepts a caught exception from local or relayed dispatch.
  error: unknown,
): error is AgentDataRemovalPendingError {
  return (
    error instanceof AgentDataRemovalPendingError ||
    (error instanceof Error && error.name === "AgentDataRemovalPendingError")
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
