import { and, eq, gt, gte, isNotNull } from "drizzle-orm";
import { automaticRecoveryRefusal } from "@/server/db/lifecycle";
import { quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import { agents, pendingAgentInputs, taskEffects, taskStates } from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { runtimeStopPayloadSchema } from "@/server/task-state/effects/intents";
import { OwnerContext } from "@/server/task-state/owner-context";
import type { Tx } from "@/server/task-state/tx";
import {
  DORMANCY_PARK_STOP_REASON,
  IDLE_AGENT_PROCESS_TTL_MS,
  isReversibleIdleRest,
} from "./idle-agent-rest";
import { cancelUnsentIdleStopForInput, exactUnsentIdleStopWhere } from "./idle-stop-cancellation";

export type ReversibleStopHandoff =
  /** No reversible stop with a process on the row: nothing to hand off. */
  | { kind: "none" }
  /** The row now records no process; a start may be armed for it. */
  | { kind: "handed_off"; agent: typeof agents.$inferSelect }
  /** An unsent idle stop was cancelled; the row keeps its live process. */
  | { kind: "stop_cancelled"; agent: typeof agents.$inferSelect };

/**
 * True when the exact unsent idle stop of this row must not take its process:
 * the live incarnation holds an input claim (committed before its socket
 * write) taken after the Idle the stop froze and after the last grace grant,
 * or non-idle evidence already invalidated the frozen tuple. Relocated input is unclaimed and never qualifies, and one
 * claim cancels at most once because cancellation grants grace from now.
 */
async function unsentIdleStopCancellationWitness(
  tx: Tx,
  agent: typeof agents.$inferSelect,
): Promise<boolean> {
  const exactStop = exactUnsentIdleStopWhere(agent);
  if (exactStop === null || agent.turnIncarnationId === null) return false;
  const [stop] = await tx
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(exactStop)
    .for("update")
    .limit(1);
  if (!stop) return false;
  const parsed = runtimeStopPayloadSchema.safeParse(stop.payload);
  const frozen = parsed.success && "idleRest" in parsed.data ? parsed.data.idleRest : undefined;
  if (frozen === undefined) return false;
  const idleSince = new Date(frozen.idleSince);
  if (
    agent.runtimeIdleSince?.getTime() !== idleSince.getTime() ||
    agent.turnEpoch !== frozen.turnEpoch
  )
    return true;
  const lastGrant =
    agent.idleRestInputGraceUntil == null
      ? null
      : new Date(agent.idleRestInputGraceUntil.getTime() - IDLE_AGENT_PROCESS_TTL_MS);
  const [claim] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agent.id),
        isNotNull(pendingAgentInputs.dispatchClaimedAt),
        eq(pendingAgentInputs.sentSpawnIncarnationId, agent.turnIncarnationId),
        gte(pendingAgentInputs.dispatchClaimedAt, idleSince),
        lastGrant === null ? undefined : gt(pendingAgentInputs.dispatchClaimedAt, lastGrant),
      ),
    )
    .limit(1);
  return claim !== undefined;
}

/**
 * Start admission for a row that still holds a process under a reversible
 * stop. The runtime owns that process: a start for a new incarnation makes it
 * stop the predecessor and spawn, so the control plane neither waits for the
 * exit nor reads the stop effect. The row is projected absent for its exact
 * incarnation and keeps its stop markers; a late exit of that incarnation
 * still settles as a rest exit. An unsent stop is handed off too: its exact
 * incarnation fence keeps it from reaching the new process. New input cancels
 * an unsent idle stop at insertion instead, which leaves no stop to hand off.
 *
 * With `cancelUnsentIdleStop`, an unsent idle stop whose process holds an
 * input claim taken after the stop's frozen Idle, or reported non-idle
 * evidence since, is cancelled instead: the process keeps working and a gated start
 * request could never replace it. Remaining input drains to it by SendInput.
 *
 * `dormancy_park` qualifies only for the dormancy wake admission. Every other
 * stop reason is deliberate and never handed off. The caller holds the task,
 * task_state and agent locks.
 */
export async function handOffReversibleStopForStart(
  tx: Tx,
  agentId: number,
  options: { dormancyPark?: boolean; cancelUnsentIdleStop?: boolean } = {},
): Promise<ReversibleStopHandoff> {
  const [agent] = await tx
    .select()
    .from(agents)
    .where(eq(agents.id, agentId))
    .for("update")
    .limit(1);
  if (!agent) return { kind: "none" };
  const reversible =
    agent.intentionalStopAt !== null &&
    (isReversibleIdleRest(agent) ||
      (options.dormancyPark === true && agent.stopReason === DORMANCY_PARK_STOP_REASON));
  if (
    !reversible ||
    agent.pid === null ||
    agent.runtimeId === null ||
    agent.turnIncarnationId === null ||
    agent.lastLifecycleEventId === null ||
    agent.shutdownRequestedAt !== null ||
    agent.goalAcceptanceFreezeToken !== null ||
    automaticRecoveryRefusal(agent, new Date(), await quotaAutoResumeForAgent(tx, agent)) !== null
  )
    return { kind: "none" };
  const [state] = await tx
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, agent.taskId))
    .limit(1);
  if (state === undefined || state.phase === "closed") return { kind: "none" };
  if (
    options.cancelUnsentIdleStop === true &&
    (await unsentIdleStopCancellationWitness(tx, agent)) &&
    (await cancelUnsentIdleStopForInput(tx, agent))
  ) {
    OwnerContext.bound(tx)?.invalidate(tx, "agent", agent.id, ["intentionalStopAt", "stopReason"]);
    await requestDispatch(tx, agent.runtimeId);
    const [kept] = await tx.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
    if (kept) return { kind: "stop_cancelled", agent: kept };
    return { kind: "none" };
  }
  await appendAndProjectAgentLifecycle<undefined>(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    dedupeKey: `reversible-stop-handoff:${String(agent.id)}:${agent.turnIncarnationId}:${agent.lastLifecycleEventId}`,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    source: "agent",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleDisconnected",
      agentId: agent.id,
      runtimeId: agent.runtimeId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      state: "unknown",
      runtimeObservedAt: new Date().toISOString(),
    },
    lockOwners: () => Promise.resolve(),
    onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
  });
  const [current] = await tx.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
  if (current?.pid !== null) return { kind: "none" };
  return { kind: "handed_off", agent: current };
}
