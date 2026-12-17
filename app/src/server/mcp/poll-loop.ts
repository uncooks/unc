import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { mergeDueDemandForColumn } from "@/server/scheduler/retry-demand";
import { armPollGuardrailRetention } from "@/server/engine/poll-guardrails";
import { requestDispatch } from "@/server/scheduler/wakeups";
/**
 * Poll-loop circuit breaker (control-plane, event-derived).
 *
 * Some agents busy-poll read-only status tools (`get_agent`, `get_todo`, …)
 * while waiting on something that only an outside actor can resolve. This is a
 * livelock: every poll keeps the agent `working`, which is exactly the state
 * that blocks the resolution, so it polls again and burns tokens for minutes.
 * Two variants are caught here (see `maybePollLoopNudge`'s "awaiting" gate):
 *
 *   1. Awaiting a reply to the agent's own `ask_user` / `ask_agent` /
 *      `raise_blocker` (`agentIsAwaitingResponse`). Replies are delivered by
 *      `deliverOrQueueToAgent` only when the target is `idle`, but polling keeps
 *      it `working`, so the queued reply never drains. Observed as
 *      runs of 8–16 identical `get_agent` calls.
 *   2. Awaiting human plan approval or plan validation — the coordinator, the
 *      only agent waiting on those task-state gates, repeatedly reads the task
 *      or current Plan revision instead of yielding (mutating tools are blocked
 *      by `PLAN_GATED_TOOLS` in `register-tools.ts`). Validators running the
 *      round and workers doing their todos are working, not waiting, so these
 *      gates never apply to them. During planning a coordinator legitimately
 *      reads *other* tasks and validation feedback, so those content reads are
 *      productive actions, not polls (see `isPollCall`).
 *
 * This breaker detects the run at the MCP boundary and, in-band, tells the
 * agent to stop polling and end its turn. It is:
 *   - Soft — returns a tool error, never errors/stops the agent (unlike the
 *     system-input loop breaker in engine/system-input-counter.ts).
 *   - Self-clearing — a productive (non-poll) tool call OR any input delivered
 *     to the agent (`SystemInput` / `UserChat`) breaks the run, and once the
 *     awaited reply lands `agentIsAwaitingResponse` flips false.
 *   - Stateless — derived from the durable event journal (no in-memory counter,
 *     no schema migration), so it survives restarts.
 *
 * The pathology is polling **without new information**. Every healthy status
 * check happens right after the agent is woken by a delivery (a worker-finished
 * nudge, an answer); the loop is polling that keeps going with nothing arriving
 * in between. So the run is counted over the agent's recent `McpToolCall`,
 * `SystemInput`, and `UserChat` events together: an interleaved delivery (or a
 * productive tool call) is a non-poll event that breaks the all-poll run. This
 * is what keeps the breaker from throttling a coordinator that legitimately
 * re-checks worker status each time it's woken, and what prevents a cross-turn
 * read-deadlock when an unanswered `ask_user` keeps `agentIsAwaitingResponse`
 * true — the next delivery always resets the run.
 *
 * Two properties of that definition keep sustained poll loops detectable:
 *
 *   - **The window is a gap, not an age.** `windowMs` bounds the quiet time
 *     between two consecutive polls. Treating it as a cap on episode age lets a
 *     loop pace itself past the window (`get_todo` → `sleep 30` → repeat) and
 *     reset the counter every two or three polls, so no threshold is ever
 *     reachable. Pacing a loop does not make it not a loop.
 *   - **A repeated cheap status probe of another task is still a poll.** The
 *     `POLL_TOOLS` cross-task carve-out (see `isPollCall`) exists for genuine
 *     exploration, and misfiring it is worse than undercounting: a call judged
 *     productive *ends* the active episode, wiping the run built from the polls
 *     around it.
 */

import { and, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { audienceMaskIncludes, parsePollGuardrailSettings } from "@/lib/guardrails";
import type { AgentAudience } from "@/lib/guardrails";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  projects,
  taskPlanCycleClaims,
  tasks,
  taskStates,
  todos,
  type PollGuardrailWaitingReason,
  type ValidationEffort,
} from "@/server/db/schema";
import { agentIsAwaitingResponse } from "@/server/engine/awaiting-response";
import { parseUncRef } from "@/lib/unc-ref";
import {
  RUNTIME_BACKED_MCP_READ_ONLY_TOOLS,
  withRuntimeMcpPollGuardrailFence,
} from "@/server/mcp/mutation-authority";
import { mcpToolBlockedByPause } from "./pause-gate";
import { planGateError } from "./plan-gate";
import type { ResolvedMcpSession } from "@/server/mcp/session";

/**
 * Read-only status/inspection tools that form the busy-wait. Any tool NOT in
 * this set is a "productive action" that breaks the run.
 */
export const POLL_TOOLS: ReadonlySet<string> = new Set<string>([
  "get_agent",
  "list_agents",
  "get_todo",
  "list_todos",
  "get_project",
  "list_tasks",
  "read",
  "list_documents",
]);

/**
 * Number of consecutive poll-tool calls (including the current one) that trips
 * the breaker. Observed pathological runs were 8–16; 6 sits safely above normal
 * interleaved usage.
 */
export const POLL_LOOP_THRESHOLD = 6;

/** Corrective message returned in place of the poll result. */
export const POLL_LOOP_MESSAGE = "Stop polling, end your turn.";

/**
 * Event types the run is measured over. A non-poll `McpToolCall` (a productive
 * action) or any inbound delivery (`SystemInput` / `UserChat`) breaks the run —
 * see the module doc for why deliveries must reset it.
 */
const RUN_EVENT_TYPES: string[] = ["McpToolCall", "SystemInput", "UserChat"];
const GENERATION_FENCED_OBSERVATION = Symbol("generation-fenced-poll-observation");
const READ_ONLY_TOOLS = new Set<string>(RUNTIME_BACKED_MCP_READ_ONLY_TOOLS);

interface PollCallArgs {
  ref?: string;
}

/**
 * Normalizes a call's arguments to an object. `args` is either the raw input
 * object (current call) or the JSON string stored on a historical `McpToolCall`
 * payload (`args: safeStringify(input)`); an unparseable string yields `null`.
 */
function parseCallArgs(args: string | object): PollCallArgs | null {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args) as PollCallArgs;
  } catch {
    return null;
  }
}

/**
 * Whether a tool call is a busy-poll (vs a productive action that breaks the
 * run). A call is a poll when its tool is in `POLL_TOOLS`, except for body reads
 * that advance the work. Task and Plan revision reads of another task are
 * productive. Reads of the current task or its Plan revision remain polls.
 */
async function isPollCall(
  db: Pick<AppDb, "select">,
  toolName: string,
  args: string | object,
  currentTaskId: string,
  currentTaskWire: string,
  currentProjectId: string,
): Promise<boolean> {
  if (!POLL_TOOLS.has(toolName)) return false;
  if (toolName === "read") {
    const ref = parseCallArgs(args)?.ref;
    const parsed = typeof ref === "string" ? parseUncRef(ref) : null;
    if (parsed?.kind === "task") {
      const current = parseUncRef(currentTaskWire);
      if (current?.kind !== "task") return true;
      if (parsed.projectSlug !== current.projectSlug) return false;
      return parsed.taskNumber === current.taskNumber;
    }
    if (parsed?.kind === "planRevision") {
      const current = parseUncRef(currentTaskWire);
      if (current?.kind !== "task") return true;
      if (parsed.projectSlug !== current.projectSlug) return false;
      const [claim] = await db
        .select({ taskId: taskPlanCycleClaims.taskId })
        .from(taskPlanCycleClaims)
        .where(
          and(
            eq(taskPlanCycleClaims.projectId, currentProjectId),
            eq(taskPlanCycleClaims.number, parsed.planSequence),
          ),
        )
        .limit(1);
      return claim === undefined || claim.taskId === currentTaskId;
    }
    if (
      parsed?.kind === "validation" ||
      parsed?.kind === "validationFinding" ||
      parsed?.kind === "wireframe" ||
      parsed?.kind === "wireframeRevision"
    )
      return false;
  }
  return true;
}

/**
 * Returns `POLL_LOOP_MESSAGE` when the current call is the Nth consecutive
 * poll-tool call while the agent is awaiting an outside resolution (its own
 * reply, or — for the coordinator — human plan approval), else `null`.
 *
 * Order of checks is cost-ascending: the cheap in-memory `isPollCall` first,
 * then the "awaiting" gate — the plan-approval condition is pure session state,
 * and `agentIsAwaitingResponse` is a single indexed probe run only when that
 * condition doesn't already hold — then a bounded lookback over the agent's
 * recent run events (see `RUN_EVENT_TYPES`). The query runs only on a poll-tool
 * call while awaiting — negligible next to the per-call event write.
 */
export async function maybePollLoopNudge(
  db: AppDb,
  session: ResolvedMcpSession,
  toolName: string,
  input: object,
): Promise<string | null> {
  if (await pollObservationIsNoop(db, session, toolName)) return null;
  const persisted = await withRuntimeMcpPollGuardrailFence(db, session, toolName, async (tx) => {
    if (await readTaskExecutionPaused(tx, { taskId: session.taskId, agentId: session.agentId }))
      return { handled: true, nudge: null };
    return observePersistedPollEpisode(tx, session, toolName, input, GENERATION_FENCED_OBSERVATION);
  });
  if (persisted.handled) return persisted.nudge;
  if (!(await isPollCall(db, toolName, input, session.taskId, session.taskWire, session.projectId)))
    return null;

  const awaitingPlanApproval =
    session.role === "coordinator" &&
    session.requirePlanApproval &&
    session.taskState.phase === "plan" &&
    session.taskState.planGate === "awaiting_user";
  if (!awaitingPlanApproval && !(await agentIsAwaitingResponse(db, session.agentId))) {
    return null;
  }

  // The current call is the Nth poll; it hasn't been journaled yet, so we need
  // the prior (THRESHOLD - 1) run events to all be poll tools. A delivery
  // (`SystemInput`/`UserChat`) or a productive `McpToolCall` in that window is a
  // non-poll event that breaks the all-poll run.
  const recent = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.agentId, session.agentId), inArray(events.eventType, RUN_EVENT_TYPES)))
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(POLL_LOOP_THRESHOLD - 1);

  if (recent.length < POLL_LOOP_THRESHOLD - 1) return null;

  const pollResults = await Promise.all(
    recent.map(async (row) => {
      const payload = row.payload;
      return payload.type === "McpToolCall"
        ? await isPollCall(
            db,
            payload.tool,
            payload.args,
            session.taskId,
            session.taskWire,
            session.projectId,
          )
        : false;
    }),
  );
  const allPoll = pollResults.every(Boolean);

  return allPoll ? POLL_LOOP_MESSAGE : null;
}

interface PersistedPollSession {
  agentId: number;
  taskId: string;
  taskWire: string;
  projectId?: string;
  role?: "manager" | "coordinator" | "worker";
  isValidator?: boolean;
  source?: string;
  roleId?: string;
  managerRoleId?: string | null;
  workflowId?: string | null;
  taskKind?: "regular" | "goal" | "collab" | "manager";
  requirePlanApproval: boolean;
  taskState: Pick<ResolvedMcpSession["taskState"], "phase" | "planGate" | "attention" | "activity">;
  validationEffort?: ValidationEffort;
}

function audienceForPollSession(session: PersistedPollSession): AgentAudience {
  if (hasManagerAuthority(session)) return "manager";
  if (session.role === "coordinator") {
    if (session.taskKind === "goal") return "goalie";
    if (session.taskKind === "collab") return "collab";
    return "coordinator";
  }
  return session.isValidator === true ? "validator" : "worker";
}

/**
 * The task-state gates: plan approval and plan validation. Only the plan
 * author — the coordinator — waits on them; any other agent is gated only by
 * its own pending input or open question/blocker (`loadWaitingReason`).
 */
function pollPolicyWaitingReason(session: PersistedPollSession): PollGuardrailWaitingReason | null {
  if (session.role !== "coordinator") return null;
  if (
    session.requirePlanApproval &&
    session.taskState.phase === "plan" &&
    session.taskState.planGate === "awaiting_user"
  )
    return "plan_approval";
  if (
    session.validationEffort !== undefined &&
    session.validationEffort !== "off" &&
    session.taskState.phase === "plan" &&
    (session.taskState.planGate === "validating" ||
      session.taskState.activity.includes("plan_validation"))
  ) {
    return "validation_gate";
  }
  return null;
}

const unansweredPollTodos = (agentId: number) =>
  and(
    eq(todos.createdByAgentId, agentId),
    inArray(todos.kind, ["question", "blocker"]),
    eq(todos.completed, false),
  );

/**
 * A read-only call with no active episode and no way to start one is a read of
 * that committed snapshot, not a guardrail write. No snapshot/policy witness is
 * passed to the writer: possible transitions still take the full generation fence.
 */
async function pollObservationIsNoop(db: AppDb, session: ResolvedMcpSession, toolName: string) {
  if (
    session.source !== "runtime" ||
    !READ_ONLY_TOOLS.has(toolName) ||
    mcpToolBlockedByPause(toolName)
  )
    return false;
  const mayPoll = POLL_TOOLS.has(toolName);
  if (mayPoll && pollPolicyWaitingReason(session) !== null) return false;
  const [owner] = await db
    .select({
      phase: taskStates.phase,
      planGate: taskStates.planGate,
      requirePlanApproval: tasks.requirePlanApproval,
      validationEffort: tasks.validationEffort,
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(agents.id, session.agentId),
        eq(tasks.id, session.taskId),
        eq(tasks.projectId, session.projectId),
        session.agentRuntimeId === null
          ? isNull(agents.runtimeId)
          : eq(agents.runtimeId, session.agentRuntimeId),
        eq(agents.executionGeneration, session.executionGeneration),
        notExists(
          db
            .select({ id: pollGuardrailEpisodes.id })
            .from(pollGuardrailEpisodes)
            .where(
              and(
                eq(pollGuardrailEpisodes.agentId, agents.id),
                isNull(pollGuardrailEpisodes.endedAt),
              ),
            ),
        ),
        mayPoll
          ? notExists(
              db
                .select({ id: pendingAgentInputs.id })
                .from(pendingAgentInputs)
                .where(eq(pendingAgentInputs.targetAgentId, agents.id)),
            )
          : undefined,
        mayPoll
          ? notExists(
              db.select({ id: todos.id }).from(todos).where(unansweredPollTodos(session.agentId)),
            )
          : undefined,
      ),
    )
    .limit(1);
  return (
    owner !== undefined && !planGateError(toolName, { ...owner, childParent: session.childParent })
  );
}

async function loadWaitingReason(
  tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
  session: PersistedPollSession,
): Promise<PollGuardrailWaitingReason | null> {
  const policy = pollPolicyWaitingReason(session);
  if (policy) return policy;
  const pending = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, session.agentId))
    .limit(1);
  if (pending[0]) return "pending_input";
  const waiting = await tx
    .select({ kind: todos.kind })
    .from(todos)
    .where(unansweredPollTodos(session.agentId))
    .limit(1);
  return waiting[0]?.kind === "blocker" ? "blocker" : waiting[0] ? "question" : null;
}

export async function observePersistedPollEpisode(
  db: AppDb,
  session: PersistedPollSession,
  toolName: string,
  input: object,
  generationFence?: typeof GENERATION_FENCED_OBSERVATION,
): Promise<{ handled: boolean; nudge: string | null }> {
  if (
    session.projectId === undefined ||
    session.role === undefined ||
    session.taskKind === undefined
  ) {
    return { handled: false, nudge: null };
  }
  const projectId = session.projectId;
  type PollTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
  const observe = async (tx: PollTx) => {
    const [agent] = await tx
      .select({
        sessionId: agents.sessionId,
        turnIncarnationId: agents.turnIncarnationId,
        turnEpoch: agents.turnEpoch,
        runtimeId: agents.runtimeId,
        pid: agents.pid,
      })
      .from(agents)
      .where(eq(agents.id, session.agentId))
      .limit(1)
      .for("update");
    if (!agent) return { handled: false, nudge: null };

    const [project] = await tx
      .select({ settings: projects.pollGuardrailSettings })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
      // Serialize the settings snapshot with updateProjectPollGuardrailSettings.
      // Without this lock, a settings update can cancel the episodes it sees and
      // an observer that already read the old revision can insert a stale active
      // episode immediately afterwards.
      .for("share");
    if (!project) return { handled: true, nudge: null };
    const settings = parsePollGuardrailSettings(project.settings);
    const audience = audienceForPollSession(session);
    const now = new Date();
    const nowIso = now.toISOString();
    const [active] = await tx
      .select()
      .from(pollGuardrailEpisodes)
      .where(
        and(
          eq(pollGuardrailEpisodes.agentId, session.agentId),
          isNull(pollGuardrailEpisodes.endedAt),
        ),
      )
      .limit(1)
      .for("update");

    const endActive = async (
      reason:
        | "productive_call"
        | "gate_resolved"
        | "window_expired"
        | "identity_changed"
        | "turn_changed",
    ): Promise<boolean> => {
      if (!active) return true;
      const interrupt = active.actions.interrupt;
      if (interrupt?.status === "dispatching") return false;
      const actions =
        interrupt !== undefined && ["pending", "claimed"].includes(interrupt.status)
          ? {
              ...active.actions,
              interrupt: {
                ...interrupt,
                status: "skipped" as const,
                completedAt: nowIso,
                outcome:
                  reason === "gate_resolved"
                    ? ("gate_resolved" as const)
                    : ("episode_resolved" as const),
              },
            }
          : active.actions;
      await tx
        .update(pollGuardrailEpisodes)
        .set({
          endedAt: now,
          retentionDueAt: mergeDueDemandForColumn(
            pollGuardrailEpisodes.retentionDueAt,
            sql`${new Date(now.getTime() + 30 * 86_400_000)}::timestamptz`,
          ),
          endReason: reason,
          interruptDueAt: null,
          actions,
        })
        .where(eq(pollGuardrailEpisodes.id, active.id));
      await armPollGuardrailRetention(tx, active.agentId, now);
      return true;
    };

    if (!(await isPollCall(tx, toolName, input, session.taskId, session.taskWire, projectId))) {
      await endActive("productive_call");
      return { handled: true, nudge: null };
    }
    const waitingReason = await loadWaitingReason(tx, session);
    if (
      waitingReason === null ||
      settings.mode === "off" ||
      !audienceMaskIncludes(settings.audienceMask, audience)
    ) {
      await endActive("gate_resolved");
      return { handled: true, nudge: null };
    }

    let episode = active;
    if (episode) {
      // `windowMs` is the longest quiet gap tolerated *between* two consecutive
      // polls, not a cap on how long an episode may live. Measuring it from
      // `firstPollAt` would let any loop that paces itself outlast the window
      // and reset the counter forever — exactly what a `sleep 30` busy-wait
      // does — so a run only breaks when the agent actually goes quiet.
      const endReason =
        episode.turnIncarnationId !== (agent.turnIncarnationId ?? "")
          ? "identity_changed"
          : episode.turnEpoch !== agent.turnEpoch
            ? "turn_changed"
            : now.getTime() - episode.lastPollAt.getTime() > settings.windowMs
              ? "window_expired"
              : null;
      if (endReason !== null) {
        if (!(await endActive(endReason))) {
          return { handled: true, nudge: null };
        }
        episode = undefined;
      }
    }

    if (!episode) {
      const inserted = await tx
        .insert(pollGuardrailEpisodes)
        .values({
          id: ulid(),
          taskId: session.taskId,
          agentId: session.agentId,
          audience,
          waitingReason,
          sessionId: agent.sessionId,
          turnIncarnationId: agent.turnIncarnationId ?? "",
          turnEpoch: agent.turnEpoch,
          settingsSnapshot: settings,
          firstPollAt: now,
          lastPollAt: now,
          consecutivePolls: 1,
          actions: {},
        })
        .returning();
      episode = inserted[0];
    } else {
      const updated = await tx
        .update(pollGuardrailEpisodes)
        .set({
          waitingReason,
          lastPollAt: now,
          consecutivePolls: episode.consecutivePolls + 1,
        })
        .where(eq(pollGuardrailEpisodes.id, episode.id))
        .returning();
      episode = updated[0];
    }
    if (!episode) return { handled: true, nudge: null };

    const actions = { ...episode.actions };
    let interruptDueAt = episode.interruptDueAt;
    let endedAt = episode.endedAt;
    let endReason = episode.endReason;
    if (episode.consecutivePolls >= settings.nudgeThreshold && actions.nudge === undefined) {
      actions.nudge = {
        version: 1,
        status: "returned",
        requestedAt: nowIso,
        completedAt: nowIso,
        triggerEventId: null,
        runLength: episode.consecutivePolls,
        outcome: "mcp_error_returned",
      };
    }
    if (
      settings.mode === "nudge_then_interrupt" &&
      episode.consecutivePolls >= settings.interruptThreshold &&
      actions.interrupt === undefined
    ) {
      const identityComplete =
        agent.runtimeId !== null &&
        agent.pid !== null &&
        agent.sessionId !== null &&
        agent.turnIncarnationId !== null &&
        Number.isSafeInteger(agent.turnEpoch) &&
        agent.turnEpoch >= 0;
      actions.interrupt = {
        version: 1,
        status: identityComplete ? "pending" : "skipped",
        requestedAt: nowIso,
        triggerEventId: null,
        runLength: episode.consecutivePolls,
        runtimeId: agent.runtimeId,
        pid: agent.pid,
        claimAttempts: 0,
        ...(!identityComplete
          ? {
              completedAt: nowIso,
              outcome: "identity_missing" as const,
            }
          : {}),
      };
      if (identityComplete) {
        interruptDueAt = new Date(now.getTime() + settings.interruptDelayMs);
      } else {
        interruptDueAt = null;
        endedAt = now;
        endReason = "interrupt_terminal";
      }
    }
    const endedNow = endedAt !== null && episode.endedAt === null;
    await tx
      .update(pollGuardrailEpisodes)
      .set({
        actions,
        interruptDueAt,
        endedAt,
        endReason,
        ...(endedNow
          ? {
              retentionDueAt: mergeDueDemandForColumn(
                pollGuardrailEpisodes.retentionDueAt,
                sql`${new Date(now.getTime() + 30 * 86_400_000)}::timestamptz`,
              ),
            }
          : {}),
      })
      .where(eq(pollGuardrailEpisodes.id, episode.id));
    if (endedNow) await armPollGuardrailRetention(tx, episode.agentId, now);
    if (interruptDueAt && agent.runtimeId)
      await requestDispatch(tx, agent.runtimeId, { dueAt: interruptDueAt, now });
    return {
      handled: true,
      nudge: episode.consecutivePolls >= settings.nudgeThreshold ? POLL_LOOP_MESSAGE : null,
    };
  };
  if (generationFence === GENERATION_FENCED_OBSERVATION) {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the private token proves this AppDb is the transaction handle supplied by the generation fence.
    return observe(db as unknown as PollTx);
  }
  return db.transaction(observe);
}
