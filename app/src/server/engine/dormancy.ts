import {
  readTaskExecutionPaused,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import { isPatHost } from "@/lib/manager-task";
import { resolveDreamUncoverMode } from "@/server/uncover/mode";
import { runtimeCoordinatorStatesSql } from "@/server/db/runtime-coordinator-states";
import { reviewPreviewHolds, taskReviewPreviewHoldSql } from "./review-preview-hold";
import {
  agentMayDream,
  dormancyDreamCutoff,
  needsReviewDream,
  needsReviewDreamSql,
  unreviewedMemoryUpdatesSql,
} from "./dream-eligibility";
import { connectedRuntimeIdsDb } from "@/server/runtime/presence";
import type { RuntimeStageResult } from "@/server/scheduler/types";
import { reserveDreamInput, retractUndeliveredGoalieDreams } from "./dream-input";
import { EmittedSystemInputs } from "./pending-input-insert";
import { isReversibleIdleRest } from "./idle-agent-rest";
import { requestDreamWake, readDreamWakeOwners, dreamWakeDemandFromEffect } from "./dream-wake";
// Dormancy TTL sweep for open, non-autonomous work.
//
// The sweep owns execute or deliverable-review parking after the idle TTL. API
// and scheduled tasks keep their autonomous completion policy. Wakes cross the
// boundary only through an authorized member action, a directed provider
// message or the review-ready preview reminder. A review whose coordinator runs
// its Run dev server preview does not rest; idle rest caps that hold.
//
// ## Why it is a state machine and not a pass of conditionals
//
// Dreaming is a `SendInput` ROUND TRIP: the agent goes working, writes memories,
// comes back idle. Firing the dream and parking in the same pass stops the agent
// mid-dream and loses the memories. So a rest cycle spans several scheduler
// passes:
//
//     pass N     dream the first worker            → "dreamed"
//     pass N+1   its dream is still in flight      → "waiting"
//     pass N+2   dream the coordinator (it is last)→ "dreamed"
//     pass N+3   nothing left to dream             → "parked"
//
// Worker dreaming stays serialized per task (one dream in flight at a time) and
// the coordinator dreams LAST, so its task-wide (`scope:'all'`) changelog load
// sees every worker's edits — the same ordering rule `handleTaskQuiescence`
// enforces for finite tasks.
//
// ## Two markers, and why each exists
//
//  * `tasks.dormancyStartedAt` — the rest-cycle anchor. The TTL pre-filter reads
//    `tasks.updatedAt`, which the dream itself bumps (agent state changes record
//    a task card cursor), so without an anchor the task would drop out of the
//    candidate set the moment it was dreamed and only be parked a full TTL later.
//  * `agents.lastDreamCompletedAt` records completion in `runtime/signals.ts`
//    or a spent attempt after the timeout below. Needs-a-dream-this-cycle is
//    `lastDreamCompletedAt == null || lastDreamCompletedAt < dormancyStartedAt`,
//    for workers and conversation coordinators. Regular non-conversation
//    coordinators review once per task, then again only while another agent's
//    memory changes postdate the last completion, independent of the anchor. A
//    dream that failed to send (never stamped) is retried on the next pass
//    instead of silently burning the cycle's memories.
//
// ## Why the TTL is only a pre-filter
//
// `tasks.updatedAt` is stamped by task card cursor allocation
// (`task-state/card-cursor.ts`). Transcript traffic (`AgentMessage`,
// `AgentResponseDelta`, `SubagentMessage`, `TokenUsage`, `ContextLength`,
// `PtyOutput`) records no card cursor, and idle process rest bookkeeping (the
// idle-TTL stop, its exit and its snapshot-absence settlement) records one with
// `touchUpdatedAt: false`. A single agent turn longer than the TTL that makes no
// MCP call therefore bumps nothing. The
// "every agent is settled" gate below is what actually establishes quiet; the TTL
// only stops us evaluating every conversation on every tick.

import { and, eq, getColumns, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import {
  preRestReminderIgnored,
  preRestReminderMode,
  type PreRestReminderMode,
} from "@/server/engine/rest-reminders";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  roles,
  taskStates,
  tasks,
  taskEffects,
} from "@/server/db/schema";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  isMemoryEnabledForTask,
  loadTaskChangelogLines,
  memoryReviewRoutingContext,
} from "@/server/engine/lifecycle";
import {
  loadGardeningCandidates,
  loadZeroResultQueries,
} from "@/server/engine/memory/dream-metrics";
import { buildCoordinatorReviewPrompt, buildWorkerReviewPrompt } from "@/server/engine/messages";
import { isRuntimeConnected as realIsRuntimeConnected } from "@/server/runtime/connection";
import {
  applyDormancyPark,
  dormancyLiveAgentSql,
  taskHasPendingAgentStartSql,
  taskHasRetryMarkerSql,
} from "@/server/task-state/seams/dormancy";
import { DORMANCY_IDLE_TTL_MS } from "@/server/task-state/dormancy-policy";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";
import { terminallyRemovePendingInputsMatching } from "@/server/engine/pending-input-outbox";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { taskOwesDeferredResultRound } from "@/server/engine/results/deferred-round-state";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { maybeFireUnsubmittedResultNudge } from "@/server/engine/unsubmitted-result-nudge";
import { maybeFireLongIdleWorkersNudge } from "@/server/engine/long-idle-workers";
/**
 * Parse a positive-integer env var, falling back on missing/garbage/≤0 values.
 * Present-but-rejected logs, so `DORMANCY_IDLE_TTL_MS=0` meaning "park instantly"
 * does not silently become the default with no trace. (Same idiom as
 * `worktree-sweep.ts`.)
 */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  console.warn(
    `[dormancy] ${name}=${raw} is not a positive integer — falling back to default ${String(fallback)}.`,
  );
  return fallback;
}

/**
 * How long a claimed-but-unfinished dream may pin a rest cycle.
 *
 * The sweep's dream deliberately sets NO `shutdownRequestedAt`, so the
 * AgentInactivityObserved force-stop in `runtime/signals.ts` (which is gated on that
 * marker) never fires for it. Without a timeout here, an agent that dies or hangs
 * mid-dream leaves `dreamingRequestedAt` set forever, the sweep returns "waiting"
 * on every tick, and the agent occupies runtime capacity indefinitely. Five
 * minutes is well past the two-minute worker-dream heartbeat window.
 *
 * Timing out gives the dream up rather than retrying it: the marker is cleared
 * AND `lastDreamCompletedAt` is stamped, so the pass falls through to the ordinary
 * gates and a settled agent parks immediately. Retrying instead would re-dream
 * every cycle forever against a runtime that accepts input but never reports Idle
 * — the exact leak the timeout exists to close.
 */
export const DORMANCY_DREAM_TIMEOUT_MS = envInt("DORMANCY_DREAM_TIMEOUT_MS", 5 * 60 * 1000);

export type DormancyPhase =
  /** Not a candidate: autonomous/status policy, TTL, or agent facts refuse it. */
  | "skipped"
  /** A dream is in flight — the park must not stop the agent mid-dream. */
  | "waiting"
  /** Exactly one dream was fired this pass. */
  | "dreamed"
  /** A gate refused: the cycle anchor is cleared and pending inputs drained. */
  | "aborted"
  /** Every agent parked and the task flipped to a released `review`. */
  | "parked";

/** Per-pass knobs the multi-task sweep sets on each task it evaluates. */
export interface DormancyPassOpts {
  /** False once this pass has spent its dream budget — defer, do not park early. */
  allowDream?: boolean;
}

export interface DormancySweepResult {
  phase: DormancyPhase;
  /** Machine-readable discriminator for tests and the e2e procedure. */
  reason?: string;
  /** Human-readable specifics for the diagnostic column (which agents, what state). */
  detail?: string;
  /** Agents dreamed (exactly one) or parked (all of them). */
  agentIds?: number[];
}

/**
 * Reasons worth persisting to `tasks.dormancyBlockedReason`. Everything else is
 * either normal progress (`waiting`/`dreamed`/`parked`), a not-yet (`ttl_not_elapsed`),
 * or a transient race (`park_race`, `cycle_abandoned`, `anchor_race`) — recording
 * those would turn a diagnostic field into noise.
 */
const RECORDED_BLOCK_REASONS: ReadonlySet<string> = new Set([
  "agent_busy",
  "agent_unreachable",
  "pending_input",
  "external_question",
  "goal_children_live",
  "dream_declined",
]);

export interface DormancySweepDeps {
  now: () => Date;
  /** Quiet period before a conversation starts resting. */
  ttlMs: number;
  /** How long a claimed dream may stay in flight before it is given up on. */
  dreamTimeoutMs: number;
  /**
   * How many memory-review dreams one sweep pass may fire in total, across all
   * candidates. Parks are unbounded; only the expensive half is rationed.
   */
  maxDreamsPerPass: number;
  isRuntimeConnected: (runtimeId: string) => boolean;
  /** Deliver a memory-review prompt to a live agent's PTY. */
  sendDreamPrompt: (
    runtimeId: string,
    agentId: number,
    executionGeneration: number,
    spawnIncarnationId: string,
    prompt: string,
  ) => Promise<void>;
  /** @deprecated Parking now arms durable runtime_stop effects. */
  stopAgent?: (
    runtimeId: string,
    agentId: number,
    executionGeneration: number,
    spawnIncarnationId: string,
  ) => Promise<void>;
  /**
   * Is a question on this task awaiting a reply from OUTSIDE unc — a Slack Block
   * Kit round-trip already posted, say?
   *
   * **Always false, and that is very likely permanent. Do not wire this on
   * reflex.** It is a seam, not a TODO.
   *
   * The original design gated the park on it, reasoning that "an unanswered human
   * deserves a nudge, not a park". That conflates two things. Parking is cheap and
   * fully reversible: the Block Kit message persists in Slack, its button keeps
   * working, and the interaction is acked by the HTTP route — not by a live agent
   * — so `views_submission → answer_question` wakes the task through the ordinary
   * wake path with nothing lost, modal mid-flight included.
   *
   * Against that: *a thread where someone asked and nobody answered for a week is
   * the single most common resting state in a real workspace.* A gate that refuses
   * to park there nudges no one; it just pins a runtime slot open for a
   * conversation that has gone quiet — the exact leak dormancy exists to close.
   * Reminding an unresponsive human is a nudge feature and belongs nowhere near
   * the park decision.
   *
   * It survives as a named dep because it is NOT the same question as
   * `agentIsAwaitingResponse` (which this sweep ignores outright), and because if
   * a later wave does find a case that must hold the park open, turning it on is
   * one line and is already covered by a test.
   */
  hasOpenExternalQuestion: (db: AppDb, taskId: string) => Promise<boolean>;
  /**
   * Give the coordinator's reminders their turn before a regular task rests:
   * the applicable reminders: an owed Result if the mode allows, then
   * long-idle workers. True when a reminder was recorded, deferring rest.
   */
  nudgeBeforeRest: (
    db: AppDb,
    taskId: string,
    now: Date,
    mode: Exclude<PreRestReminderMode, "none">,
  ) => Promise<boolean>;
  /** Dispatch queued input to an agent, if it can receive it. */
  drain: (db: AppDb, agentId: number, executionGeneration: number) => Promise<boolean>;
  log?: (message: string) => void;
}

export const defaultDormancyDeps: DormancySweepDeps = {
  now: () => new Date(),
  ttlMs: DORMANCY_IDLE_TTL_MS,
  dreamTimeoutMs: DORMANCY_DREAM_TIMEOUT_MS,
  maxDreamsPerPass: 1,
  isRuntimeConnected: realIsRuntimeConnected,
  sendDreamPrompt: (_runtimeId, _agentId, _executionGeneration, _spawnIncarnationId, _prompt) => {
    return Promise.reject(
      new Error("Dream prompts require reserveDreamInput inside their admission transaction"),
    );
  },
  hasOpenExternalQuestion: () => Promise.resolve(false),
  nudgeBeforeRest: fireNudgesBeforeRest,
  drain: async (db, agentId, _executionGeneration) =>
    (await dispatchPendingInputsForAgent(db, agentId)) === "sent",
};

type AgentRow = typeof agents.$inferSelect;
/** The agent row plus the role and memory facts the rest cycle branches on. */
type DormancyAgentRow = AgentRow & { isValidator: boolean; unreviewedMemoryUpdates: boolean };
const MAX_DORMANCY_AGENT_MUTATIONS = 127;

/**
 * The park transition also mutates the task owner, so at most 127 current/live
 * agent rows fit under the kernel's 128-owner command bound. Stopped history is
 * already canonically stopped and must not be rewritten on every rest cycle.
 */
async function loadDormancyAgents(db: AppDb, taskId: string): Promise<DormancyAgentRow[]> {
  return db
    .select({
      ...getColumns(agents),
      isValidator: roles.isValidator,
      unreviewedMemoryUpdates: unreviewedMemoryUpdatesSql(),
    })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(and(eq(agents.taskId, taskId), dormancyLiveAgentSql()))
    .orderBy(agents.id)
    .limit(MAX_DORMANCY_AGENT_MUTATIONS + 1);
}

/**
 * The value `runDormancySweepForTask` would record for a quiet task whose
 * blocking agents refuse the rest cycle with no cycle in flight: the
 * `agent_busy`/`agent_unreachable` result of `evaluateDormancyForTask` step 2,
 * as `"<reason>: <detail>"`. NULL whenever that evaluation would reach any
 * other branch (not execute, cycle anchored, TTL not elapsed, agent limit,
 * dream in flight, dream-wake owner, nothing blocking), so those tasks keep
 * their per-task evaluation. `classifyDormancyAgent` and `describeBlocking`
 * are the reference; `connectedRuntimeIds` stands in for `isRuntimeConnected`.
 */
export function dormancyRefusalSql(opts: {
  cutoff: SQL | Date;
  connectedRuntimeIds: readonly string[];
  phase?: SQL;
}): SQL {
  const connectedIds = opts.connectedRuntimeIds.length
    ? sql`ARRAY[${sql.join(
        opts.connectedRuntimeIds.map((id) => sql`${id}`),
        sql`, `,
      )}]::text[]`
    : sql`ARRAY[]::text[]`;
  const connected = sql`(${agents.runtimeId} IS NOT NULL AND ${agents.runtimeId} = ANY(${connectedIds}))`;
  const blocking = sql`CASE
    WHEN ${agents.state} = 'unknown' THEN false
    WHEN ${agents.state} = 'errored' THEN ${agents.pid} IS NOT NULL
    WHEN ${agents.state} = 'idle' THEN NOT ${connected}
    ELSE true END`;
  const cutoff = opts.cutoff instanceof Date ? sql`${opts.cutoff}::timestamptz` : opts.cutoff;
  return sql`CASE WHEN ${opts.phase ?? taskStates.phase} = 'execute'
      AND ${tasks.executionPolicy}->>'dormancy' = 'enabled'
      AND ${tasks.dormancyStartedAt} IS NULL
      AND ${tasks.updatedAt} <= ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM ${taskEffects} wake
        WHERE wake.task_id = ${tasks.id} AND wake.effect_kind = 'db_repair'
          AND wake.state IN ('pending', 'leased', 'ambiguous')
          AND wake.payload->>'repairKey' LIKE 'dream_wake:%' OFFSET 0)
    THEN (SELECT CASE
        WHEN count(*) > ${MAX_DORMANCY_AGENT_MUTATIONS} OR bool_or(loaded.dreaming) THEN NULL
        WHEN NOT coalesce(bool_or(loaded.blocking), false) THEN NULL
        ELSE CASE WHEN bool_and(loaded.unreachable) FILTER (WHERE loaded.blocking)
            THEN 'agent_unreachable' ELSE 'agent_busy' END
          || ': ' || string_agg(loaded.wire_name || '=' || loaded.state
            || CASE WHEN loaded.unreachable THEN ' (no connected runtime)' ELSE '' END,
            ', ' ORDER BY loaded.id) FILTER (WHERE loaded.blocking)
      END
      FROM (SELECT ${agents.id} AS id, ${agents.wireName} AS wire_name,
          ${agents.state}::text AS state,
          ${agents.dreamingRequestedAt} IS NOT NULL AS dreaming,
          NOT ${connected} AS unreachable,
          ${blocking} AS blocking
        FROM ${agents}
        WHERE ${agents.taskId} = ${tasks.id} AND ${dormancyLiveAgentSql()}
        ORDER BY ${agents.id}
        LIMIT ${MAX_DORMANCY_AGENT_MUTATIONS + 1}) loaded)
    END`;
}

/**
 * How an agent affects the rest cycle. The whole never-parks policy lives here.
 *
 *  * `parkable` — nothing is running; park it, no dream (there is no live PTY to
 *    dream with).
 *  * `restable` — settled on a live PTY; dream it, then park it.
 *  * `blocking` — something is genuinely executing, or we have no channel to it.
 *    The task stays running and its live processes occupy runtime capacity.
 *
 * Note what is NOT here: an open `ask_user`/`ask_agent`. `agentIsAwaitingResponse`
 * is bypassed for both the dream and the park — in a chat thread, waiting on a
 * human is resting, and refusing to park on it would refuse exactly the cycles
 * this sweep exists for.
 */
type AgentClass = "parkable" | "restable" | "blocking";

export function classifyDormancyAgent(
  agent: Pick<AgentRow, "state" | "pid" | "runtimeId">,
  isConnected: (runtimeId: string) => boolean,
): AgentClass {
  const connected = agent.runtimeId != null && isConnected(agent.runtimeId);
  if (agent.state === "unknown") return "parkable";
  if (agent.state === "errored") {
    // `errored` WITH a live pid is a live PROCESS by this codebase's convention
    // (a Codex auth failure, a quota park, an out-of-credits halt):
    // `tryAutoRespawn` refuses it and `reopenConversationalTaskForAgent`
    // declines to respawn it. Parking it would stop that process and drop the
    // error a human still has to see, so it blocks.
    //
    // Connectivity does not matter here. A real disconnect flips the row to
    // `unknown` (`handleRuntimeSocketClosed`), so `errored` + pid on an
    // unconnected runtime is the window right after a control-plane restart,
    // before the runtime reconnects, and its process is still alive. A park
    // there would send `StopAgent` the moment the runtime reconnects.
    // `describeBlocking` reports that case as `agent_unreachable`.
    return agent.pid != null ? "blocking" : "parkable";
  }
  if (agent.state === "idle") {
    // Idle but unreachable: we can neither dream it nor stop it. A real
    // disconnect flips agents to `unknown` (handleRuntimeSocketClosed), so this
    // only persists for an agent with no runtime at all. Recorded in
    // `tasks.dormancyBlockedReason` rather than only logged, because a
    // conversation stuck in `running` is otherwise a non-event.
    return connected ? "restable" : "blocking";
  }
  // working / dreaming. An agent waiting on a person is an `idle` agent with an
  // open blocker or question todo, which is `restable` above and parks normally
  // (this sweep never consults `agentIsAwaitingResponse`).
  return "blocking";
}

/**
 * True when this agent still owes a dream in the rest cycle anchored at `anchor`.
 *
 * A validator never owes one. Validators are disposable review agents with
 * nothing task-specific worth carrying into project memory, which is why
 * `initiateAgentShutdown` stops one outright instead of queueing a worker dream.
 * The rest cycle holds that line: a validator parks like any other settled
 * agent, it just parks without dreaming first. It also never stamps
 * `lastDreamCompletedAt`, so any rule keyed off that stamp alone would find one
 * owing a dream in every cycle it survives.
 */
function needsDream(
  agent: DormancyAgentRow,
  task: typeof tasks.$inferSelect,
  anchor: Date,
): boolean {
  if (agent.isValidator || !agentMayDream({ taskKind: task.kind, wireName: agent.wireName }))
    return false;
  return needsReviewDream(
    agent.lastDreamCompletedAt,
    dormancyDreamCutoff(task, agent.wireName, anchor),
    agent.unreviewedMemoryUpdates,
  );
}

/** The holding coordinator's description when a running review preview vetoes rest. */
function reviewPreviewHoldOf(
  task: typeof tasks.$inferSelect,
  state: Pick<typeof taskStates.$inferSelect, "phase"> | null,
  rows: readonly AgentRow[],
): string | null {
  const holder =
    state === null ? undefined : rows.find((agent) => reviewPreviewHolds(task, state, agent));
  return holder ? `${holder.wireName} preview ${holder.devServerUrl ?? ""}` : null;
}

/**
 * Dream order: every non-coordinator agent first (by id, so it is stable and
 * testable), coordinator LAST. Identified by `wireName`, the same authoritative
 * identity `getCoordinatorAgentForTask` uses — `workflows.coordinatorRoleId` can
 * be re-pointed by a role re-version, `wireName` cannot.
 */
function dreamOrder(rows: AgentRow[]): AgentRow[] {
  const workers = rows.filter((a) => a.wireName !== "coordinator").sort((a, b) => a.id - b.id);
  const coordinators = rows.filter((a) => a.wireName === "coordinator");
  return [...workers, ...coordinators];
}

function dormancyCutoff(deps: Pick<DormancySweepDeps, "now" | "ttlMs">): SQL | Date {
  return deps.now === defaultDormancyDeps.now
    ? sql`now() - (${deps.ttlMs} * interval '1 millisecond')`
    : new Date(deps.now().getTime() - deps.ttlMs);
}

function taskDormancyScopeSql(cutoff: SQL | Date, phase: SQL): SQL {
  const clock = cutoff instanceof Date ? sql`${cutoff}::timestamptz` : cutoff;
  return sql`${tasks.executionPolicy}->>'dormancy' = 'enabled'
    AND (${tasks.dormancyStartedAt} IS NOT NULL OR ${tasks.updatedAt} <= ${clock})
    AND NOT ${taskReviewPreviewHoldSql(phase)}`;
}

const dormancyPhaseSql = sql`${taskStates.phase} IN ('execute', 'assess')
  AND (${taskStates.phase} = 'execute' OR ${taskStates.assessMode} = 'deliverable')`;

function runtimeDormancyTaskStatesSql(
  runtimeId: string | SQL,
  states = sql`(${runtimeCoordinatorStatesSql(runtimeId)})`,
): SQL {
  return sql`(SELECT task_states.task_id, task_states.phase FROM ${states} task_states
    WHERE ${dormancyPhaseSql}) eligible`;
}

function dormancyCandidateWhere(
  cutoff: SQL | Date,
  opts: { runtimeId?: string; afterId?: string },
): SQL | undefined {
  const scope = sql`${taskDormancyScopeSql(cutoff, sql`${taskStates.phase}`)} AND ${dormancyPhaseSql}`;
  return and(
    opts.runtimeId === undefined
      ? undefined
      : sql`EXISTS (SELECT 1 FROM ${agents} WHERE ${agents.taskId} = ${tasks.id} AND ${agents.wireName} = 'coordinator' AND ${agents.runtimeId} = ${opts.runtimeId})`,
    opts.afterId === undefined ? undefined : sql`${tasks.id} > ${opts.afterId}`,
    scope,
    // Check history/phase before walking the candidate's pause ancestry.
    sql`CASE WHEN ${scope}
      THEN ${taskExecutionUnpausedSql({ taskId: sql`${tasks.id}` })}
      ELSE false END`,
  );
}

/** Task ids worth evaluating this tick. */
export async function findDormancyCandidates(
  db: AppDb,
  deps: Pick<DormancySweepDeps, "now" | "ttlMs">,
  opts: { runtimeId?: string; afterId?: string; limit?: number } = {},
): Promise<string[]> {
  const rows = await db
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(dormancyCandidateWhere(dormancyCutoff(deps), opts))
    .orderBy(tasks.id)
    .limit(opts.limit ?? 500);
  return rows.map((r) => r.id);
}

/**
 * The earliest future dream timeout or TTL expiry among the sweep's tasks, as
 * `due` text; runtime-scoped when `runtimeId` is given.
 */
export function dormancyDeadlineSql(
  deps: Pick<DormancySweepDeps, "now" | "ttlMs" | "dreamTimeoutMs">,
  runtimeId?: string | SQL,
  coordinatorStates?: SQL,
): SQL {
  const clock = deps.now === defaultDormancyDeps.now ? sql`now()` : sql`${deps.now()}::timestamptz`;
  const due = sql`CASE WHEN ${agents.dreamingRequestedAt} IS NOT NULL THEN ${agents.dreamingRequestedAt} + (${deps.dreamTimeoutMs} * interval '1 millisecond') ELSE ${tasks.updatedAt} + (${deps.ttlMs} * interval '1 millisecond') END`;
  if (runtimeId !== undefined) {
    return sql`SELECT min(deadline.due)::text AS due FROM ${runtimeDormancyTaskStatesSql(runtimeId, coordinatorStates)}
      CROSS JOIN LATERAL (
        SELECT (SELECT min(${due}) FROM ${agents}
          WHERE ${agents.taskId} = ${tasks.id} AND ${due} > ${clock}) AS due
        FROM ${tasks} WHERE ${tasks.id} = eligible.task_id
          AND ${tasks.executionPolicy}->>'dormancy' = 'enabled'
          AND NOT ${taskReviewPreviewHoldSql(sql`eligible.phase`)}
        LIMIT 1
      ) deadline`;
  }
  const deadlines = sql`SELECT ${due} AS due
    FROM ${tasks}
    JOIN ${taskStates} ON ${taskStates.taskId} = ${tasks.id}
    JOIN ${agents} ON ${agents.taskId} = ${tasks.id}
    WHERE ${tasks.executionPolicy}->>'dormancy' = 'enabled'
      AND ${dormancyPhaseSql}
      AND NOT ${taskReviewPreviewHoldSql(sql`${taskStates.phase}`)}
      AND ${due} > ${clock}`;
  return sql`SELECT min(deadline.due)::text AS due FROM (${deadlines}) deadline`;
}

/**
 * True when a runtime has a dormancy candidate whose evaluation could change
 * something: EXISTS over the `findRuntimeDormancyCandidates` set.
 */
export function runtimeDormancyWorkSql(
  deps: Pick<DormancySweepDeps, "now" | "ttlMs">,
  opts: {
    runtimeId: string | SQL;
    connectedRuntimeIds: readonly string[];
    coordinatorStates?: SQL;
  },
): SQL {
  const cutoff = dormancyCutoff(deps);
  const scope = taskDormancyScopeSql(cutoff, sql`eligible.phase`);
  const refusal = dormancyRefusalSql({
    cutoff,
    connectedRuntimeIds: opts.connectedRuntimeIds,
    phase: sql`eligible.phase`,
  });
  return sql`EXISTS (SELECT 1 FROM ${runtimeDormancyTaskStatesSql(opts.runtimeId, opts.coordinatorStates)}
    CROSS JOIN LATERAL (
      SELECT 1 FROM ${tasks} WHERE ${tasks.id} = eligible.task_id
        AND ${scope}
        AND CASE WHEN ${scope} THEN
          ${taskExecutionUnpausedSql({ taskId: sql`${tasks.id}` })}
            AND (SELECT current.value IS NULL OR ${tasks.dormancyBlockedReason} IS DISTINCT FROM current.value
              FROM (SELECT ${refusal} AS value OFFSET 0) current)
          ELSE false END
        LIMIT 1
    ) candidate)`;
}

export interface RuntimeDormancyCandidate {
  taskId: string;
  /** What the task's evaluation would record when its agents refuse the rest; NULL for every other branch. */
  refusal: string | null;
}

/**
 * One page of a runtime's dormancy work in one statement: the
 * `findDormancyCandidates` set less every task whose refusal is already
 * recorded, each with its `dormancyRefusalSql` value. The veto runs before the
 * page limit, so recorded refusals cost no page.
 */
export async function findRuntimeDormancyCandidates(
  db: AppDb,
  deps: Pick<DormancySweepDeps, "now" | "ttlMs">,
  opts: {
    runtimeId: string;
    connectedRuntimeIds: readonly string[];
    afterId?: string;
    limit?: number;
  },
): Promise<RuntimeDormancyCandidate[]> {
  const cutoff = dormancyCutoff(deps);
  const refusal = dormancyRefusalSql({ cutoff, connectedRuntimeIds: opts.connectedRuntimeIds });
  const rows = await db.execute<{ task_id: string; refusal: string | null }>(sql`
    SELECT ${tasks.id} AS task_id, refusal.value AS refusal
    FROM ${tasks}
    JOIN ${taskStates} ON ${taskStates.taskId} = ${tasks.id}
    CROSS JOIN LATERAL (SELECT ${refusal} AS value) refusal
    WHERE ${dormancyCandidateWhere(cutoff, opts)}
      AND (refusal.value IS NULL OR ${tasks.dormancyBlockedReason} IS DISTINCT FROM refusal.value)
    ORDER BY ${tasks.id}
    LIMIT ${opts.limit ?? 500}`);
  return rows.rows.map((row) => ({ taskId: row.task_id, refusal: row.refusal }));
}

/**
 * Record first or changed refusals for a set of tasks in one transaction. Under
 * scheduler admission the prelock takes the runtime rows first, then the task
 * rows in the parent-first batch order, then the lease check. The column is
 * sweeper bookkeeping with no reader on the entity or presentation path (the
 * per-task write declares no sources), so nothing is published.
 */
async function recordDormancyRefusals(
  db: AppDb,
  refusals: readonly { taskId: string; refusal: string }[],
): Promise<void> {
  if (refusals.length === 0) return;
  const ids = sql.join(
    refusals.map((row) => sql`${row.taskId}`),
    sql`, `,
  );
  const reasons = sql.join(
    refusals.map((row) => sql`${row.refusal}`),
    sql`, `,
  );
  await db.transaction(async (tx) => {
    await lockTaskBatch(
      tx,
      refusals.map((row) => row.taskId),
    );
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Dormancy diagnostic outside the task entity (no recompute source), written after lockTaskBatch in boundary lock order.
    await tx.execute(sql`UPDATE ${tasks} SET dormancy_blocked_reason = v.reason
      FROM unnest(ARRAY[${ids}]::text[], ARRAY[${reasons}]::text[]) AS v(id, reason)
      WHERE ${tasks.id} = v.id AND ${tasks.dormancyBlockedReason} IS DISTINCT FROM v.reason`);
  });
}

/**
 * Clear the cycle anchor and deliver anything that queued up while we were
 * resting.
 *
 * `anchor` scopes the clear to the cycle this pass was actually working on, so
 * two concurrent sweeps cannot cancel each other's freshly claimed cycle. Passing
 * `null` (no cycle in flight) makes the clear a no-op rather than a blind write —
 * every other write in this module is a conditional claim, and an unconditional
 * one here reads as deliberate and gets copied.
 */
async function abortCycle(
  db: AppDb,
  taskId: string,
  agentRows: AgentRow[],
  deps: DormancySweepDeps,
  reason: string,
  detail?: string,
  anchor?: Date | null,
): Promise<DormancySweepResult> {
  if (anchor != null) {
    const boundary = productionTaskEntityMutationBoundary(db);
    await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
          if (await readTaskExecutionPaused(ownerTx, { taskId }))
            return { value: undefined, sources: [] };
          await ownerTx
            .update(tasks)
            .set({ dormancyStartedAt: null })
            .where(and(eq(tasks.id, taskId), eq(tasks.dormancyStartedAt, anchor)));
          // Sweeper bookkeeping. `dormancyStartedAt`, `dormancyBlockedReason`,
          // `dreamingRequestedAt` and `lastDreamCompletedAt` have no reader on
          // the entity or presentation path, so every write in this module
          // declares nothing and takes the boundary for the task lock alone.
          return { value: undefined, sources: [] };
        }),
      ),
      [taskId],
    );
  }
  // The drain must be explicit here. `dispatchPendingInputsForAgent` is otherwise
  // only reached from the Idle signal, the reconnect reconciliation and todo
  // completion — and an input inserted by the dream-phase branch in
  // `deliverOrQueueToAgent` (which sends nothing) would sit waiting for an Idle
  // transition that a settled agent will never emit again.
  //
  // Deliberately the DEFAULT flavour, never `knownIdle`: it must not push into a
  // non-idle PTY. It self-skips when the agent is not idle on a connected runtime,
  // which is safe — in every such shape the row is durable and the unknown/errored
  // delivery branch has already scheduled a respawn to drain it.
  for (const a of agentRows) {
    try {
      await deps.drain(db, a.id, a.executionGeneration);
    } catch (err) {
      deps.log?.(
        `drain agent ${String(a.id)} on abort of task ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { phase: "aborted", reason, detail };
}

/**
 * Turn the blocking set into the diagnostic recorded on the task. `agent_unreachable`
 * when EVERY blocker is one we simply have no channel to (the narrow
 * idle-with-no-connected-runtime case) — that reads very differently from
 * "something is running" and is the one a human is most likely to be puzzled by.
 */
function describeBlocking(
  blocking: AgentRow[],
  deps: DormancySweepDeps,
): { reason: string; detail: string } {
  const isUnreachable = (a: AgentRow): boolean =>
    a.runtimeId == null || !deps.isRuntimeConnected(a.runtimeId);
  const detail = blocking
    .map((a) => `${a.wireName}=${a.state}${isUnreachable(a) ? " (no connected runtime)" : ""}`)
    .join(", ");
  return { reason: blocking.every(isUnreachable) ? "agent_unreachable" : "agent_busy", detail };
}

/**
 * One pass of the rest state machine for one task. Idempotent, safe to call
 * concurrently (every write is a conditional claim), and pure with respect to
 * `deps` — the clock, the TTL, runtime connectivity and both runtime commands are
 * injected, so vitest and the `E2E_DB` procedure drive it deterministically.
 */
export async function runDormancySweepForTask(
  db: AppDb,
  taskId: string,
  deps: DormancySweepDeps,
  opts?: DormancyPassOpts,
): Promise<DormancySweepResult> {
  await retractUndeliveredGoalieDreams(db, taskId);
  const result = await evaluateDormancyForTask(db, taskId, deps, opts);
  await recordDormancyBlockedReason(db, taskId, result);
  return result;
}

/**
 * Persist (or clear) the diagnostic `tasks.dormancyBlockedReason`.
 *
 * `IS DISTINCT FROM` makes this a no-op write when the answer has not changed, so
 * a conversation that is permanently stuck costs one UPDATE, not one per tick.
 * Scoped to non-finite tasks so a finite row can never acquire the column.
 */
async function recordDormancyBlockedReason(
  db: AppDb,
  taskId: string,
  result: DormancySweepResult,
): Promise<void> {
  const reason = result.reason;
  const value =
    reason != null && RECORDED_BLOCK_REASONS.has(reason)
      ? result.detail
        ? `${reason}: ${result.detail}`
        : reason
      : null;
  const boundary = productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
        if (await readTaskExecutionPaused(ownerTx, { taskId }))
          return { value: undefined, sources: [] };
        await ownerTx
          .update(tasks)
          .set({ dormancyBlockedReason: value })
          .where(
            and(
              eq(tasks.id, taskId),
              sql`${tasks.dormancyBlockedReason} IS DISTINCT FROM ${value}`,
            ),
          );
        return { value: undefined, sources: [] };
      }),
    ),
    [taskId],
  );
}

export async function evaluateDormancyForTask(
  db: AppDb,
  taskId: string,
  deps: DormancySweepDeps,
  opts?: DormancyPassOpts,
): Promise<DormancySweepResult> {
  const now = deps.now();
  if (await readTaskExecutionPaused(db, { taskId }))
    return { phase: "skipped", reason: "not_parkable" };

  const taskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const task = taskRows[0];
  if (!task) return { phase: "skipped", reason: "no_task" };
  if (isPatHost(task)) return { phase: "skipped", reason: "not_parkable" };
  const state = await readTaskLifecycleState(db, taskId);
  const reviewOwnerId =
    state === null ? null : await readDeliverableReviewOwnerId(db, taskId, state.cycle);
  if (task.executionPolicy.dormancy === "disabled")
    return { phase: "skipped", reason: "autonomous" };
  const parkableState =
    state?.phase === "execute" ||
    (state?.phase === "assess" && state.assessMode === "deliverable" && reviewOwnerId !== null);
  if (!parkableState) return { phase: "skipped", reason: "not_parkable" };
  if (task.dormancyStartedAt == null && now.getTime() - task.updatedAt.getTime() < deps.ttlMs) {
    return { phase: "skipped", reason: "ttl_not_elapsed" };
  }

  const agentRows = await loadDormancyAgents(db, taskId);
  if (agentRows.length > MAX_DORMANCY_AGENT_MUTATIONS) {
    return {
      phase: "skipped",
      reason: "agent_limit",
      detail: `more than ${String(MAX_DORMANCY_AGENT_MUTATIONS)} current/live agents`,
    };
  }

  const memoryEnabled = await isMemoryEnabledForTask(db, taskId);

  // ── 1. A dream in flight owns the pass ─────────────────────────────────────
  let rows = agentRows;
  const dreaming = rows.filter((a) => a.dreamingRequestedAt != null);
  if (dreaming.length > 0) {
    const stale = dreaming.filter(
      (a) => now.getTime() - (a.dreamingRequestedAt?.getTime() ?? 0) >= deps.dreamTimeoutMs,
    );
    if (stale.length === 0) {
      return { phase: "waiting", reason: "dream_in_flight", agentIds: dreaming.map((a) => a.id) };
    }
    // Hung or dead mid-dream. Release the marker AND record the dream as spent.
    //
    // Recording it is the load-bearing half. `lastDreamCompletedAt` is what
    // "owes a dream this cycle" reads, so clearing only the in-flight marker
    // would leave the agent owing the same dream on the next pass — and if the
    // runtime accepts `SendInput` but never reports Idle (the shape that got us
    // here), that is a re-dream every cycle, forever: the task never parks, holds
    // both budgets for good, and every iteration appends another
    // `AgentDreamingStarted` plus a full-prompt `SystemInput` to the transcript.
    // The timeout has already accepted losing this cycle's memories; it must not
    // also cost the park. Stamped with the same `now` the pass runs at, so an
    // agent that is genuinely still `working` re-owes a dream on the NEXT cycle
    // (whose anchor is newer) — one attempt per rest cycle, never a loop.
    const staleBoundary = productionTaskEntityMutationBoundary(db);
    await staleBoundary.settle(
      db.transaction((tx) =>
        staleBoundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
          if (await readTaskExecutionPaused(ownerTx, { taskId }))
            return { value: undefined, sources: [] };
          // Every stale row came from `loadDormancyAgents(db, taskId)`, so the
          // locked task owns all of them.

          let spent = false;
          for (const agent of stale) {
            const [timedOut] = await ownerTx
              .update(agents)
              .set({ dreamingRequestedAt: null, lastDreamCompletedAt: now })
              .where(
                and(
                  eq(agents.id, agent.id),
                  eq(agents.executionGeneration, agent.executionGeneration),
                  sql`${agents.turnIncarnationId} IS NOT DISTINCT FROM ${agent.turnIncarnationId}`,
                  sql`${agents.dreamingRequestedAt} IS NOT DISTINCT FROM ${agent.dreamingRequestedAt}`,
                ),
              )
              .returning({ id: agents.id });
            spent ||= timedOut !== undefined;
            if (timedOut)
              await terminallyRemovePendingInputsMatching(ownerTx, {
                where: and(
                  eq(pendingAgentInputs.targetAgentId, agent.id),
                  eq(pendingAgentInputs.kind, "memory_review"),
                  sql`${pendingAgentInputs.dispatchGuard}->>'dreamingRequestedAt' = ${agent.dreamingRequestedAt?.toISOString() ?? ""}`,
                ),
                reason: "dropped",
                cause: "refused",
              });
          }
          // A spent review dream clears the Result gate that waited on it, and
          // nothing else re-runs quiescence: no Idle ends this dream.
          if (spent) await armTaskQuiescence(ownerTx, taskId);
          return { value: undefined, sources: [] };
        }),
      ),
      [taskId],
    );
    deps.log?.(`task ${taskId}: gave up on ${String(stale.length)} timed-out dream(s)`);
    // Re-read and fall through: whatever the agent settled as, the ordinary gates
    // below decide. A settled one parks on this very pass; one still churning is
    // reported as busy like any other.
    rows = await loadDormancyAgents(db, taskId);
  }

  // ── 1b. A running review preview holds new rest ───────────────────────────
  // After the dream recovery above, so a timed-out dream still clears.
  const previewHold = reviewPreviewHoldOf(task, state, rows);
  if (previewHold) {
    return task.dormancyStartedAt != null
      ? abortCycle(
          db,
          taskId,
          rows,
          deps,
          "dev_server_running",
          previewHold,
          task.dormancyStartedAt,
        )
      : { phase: "skipped", reason: "dev_server_running", detail: previewHold };
  }

  const wakeOwners = await readDreamWakeOwners(db, taskId);
  const wakingIds = new Set(
    wakeOwners.flatMap((effect) => {
      const demand = dreamWakeDemandFromEffect(effect);
      const owner = rows.find(
        (agent) =>
          agent.id === demand.agentId && agent.executionGeneration === demand.executionGeneration,
      );
      return owner &&
        (demand.mode !== "dormancy" || demand.witness === task.dormancyStartedAt?.toISOString())
        ? [demand.agentId]
        : [];
    }),
  );
  if (wakingIds.size > 0) {
    const unrelatedBlocking = rows.filter(
      (agent) =>
        !wakingIds.has(agent.id) &&
        classifyDormancyAgent(agent, deps.isRuntimeConnected) === "blocking",
    );
    if (unrelatedBlocking.length) {
      const blocked = describeBlocking(unrelatedBlocking, deps);
      return abortCycle(
        db,
        taskId,
        rows,
        deps,
        blocked.reason,
        blocked.detail,
        task.dormancyStartedAt,
      );
    }
    const quiet = await isTaskQuiet(db, task, rows, deps);
    if (!quiet.ok)
      return abortCycle(db, taskId, rows, deps, quiet.reason, undefined, task.dormancyStartedAt);
    return { phase: "waiting", reason: "dream_wake_pending", agentIds: [...wakingIds] };
  }

  // ── 2. Everything must be settled ──────────────────────────────────────────
  const classes = new Map(
    rows.map((a) => [a.id, classifyDormancyAgent(a, deps.isRuntimeConnected)]),
  );
  const blocking = rows.filter((a) => classes.get(a.id) === "blocking");
  if (blocking.length > 0) {
    const blocked = describeBlocking(blocking, deps);
    deps.log?.(`task ${taskId}: not resting — ${blocked.reason}: ${blocked.detail}`);
    return task.dormancyStartedAt != null
      ? abortCycle(db, taskId, rows, deps, blocked.reason, blocked.detail, task.dormancyStartedAt)
      : { phase: "skipped", reason: blocked.reason, detail: blocked.detail };
  }

  // ── 3. Nothing deliverable may be waiting ──────────────────────────────────
  // Always through `abortCycle`, even with no cycle in flight: a queued row on an
  // idle agent that never drained is exactly the stranded case, and this sweep is
  // the only periodic pass that looks at a conversation at all. Clearing a null
  // anchor is a no-op, and the drain self-skips for an agent that is not ready.
  const quiet = await isTaskQuiet(db, task, rows, deps);
  if (!quiet.ok)
    return abortCycle(db, taskId, rows, deps, quiet.reason, undefined, task.dormancyStartedAt);

  // ── 3b. Reminders before rest ──────────────────────────────────────────────
  // A task in execute may be quiet because its coordinator missed an idle
  // worker or an owed Result. The applicable nudges go first; a dream could
  // claim a coordinator review or mark the worker the long-idle nudge would
  // name as dreaming. An ignored reminder does not get another turn.
  const reminderMode = preRestReminderMode(task);
  if (
    state.phase === "execute" &&
    reminderMode !== "none" &&
    (await nudgeBeforeRest(db, task, deps, now, reminderMode))
  ) {
    return abortCycle(db, taskId, rows, deps, "nudge_sent", undefined, task.dormancyStartedAt);
  }

  // ── 4. Claim the cycle anchor ──────────────────────────────────────────────
  let anchor = task.dormancyStartedAt;
  if (anchor == null) {
    const anchorBoundary = productionTaskEntityMutationBoundary(db);
    const claimed = await anchorBoundary.settle(
      db.transaction((tx) =>
        anchorBoundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
          const rows = await ownerTx
            .update(tasks)
            .set({ dormancyStartedAt: now })
            .where(
              and(
                eq(tasks.id, taskId),
                taskExecutionUnpausedSql({ taskId: sql`${tasks.id}` }),
                isNull(tasks.dormancyStartedAt),
                sql`EXISTS (
            SELECT 1 FROM ${taskStates}
            WHERE ${taskStates.taskId} = ${taskId}
              AND (
                ${taskStates.phase} = 'execute'
                OR (${taskStates.phase} = 'assess' AND ${taskStates.assessMode} = 'deliverable')
              )
          )`,
              ),
            )
            .returning();
          return { value: rows, sources: [] };
        }),
      ),
      [taskId],
    );
    const claimedAnchor = claimed[0]?.dormancyStartedAt;
    if (claimedAnchor == null) return { phase: "skipped", reason: "anchor_race" };
    anchor = claimedAnchor;
  }

  // ── 5. Dream exactly one agent ─────────────────────────────────────────────
  const owed = dreamOrder(
    rows.filter(
      (a) =>
        (classes.get(a.id) === "restable" || isReversibleIdleRest(a)) &&
        memoryEnabled &&
        needsDream(a, task, anchor),
    ),
  );
  const next = owed[0];
  if (next) {
    // Dream prompt construction scans task events and project memories. The
    // pass limits dreams separately from parking so that work does not delay
    // runtime-capacity releases for every dormant task.
    if (opts?.allowDream === false) {
      return { phase: "waiting", reason: "dream_deferred", agentIds: [next.id] };
    }
    if (isReversibleIdleRest(next)) {
      const owner = await requestDreamWake(db, next, {
        mode: "dormancy",
        agentId: next.id,
        executionGeneration: next.executionGeneration,
        witness: anchor.toISOString(),
      });
      return owner
        ? { phase: "waiting", reason: "dream_wake_armed", agentIds: [next.id] }
        : { phase: "aborted", reason: "dream_declined" };
    }
    const fired = await initiateDormancyDream(db, next, task, anchor, deps);
    // A declined claim (a racing waker cleared the anchor, the agent moved) is
    // not a failure — re-evaluate next pass rather than falling through to park
    // an agent we just decided owed a dream.
    return fired
      ? { phase: "dreamed", reason: "dream_sent", agentIds: [next.id] }
      : { phase: "aborted", reason: "dream_declined" };
  }

  // ── 6. Park ────────────────────────────────────────────────────────────────
  // Re-read everything rather than trusting the marks: the anchor may have been
  // claimed a cycle ago, and the dream that just completed took a real
  // conversation's worth of wall-clock. Anything that arrived meanwhile aborts.
  const freshTaskRows = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  const freshTask = freshTaskRows[0];
  const freshState = await readTaskLifecycleState(db, taskId);
  const freshReviewOwnerId =
    freshState === null ? null : await readDeliverableReviewOwnerId(db, taskId, freshState.cycle);
  const sameParkableState =
    freshState !== null &&
    freshState.revision === state.revision &&
    freshState.cycle === state.cycle &&
    ((state.phase === "execute" && freshState.phase === "execute") ||
      (state.phase === "assess" &&
        state.assessMode === "deliverable" &&
        reviewOwnerId !== null &&
        freshState.phase === "assess" &&
        freshState.assessMode === "deliverable" &&
        freshReviewOwnerId === reviewOwnerId));
  if (freshTask === undefined || !sameParkableState) {
    return { phase: "aborted", reason: "task_moved" };
  }
  if (freshTask.dormancyStartedAt?.getTime() !== anchor.getTime()) {
    return { phase: "aborted", reason: "cycle_abandoned" };
  }
  const freshAgents = await loadDormancyAgents(db, taskId);
  if (freshAgents.length > MAX_DORMANCY_AGENT_MUTATIONS) {
    return { phase: "aborted", reason: "agent_limit" };
  }
  if (freshAgents.some((a) => a.dreamingRequestedAt != null)) {
    return { phase: "waiting", reason: "dream_in_flight" };
  }
  const freshClasses = new Map(
    freshAgents.map((a) => [a.id, classifyDormancyAgent(a, deps.isRuntimeConnected)]),
  );
  const freshBlocking = freshAgents.filter((a) => freshClasses.get(a.id) === "blocking");
  if (freshBlocking.length > 0) {
    const blocked = describeBlocking(freshBlocking, deps);
    return abortCycle(db, taskId, freshAgents, deps, blocked.reason, blocked.detail, anchor);
  }
  const freshQuiet = await isTaskQuiet(db, task, freshAgents, deps);
  if (!freshQuiet.ok)
    return abortCycle(db, taskId, freshAgents, deps, freshQuiet.reason, undefined, anchor);
  if (
    freshAgents.some(
      (a) =>
        (freshClasses.get(a.id) === "restable" || isReversibleIdleRest(a)) &&
        memoryEnabled &&
        needsDream(a, freshTask, anchor),
    )
  ) {
    return { phase: "aborted", reason: "dream_owed" };
  }

  const { parked } = await applyDormancyPark(db, {
    taskId,
    now,
    anchor,
    agents: freshAgents,
  });
  if (!parked) return { phase: "aborted", reason: "park_race" };

  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    signals: [{ tag: "taskChanged" }],
  });

  // Exact stop intents are durable effects keyed to the winning lifecycle fact.
  // The dispatcher rechecks the process owner before send. A later wake makes
  // a delayed stop stale instead of fatal.
  return { phase: "parked", reason: "parked", agentIds: freshAgents.map((a) => a.id) };
}

/**
 * Run `deps.nudgeBeforeRest` unless the coordinator already ignored a reminder.
 * A thrown nudge counts as silence, so a broken reminder cannot keep a task
 * awake forever.
 */
async function nudgeBeforeRest(
  db: AppDb,
  task: typeof tasks.$inferSelect,
  deps: DormancySweepDeps,
  now: Date,
  mode: Exclude<PreRestReminderMode, "none">,
): Promise<boolean> {
  try {
    if (await preRestReminderIgnored(db, task.id, mode)) return false;
    return await deps.nudgeBeforeRest(db, task.id, now, mode);
  } catch (err) {
    deps.log?.(
      `pre-rest nudges for task ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** Production `nudgeBeforeRest`: an owed Result takes priority when the mode permits it. */
export async function fireNudgesBeforeRest(
  db: AppDb,
  taskId: string,
  now: Date,
  mode: Exclude<PreRestReminderMode, "none">,
): Promise<boolean> {
  if (mode === "result_then_long_idle") {
    const coordinator = await getCoordinatorAgentForTask(db, taskId);
    if (
      coordinator &&
      (await maybeFireUnsubmittedResultNudge(db, taskId, coordinator, "ordinary_task"))
    ) {
      return true;
    }
  }

  return maybeFireLongIdleWorkersNudge(db, taskId, now);
}

/**
 * Nothing DELIVERABLE is queued on the task, and no external round-trip is in
 * flight.
 *
 * Any durable row means the conversation is not finished talking, including a
 * row targeting an agent that is currently down. Parking while it exists would
 * contradict the canonical `park_dormant` guard and could strand accepted work
 * behind a dormant projection. The delivery/recovery path owns either draining
 * the row or restoring an agent that can receive it; the dormancy writer fails
 * closed until then.
 */
async function isTaskQuiet(
  db: AppDb,
  task: typeof tasks.$inferSelect,
  _agentRows: AgentRow[],
  deps: DormancySweepDeps,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const pending = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, task.id))
    .limit(1);
  if (pending.length > 0) return { ok: false, reason: "pending_input" };
  // A Start admitted for a process-less teammate is about to bring it up.
  const [demand] = await db
    .select({
      starting: taskHasPendingAgentStartSql(task.id),
      retryPending: taskHasRetryMarkerSql(task.id),
    })
    .from(sql`(SELECT 1) AS start_owner_lookup`);
  if (demand?.starting) return { ok: false, reason: "start_pending" };
  if (demand?.retryPending) return { ok: false, reason: "retry_pending" };
  if (await deps.hasOpenExternalQuestion(db, task.id))
    return { ok: false, reason: "external_question" };
  // A solo attempt waits for its review dream before its round opens; the
  // next quiescence opens it, so the task is between two steps, not resting.
  if (await taskOwesDeferredResultRound(db, task.id))
    return { ok: false, reason: "validation_round_owed" };
  // A goal with unfinished children is not idle, it is WAITING — the wave it
  // dispatched is its outstanding round trip. The TTL pre-filter cannot see
  // that: it reads the goal's own `updatedAt`, and a child's progress bumps the
  // CHILD's row, so a goal with busy children can look perfectly quiet.
  //
  // Without this the goalie is dreamed and parked once per wave: it fans out
  // children, goes idle by design, and the sweep spends a full memory review on
  // it before every child notice wakes it straight back up. The dream is the
  // expensive half and it buys nothing — the goalie's context is the same one it
  // needs the moment the wave lands.
  if (task.kind === "goal") {
    const [liveChild] = await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(and(eq(tasks.goalTaskId, task.id), ne(taskStates.phase, "closed")))
      .limit(1);
    if (liveChild) return { ok: false, reason: "goal_children_live" };
  }
  return { ok: true };
}

/**
 * The per-rest-cycle memory review. Same prompts and same metrics as the two
 * flows in `lifecycle.ts`, three deliberate differences:
 *
 *  1. **No `shutdownRequestedAt`.** The sweep owns the stop, so the idle handler
 *     must not stop the agent for us — it takes the coordinator-style branch,
 *     clears `dreamingRequestedAt`, stamps `lastDreamCompletedAt` and drains
 *     anything that arrived mid-dream.
 *  2. **No `agentIsAwaitingResponse` guard.** An open `ask_user` is the resting
 *     state of a chat thread; guarding on it would refuse the dream on exactly
 *     the cycles that need one.
 *  3. Conversation coordinators and workers dream once per rest cycle. Regular
 *     non-conversation coordinators share review eligibility with lifecycle.ts:
 *     a completion or timeout spends the review regardless of the cycle anchor,
 *     until another agent changes memory again. That later review covers only
 *     the changes after the previous completion.
 *
 * Returns true when a claimed prompt reached the runtime or dispatch is ambiguous.
 */
export async function initiateDormancyDream(
  db: AppDb,
  agent: AgentRow,
  task: typeof tasks.$inferSelect,
  anchor: Date,
  deps: DormancySweepDeps,
): Promise<boolean> {
  if (!agentMayDream({ taskKind: task.kind, wireName: agent.wireName })) return false;
  const rid = agent.runtimeId;
  const spawnIncarnationId = agent.turnIncarnationId;
  if (!rid || !deps.isRuntimeConnected(rid) || !spawnIncarnationId) return false;

  const isCoordinator = agent.wireName === "coordinator";
  const reviewCutoff = dormancyDreamCutoff(task, agent.wireName, anchor);
  // A regular coordinator's later review covers only what changed since the previous one.
  const reviewedThrough =
    isCoordinator && reviewCutoff === null ? (agent.lastDreamCompletedAt ?? undefined) : undefined;

  // Mint `now` BEFORE loading metrics so the events this flow itself writes
  // (AgentDreamingStarted, the SystemInput carrying the prompt) cannot match the
  // `createdAt < now` cutoff and be read back as same-session searches.
  const now = deps.now();
  const memoryLines = await loadTaskChangelogLines(
    db,
    agent,
    isCoordinator ? "all" : "own",
    reviewedThrough,
  );
  const uncoverMode = await resolveDreamUncoverMode(db, task, agent.roleId);
  let prompt: string;
  if (isCoordinator) {
    // Coordinator scope is task-wide (no agentId filter) — it improves descriptions on
    // behalf of every agent's searches in the task.
    const [zeroResultQueries, gardeningCandidates] = await Promise.all([
      loadZeroResultQueries(db, { taskId: agent.taskId, after: reviewedThrough, before: now }),
      (async () => {
        const taskRows = await db
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, agent.taskId))
          .limit(1);
        const projectId = taskRows[0]?.projectId;
        if (!projectId) return [];
        return loadGardeningCandidates(db, { taskId: agent.taskId, projectId, before: now });
      })(),
    ]);
    prompt = buildCoordinatorReviewPrompt(memoryLines, zeroResultQueries, gardeningCandidates, {
      ...(await memoryReviewRoutingContext(db, agent.taskId)),
      uncoverMode,
    });
  } else {
    const zeroResultQueries = await loadZeroResultQueries(db, {
      taskId: agent.taskId,
      agentId: agent.id,
      before: now,
    });
    prompt = buildWorkerReviewPrompt(memoryLines, zeroResultQueries, uncoverMode);
  }

  // The claim is the only thing standing between a slow prompt build and a
  // message arriving at the same idle PTY: an inbound goes out through
  // `deliverOrQueueToAgent`'s idle branch with no other coordination, and it
  // clears the anchor on its way. Re-checking the agent state AND the cycle
  // anchor inside the UPDATE closes that window (mirrors the coordinator dream's
  // atomic claim in lifecycle.ts).
  const emitted = new EmittedSystemInputs();
  const boundary = productionTaskEntityMutationBoundary(db);
  const claimed = await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, agent.taskId, async (ownerTx) => {
        const rows = await ownerTx
          .update(agents)
          .set({ dreamingRequestedAt: now })
          .where(
            and(
              eq(agents.id, agent.id),
              taskExecutionUnpausedSql({
                taskId: sql`${agents.taskId}`,
                agentId: sql`${agents.id}`,
              }),
              eq(agents.state, "idle"),
              isNotNull(agents.pid),
              isNull(agents.intentionalStopAt),
              isNull(agents.dreamingRequestedAt),
              needsReviewDreamSql(reviewCutoff),
              // The prompt's changelog window starts at this completion.
              ...(reviewCutoff === null
                ? [
                    reviewedThrough === undefined
                      ? isNull(agents.lastDreamCompletedAt)
                      : eq(agents.lastDreamCompletedAt, reviewedThrough),
                  ]
                : []),
              eq(agents.executionGeneration, agent.executionGeneration),
              eq(agents.turnIncarnationId, spawnIncarnationId),
              sql`EXISTS (
        SELECT 1 FROM ${tasks}
        JOIN ${taskStates} ON ${taskStates.taskId} = ${tasks.id}
        WHERE ${tasks.id} = ${agent.taskId}
          AND NOT (${tasks.kind} = 'goal' AND ${agents.wireName} = 'coordinator')
          AND (
            ${taskStates.phase} = 'execute'
            OR (${taskStates.phase} = 'assess' AND ${taskStates.assessMode} = 'deliverable')
          )
          AND ${tasks.dormancyStartedAt} = ${anchor}
      )`,
              // A queued input, a nudge above all, goes before the dream. The
              // nudge receipts lock the task row first too, so the two serialize.
              sql`NOT EXISTS (
        SELECT 1 FROM ${pendingAgentInputs}
        WHERE ${pendingAgentInputs.taskId} = ${agent.taskId}
      )`,
              sql`NOT ${taskHasRetryMarkerSql(agent.taskId)}`,
            ),
          )
          .returning();
        if (rows[0])
          await reserveDreamInput(ownerTx, rows[0], prompt, emitted, {
            dormancyStartedAt: anchor.toISOString(),
          });
        return { value: rows, sources: [] };
      }),
    ),
    [agent.taskId],
  );
  if (claimed.length === 0) return false;

  await emitted.publish(db);
  return true;
}

/**
 * Evaluate every eligible conversation on one coordinator runtime.
 *
 * Runtime-scoped, each candidate page is read with its refusal in one
 * statement. A refusal already recorded costs nothing more, first or changed
 * refusals are recorded together in one transaction, and only the rest are
 * evaluated task by task.
 */
export async function runDormancySweep(
  db: AppDb,
  deps: DormancySweepDeps,
  opts: { runtimeId?: string; connectedRuntimeIds?: ReadonlySet<string> } = {},
): Promise<RuntimeStageResult> {
  const runtimeId = opts.runtimeId;
  const connected =
    runtimeId === undefined
      ? new Set<string>()
      : (opts.connectedRuntimeIds ??
        new Set(
          await connectedRuntimeIdsDb(db, {
            now: deps.now === defaultDormancyDeps.now ? undefined : deps.now(),
          }),
        ));
  const scopedDeps =
    runtimeId === undefined
      ? deps
      : { ...deps, isRuntimeConnected: (id: string) => connected.has(id) };
  let dreamsLeft = runtimeId === undefined ? deps.maxDreamsPerPass : Number.POSITIVE_INFINITY;
  let cursor: string | undefined;
  for (;;) {
    const page: RuntimeDormancyCandidate[] =
      runtimeId === undefined
        ? (await findDormancyCandidates(db, deps, { afterId: cursor, limit: 500 })).map(
            (taskId) => ({ taskId, refusal: null }),
          )
        : await findRuntimeDormancyCandidates(db, deps, {
            runtimeId,
            connectedRuntimeIds: [...connected].sort(),
            afterId: cursor,
            limit: 500,
          });
    const refusals = page.flatMap((row) =>
      row.refusal !== null ? [{ taskId: row.taskId, refusal: row.refusal }] : [],
    );
    try {
      await recordDormancyRefusals(db, refusals);
    } catch (err) {
      deps.log?.(
        `record ${String(refusals.length)} dormancy refusal(s) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    for (const { taskId } of page.filter((row) => row.refusal === null)) {
      try {
        const result = await runDormancySweepForTask(db, taskId, scopedDeps, {
          allowDream: dreamsLeft > 0,
        });
        if (
          result.phase === "dreamed" ||
          (result.phase === "waiting" && result.reason === "dream_wake_armed")
        )
          dreamsLeft -= 1;
      } catch (err) {
        deps.log?.(
          `sweep task ${taskId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (page.length < 500) break;
    cursor = page.at(-1)?.taskId;
  }
  const [deadline] = (
    await db.execute<{ due: string | null }>(dormancyDeadlineSql(deps, runtimeId))
  ).rows;
  return { more: false, nextDueAt: deadline?.due ? new Date(deadline.due) : null };
}
