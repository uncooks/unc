import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import { isReversibleIdleRest } from "./idle-agent-rest";
import { automaticRecoveryRefusal, retiredStopReasonSql } from "@/server/db/lifecycle";
import {
  agents,
  pendingAgentInputs,
  taskStates,
  type PendingAgentInputKind,
  type runtimes,
} from "@/server/db/schema";
import { sql, type SQL } from "drizzle-orm";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { normalizeErrorKind } from "@/lib/agent-error-kind";

export const dreamAgentInputKinds = [
  "memory_review",
] as const satisfies readonly PendingAgentInputKind[];

/**
 * What a live agent holding an authentication failure accepts. Automated input
 * would only open turns that fail the same way and flicker the agent through
 * Working; a user's chat is a deliberate retry (after `/login`, say), and the
 * runtime treats input written after the error as evidence of recovery.
 */
export const authFailureAgentInputKinds = [
  "user_chat",
] as const satisfies readonly PendingAgentInputKind[];

export type AgentInputCapability =
  | { capability: "send"; permittedInputKinds: "all" }
  | { capability: "send"; permittedInputKinds: readonly PendingAgentInputKind[] }
  | { capability: "start" | "queue" | "drop" };

type SpawnReservationAgent = Partial<
  Pick<
    typeof agents.$inferSelect,
    | "turnIncarnationId"
    | "runtimeSpawnAcceptedIncarnationId"
    | "runtimeSpawnAcceptedConnectionSeq"
    | "runtimeSpawnTerminalIncarnationId"
  >
>;

type CapabilityAgent = SpawnReservationAgent &
  Pick<
    typeof agents.$inferSelect,
    | "state"
    | "pid"
    | "runtimeId"
    | "shutdownRequestedAt"
    | "dreamingRequestedAt"
    | "intentionalStopAt"
    | "stopReason"
    | "validatorRecycleToken"
    | "validatorRecycleStopConfirmedAt"
    | "errorType"
    | "lastErrorKind"
    | "retryNotBefore"
    | "retryReason"
    | "goalAcceptanceFreezeToken"
  >;

type CapabilityRuntime = Pick<typeof runtimes.$inferSelect, "id" | "status"> &
  Partial<Pick<typeof runtimes.$inferSelect, "activeConnectionSeq">>;

/** An ACK proves reservation admission, not a live process or a settled spawn effect. */
export function hasAcceptedSpawnReservation(
  agent: SpawnReservationAgent & Pick<typeof agents.$inferSelect, "pid" | "runtimeId">,
  runtime: CapabilityRuntime | null,
): boolean {
  return (
    agent.pid === null &&
    agent.runtimeId !== null &&
    runtime?.id === agent.runtimeId &&
    runtime.status === "connected" &&
    agent.turnIncarnationId != null &&
    agent.runtimeSpawnAcceptedIncarnationId === agent.turnIncarnationId &&
    agent.runtimeSpawnTerminalIncarnationId !== undefined &&
    agent.runtimeSpawnTerminalIncarnationId !== agent.turnIncarnationId &&
    agent.runtimeSpawnAcceptedConnectionSeq != null &&
    agent.runtimeSpawnAcceptedConnectionSeq === runtime.activeConnectionSeq
  );
}

/**
 * Dream promotion sets the shutdown and dreaming markers together. Shutdown
 * becomes final only after dream completion clears the dreaming marker.
 * Dormancy also records an intentional stop, but that park remains reversible.
 */
export function isFinalDeliberateStop(
  agent: Pick<
    CapabilityAgent,
    "shutdownRequestedAt" | "dreamingRequestedAt" | "intentionalStopAt" | "stopReason"
  >,
): boolean {
  return (
    (agent.shutdownRequestedAt !== null && agent.dreamingRequestedAt === null) ||
    (agent.intentionalStopAt !== null &&
      !agent.stopReason?.startsWith("manual_replacement:") &&
      agent.stopReason !== DORMANCY_PARK_STOP_REASON &&
      !isReversibleIdleRest(agent))
  );
}

export function agentInputCapability(
  agent: CapabilityAgent,
  runtime: CapabilityRuntime | null,
  autoResumeOnQuota = true,
): AgentInputCapability {
  const refusal = automaticRecoveryRefusal(agent, new Date(), autoResumeOnQuota);
  if (
    refusal === "manual_replacement" ||
    refusal === "spawn_failed" ||
    refusal === "quota_delay" ||
    refusal === "goal_acceptance_freeze"
  )
    return { capability: "queue" };
  if (refusal === "retired" || refusal === "nudge_loop" || isFinalDeliberateStop(agent)) {
    return { capability: "drop" };
  }

  if (
    agent.dreamingRequestedAt !== null &&
    agent.pid !== null &&
    agent.runtimeId === runtime?.id &&
    runtime.status === "connected"
  ) {
    return { capability: "send", permittedInputKinds: dreamAgentInputKinds };
  }

  if (
    agent.state === "dreaming" ||
    agent.dreamingRequestedAt !== null ||
    refusal === "recycle_stop_pending"
  ) {
    return { capability: "queue" };
  }
  // A process under the idle-rest stop belongs to the runtime: start admission
  // cancels a stop that was never sent, or hands the process over so the
  // runtime replaces it. Input never waits for the stop's exit.
  if (isReversibleIdleRest(agent) && agent.pid !== null) return { capability: "start" };

  const hasLiveProcess =
    agent.pid !== null &&
    agent.runtimeId !== null &&
    runtime?.id === agent.runtimeId &&
    runtime.status === "connected";
  if (agent.state === "unknown" || (agent.state === "errored" && !hasLiveProcess)) {
    // An accepted ACK owns the start, but input waits for the committed
    // AgentSpawned: the process must not act before its row names it live.
    return hasAcceptedSpawnReservation(agent, runtime)
      ? { capability: "queue" }
      : { capability: "start" };
  }
  // A runtime-signalled kind lands in `lastErrorKind`, never in `errorType`.
  // Held rows stay unclaimed and deliver after respawn or a real recovery.
  if (agent.state === "errored" && normalizeErrorKind(agent.lastErrorKind) === "auth_failure") {
    return { capability: "send", permittedInputKinds: authFailureAgentInputKinds };
  }
  return { capability: "send", permittedInputKinds: "all" };
}

/** A dormant owner or a dormant unclaimed input keeps its recipient out of the drain. */
function recipientHasDormantTaskSql(): SQL {
  const dormantTask = (
    taskId: SQL,
  ) => sql`(SELECT dormant.phase = 'assess' AND dormant.assess_mode = 'dormant'
    FROM ${taskStates} dormant WHERE dormant.task_id = ${taskId} LIMIT 1) IS TRUE`;
  return sql`(${dormantTask(sql`${agents.taskId}`)}
    OR EXISTS (SELECT 1 FROM ${pendingAgentInputs} row_input
      WHERE row_input.target_agent_id = ${agents.id} AND row_input.dispatch_claimed_at IS NULL
        AND ${dormantTask(sql`row_input.task_id`)} OFFSET 0))`;
}

const quotaDelayClock = sql`(${agents.retryNotBefore} IS NOT NULL AND ${agents.retryNotBefore} > now()
  AND NOT (${retiredStopReasonSql(sql`${agents.stopReason}`)}
    AND ${agents.intentionalStopAt} IS NOT NULL))`;

function waitOnlyScopeSql(): SQL {
  return sql`${agents.errorType} IS DISTINCT FROM 'nudge_loop'
    AND ${agents.errorType} IS DISTINCT FROM 'execution_repo_invalidated'
    AND NOT (${agents.validatorRecycleToken} IS NOT NULL AND ${agents.validatorRecycleStopConfirmedAt} IS NULL)
    AND (SELECT owner_state.phase <> 'closed' FROM ${taskStates} owner_state
      WHERE owner_state.task_id = ${agents.taskId} LIMIT 1) IS TRUE
    AND NOT ${recipientHasDormantTaskSql()}`;
}

/** Queue-only recipients, excluding owners whose pending rows can drive repair. */
export function waitOnlyRecipientSql(): SQL {
  return sql`((${quotaDelayClock} OR (
    (COALESCE(${agents.stopReason} LIKE 'manual_replacement:%', false)
      OR COALESCE(${agents.errorType} IN ('spawn_failed', 'repo_not_ready', 'code_target_spawn_refused','restart_loop'), false)
      OR (${agents.pid} IS NULL AND (${agents.state} = 'dreaming' OR ${agents.dreamingRequestedAt} IS NOT NULL)))
    AND NOT (${retiredStopReasonSql(sql`${agents.stopReason}`)})
  )) AND ${waitOnlyScopeSql()})`;
}

/** Call under the task and agent locks again at each runtime send boundary. */
export async function agentInputCapabilityForTask(
  db: AppDbOrTx,
  agent: CapabilityAgent & Pick<typeof agents.$inferSelect, "taskId">,
  runtime: CapabilityRuntime | null,
): Promise<AgentInputCapability> {
  return agentInputCapability(agent, runtime, await quotaAutoResumeForAgent(db, agent));
}
