import type {
  TaskEntityAgentPatch,
  TaskEntityAgentStatusPatch,
  TaskEntityChangeFrame,
} from "@/lib/task-entity-frame";

interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** The parts of a `task.agentSlice` response an entity frame patches. */
export interface PatchableAgentSlice {
  viewVersion: number;
  agents: readonly { id: number }[];
  /** Per-message fallback rows of unattributed events carry no agent. */
  tokenUsage: readonly (TokenCounts & { agentId: number | null })[];
  subagentUsage: readonly (TokenCounts & { agentId: number; runs: number })[];
  contextLength: readonly {
    agentId: number;
    tokensUsed: number;
    tokensMax: number;
    compactions: number;
  }[];
  goalChildExecution: { runningMs: number; openSince: Date[] };
}

type DecodedStatus = Omit<
  TaskEntityAgentStatusPatch,
  "retryNotBefore" | "runningSince" | "startRequestedAt"
> & {
  retryNotBefore?: Date | null;
  runningSince?: Date | null;
  startRequestedAt?: Date | null;
};

function decodeDate(value: string | null): Date | null {
  return value === null ? null : new Date(value);
}

function decodeStatus(patch: TaskEntityAgentStatusPatch): DecodedStatus {
  const { retryNotBefore, runningSince, startRequestedAt, ...rest } = patch;
  return {
    ...rest,
    ...(retryNotBefore === undefined ? {} : { retryNotBefore: decodeDate(retryNotBefore) }),
    ...(runningSince === undefined ? {} : { runningSince: decodeDate(runningSince) }),
    ...(startRequestedAt === undefined ? {} : { startRequestedAt: decodeDate(startRequestedAt) }),
  };
}

function upsert<Row extends { agentId: number | null }>(
  rows: readonly Row[],
  agentId: number,
  next: Row | null,
): Row[] {
  const index = rows.findIndex((row) => row.agentId === agentId);
  if (next === null) return index === -1 ? [...rows] : rows.filter((_, i) => i !== index);
  if (index === -1) return [...rows, next];
  return rows.map((row, i) => (i === index ? next : row));
}

function applyUsage<T extends PatchableAgentSlice>(data: T, patch: TaskEntityAgentPatch): T {
  let { tokenUsage, subagentUsage, contextLength } = data;
  for (const entry of patch.usage) {
    const { agentId } = entry;
    // A null `main` is the per-message fallback only a fetch computes: keep it.
    if (entry.main !== null) tokenUsage = upsert(tokenUsage, agentId, { agentId, ...entry.main });
    subagentUsage = upsert(
      subagentUsage,
      agentId,
      entry.subagent === null ? null : { agentId, ...entry.subagent },
    );
    contextLength = upsert(
      contextLength,
      agentId,
      entry.context === null ? null : { agentId, ...entry.context },
    );
  }
  return { ...data, tokenUsage, subagentUsage, contextLength };
}

/**
 * The slice after a frame's agent patch, or null when the cached slice is not
 * the image the patch was computed against. A diff needs a slice no newer than
 * `fromVersion` holding every agent it names; a replace needs a slice older
 * than `toVersion` with the same roster, since only a fetch adds identity rows.
 */
export function applyTaskAgentSlicePatch<T extends PatchableAgentSlice>(
  data: T,
  frame: Pick<TaskEntityChangeFrame, "fromVersion" | "toVersion" | "agentPatch">,
): T | null {
  const patch = frame.agentPatch;
  if (patch === undefined) return null;
  const cachedIds = new Set(data.agents.map((agent) => agent.id));
  if (patch.replace) {
    if (data.viewVersion >= frame.toVersion) return null;
    if (patch.agents.length !== cachedIds.size) return null;
    if (patch.agents.some((agent) => !cachedIds.has(agent.id))) return null;
  } else {
    if (frame.fromVersion === null || data.viewVersion > frame.fromVersion) return null;
    if (patch.agents.some((agent) => !cachedIds.has(agent.id))) return null;
  }
  const byId = new Map(patch.agents.map((agent) => [agent.id, decodeStatus(agent)]));
  const agents = data.agents.map((agent) => {
    const status = byId.get(agent.id);
    return status === undefined ? agent : { ...agent, ...status };
  });
  const withUsage = applyUsage({ ...data, agents }, patch);
  return {
    ...withUsage,
    ...(patch.goalChildExecution === undefined
      ? {}
      : {
          goalChildExecution: {
            runningMs: patch.goalChildExecution.runningMs,
            openSince: patch.goalChildExecution.openSince.map((since) => new Date(since)),
          },
        }),
    viewVersion: frame.toVersion,
  };
}
