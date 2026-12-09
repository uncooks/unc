import type { agents, AgentState } from "@/server/db/schema";

export const IDLE_TTL_STOP_REASON = "idle_ttl";
/** Stop reason of a dormancy park: reversible, but only by the dormancy wake. */
export const DORMANCY_PARK_STOP_REASON = "dormancy_park";
export const DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS = 120;
/** Default fixture clock offset, in milliseconds. */
export const IDLE_AGENT_PROCESS_TTL_MS = DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS * 1000;

/** Reversible stop intent, including the interval before its process exits. */
export function isReversibleIdleRest(
  agent: Pick<typeof agents.$inferSelect, "stopReason">,
): boolean {
  return agent.stopReason === IDLE_TTL_STOP_REASON;
}

/** Derive the policy from the locked agent before the launch clears its stop reason. */
export function automaticRestartBudget(
  agent: Pick<typeof agents.$inferSelect, "stopReason">,
): "charge" | "none" {
  return isReversibleIdleRest(agent) ? "none" : "charge";
}

/** The idle rest stop has completed: no process, and any input wakes the same session. */
export function isIdleRestedAgent(
  agent: Pick<typeof agents.$inferSelect, "state" | "pid" | "stopReason">,
): boolean {
  return isReversibleIdleRest(agent) && agent.state === "unknown" && agent.pid === null;
}

/** Agent-facing state. Runtime dispatch keeps the physical state; browser views
 *  draw a rested agent with `agentDisplayState` in `lib/status-tone.ts`. */
export function publicAgentState(
  agent: Pick<typeof agents.$inferSelect, "state" | "pid" | "stopReason">,
): AgentState {
  return isIdleRestedAgent(agent) ? "idle" : agent.state;
}

/** Coordinator-facing state; operational callers keep publicAgentState. */
export function presentedAgentState(
  agent: Pick<typeof agents.$inferSelect, "state" | "pid" | "stopReason">,
): AgentState | "stopped" {
  const state = publicAgentState(agent);
  return state === "unknown" && agent.pid === null ? "stopped" : state;
}
