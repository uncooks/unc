import type { TaskEntityAgentReadRows } from "./entity-agent-read";
import { eq } from "drizzle-orm";
import type {
  TaskEntityAgentPatch,
  TaskEntityAgentStatusPatch,
  TaskEntityAgentUsagePatch,
  TaskEntityGoalChildExecutionPatch,
} from "@/lib/task-entity-frame";
import { agents, type TaskKind } from "@/server/db/schema";
import {
  loadLatestContextLengths,
  resolveAgentStatusRows,
  resolveAgentStatusUsageRows,
  resolveGoalChildExecution,
  withFirstStartGuidance,
  type AgentSliceStatusRow,
} from "@/server/engine/task-views";
import {
  TASK_ENTITY_AGENT_PARTS,
  type TaskEntityAgentPart,
} from "@/server/task-state/entity-dependencies";
import type { Tx } from "@/server/task-state/tx";

/**
 * The frame-patched parts of `task.agentSlice` as of a snapshot's version, in
 * wire form. Absent from a snapshot until a mutation names an agent part.
 */
export interface TaskEntityAgentPartSnapshot {
  status: ReadonlyMap<number, TaskEntityAgentStatusPatch>;
  usage: ReadonlyMap<number, TaskEntityAgentUsagePatch>;
  /** Null for a task that is not a goal. */
  goalChildExecution: TaskEntityGoalChildExecutionPatch | null;
}

type LoadedAgentParts = Partial<TaskEntityAgentPartSnapshot>;

function statusPatch(row: AgentSliceStatusRow): TaskEntityAgentStatusPatch {
  return {
    ...row,
    resourceUsage: row.resourceUsage && {
      rssBytes: row.resourceUsage.rssBytes,
      cpuPercent: row.resourceUsage.cpuPercent,
    },
    startRequestedAt: row.startRequestedAt?.toISOString() ?? null,
    retryNotBefore: row.retryNotBefore?.toISOString() ?? null,
    runningSince: row.runningSince?.toISOString() ?? null,
  };
}

async function loadStatus(tx: Tx, taskId: string) {
  const rows = await resolveAgentStatusRows(tx, taskId);
  return new Map(rows.map((row) => [row.id, statusPatch(row)]));
}

type AgentTokenUsageRow = Pick<typeof agents.$inferSelect, "id" | "tokenUsage">;

/** Each agent's cumulative token usage, read alone. */
function loadTokenUsage(tx: Tx, taskId: string): Promise<AgentTokenUsageRow[]> {
  return tx
    .select({ id: agents.id, tokenUsage: agents.tokenUsage })
    .from(agents)
    .where(eq(agents.taskId, taskId));
}

/** The cumulative rows of `resolveUsageBundle`, one entry per agent. */
async function loadUsage(tx: Tx, taskId: string, rows: readonly AgentTokenUsageRow[]) {
  const contexts = await loadLatestContextLengths(tx, taskId);
  return usageFromRows(rows, contexts);
}

function usageFromRows(
  rows: readonly AgentTokenUsageRow[],
  contexts: Awaited<ReturnType<typeof loadLatestContextLengths>>,
) {
  const usage = new Map<number, TaskEntityAgentUsagePatch>();
  const entry = (agentId: number) => {
    const existing = usage.get(agentId);
    if (existing) return existing;
    const created: TaskEntityAgentUsagePatch = {
      agentId,
      main: null,
      subagent: null,
      context: null,
    };
    usage.set(agentId, created);
    return created;
  };
  for (const row of rows) {
    const value = entry(row.id);
    const main = row.tokenUsage?.main;
    if (main) {
      value.main = {
        inputTokens: main.inputTokens,
        outputTokens: main.outputTokens,
        cacheReadTokens: main.cacheReadInputTokens,
        cacheWriteTokens: main.cacheCreationInputTokens,
      };
    }
    const subagent = row.tokenUsage?.subagent;
    if (subagent) {
      value.subagent = {
        inputTokens: subagent.inputTokens,
        outputTokens: subagent.outputTokens,
        cacheReadTokens: subagent.cacheReadInputTokens,
        cacheWriteTokens: subagent.cacheCreationInputTokens,
        runs: subagent.runs,
      };
    }
  }
  for (const context of contexts) {
    entry(context.agentId).context = {
      tokensUsed: context.tokensUsed,
      tokensMax: context.tokensMax,
      compactions: context.compactions,
    };
  }
  return new Map([...usage].sort(([left], [right]) => left - right));
}

async function loadGoalChildExecution(
  tx: Tx,
  taskId: string,
  kind: TaskKind,
): Promise<TaskEntityGoalChildExecutionPatch | null> {
  if (kind !== "goal") return null;
  const execution = await resolveGoalChildExecution(tx, taskId);
  return {
    runningMs: execution.runningMs,
    openSince: execution.openSince.map((since) => since.toISOString()),
  };
}

async function loadParts(
  tx: Tx,
  taskId: string,
  kind: TaskKind,
  parts: readonly TaskEntityAgentPart[],
  prepared?: TaskEntityAgentReadRows,
): Promise<LoadedAgentParts> {
  const loaded: LoadedAgentParts = {};
  // Sequential: one transaction is one connection.
  if (parts.includes("status")) {
    if (prepared) {
      const rows = await withFirstStartGuidance(tx, taskId, prepared.agents);
      loaded.status = new Map(
        rows.map(({ tokenUsage: _tokenUsage, ...row }) => [row.id, statusPatch(row)]),
      );
      if (parts.includes("usage")) loaded.usage = usageFromRows(rows, prepared.contexts);
    } else if (parts.includes("usage")) {
      const rows = await resolveAgentStatusUsageRows(tx, taskId);
      loaded.status = new Map(
        rows.map(({ tokenUsage: _tokenUsage, ...row }) => [row.id, statusPatch(row)]),
      );
      loaded.usage = await loadUsage(tx, taskId, rows);
    } else {
      loaded.status = await loadStatus(tx, taskId);
    }
  } else if (parts.includes("usage")) {
    loaded.usage = await loadUsage(tx, taskId, await loadTokenUsage(tx, taskId));
  }
  if (parts.includes("goalExecution")) {
    loaded.goalChildExecution = await loadGoalChildExecution(tx, taskId, kind);
  }
  return loaded;
}

type WireValue =
  | TaskEntityAgentStatusPatch[keyof TaskEntityAgentStatusPatch]
  | TaskEntityAgentUsagePatch
  | TaskEntityGoalChildExecutionPatch
  | null
  | undefined;

function sameValue(left: WireValue, right: WireValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameIds<T>(left: ReadonlyMap<number, T>, right: ReadonlyMap<number, T>) {
  if (left.size !== right.size) return false;
  for (const id of left.keys()) if (!right.has(id)) return false;
  return true;
}

function replacePatch(part: TaskEntityAgentPartSnapshot): TaskEntityAgentPatch {
  return {
    replace: true,
    agents: [...part.status.values()],
    usage: [...part.usage.values()],
    ...(part.goalChildExecution === null ? {} : { goalChildExecution: part.goalChildExecution }),
  };
}

function diffPatch(
  before: TaskEntityAgentPartSnapshot,
  next: TaskEntityAgentPartSnapshot,
): TaskEntityAgentPatch | null {
  const changedAgents: TaskEntityAgentStatusPatch[] = [];
  if (next.status !== before.status) {
    for (const [id, row] of next.status) {
      const previous = before.status.get(id);
      const changed: TaskEntityAgentStatusPatch = { id };
      let any = false;
      for (const field of Object.keys(row) as (keyof TaskEntityAgentStatusPatch)[]) {
        if (field === "id" || sameValue(previous?.[field], row[field])) continue;
        Object.assign(changed, { [field]: row[field] });
        any = true;
      }
      if (any) changedAgents.push(changed);
    }
  }
  const changedUsage: TaskEntityAgentUsagePatch[] = [];
  if (next.usage !== before.usage) {
    const ids = [...new Set([...before.usage.keys(), ...next.usage.keys()])].sort((a, b) => a - b);
    for (const agentId of ids) {
      const value = next.usage.get(agentId) ?? {
        agentId,
        main: null,
        subagent: null,
        context: null,
      };
      if (!sameValue(before.usage.get(agentId), value)) changedUsage.push(value);
    }
  }
  const goalChanged =
    next.goalChildExecution !== null &&
    !sameValue(before.goalChildExecution, next.goalChildExecution);
  if (changedAgents.length === 0 && changedUsage.length === 0 && !goalChanged) return null;
  return {
    replace: false,
    agents: changedAgents,
    usage: changedUsage,
    ...(goalChanged && next.goalChildExecution !== null
      ? { goalChildExecution: next.goalChildExecution }
      : {}),
  };
}

/**
 * Recompute the impacted agent parts and the patch that moves a subscriber from
 * `before` to them. Without a trusted pre-image every part is read and the
 * patch replaces; so does a roster that moved under a status change, since a
 * diff cannot add or drop a row.
 */
export async function nextTaskEntityAgentPart(
  tx: Tx,
  taskId: string,
  kind: TaskKind,
  before: TaskEntityAgentPartSnapshot | undefined,
  parts: readonly TaskEntityAgentPart[],
  prepared?: TaskEntityAgentReadRows,
): Promise<{ agentPart: TaskEntityAgentPartSnapshot; patch: TaskEntityAgentPatch | null }> {
  if (before !== undefined) {
    const loaded = await loadParts(tx, taskId, kind, parts, prepared);
    if (loaded.status === undefined || sameIds(loaded.status, before.status)) {
      const agentPart = { ...before, ...loaded };
      return { agentPart, patch: diffPatch(before, agentPart) };
    }
  }
  const all = await loadParts(tx, taskId, kind, TASK_ENTITY_AGENT_PARTS, prepared);
  const agentPart: TaskEntityAgentPartSnapshot = {
    status: all.status ?? new Map(),
    usage: all.usage ?? new Map(),
    goalChildExecution: all.goalChildExecution ?? null,
  };
  return { agentPart, patch: replacePatch(agentPart) };
}
