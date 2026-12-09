import { isSpawnFailureFence } from "@/lib/agent-error-kind";
/**
 * Helpers for keeping `agents.stoppedAt` and the `agents.runningMs` /
 * `agents.runningSince` running-time accumulator in sync with state transitions.
 * `agents.stoppedAt` is set when the agent moves to a non-live state
 * (`unknown`, `errored`) and cleared on any transition back into a live
 * state (`working`, `idle`, `dreaming`).
 *
 * Spread these into the `set()` object at every agent-state mutation site:
 *
 * ```ts
 * await db.update(agents).set({
 *   state: newState,
 *   pid: null,
 *   ...stoppedAtFor(newState),
 * }).where(eq(agents.id, agentId));
 * ```
 *
 * Callers that always transition to the same terminal/live value can use the
 * shorthand constants instead.
 */

import { sql, type SQL } from "drizzle-orm";
import { agents, MILLISECOND_NOW, type AgentState } from "@/server/db/schema";
import { hasQuotaMarker } from "@/server/db/agent-retry";
const STOPPED_AGENT_STATES: readonly AgentState[] = ["unknown", "errored"];

export function isStoppedAgentState(state: AgentState): boolean {
  return STOPPED_AGENT_STATES.includes(state);
}

/**
 * Returns `{ stoppedAt: Date | null }` to spread into a `db.update(agents).set({...})`.
 * Setting to `Date` records the time the agent entered a non-live state;
 * setting to `null` clears it on any transition back to a live state.
 */
export function stoppedAtFor(state: AgentState): {
  stoppedAt: Date | null;
  errorCoordinatorNotifiedAt?: null;
} {
  return {
    stoppedAt: isStoppedAgentState(state) ? new Date() : null,
    ...(state === "errored" ? {} : { errorCoordinatorNotifiedAt: null }),
  };
}

/**
 * Returns SQL fragments `{ runningMs, runningSince }` to spread into a
 * `db.update(agents).set({ state: newState, … })`. Keeps the denormalized
 * running-time accumulator (`agents.runningMs` / `agents.runningSince`)
 * in sync with the `state` column. Spread it at
 * every state-mutation site alongside `stoppedAtFor`.
 *
 * The expressions read the **old** row (Postgres evaluates `UPDATE … SET` RHS
 * against the pre-update row), so the increment is exact and atomic without a
 * pre-read:
 * - entering `working` from a non-running state stamps `runningSince` with the
 *   database clock at {@link MILLISECOND_NOW} resolution — `runningSince` is
 *   pinned by the agent owner CAS, which can only bind a millisecond `Date`;
 * - a `working → working` transition keeps `runningSince` (interval continues);
 * - leaving `working` folds `now - runningSince` into `runningMs` and clears
 *   `runningSince`.
 *
 * Only spread on updates that actually change `state`; never on inserts (the
 * column defaults — `runningMs = 0`, `runningSince = NULL` — are already
 * correct for fresh / pre-created agents).
 */
/**
 * Reset the intentional-stop marker (`agents.intentionalStopAt` / `stopReason`)
 * and the workspace-clean bookkeeping back to NULL. Spread into the
 * `db.update(agents).set({...})` at every unknown→live resurrection site
 * (respawn, fork spawn, resume-from-review, spawnCoordinator
 * existing-agent branches, quota-park resume) so a stale marker from a prior
 * user Stop can't suppress `resumeInterruptedAgents` auto-resuming a *later*
 * genuine interruption.
 *
 * The three workspace-clean columns ride along because they answer the same
 * question — "is this agent done with its directory?" — and the answer is no
 * the moment it comes back. Clearing `workspaceCleanedAt` makes the tree
 * eligible again once the resurrected agent is done with it a second time;
 * clearing the claim keeps a settlement from an in-flight command off a row
 * that is no longer the workspace it was claimed against.
 */
/**
 * The refusal every spawn path owes an armed row, spelled once because the
 * spawn-request layer classifies on it (`engine/spawn-repair.ts`).
 */
export const VALIDATOR_RECYCLE_STOP_PENDING = "validator recycle stop is still pending";

/**
 * Is a validator recycle stop armed against the row's CURRENT process?
 *
 * The recycle projects the row terminal and arms its `runtime_stop` in one
 * transaction, but `executionGeneration` only advances when the runtime acks
 * that stop. Between the two the doomed process still matches the row's
 * generation, so its own reports would pass the execution fence and take the
 * row live again — with a null pid, which nothing afterwards can clear. Inside
 * that window every live transition driven by runtime evidence is obsolete.
 *
 * Lives here (dependency-free) so the capacity seam, the signal path and the
 * spawn refusals all read the same rule off the same two columns.
 */
export function validatorRecycleStopArmed(agent: {
  validatorRecycleToken: string | null;
  validatorRecycleStopConfirmedAt: Date | null;
}): boolean {
  return agent.validatorRecycleToken !== null && agent.validatorRecycleStopConfirmedAt === null;
}

/**
 * Every path that arms a new start owner clears the retry marker in the same
 * write. A due marker left on the row lets `resumeRetryParkedAgent` start the
 * agent a second time after that owner fails.
 */
export const CLEARED_RETRY_MARKER: { retryNotBefore: null; retryReason: null } = {
  retryNotBefore: null,
  retryReason: null,
};

export const CLEARED_INTENTIONAL_STOP: {
  intentionalStopAt: Date | null;
  stopReason: string | null;
  workspaceCleanedAt: Date | null;
  workspaceCleanClaimId: string | null;
  workspaceCleanClaimedAt: Date | null;
} = {
  intentionalStopAt: null,
  stopReason: null,
  workspaceCleanedAt: null,
  workspaceCleanClaimId: null,
  workspaceCleanClaimedAt: null,
};

/**
 * How long a `workspaceCleanClaimId` is honoured before another path may take
 * it. Comfortably past the runtime's 300s command clamp plus its ack, so the
 * only claim this reclaims is one whose owner died mid-flight.
 */
export const WORKSPACE_CLEAN_CLAIM_TTL_MS = 15 * 60 * 1000;

/**
 * `agents.stopReason` written when an agent is RETIRED — deliberately buried
 * because it can never finish what it was given (`engine/agent-retire.ts`).
 * Unlike an ordinary user Stop, a retired row must not be brought back by any
 * automatic path: its todos were cancelled with it. Lives here (dependency-free)
 * so both `engine/lifecycle.ts` and `engine/agent-retire.ts` can read it without
 * an import cycle.
 */
export const RETIRED_STOP_REASON = "retired";

export const RECYCLE_STOP_REFUSED_REASON = "recycle_stop_refused";

export function isRetiredStopReason(reason: string | null): boolean {
  return reason === RETIRED_STOP_REASON || reason === RECYCLE_STOP_REFUSED_REASON;
}

/** Null-safe match for the same stop reasons used by recovery admission. */
export function retiredStopReasonSql(reason: SQL): SQL<boolean> {
  return sql`(${reason} IN (${RETIRED_STOP_REASON}, ${RECYCLE_STOP_REFUSED_REASON})) IS TRUE`;
}

/** Buried by `retireAgent`: no automatic path resumes, respawns or retries it. */
export function isRetiredAgent(agent: {
  stopReason: string | null;
  intentionalStopAt: Date | null;
}): boolean {
  return isRetiredStopReason(agent.stopReason) && agent.intentionalStopAt !== null;
}

/**
 * `agents.stopReason` of a fork whose context-capture attempt did not finish:
 * a dispatch or capture failure, or an attempt marker (`forkCleanupAttemptId`)
 * ActiveAgents reconciliation found without a settled spawn. The fork never
 * restarts as a plain worker; its queued assignment drops with it.
 */
export const FORK_SETUP_FAILED_STOP_REASON = "fork_setup_failed";

export type AutomaticRecoveryRefusal =
  | "manual_replacement"
  | "spawn_failed"
  | "recycle_stop_pending"
  | "nudge_loop"
  | "retired"
  | "quota_delay"
  | "goal_acceptance_freeze";

/**
 * Why no automatic path may hand this agent a process, or null when a queued
 * input is allowed to bring it back.
 *
 * ONE predicate for every automatic revival — `tryAutoRespawn`, the queued-input
 * spawn owner, the conversational revive repair and the ownerless-input sweep —
 * so a rule added for one cannot be missed by another. Deliberately NOT a
 * blanket intentional-stop check: a user Stop and a dormancy park keep their
 * long-standing "typing to a stopped agent wakes it" recovery. Only these hold:
 *
 * - a validator recycle stop still armed against the current process;
 * - a terminal spawn failure awaiting explicit user recovery;
 * - `nudge_loop` / `execution_repo_invalidated`, which need a human's Start;
 * - a retired row, buried with its cancelled todos;
 * - a goal acceptance freeze, which only the goal's review releases;
 * - an armed delay in the future, or a quota marker under disabled auto-resume.
 *   Explicit user recovery clears the marker before delivering input.
 */
export function automaticRecoveryRefusal(
  agent: {
    validatorRecycleToken: string | null;
    validatorRecycleStopConfirmedAt: Date | null;
    errorType: string | null;
    stopReason: string | null;
    intentionalStopAt: Date | null;
    retryNotBefore: Date | null;
    retryReason: typeof agents.$inferSelect.retryReason;
    goalAcceptanceFreezeToken: string | null;
  },
  now: Date = new Date(),
  autoResumeOnQuota = true,
): AutomaticRecoveryRefusal | null {
  if (agent.stopReason?.startsWith("manual_replacement:")) return "manual_replacement";
  if (agent.goalAcceptanceFreezeToken !== null) return "goal_acceptance_freeze";
  if (validatorRecycleStopArmed(agent)) return "recycle_stop_pending";
  if (isSpawnFailureFence(agent.errorType)) return "spawn_failed";
  if (agent.errorType === "nudge_loop" || agent.errorType === "execution_repo_invalidated") {
    return "nudge_loop";
  }
  if (isRetiredAgent(agent)) return "retired";
  if (
    (!autoResumeOnQuota && hasQuotaMarker(agent)) ||
    (agent.retryNotBefore !== null && agent.retryNotBefore.getTime() > now.getTime())
  ) {
    return "quota_delay";
  }
  return null;
}

/**
 * Is this agent finished with its worktree?
 *
 * The one rule behind the project cleanup command, read by both the stop paths
 * and the retention sweeper so they cannot drift. Four ways an agent is done:
 *
 * - it was asked to shut down (`shutdownRequestedAt`) — the coordinator's
 *   `stop_agent`, which for a validator stops it outright since a validator
 *   never dreams;
 * - it was retired (`RETIRED_STOP_REASON`) — buried because it could never
 *   finish what it was given, and no automatic path brings it back;
 * - its task is closed, and only a reopen resurrects it — and a reopen re-cuts
 *   from the branch rather than from whatever the old tree still holds;
 * - it is a validator whose recycle stop confirmed and nothing spawned it
 *   since. Every new round mints a fresh `slug_N` instance and only a repair
 *   calls the original reviewer back, so this row's tree would otherwise sit
 *   there until its task closes.
 *
 * Deliberately NOT done: an agent stopped by a runtime crash, redeploy or quota
 * park on a task that is still going. `resumeInterruptedAgents` brings those
 * back, and they should find their build cache where they left it.
 */
export function agentWorkspaceIsRetired(input: {
  state: AgentState;
  shutdownRequestedAt: Date | null;
  stopReason: string | null;
  taskClosed: boolean;
  validatorRecycleStopConfirmedAt: Date | null;
  lastSpawnAt: Date | null;
}): boolean {
  if (!isStoppedAgentState(input.state)) return false;
  return (
    input.taskClosed ||
    input.shutdownRequestedAt !== null ||
    input.stopReason === RETIRED_STOP_REASON ||
    validatorRecycleRetired(input)
  );
}

/**
 * The validator case of {@link agentWorkspaceIsRetired}. `unknown` only: the
 * confirmation writes `unknown`, and an `errored` row after it is a failed
 * respawn the user may restart. A spawn acked after the confirmation stamps a
 * later `lastSpawnAt`, so a revived reviewer is not done until its next stop.
 */
function validatorRecycleRetired(input: {
  state: AgentState;
  validatorRecycleStopConfirmedAt: Date | null;
  lastSpawnAt: Date | null;
}): boolean {
  const confirmedAt = input.validatorRecycleStopConfirmedAt;
  return (
    input.state === "unknown" &&
    confirmedAt !== null &&
    (input.lastSpawnAt === null || input.lastSpawnAt.getTime() <= confirmedAt.getTime())
  );
}

/**
 * The states a spawn may take an agent live FROM.
 *
 * Every automatic spawn owner claims the row by naming these, so two owners of
 * one generation serialize on the agent row lock inside `transitionAgentToLive`
 * instead of both putting a SpawnAgent on the wire. A live row with a NULL pid
 * is a spawn in flight, not an idle agent: the pid only lands when the runtime
 * acks, which is exactly the window a pid-based liveness check cannot see.
 */
export const DEAD_SPAWN_STATES: readonly AgentState[] = ["unknown", "errored"];

export function runningTimeFor(newState: AgentState): { runningMs: SQL; runningSince: SQL } {
  const isRunning = newState === "working";
  return {
    runningMs: sql`CASE
        WHEN ${agents.state} = 'working'
          AND ${isRunning ? sql`false` : sql`true`}
          AND ${agents.runningSince} IS NOT NULL
        THEN ${agents.runningMs} + greatest(0, (EXTRACT(EPOCH FROM (now() - ${agents.runningSince})) * 1000)::bigint)
        ELSE ${agents.runningMs}
      END`,
    runningSince: isRunning
      ? sql`CASE
          WHEN ${agents.state} = 'working' THEN ${agents.runningSince}
          ELSE ${MILLISECOND_NOW}
        END`
      : sql`NULL`,
  };
}
