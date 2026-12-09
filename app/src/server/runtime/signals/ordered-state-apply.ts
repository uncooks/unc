/**
 * Applying an ordered state signal, with the one guarantee the handler owes the
 * runtime: the signal is applied, or it is proven obsolete. It is never quietly
 * abandoned.
 *
 * Before this existed, every branch of `AgentStateChanged` collapsed eight
 * distinct failures into a bare `break`. A `TaskOwnerMutationConflictError` — a
 * transient lost race that a re-read wins — was discarded on the same path as a
 * permanently obsolete signal, and the receipt committed `completed` either way,
 * so the runtime acked the frame and dropped it. That is how an agent whose
 * runtime had reported idle stayed `working` forever with no log line naming it.
 *
 * Two shapes are covered because the branches genuinely differ: the live
 * transitions go through the runtime capacity seam, and the fenced projections
 * go through `authority.runFenced`. Both re-read the agent row on every attempt
 * and rebuild the mutation from it — reusing a mutation built from a stale row
 * would lose the same CAS on every retry.
 */
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { validatorRecycleStopArmed } from "@/server/db/lifecycle";
import { agents } from "@/server/db/schema";
import { logStateDecision } from "@/server/logging/state-decisions";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import {
  declineAgentLiveTransition,
  transitionAgentToLiveAtomically,
  type AgentLiveTransitionDecline,
  type AgentLiveTransitionInput,
  type AgentLiveTransitionOptions,
} from "@/server/task-state/runtime-capacity";
import type { Tx } from "@/server/task-state/tx";

export type AgentRow = typeof agents.$inferSelect;

/**
 * - `committed`    the transition is durable
 * - `obsolete`     the fact can never apply; acknowledge and drop the frame
 * - `not_applied`  the fact is still true and unrecorded; refuse the ack
 */
export type OrderedStateApply<T> =
  | { kind: "committed"; value: T }
  | { kind: "obsolete"; reason: string }
  | { kind: "not_applied"; reason: string };

/**
 * Three attempts, deliberately low. The enclosing receipt transaction holds the
 * `runtimes` row exclusively from its stream-order advance across every attempt
 * while the kernel prelocks owners in its own order, so a long loop widens a
 * deadlock window against writers that do not take the capacity lock first.
 * Drizzle also reuses savepoint names within one transaction object.
 */
export const ORDERED_STATE_ATTEMPTS = 3;

/** Signal identity carried into the decision record. */
export interface OrderedStateIdentity {
  signalId: string;
  signalType: string;
  runtimeId: string;
  agentId: number;
  taskId?: string | null;
  streamEpoch?: string | null;
  stateSequence?: number | null;
  executionGeneration?: number | null;
  spawnIncarnationId?: string | null;
  turnEpoch?: number | null;
  from?: string | null;
  to?: string | null;
}

function recordDecision(
  identity: OrderedStateIdentity,
  site: string,
  decision: "obsolete" | "not_applied" | "conflict",
  reason: string,
): void {
  logStateDecision({
    subject: "agent",
    subjectId: identity.agentId,
    decision,
    reason,
    site,
    runtimeId: identity.runtimeId,
    agentId: identity.agentId,
    taskId: identity.taskId ?? null,
    signalId: identity.signalId,
    signalType: identity.signalType,
    streamEpoch: identity.streamEpoch ?? null,
    stateSequence: identity.stateSequence ?? null,
    executionGeneration: identity.executionGeneration ?? null,
    spawnIncarnationId: identity.spawnIncarnationId ?? null,
    turnEpoch: identity.turnEpoch ?? null,
    from: identity.from ?? null,
    to: identity.to ?? null,
  });
}

/**
 * Retrying inside the receipt transaction is a SAVEPOINT, not the fresh
 * top-level transaction `src/server/db/retry.ts` mandates. That is legal here
 * for one specific reason, and only this reason: a lost owner CAS surfaces as a
 * plain JS throw from `updated.length !== 1`, never as a Postgres error, so the
 * enclosing transaction is never left in the aborted `25P02` state and
 * `rollback to savepoint` leaves it usable.
 *
 * The re-read that follows also depends on READ COMMITTED — under REPEATABLE
 * READ it would return the same snapshot and every conflict would degrade to
 * `not_applied`. The receipt transaction pins that level explicitly.
 */
async function withOwnerCasRetry<T>(
  identity: OrderedStateIdentity,
  site: string,
  attempt: (attemptIndex: number) => Promise<OrderedStateApply<T>>,
): Promise<OrderedStateApply<T>> {
  for (let index = 0; index < ORDERED_STATE_ATTEMPTS; index += 1) {
    try {
      return await attempt(index);
    } catch (error) {
      if (!(error instanceof TaskOwnerMutationConflictError)) throw error;
      recordDecision(identity, site, "conflict", `owner_cas_conflict_attempt_${String(index + 1)}`);
    }
  }
  recordDecision(identity, site, "not_applied", "owner_cas_conflict");
  return { kind: "not_applied", reason: "owner_cas_conflict" };
}

/**
 * Live-state transitions (idle / working / blocked / dreaming). The capacity
 * seam re-reads the agent row inside its own transaction on every call, so the
 * mutation the callback builds from `agent` is rebuilt per attempt for free.
 */
export async function applyLiveAgentStateTransition<T>(
  db: AppDb,
  identity: OrderedStateIdentity,
  site: string,
  input: AgentLiveTransitionInput,
  mutate: (context: { tx: Tx; agent: AgentRow }) => Promise<T | AgentLiveTransitionDecline>,
  options: AgentLiveTransitionOptions = {},
): Promise<OrderedStateApply<T>> {
  return withOwnerCasRetry(identity, site, async (attemptIndex) => {
    if (attemptIndex > 0 && options.ownerRows) options.ownerRows.usable = false;
    const outcome = await transitionAgentToLiveAtomically(
      db,
      input,
      ({ tx, agent }) => mutate({ tx, agent }),
      {
        ...options,
        // Every caller of this helper is runtime state evidence, and a
        // validator whose recycle stop is armed but not yet acked has none
        // worth taking: the process is already condemned. Refused here rather
        // than from `mutate`, because that runs AFTER capacity admission —
        // and the recycle just freed the slot this transition would compete
        // for, so the loser gets a capacity throw instead of the obsolete
        // decision it deserves.
        declineBeforeAdmission: (agent) =>
          validatorRecycleStopArmed(agent)
            ? declineAgentLiveTransition("validator_recycle_stop_armed")
            : (options.declineBeforeAdmission?.(agent) ?? null),
      },
    );
    if (outcome.kind === "committed") return { kind: "committed", value: outcome.value };
    const reason = outcome.declineReason ?? outcome.reason;
    if (outcome.replayable) {
      recordDecision(identity, site, "not_applied", reason);
      return { kind: "not_applied", reason };
    }
    recordDecision(identity, site, "obsolete", reason);
    return { kind: "obsolete", reason };
  });
}

/**
 * Fenced projections that do not pass through the capacity seam (graceful
 * shutdown, dream completion, and the legacy non-live state writer).
 *
 * `readAgent` runs inside each attempt's transaction and its row is what
 * `build` must derive `expected`, `changes` and every timestamp from. Passing a
 * row captured before the first attempt is the bug this signature exists to
 * prevent: after a savepoint rollback that row is stale, and the rebuilt
 * mutation would lose the identical CAS on every remaining attempt.
 */
export async function applyFencedAgentProjection<T>(
  db: AppDb,
  authority: SessionAuthority,
  identity: OrderedStateIdentity,
  site: string,
  readAgent: (tx: AppDbOrTx) => Promise<AgentRow | undefined>,
  build: (context: { tx: AppDbOrTx; agent: AgentRow }) => Promise<T | null>,
): Promise<OrderedStateApply<T>> {
  return withOwnerCasRetry(identity, site, async () => {
    const result = await authority.runFenced(db, async (tx) => {
      const agent = await readAgent(tx);
      if (!agent) return { kind: "obsolete" as const, reason: "agent_row_missing" };
      const value = await build({ tx, agent });
      if (value === null) return { kind: "obsolete" as const, reason: "projection_declined" };
      return { kind: "committed" as const, value };
    });
    // `runFenced` swallows SessionSupersededError into undefined. A superseded
    // session cannot apply this signal and a replay under the same authority
    // never will either, so it is obsolete rather than pending redelivery — the
    // takeover's own ActiveAgents snapshot carries current truth.
    if (result === undefined) {
      recordDecision(identity, site, "obsolete", "session_superseded");
      return { kind: "obsolete", reason: "session_superseded" };
    }
    if (result.kind === "obsolete") {
      recordDecision(identity, site, "obsolete", result.reason);
      return { kind: "obsolete", reason: result.reason };
    }
    return { kind: "committed", value: result.value };
  });
}

/** Re-read one agent row under its exact generation fence. */
export function readFencedAgent(
  agentId: number,
  runtimeId: string,
  executionGeneration: number,
): (tx: AppDbOrTx) => Promise<AgentRow | undefined> {
  return async (tx) =>
    (
      await tx
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.id, agentId),
            eq(agents.runtimeId, runtimeId),
            eq(agents.executionGeneration, executionGeneration),
          ),
        )
        .limit(1)
    )[0];
}
