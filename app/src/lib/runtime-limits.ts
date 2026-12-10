/**
 * Concurrent agent ceiling per runtime; a null `runtimes.max_agents` uses it.
 * ActiveAgents reconciliation accepts at most this many task groups per snapshot.
 */
export const MAX_RUNTIME_AGENTS = 128;

/** Longest runtime name accepted on create and rename, before trimming. */
export const RUNTIME_NAME_MAX_LENGTH = 64;

export function effectiveRuntimeMaxAgents(maxAgents: number | null): number {
  return Math.min(maxAgents ?? MAX_RUNTIME_AGENTS, MAX_RUNTIME_AGENTS);
}
