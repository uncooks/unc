import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { terminallyRemovePendingInputsMatching } from "@/server/engine/pending-input-outbox";
import { armAgentAttentionNotice } from "@/server/integrations/outbound/agent-attention";
import {
  armPollGuardrailRetention,
  endActivePollGuardrailEpisodeUpdate,
} from "@/server/engine/poll-guardrails";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  AGENTS_SQL_ALIAS,
  hasQuotaMarkerSql,
  quotaAutoResumeForProjectSql,
} from "@/server/db/agent-retry";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { nudgePhaseAllows, readNudgePhaseFacts } from "@/server/engine/planning-nudges";
/**
 * System-input loop circuit breaker.
 *
 * Per-agent counter incremented on every dispatch of a system-fired SystemInput
 * (the kinds in `COUNTED_SYSTEM_INPUT_KINDS`). At threshold, the agent is moved
 * to `errored` with `errorType = "nudge_loop"` and its agent process is stopped.
 * Counter resets to 0 on user actions; nudge_loop-errored agents recover via
 * state → `unknown` (existing respawn-on-deliver path) when the user engages.
 *
 * Background: agents can enter unproductive loops when system events
 * repeatedly trigger short responses with no progress (e.g. MCP proxy down,
 * incomplete-todos nudges keep firing because the agent can't call MCP tools
 * to clear them). The counter is kind-agnostic by design — alternating nudge
 * kinds (incomplete_todos ↔ pre_plan_changes during a misordered submit_plan
 * + edits flow) all funnel into the same budget.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  taskStates,
  tasks,
  type PendingAgentInputKind,
} from "@/server/db/schema";
import { clearAutoStartChargesUpdate } from "@/server/engine/auto-start-budget";
import { armManualAgentReplacement } from "@/server/engine/manual-agent-replacement";
import type { SystemInputKind } from "@/server/db/json-types";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { maybeNotifyCoordinatorForWorkerSignal } from "@/server/runtime/signals/agent-state";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { Tx } from "@/server/task-state/tx";
import type { OwnerContext } from "@/server/task-state/owner-context";

/**
 * Kinds that count toward the loop budget. System-fired only.
 *
 * Routine worker-lifecycle notifications (`worker_exited`) are
 * deliberately NOT counted: they scale with worker count/activity and represent
 * normal orchestration progress, not the agent's own stuck loop. Counting them
 * falsely tripped long-running coordinators on large multi-worker tasks. The
 * remaining kinds are the genuine self-stuck loops (the two `*_nudge` kinds)
 * plus `worker_errored` — a repeatedly-erroring worker is a plausible loop.
 * Identical pending notices are still collapsed by the outbox content hash.
 *
 * `resume_continue_nudge` is not counted. Automatic starts spend a strict
 * 30-start budget (idle-rest wakes and fork capture are free), reset only by
 * user action. Exhaustion fences the agent as `restart_loop`, bounding a
 * resume loop without counting its input.
 */
export const COUNTED_SYSTEM_INPUT_KINDS: ReadonlySet<SystemInputKind> = new Set<SystemInputKind>([
  "incomplete_todos_nudge",
  "pre_plan_changes_nudge",
  "worker_errored",
]);

/** Counted row kinds selected for queue purges; reminder guards own nudge staleness. */
const COUNTED_PENDING_KINDS: readonly PendingAgentInputKind[] = ["worker_errored"];

async function terminallyPurgeCountedPending(db: AppDbOrTx, agentId: number): Promise<void> {
  await terminallyRemovePendingInputsMatching(db, {
    where: and(
      eq(pendingAgentInputs.targetAgentId, agentId),
      inArray(pendingAgentInputs.kind, COUNTED_PENDING_KINDS as PendingAgentInputKind[]),
    ),
    reason: "dropped",
    cause: "loop_breaker",
  });
}

/** errorType value used by the circuit breaker. */
export const NUDGE_LOOP_ERROR_TYPE = "nudge_loop";

/** Threshold after which the agent is moved to errored. */
export const SYSTEM_INPUT_LOOP_THRESHOLD = 15;

export interface SystemInputCounterOptions {
  taskId: string;
  agentId: number;
  kind: SystemInputKind;
  expectedExecutionGeneration: number;
  /** Every open todo behind this nudge is a question or a blocker. */
  consultationOnly?: boolean;
}

export interface SystemInputCounterCharge {
  allowed: boolean;
  errored: boolean;
  /**
   * Why a charge was refused: `paused` (execution pause owns the agent),
   * `phase` (the task phase holds this kind), `dormant` (the task is parked), `missing` (task gone),
   * `exhausted` (errored, generation moved or budget already spent).
   */
  denied?: "paused" | "phase" | "dormant" | "missing" | "exhausted";
  /** Present only when this charge tripped the breaker; publish after commit. */
  event?: Awaited<ReturnType<typeof insertTaskEventRow>>;
  projectId?: string;
}

/**
 * The counter charge inside the caller's transaction. It takes the task row
 * (`TASK_ROW_LOCK`) before updating the agent row, so a caller that settles
 * other owner writes in the same transaction keeps the canonical task → agent
 * order. A breaker trip returns its event; the caller publishes it with
 * `publishSystemInputCounterTransition` once the transaction commits.
 */
export async function incrementSystemInputCounterLocked(
  tx: AppDbOrTx,
  opts: SystemInputCounterOptions,
): Promise<SystemInputCounterCharge> {
  if (!COUNTED_SYSTEM_INPUT_KINDS.has(opts.kind)) return { allowed: true, errored: false };
  const { taskId, agentId, expectedExecutionGeneration } = opts;
  // The task/state lock serializes the threshold claim with phase changes and
  // user revival. The agent update and lifecycle fact commit together.
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) return { allowed: false, errored: false, denied: "missing" };
  if (await readTaskExecutionPaused(tx, { taskId, agentId }))
    return { allowed: false, errored: false, denied: "paused" };
  const facts = await readNudgePhaseFacts(tx, taskId);
  if (
    opts.kind === "incomplete_todos_nudge" &&
    facts?.phase === "assess" &&
    facts.assessMode === "dormant"
  )
    return { allowed: false, errored: false, denied: "dormant" };
  if (
    !facts ||
    !nudgePhaseAllows(opts.kind, facts.phase, {
      ...facts,
      consultationOnly: opts.consultationOnly,
    })
  )
    return { allowed: false, errored: false, denied: "phase" };
  const [updated] = await tx
    .update(agents)
    .set({ systemInputCount: sql`${agents.systemInputCount} + 1` })
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.taskId, taskId),
        eq(agents.executionGeneration, expectedExecutionGeneration),
        sql`${agents.state} <> 'errored'`,
        sql`${agents.systemInputCount} < ${SYSTEM_INPUT_LOOP_THRESHOLD}`,
      ),
    )
    .returning();
  if (!updated) {
    const [stored] = await tx
      .select({ state: agents.state })
      .from(agents)
      .where(
        and(eq(agents.id, agentId), eq(agents.executionGeneration, expectedExecutionGeneration)),
      )
      .limit(1);
    return { allowed: false, errored: stored?.state === "errored", denied: "exhausted" };
  }
  if (updated.systemInputCount < SYSTEM_INPUT_LOOP_THRESHOLD) {
    return { allowed: true, errored: false };
  }
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!state) throw new Error("Nudge loop owner disappeared under lock");
  const fact = await appendAndProjectAgentLifecycle(tx as Tx, {
    taskId,
    agentId,
    dedupeKey: `nudge-loop:${agentId}:${expectedExecutionGeneration}:${updated.lastLifecycleEventId}`,
    previousLifecycleEventId: updated.lastLifecycleEventId,
    source: "system",
    payload: {
      type: "AgentLifecycleStateChanged",
      agentId,
      executionGeneration: expectedExecutionGeneration,
      runtimeId: updated.runtimeId,
      spawnIncarnationId: updated.turnIncarnationId,
      turnEpoch: updated.turnEpoch,
      state: "errored",
      stateSource: "control_plane",
    },
    subjectAlreadyLocked: true,
    lockOwners: () => Promise.resolve(),
    onApplied: async (ownerTx) => {
      await ownerTx
        .update(agents)
        .set({
          errorType: NUDGE_LOOP_ERROR_TYPE,
          retryNotBefore: null,
          retryReason: null,
          lastErrorKind: null,
          lastErrorProviderCode: null,
          lastErrorMessage: null,
          lastErrorAt: null,
        })
        .where(eq(agents.id, agentId));
      return { value: undefined, taskViewsChanged: true };
    },
  });
  if (!fact.applied) throw new Error("Nudge loop fact rejected its locked owner");
  await requestTaskDispatch(tx, taskId);
  const stoppedOwner = updated;
  if (stoppedOwner.runtimeId && stoppedOwner.turnIncarnationId) {
    await armOriginKeyEffects(
      tx as Tx,
      {
        taskId,
        originKey: stableTaskEffectOriginKey(
          "nudge_loop",
          `${String(agentId)}:${String(expectedExecutionGeneration)}`,
        ),
        originCycle: state.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "runtime_stop",
          target: String(agentId),
          payload: { reason: "system-input loop budget exceeded", purpose: "nudge_loop" },
          runtimeOwner: {
            runtimeId: stoppedOwner.runtimeId,
            agentId: String(agentId),
            executionGeneration: expectedExecutionGeneration,
            spawnIncarnationId: stoppedOwner.turnIncarnationId,
          },
        },
      ]),
    );
  }
  // Tell a Slack thread its coordinator stopped itself. This write never
  // enters the task-state kernel, so nothing downstream can arm the notice on
  // our behalf — and the human's own message is still sitting under a 👀 that
  // now means nothing. The EDGE is proven by the increment CAS above: it
  // refuses an already-`errored` row and only one caller can reach the
  // threshold, so this cannot fire twice for one trip.
  //
  await armAgentAttentionNotice(tx, {
    taskId,
    agentId,
    errorType: NUDGE_LOOP_ERROR_TYPE,
  });
  await terminallyPurgeCountedPending(tx, agentId);
  const event = await insertTaskEventRow(tx, {
    taskId,
    agentId,
    eventType: "AgentStateChanged",
    source: "system",
    payload: {
      type: "AgentStateChanged",
      agentId: String(agentId),
      executionGeneration: expectedExecutionGeneration,
      state: { newState: "errored", errorType: NUDGE_LOOP_ERROR_TYPE },
    },
  });
  await recordTaskCardUpsert(tx as Tx, {
    taskId,
    projectId: task.projectId,
    writerKind: "agent",
  });
  return { allowed: true, errored: true, event, projectId: task.projectId };
}

/** Postcommit half of a breaker trip: publication and the worker's coordinator notice. */
export async function publishSystemInputCounterTransition(
  db: AppDb,
  committed: SystemInputCounterCharge,
  opts: Pick<SystemInputCounterOptions, "taskId" | "agentId">,
  authority?: SessionAuthority,
): Promise<void> {
  if (!committed.event || committed.projectId === undefined) return;
  const { taskId, agentId } = opts;
  if (authority) {
    await publishInsertedTaskEvent(db, committed.event, authority);
  } else {
    await publishInsertedTaskEvent(db, committed.event);
  }
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    projectId: committed.projectId,
    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
  });

  // Notify the coordinator (worker agents only — coordinators have no parent).
  // We construct a synthetic AgentStateChanged signal and reuse the existing
  // worker-signal notification path so the line format and dedup match every
  // other worker_errored notification.
  await maybeNotifyCoordinatorForWorkerSignal(
    {
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "errored", errorType: NUDGE_LOOP_ERROR_TYPE },
    },
    authority,
    db,
  );
}

/**
 * Atomically check eligibility and charge the counter, then publish any breaker
 * transition after commit. Dispatch only when allowed and not errored: the
 * charge at the threshold succeeds but trips the breaker instead of sending.
 */
export async function tryChargeSystemInputCounter(
  db: AppDb,
  opts: SystemInputCounterOptions,
  authority?: SessionAuthority,
): Promise<Pick<SystemInputCounterCharge, "allowed" | "errored" | "denied">> {
  if (!COUNTED_SYSTEM_INPUT_KINDS.has(opts.kind)) {
    // Defensive: callers should only call this for counted kinds. If someone
    // passes a non-counted kind, allow the dispatch without touching the counter.
    return { allowed: true, errored: false };
  }
  const increment = (tx: AppDbOrTx) => incrementSystemInputCounterLocked(tx, opts);
  const committed = authority
    ? await authority.runFenced(db, increment)
    : "$client" in db
      ? await db.transaction(increment)
      : await increment(db);
  if (!committed) return { allowed: false, errored: false };
  if (committed.event) await publishSystemInputCounterTransition(db, committed, opts, authority);
  const { allowed, errored, denied } = committed;
  return { allowed, errored, denied };
}

/** Charge the counter when the caller only needs to know whether to dispatch. */
export async function tryIncrementAndMaybeError(
  db: AppDb,
  opts: SystemInputCounterOptions,
  authority?: SessionAuthority,
): Promise<{ allowed: boolean; errored: boolean }> {
  const { allowed, errored } = await tryChargeSystemInputCounter(db, opts, authority);
  return { allowed, errored };
}

/**
 * Delete pending rows of counted kinds for one agent. Called on the error
 * transition (so post-recovery doesn't drain stale notifications and re-trip
 * the counter) and again on user-action reset (defensive).
 */
export async function purgeCountedPendingForAgent(db: AppDb, agentId: number): Promise<void> {
  await terminallyPurgeCountedPending(db, agentId);
}

/** Explicit input releases only a quota park that requires user recovery. */
function userActionRetryMarker() {
  const disabledQuota = sql`${hasQuotaMarkerSql(AGENTS_SQL_ALIAS)} AND NOT ${quotaAutoResumeForProjectSql(
    sql`(SELECT quota_task.project_id FROM tasks quota_task WHERE quota_task.id = agents.task_id)`,
  )}`;
  return {
    retryNotBefore: sql`CASE WHEN ${disabledQuota} THEN NULL ELSE ${agents.retryNotBefore} END`,
    retryReason: sql`CASE WHEN ${disabledQuota} THEN NULL ELSE ${agents.retryReason} END`,
  };
}

type UserActionResetAgent = Pick<
  typeof agents.$inferSelect,
  | "id"
  | "taskId"
  | "state"
  | "errorType"
  | "runtimeId"
  | "executionGeneration"
  | "turnIncarnationId"
  | "lastLifecycleEventId"
>;

/** Apply the user-action reset while the caller owns the exact agent row lock. */
export async function resetCounterForUserActionInTransaction(
  tx: Tx,
  agent: UserActionResetAgent,
  opts?: { commandId?: string; owners?: OwnerContext; replaceLive?: boolean },
): Promise<Awaited<ReturnType<typeof insertTaskEventRow>> | undefined> {
  const now = new Date();
  // One statement ends the active poll episode, resets the counters and charge
  // records, and checks for counted inputs. The caller holds the agent FOR UPDATE;
  // pending inserts and charge writers take that same lock.
  const counted = await tx.execute(sql`
    WITH ended AS ${endActivePollGuardrailEpisodeUpdate(tx, agent.id, "reset", now)},
    reset AS ${tx
      .update(agents)
      .set({
        systemInputCount: 0,
        restartAttempts: 0,
        autoStartCount: 0,
        ...userActionRetryMarker(),
      })
      .where(eq(agents.id, agent.id))
      .returning({ id: agents.id })},
    cleared_charges AS ${clearAutoStartChargesUpdate(tx, agent)}
    SELECT (SELECT count(*) FROM ended)::int AS ended,
      EXISTS (
        SELECT 1 FROM ${pendingAgentInputs}
        WHERE ${pendingAgentInputs.targetAgentId} = ${agent.id}
          AND ${inArray(pendingAgentInputs.kind, COUNTED_PENDING_KINDS as PendingAgentInputKind[])}
      ) AS counted
  `);
  const outcome = counted.rows[0] as { ended: number | string; counted: boolean } | undefined;
  if (Number(outcome?.ended ?? 0) > 0) await armPollGuardrailRetention(tx, agent.id, now);
  if (outcome?.counted) await terminallyPurgeCountedPending(tx, agent.id);
  opts?.owners?.patch(tx, "agent", agent.id, { systemInputCount: 0 });
  if (agent.errorType !== NUDGE_LOOP_ERROR_TYPE && !isSpawnFailureFence(agent.errorType))
    return undefined;
  if (agent.state !== "errored") {
    await tx.update(agents).set({ errorType: null }).where(eq(agents.id, agent.id));
    opts?.owners?.patch(tx, "agent", agent.id, { errorType: null });
    return undefined;
  }
  if (agent.errorType === "restart_loop" || opts?.replaceLive === false) {
    const [live] = await tx.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
    if (live && live.pid !== null) {
      const [state] = await tx
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, agent.taskId))
        .limit(1);
      if (!state) throw new Error("Task state missing for restart recovery");
      if (opts?.replaceLive !== false)
        await armManualAgentReplacement(
          tx,
          tx,
          live,
          state.cycle,
          `restart-loop-reset:${opts?.commandId ?? crypto.randomUUID()}`,
          "manual_reset",
        );
      await tx.update(agents).set({ errorType: null }).where(eq(agents.id, agent.id));
      opts?.owners?.invalidate(tx, "agent", agent.id, [
        "errorType",
        "stopReason",
        "intentionalStopAt",
      ]);
      return undefined;
    }
  }
  const reset = await appendAndProjectAgentLifecycle(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    dedupeKey: `user-action-reset:${opts?.commandId ?? crypto.randomUUID()}`,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    source: "system",
    payload: {
      type: "AgentLifecycleUserReset",
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      runtimeId: agent.runtimeId,
      spawnIncarnationId: agent.turnIncarnationId,
      reason: agent.errorType,
    },
    subjectAlreadyLocked: true,
    owners: opts?.owners,
    lockOwners: () => Promise.resolve(),
    // The projection's RETURNING row (state, head, this errorType) patches `owners`.
    onApplied: async (ownerTx) => {
      await ownerTx
        .update(agents)
        .set({
          errorType: null,
          devServerId: null,
          devServerUrl: null,
          playwrightSessions: null,
        })
        .where(eq(agents.id, agent.id));
      return { value: undefined, taskViewsChanged: true };
    },
  });
  return reset.event;
}

/** Reset the budget and any recovery fence atomically with its outstanding charges. */
export async function resetCounterForUserAction(
  db: AppDb,
  agentId: number,
  authority?: SessionAuthority,
): Promise<void> {
  const reset = async (tx: Tx) => {
    const [owner] = await tx
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    if (!owner) return undefined;
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, owner.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ id: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, owner.taskId))
      .for("update");
    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.taskId, owner.taskId)))
      .for("update")
      .limit(1);
    if (!agent) return undefined;
    return resetCounterForUserActionInTransaction(tx, agent);
  };
  const inserted = await (authority
    ? authority.runFenced(db, (tx) => ("$client" in tx ? tx.transaction(reset) : reset(tx)))
    : db.transaction(reset));
  if (inserted) await publishInsertedTaskEvent(db, inserted, authority);
}
