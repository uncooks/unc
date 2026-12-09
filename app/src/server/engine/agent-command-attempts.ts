import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events, taskEffects } from "@/server/db/schema";
import type { AgentCommandEvidence } from "@/lib/command-contract";

const AGENT_COMMAND_EFFECT_KINDS = [
  "runtime_spawn",
  "runtime_wake",
  "runtime_stop",
  "agent_spawn_request",
] as const;

const CONVERSATION_WAKE_REPAIR_PREFIX = "conversation_wake:";

/** A dormant Start joins the task's `conversation_wake` repair, which converts like a request. */
function isConversationWakeRepair(
  effect: Pick<typeof taskEffects.$inferSelect, "effectKind" | "payload">,
): boolean {
  const payload = effect.payload;
  return (
    effect.effectKind === "db_repair" &&
    typeof payload === "object" &&
    payload !== null &&
    "repairKey" in payload &&
    typeof payload.repairKey === "string" &&
    payload.repairKey.startsWith(CONVERSATION_WAKE_REPAIR_PREFIX)
  );
}

/** The agent an agent-command effect owns: `agent_id`, else the `target` prefix before `:`. */
function effectAgentId(effect: { agentId: string | null; target: string }): number | null {
  const raw = effect.agentId ?? effect.target.split(":")[0] ?? "";
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

/** A Start on a live process records a stop that converts into the replacement spawn. */
function isManualReplacementStop(
  effect: Pick<typeof taskEffects.$inferSelect, "effectKind" | "payload">,
): boolean {
  if (effect.effectKind !== "runtime_stop") return false;
  const payload = effect.payload;
  return (
    typeof payload === "object" &&
    payload !== null &&
    "manualReplacement" in payload &&
    typeof payload.manualReplacement === "object" &&
    payload.manualReplacement !== null
  );
}

/**
 * Resolve the named command attempts on one task through the persisted
 * request-to-spawn binding. Ids that are not agent-command effects of this task
 * are omitted.
 */
export async function resolveAgentCommandAttempts(
  db: AppDb,
  taskId: string,
  attemptIds: readonly string[],
): Promise<AgentCommandEvidence[]> {
  if (attemptIds.length === 0) return [];
  const rows = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        inArray(taskEffects.id, [...new Set(attemptIds)]),
        or(
          inArray(taskEffects.effectKind, [...AGENT_COMMAND_EFFECT_KINDS]),
          and(
            eq(taskEffects.effectKind, "db_repair"),
            sql`starts_with(${taskEffects.payload}->>'repairKey', ${CONVERSATION_WAKE_REPAIR_PREFIX})`,
          ),
        ),
      ),
    )
    // Evidence comes back in attempt-id order, never heap order: callers
    // compare whole lists across reads.
    .orderBy(asc(taskEffects.id));
  const owned = rows.flatMap((row) => {
    if (row.effectKind === "db_repair" && !isConversationWakeRepair(row)) return [];
    const agentId = effectAgentId(row);
    return agentId === null ? [] : [{ row, agentId }];
  });
  if (owned.length === 0) return [];
  const agentIds = [...new Set(owned.map(({ agentId }) => agentId))];
  const agentRows = await db
    .select({
      id: agents.id,
      runtimeId: agents.runtimeId,
      state: agents.state,
      pid: agents.pid,
      executionGeneration: agents.executionGeneration,
      currentIncarnationId: agents.turnIncarnationId,
      lastErrorMessage: agents.lastErrorMessage,
    })
    .from(agents)
    .where(and(eq(agents.taskId, taskId), inArray(agents.id, agentIds)));
  const agentsById = new Map(agentRows.map((agent) => [agent.id, agent]));
  const childIds = owned.flatMap(({ row }) =>
    row.result && "childEffectId" in row.result ? [row.result.childEffectId] : [],
  );
  const children = childIds.length
    ? await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, taskId), inArray(taskEffects.id, childIds)))
    : [];
  const childrenById = new Map(children.map((child) => [child.id, child]));
  const stopAgentIds = [
    ...new Set(
      owned
        .filter(({ row }) => row.effectKind === "runtime_stop" && !isManualReplacementStop(row))
        .map(({ agentId }) => agentId),
    ),
  ];
  const exits = stopAgentIds.length
    ? await db
        .select({ payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, taskId),
            eq(events.eventType, "AgentLifecycleExited"),
            inArray(
              sql<string>`${events.payload}->>'agentId'`,
              stopAgentIds.map((id) => String(id)),
            ),
          ),
        )
    : [];
  const evidence: AgentCommandEvidence[] = [];
  for (const { row, agentId } of owned) {
    const agent = agentsById.get(agentId);
    if (!agent) continue;
    const agentLive =
      agent.pid !== null &&
      agent.runtimeId !== null &&
      agent.state !== "unknown" &&
      agent.state !== "errored";
    const conversion = row.result && "childEffectId" in row.result ? row.result : null;
    const child = conversion ? childrenById.get(conversion.childEffectId) : undefined;
    const owner = child ?? row;
    const incarnationId = conversion?.spawnIncarnationId ?? owner.spawnIncarnationId;
    const generation = conversion?.executionGeneration ?? owner.executionGeneration;
    const exactLive =
      incarnationId !== null &&
      incarnationId === agent.currentIncarnationId &&
      generation === agent.executionGeneration &&
      agent.pid !== null &&
      agent.state !== "errored" &&
      agent.state !== "unknown";
    // Start effects reach `succeeded` only from matching runtime process evidence
    // (AgentSpawned, an ActiveAgents snapshot, or an exact pid), never from an ACK.
    const started =
      (owner.effectKind === "runtime_spawn" || owner.effectKind === "runtime_wake") &&
      owner.state === "succeeded";
    const manualReplacement = isManualReplacementStop(row);
    let state: AgentCommandEvidence["state"];
    if (manualReplacement && !conversion) {
      // Until the stop converts, the replacement Start is still in flight; a
      // rejected stop or a process replaced by another path ends the attempt.
      state =
        row.state === "dead" && row.lastError
          ? "failed"
          : generation !== agent.executionGeneration || incarnationId !== agent.currentIncarnationId
            ? "dead"
            : "pending";
    } else if (row.effectKind === "runtime_stop" && !manualReplacement) {
      const exit = exits.some(
        ({ payload }) =>
          payload.type === "AgentLifecycleExited" &&
          payload.agentId === agentId &&
          payload.spawnIncarnationId === incarnationId &&
          payload.executionGeneration === generation,
      );
      state =
        exit ||
        generation !== agent.executionGeneration ||
        incarnationId !== agent.currentIncarnationId
          ? "dead"
          : row.state === "dead" && row.lastError
            ? "failed"
            : exactLive
              ? "live"
              : "pending";
    } else if (exactLive) {
      state = "live";
    } else if (owner.state === "dead") {
      state = owner.lastError ? "failed" : "dead";
    } else if (row.effectKind === "db_repair" && !conversion) {
      // A wake that converged without arming a process (the task resumed or
      // the generation moved by another path) ended this Start when the agent
      // runs; otherwise nothing started it.
      state = row.state !== "succeeded" ? "pending" : agentLive ? "ended" : "dead";
    } else if (
      (generation !== null && generation !== agent.executionGeneration) ||
      (incarnationId && incarnationId !== agent.currentIncarnationId)
    ) {
      state = started ? "ended" : "dead";
    } else if (incarnationId && agent.state === "errored" && owner.state === "succeeded") {
      state = "failed";
    } else if (row.effectKind === "agent_spawn_request" && !conversion) {
      state = row.state === "succeeded" ? "dead" : "pending";
    } else {
      state = started ? "ended" : "converted";
    }
    const reason = owner.lastError ?? (state === "failed" ? agent.lastErrorMessage : null);
    evidence.push({
      attemptId: row.id,
      state,
      incarnationId,
      currentIncarnationId: agent.currentIncarnationId,
      agentLive,
      ...(reason && (state === "failed" || state === "dead") ? { reason } : {}),
    });
  }
  return evidence;
}
