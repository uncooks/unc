export const AGENT_SPAWN_REPAIR_PREFIX = "agent_spawn:";

export interface AgentSpawnRepairIdentity {
  agentId: number;
  executionGeneration: number;
}

export type AgentSpawnRequestPurpose = "pending_input" | "runtime_reconnect";

export function agentSpawnRepairKey(identity: AgentSpawnRepairIdentity): string {
  return `${AGENT_SPAWN_REPAIR_PREFIX}${String(identity.agentId)}:${String(identity.executionGeneration)}`;
}

/** Canonical effect target for one agent execution generation. */
export function agentSpawnRepairTarget(identity: AgentSpawnRepairIdentity): string {
  return `${String(identity.agentId)}:${String(identity.executionGeneration)}`;
}

function parsePair(text: string): AgentSpawnRepairIdentity | null {
  const [agentText, generationText, extra] = text.split(":");
  if (extra !== undefined) return null;
  const agentId = Number(agentText);
  const executionGeneration = Number(generationText);
  if (!Number.isSafeInteger(agentId) || agentId <= 0) return null;
  if (!Number.isSafeInteger(executionGeneration) || executionGeneration < 0) return null;
  if (String(agentId) !== agentText || String(executionGeneration) !== generationText) return null;
  return { agentId, executionGeneration };
}

export function parseAgentSpawnRepairKey(repairKey: string): AgentSpawnRepairIdentity | null {
  if (!repairKey.startsWith(AGENT_SPAWN_REPAIR_PREFIX)) return null;
  return parsePair(repairKey.slice(AGENT_SPAWN_REPAIR_PREFIX.length));
}

export function isAgentSpawnRepairKey(repairKey: string): boolean {
  return parseAgentSpawnRepairKey(repairKey) !== null;
}

export function parseAgentSpawnRepairTarget(target: string): AgentSpawnRepairIdentity | null {
  return parsePair(target);
}
