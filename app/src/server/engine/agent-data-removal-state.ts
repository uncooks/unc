import { and, eq, sql } from "drizzle-orm";
import { CLOSURE_REVIEW_DREAM_HOLD_MS } from "./closure-review-dream-config";
import { agentDataRemovals, type agents, type taskStates } from "@/server/db/schema";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { CommandNotDispatchedError } from "@/server/runtime/command-errors";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

type RemovalRow = typeof agentDataRemovals.$inferSelect;
export const REMOVAL_FORK_HOLD_MS = 15 * 60_000;

export const AGENT_DATA_REMOVAL_FAILURE_CODE = "agent_data_removal_failed";
export const FOLLOWUP_REMOVAL_WAIT_CODE = "agent_data_removal_pending";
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

/** A successfully closed task's checkout teardown still waits for its coordinator's review. */
export async function closureReviewHoldOpen(
  tx: AppDbOrTx,
  agent: Pick<typeof agents.$inferSelect, "wireName">,
  state: Pick<typeof taskStates.$inferSelect, "phase" | "outcome"> | undefined,
  removal: Pick<RemovalRow, "scope" | "createdAt">,
): Promise<boolean> {
  return (
    removal.scope === "checkout" &&
    agent.wireName === "coordinator" &&
    state?.phase === "closed" &&
    state.outcome === "success" &&
    (await removalHoldOpen(
      tx,
      new Date(removal.createdAt.getTime() + CLOSURE_REVIEW_DREAM_HOLD_MS),
    ))
  );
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

export function agentDataResetValues(
  scope: RemovalRow["scope"],
  executionRepo: (typeof agents.$inferSelect)["executionRepo"],
) {
  const repository =
    executionRepo?.kind === "git" && executionRepo.legacyPark
      ? (({ legacyPark: _legacyPark, ...rest }) => rest)(executionRepo)
      : undefined;
  return {
    pid: null,
    worktreePath: "",
    devServerId: null,
    devServerUrl: null,
    playwrightSessions: null,
    ...clearResourceUsageOnProcessChange({ pid: null }),
    ...(repository && { executionRepo: repository }),
    ...(scope === "agent" && {
      sessionId: null,
      sessionProvisional: false,
      sessionStartedAt: null,
      promptSnapshot: null,
      promptSnapshotFingerprint: null,
    }),
  };
}
