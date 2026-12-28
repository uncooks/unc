import { agentDataLaunchDecision } from "./agent-data-removal";
import { agentDataResetValues } from "./agent-data-removal-state";
import { legacyParkedResume, wakeIncarnation } from "./legacy-park";
import {
  EXECUTION_REPO_INVALIDATED,
  hasUnverifiedRemovedCheckout,
  insertSpawnFailureMarkerEvent,
  REMOVED_CHECKOUT_UNVERIFIED,
  removedCheckoutSnapshot,
  spawnFailureMarkerFields,
} from "./agent-execution-repo";
import { publishInsertedTaskEvent } from "./events";
import { agentStartInProgressSql } from "./spawn-owner-query";
import { withLifecyclePolicyRetry } from "@/server/db/retry";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { goalChildInputIsCurrent } from "./goal-child-inputs";
import { draftNoticeIsCurrent } from "./draft-notice";
import {
  lockLinkedChildInputsForTask,
  readLinkedChildInputForTask,
  authorizePendingLinkedChildInput,
} from "./linked-child-input-authority";
import { goalReplacementInputIsCurrent } from "./goal-replacement-inputs";
import { childStatusInputIsCurrent } from "./child-status-inputs";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { isPatHost } from "@/lib/manager-task";
import { runInBackground } from "@/server/engine/background";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { handOffReversibleStopForStart } from "./reversible-stop-handoff";
import {
  automaticRestartBudget,
  DORMANCY_PARK_STOP_REASON,
  isReversibleIdleRest,
} from "./idle-agent-rest";
import { quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import {
  completeEffect,
  lockActiveEffectLeaseForCommit,
  type EffectLeaseRef,
} from "@/server/task-state/effects/lease";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { createHash } from "node:crypto";
import { or, and, asc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agentLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  pendingAgentInputs,
  taskDormantEpisodeOwners,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import type { LinkedInputRecipient } from "./child-admissions";
import {
  automaticRecoveryRefusal,
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  runningTimeFor,
  stoppedAtFor,
} from "@/server/db/lifecycle";
import { dbNow } from "@/server/db/sql-clock";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
  LifecycleDuplicateError,
} from "@/server/lifecycle/projector";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import type { Tx } from "@/server/task-state/tx";
import {
  deferredArmedSpawns,
  deferPendingInputDrain,
  runAfterCommit,
} from "@/server/task-state/effects/deferred-dispatch";
import {
  declineAgentLiveTransition,
  transitionAgentToLiveAtomically,
} from "@/server/task-state/runtime-capacity";
import { isRuntimeConnectedDb, isRuntimePlaceableDb } from "@/server/runtime/presence";
import {
  lockRuntimeEligibilityForTask,
  resolveTaskRuntimeCandidates,
  taskBaseBranch,
} from "@/server/engine/runtime-pinning";
import {
  commitOptionalTaskCardMutation,
  recordTaskCardUpsert,
} from "@/server/task-state/card-publication";
import {
  armLifecycleEffects,
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { requestCanvasPulls } from "@/server/integrations/slack/canvas-pull-demand";
import {
  readDeliverableReviewOwnerId,
  readLifecycleOwnerIds,
} from "@/server/engine/task-owner-state";
import {
  pendingInputSuppressionKey,
  retireDormantTodoReminders,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import {
  hasPendingStartDemand,
  dispatchAgentSpawnRepair,
  readLiveSpawnOwner,
  checkInvalidatedCoordinator,
} from "@/server/engine/spawn-repair";
import { reopenConversationalTaskForAgent } from "@/server/engine/review";
import {
  ensurePendingInputsDrainableForTask,
  requestPendingInputDrain,
} from "@/server/engine/delivery";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
const CONVERSATION_WAKE_REPAIR_PREFIX = "conversation_wake:";

type DormantStopOwner = Pick<
  typeof taskEffects.$inferSelect,
  "id" | "state" | "runtimeId" | "agentId" | "executionGeneration" | "spawnIncarnationId"
>;

/** Keep outbox → terminal transition → runtime-spawn off the capacity import path. */
async function dropObsoleteGoalChildNotice(tx: Tx, pendingInputId: string): Promise<void> {
  await terminallyRemovePendingInput(tx, {
    identity: { id: pendingInputId, deliveryAttemptId: null, sentSpawnIncarnationId: null },
    reason: "dropped",
    cause: "refused",
  });
}

async function directGoalChildRelationExists(
  tx: Tx,
  goalTaskId: string,
  childTaskId: string,
): Promise<boolean> {
  const [child] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(and(eq(tasks.id, childTaskId), eq(tasks.parentTaskId, goalTaskId)))
    .limit(1);
  if (!child) return false;
  const [goal] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, goalTaskId),
        or(
          // eslint-disable-next-line eslint-js/no-restricted-syntax -- This checks orchestration parent identity, not execution axes.
          eq(tasks.kind, "collab"),
          and(eq(tasks.kind, "goal"), eq(tasks.projectId, child.projectId)),
        ),
      ),
    )
    .limit(1);
  return goal !== undefined;
}

function conversationWakeRepairKey(
  agentId: number,
  executionGeneration: number,
  dormantEventId: string,
): string {
  const episodeHash = hashDormantEventId(dormantEventId);
  return `${CONVERSATION_WAKE_REPAIR_PREFIX}${String(agentId)}:${String(executionGeneration)}:${episodeHash}`;
}

function hashDormantEventId(dormantEventId: string): string {
  return createHash("sha256").update(dormantEventId).digest("hex");
}

function parseConversationWakeRepairKey(
  repairKey: string,
): { agentId: number; executionGeneration: number; episodeHash: string; binding?: string } | null {
  if (!repairKey.startsWith(CONVERSATION_WAKE_REPAIR_PREFIX)) return null;
  const [agentIdText, generationText, commandHash, binding, attempt, extra] = repairKey
    .slice(CONVERSATION_WAKE_REPAIR_PREFIX.length)
    .split(":");
  const agentId = Number(agentIdText);
  const executionGeneration = Number(generationText);
  const episodeHash = commandHash ?? "";
  if (
    extra !== undefined ||
    (binding !== undefined &&
      (!/^[0-9a-f]{64}$/.test(binding) || !attempt || !/^[0-9a-f]{64}$/.test(attempt))) ||
    !Number.isSafeInteger(agentId) ||
    agentId <= 0 ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 0 ||
    !/^[a-f0-9]{64}$/.test(episodeHash)
  ) {
    return null;
  }
  return { agentId, executionGeneration, episodeHash, binding };
}

export function isConversationWakeRepairKey(repairKey: string): boolean {
  return parseConversationWakeRepairKey(repairKey) !== null;
}

/**
 * The durable owner of a dead conversational agent on a task that is NOT
 * dormant. A conversation cannot take the finite spawn-repair path (its agent
 * runs in a scratch workspace, and `respawnAgent` would cut a Branch worktree),
 * so a queued input whose target died mid-conversation is owned by this
 * repair, which revives the agent through `reopenConversationalTaskForAgent`
 * once a runtime can take it. Dormant tasks keep their own `conversation_wake`
 * owner: the two never overlap, and this repair refuses a dormant task.
 */
const CONVERSATION_REVIVE_REPAIR_PREFIX = "conversation_revive:";

function conversationReviveRepairKey(agentId: number, executionGeneration: number): string {
  return `${CONVERSATION_REVIVE_REPAIR_PREFIX}${String(agentId)}:${String(executionGeneration)}`;
}

function parseConversationReviveRepairKey(
  repairKey: string,
): { agentId: number; executionGeneration: number } | null {
  if (!repairKey.startsWith(CONVERSATION_REVIVE_REPAIR_PREFIX)) return null;
  const [agentIdText, generationText, extra] = repairKey
    .slice(CONVERSATION_REVIVE_REPAIR_PREFIX.length)
    .split(":");
  const agentId = Number(agentIdText);
  const executionGeneration = Number(generationText);
  if (
    extra !== undefined ||
    !Number.isSafeInteger(agentId) ||
    agentId <= 0 ||
    !Number.isSafeInteger(executionGeneration) ||
    executionGeneration < 0
  ) {
    return null;
  }
  return { agentId, executionGeneration };
}

export function isConversationReviveRepairKey(repairKey: string): boolean {
  return parseConversationReviveRepairKey(repairKey) !== null;
}

/**
 * Arm (or replay) the revive owner for one conversational agent generation.
 * Returns the owning effect id, or null when the task refuses a wake.
 *
 * The origin key pins one row per generation, and that row can be terminal
 * while the agent is still dead on the same generation: `succeeded` because a
 * pass converged without starting a process, or `dead` without an exhausted
 * retry window. New delivery work is new evidence that a wake is wanted, so
 * such a row is replayed in place with its attempts reset. A row whose retry
 * window gave up stays terminal, and a live row (pending, leased, ambiguous)
 * is left alone.
 */
export async function armConversationReviveRepair(
  db: AppDb | Tx,
  input: { taskId: string; agent: Pick<typeof agents.$inferSelect, "id" | "executionGeneration"> },
): Promise<string | null> {
  const repairKey = conversationReviveRepairKey(input.agent.id, input.agent.executionGeneration);
  return db.transaction(async (tx) => {
    const state = await readTaskLifecycleState(tx, input.taskId);
    if (state === null || state.phase === "closed" || state.assessMode === "dormant") return null;
    const [effect] = await armOriginKeyEffects(
      tx,
      {
        taskId: input.taskId,
        originKey: stableTaskEffectOriginKey("conversation_revive", repairKey),
        originCycle: state.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "db_repair",
          target: String(input.agent.id),
          payload: { repairKey },
        },
      ]),
    );
    if (effect === undefined) return null;
    if (effect.state === "dead" || effect.state === "succeeded") {
      await rearmEffect(tx, effect.id, {
        reset: true,
        predicate: inArray(taskEffects.state, ["dead", "succeeded"]),
      });
    }
    return effect.id;
  });
}

/** Whether an open conversation's stopped agent still owes queued input a start. */
async function conversationReviveOwed(
  db: AppDb | Tx,
  agent: typeof agents.$inferSelect,
): Promise<boolean> {
  const state = await readTaskLifecycleState(db, agent.taskId);
  if (state === null || state.phase === "closed" || state.assessMode === "dormant") return false;
  if (
    automaticRecoveryRefusal(agent, new Date(), await quotaAutoResumeForAgent(db, agent)) !== null
  )
    return false;
  // The repair exists to deliver owed input. Without any, the agent stays at rest.
  // Claims a stopped incarnation still holds are owed too: only the start re-arms them.
  return hasPendingStartDemand(db, agent.id);
}

/**
 * Prove the repository of an agent whose checkout is gone before reviving it,
 * or stop the agent with an error that waits for the user. The proof, the
 * revive's admission and the marker share one transaction under the exact
 * repair lease, so a repair that lost its work marks nothing.
 */
async function checkUnverifiedRevive(
  db: AppDb,
  input: { agent: typeof agents.$inferSelect; lease: EffectLeaseRef },
): Promise<"proven" | "changed" | "refused"> {
  const { id: agentId, taskId } = input.agent;
  let markerEvent: Awaited<ReturnType<typeof insertSpawnFailureMarkerEvent>>;
  const { value } = await withLifecyclePolicyRetry(db, () =>
    commitOptionalTaskCardMutation<"proven" | "changed" | "refused">(
      db,
      {
        taskId,
        writerKind: "agent",
        entitySources: ["agents"],
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      },
      async (tx) => {
        const changed = { changed: false, value: "changed" } as const;
        const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
        await tx
          .select({ id: taskStates.taskId })
          .from(taskStates)
          .where(eq(taskStates.taskId, taskId))
          .for("update");
        const [agent] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, agentId), eq(agents.taskId, taskId)))
          .for("update");
        if (
          !task ||
          !agent ||
          agent.executionGeneration !== input.agent.executionGeneration ||
          agent.turnIncarnationId !== input.agent.turnIncarnationId ||
          !hasUnverifiedRemovedCheckout(agent) ||
          (await lockActiveEffectLeaseForCommit(tx, input.lease)).outcome === "lost_lease"
        )
          return changed;
        const [start] = await tx
          .select({ inProgress: agentStartInProgressSql() })
          .from(agents)
          .where(eq(agents.id, agentId));
        if (
          start?.inProgress ||
          (await readLiveSpawnOwner(tx, {
            taskId,
            agentId,
            executionGeneration: agent.executionGeneration,
          })) !== null ||
          (await readTaskExecutionPaused(tx, { taskId, agentId })) ||
          !(await conversationReviveOwed(tx, agent))
        )
          return changed;
        if (await removedCheckoutSnapshot(tx, task, agent, true))
          return { changed: false, value: "proven" };
        const marker = {
          errorType: "spawn_failed",
          message: REMOVED_CHECKOUT_UNVERIFIED,
        } as const;
        await tx
          .update(agents)
          .set({
            state: "errored",
            ...stoppedAtFor("errored"),
            ...runningTimeFor("errored"),
            ...spawnFailureMarkerFields(marker),
          })
          .where(eq(agents.id, agentId));
        markerEvent = await insertSpawnFailureMarkerEvent(tx, agent, marker);
        return { changed: true, value: "refused" };
      },
    ),
  );
  if (value === "refused" && markerEvent) await publishInsertedTaskEvent(db, markerEvent);
  return value;
}

/**
 * Run one revive repair. `already_converged` covers every shape that needs no
 * process from this owner: a generation that moved on, a live process, a task
 * that closed or went dormant, an agent automatic recovery must leave alone or
 * whose repository cannot be proven, or an agent with no pending start demand.
 * `retryable_not_started` keeps the owner waiting when a paused task, a changed
 * agent or a declined reopen started no process.
 */
export async function recoverConversationRevive(
  db: AppDb,
  input: {
    taskId: string;
    targetAgentId: number;
    repairKey: string;
    routingRuntimeId?: string;
    lease: EffectLeaseRef;
  },
): Promise<"revived" | "already_converged" | "retryable_not_started"> {
  if (await readTaskExecutionPaused(db, { taskId: input.taskId, agentId: input.targetAgentId }))
    return "retryable_not_started";
  const identity = parseConversationReviveRepairKey(input.repairKey);
  if (identity?.agentId !== input.targetAgentId) {
    throw new Error("invalid conversation revive repair identity");
  }
  const [snapshot] = await db
    .select({ task: tasks, agent: agents })
    .from(tasks)
    .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.id, input.targetAgentId)))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (
    !snapshot ||
    isPatHost(snapshot.task) ||
    snapshot.agent.executionGeneration !== identity.executionGeneration
  ) {
    return "already_converged";
  }
  const { agent } = snapshot;
  const live =
    agent.pid !== null &&
    agent.runtimeId !== null &&
    (await isRuntimeConnectedDb(db, agent.runtimeId));
  if (live || !(await conversationReviveOwed(db, agent))) return "already_converged";
  if (hasUnverifiedRemovedCheckout(agent)) {
    const check = await checkUnverifiedRevive(db, { agent, lease: input.lease });
    if (check === "refused") return "already_converged";
    if (check === "changed") return "retryable_not_started";
  }

  const outcome = await reopenConversationalTaskForAgent(db, input.taskId, agent, {
    userId: "",
    source: "system",
    routingRuntimeId: input.routingRuntimeId,
  });
  return outcome.respawned ? "revived" : "retryable_not_started";
}

export { DORMANCY_PARK_STOP_REASON };

async function exactDormantStopOwner(
  db: AppDb | Tx,
  input: {
    taskId: string;
    dormantEventId: string;
    agentId: number;
    runtimeId: string | null;
    executionGeneration: number;
    spawnIncarnationId: string | null;
  },
): Promise<DormantStopOwner | undefined> {
  const [effect] = await db
    .select({
      id: taskEffects.id,
      state: taskEffects.state,
      runtimeId: taskEffects.runtimeId,
      agentId: taskEffects.agentId,
      executionGeneration: taskEffects.executionGeneration,
      spawnIncarnationId: taskEffects.spawnIncarnationId,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.originKey, `lifecycle:${input.dormantEventId}`),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.target, String(input.agentId)),
        eq(taskEffects.agentId, String(input.agentId)),
        input.runtimeId === null
          ? isNull(taskEffects.runtimeId)
          : eq(taskEffects.runtimeId, input.runtimeId),
        eq(taskEffects.executionGeneration, input.executionGeneration),
        input.spawnIncarnationId === null
          ? isNull(taskEffects.spawnIncarnationId)
          : eq(taskEffects.spawnIncarnationId, input.spawnIncarnationId),
      ),
    )
    .limit(1);
  return effect;
}

async function hasExactAgentExitEvidence(
  db: AppDb | Tx,
  taskId: string,
  agentId: number,
  stop: DormantStopOwner,
): Promise<boolean> {
  if (
    stop.runtimeId === null ||
    stop.executionGeneration === null ||
    stop.spawnIncarnationId === null
  ) {
    return false;
  }
  const exitEvents = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.agentId, agentId),
        eq(events.lifecycleSubjectKind, "agent"),
        eq(events.lifecycleTaskId, taskId),
        eq(events.lifecycleAgentId, agentId),
        eq(events.eventType, "AgentLifecycleExited"),
        eq(events.source, "runtime"),
      ),
    );
  return exitEvents.some(({ payload }) => {
    const parsed = agentLifecycleEventPayloadSchema.safeParse(payload);
    return (
      parsed.success &&
      parsed.data.type === "AgentLifecycleExited" &&
      parsed.data.agentId === agentId &&
      parsed.data.runtimeId === stop.runtimeId &&
      parsed.data.executionGeneration === stop.executionGeneration &&
      parsed.data.spawnIncarnationId === stop.spawnIncarnationId
    );
  });
}

async function settleDormantStopFromExitEvidence(
  tx: Tx,
  taskId: string,
  stop: DormantStopOwner,
): Promise<boolean> {
  const [settled] = await tx
    .update(taskEffects)
    .set({
      state: "succeeded",
      ...effectRetryReset,
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: null,
      ambiguousAt: null,
      ambiguityDetail: null,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(taskEffects.id, stop.id),
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        stop.runtimeId === null
          ? isNull(taskEffects.runtimeId)
          : eq(taskEffects.runtimeId, stop.runtimeId),
        stop.agentId === null ? isNull(taskEffects.agentId) : eq(taskEffects.agentId, stop.agentId),
        stop.executionGeneration === null
          ? isNull(taskEffects.executionGeneration)
          : eq(taskEffects.executionGeneration, stop.executionGeneration),
        stop.spawnIncarnationId === null
          ? isNull(taskEffects.spawnIncarnationId)
          : eq(taskEffects.spawnIncarnationId, stop.spawnIncarnationId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .returning({ id: taskEffects.id });
  if (settled?.id === stop.id) return true;
  const [alreadySettled] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, stop.id),
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.state, "succeeded"),
        stop.runtimeId === null
          ? isNull(taskEffects.runtimeId)
          : eq(taskEffects.runtimeId, stop.runtimeId),
        stop.agentId === null ? isNull(taskEffects.agentId) : eq(taskEffects.agentId, stop.agentId),
        stop.executionGeneration === null
          ? isNull(taskEffects.executionGeneration)
          : eq(taskEffects.executionGeneration, stop.executionGeneration),
        stop.spawnIncarnationId === null
          ? isNull(taskEffects.spawnIncarnationId)
          : eq(taskEffects.spawnIncarnationId, stop.spawnIncarnationId),
      ),
    )
    .limit(1);
  return alreadySettled?.id === stop.id;
}

export interface ConversationalWakeResult {
  verdict: "resumed" | "not_dormant" | "refused" | "deferred" | "settled" | "in_flight";
  resumed: boolean;
  lifecycleEventId: string | null;
  wakeOwnerAgentId: number | null;
  attemptId?: string | null;
  reviewRestored: boolean;
  pendingLeaseToken: string | null;
}

interface WakeOptions {
  commandId?: string;
  manualInvalidationBinding?: string;
  pendingInputId?: string;
  classifyClaimedInput?: boolean;
  source?: "user" | "system";
  recordCard?: boolean;
  /** The task row when the caller already read it; skips the linked-input scan when none can apply. */
  recipient?: LinkedInputRecipient;
}

const noWake = (
  verdict: Exclude<ConversationalWakeResult["verdict"], "resumed">,
  pendingLeaseToken: string | null = null,
): ConversationalWakeResult => ({
  verdict,
  resumed: false,
  lifecycleEventId: null,
  wakeOwnerAgentId: null,
  attemptId: null,
  reviewRestored: false,
  pendingLeaseToken,
});

async function publishDormantWakeMutation(
  db: AppDb,
  taskId: string,
  opts: { agentChanged?: boolean; drain?: boolean } = {},
): Promise<void> {
  await publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    signals: [
      { tag: "taskChanged" },
      ...(opts.agentChanged === true ? ([{ tag: "agentChanged" }] as const) : []),
    ],
  });
  if (opts.drain === false) return;

  await ensurePendingInputsDrainableForTask(db, taskId);
}

export async function wakeConversationalTaskInTransaction(
  tx: Tx,
  taskId: string,
  now: Date,
  opts?: WakeOptions,
): Promise<ConversationalWakeResult> {
  await lockLinkedChildInputsForTask(tx, taskId, opts?.recipient);
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [stateRow] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (!task || !stateRow || isPatHost(task)) return noWake("refused");
  if (await readTaskExecutionPaused(tx, { taskId })) return noWake("deferred");
  const state = await readTaskLifecycleState(tx, taskId);
  if (state === null) return noWake("refused");
  const dormant =
    state.phase === "assess" && state.assessMode === "dormant" && task.dormantReleasedAt !== null;
  const [episode] = dormant
    ? await tx
        .select()
        .from(taskDormantEpisodeOwners)
        .where(eq(taskDormantEpisodeOwners.taskId, taskId))
        .for("update")
        .limit(1)
    : [];
  if (dormant && !episode) throw new Error(`task ${taskId} has no exact dormant episode`);
  if (dormant) await retireDormantTodoReminders(tx, taskId);
  const [pendingRef] = opts?.pendingInputId
    ? await tx
        .select({ targetAgentId: pendingAgentInputs.targetAgentId })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.id, opts.pendingInputId),
            eq(pendingAgentInputs.taskId, taskId),
          ),
        )
        .limit(1)
    : [];
  if (opts?.pendingInputId && !pendingRef) return noWake("refused");
  const coordinator = await getCoordinatorAgentForTask(tx, taskId);
  const agentIds = [...new Set([coordinator?.id, pendingRef?.targetAgentId])]
    .filter((id): id is number => id !== undefined)
    .sort((a, b) => a - b);
  const lockedAgents =
    agentIds.length === 0
      ? []
      : await tx
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, taskId), inArray(agents.id, agentIds)))
          .orderBy(asc(agents.id))
          .for("update");
  if (
    await readTaskExecutionPaused(tx, {
      taskId,
      agentId: pendingRef?.targetAgentId ?? coordinator?.id,
    })
  )
    return noWake("deferred");
  const lockedCoordinator = lockedAgents.find((agent) => agent.id === coordinator?.id);
  const [stopOwner] =
    episode && lockedCoordinator
      ? await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.originKey, `lifecycle:${episode.dormantEventId}`),
              eq(taskEffects.effectKind, "runtime_stop"),
              eq(taskEffects.target, String(lockedCoordinator.id)),
              eq(taskEffects.executionGeneration, lockedCoordinator.executionGeneration),
              lockedCoordinator.turnIncarnationId === null
                ? isNull(taskEffects.spawnIncarnationId)
                : eq(taskEffects.spawnIncarnationId, lockedCoordinator.turnIncarnationId),
            ),
          )
          .for("update")
          .limit(1)
      : [];
  if (!dormant) {
    const [pending] = opts?.pendingInputId
      ? await tx
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.id, opts.pendingInputId),
              eq(pendingAgentInputs.taskId, taskId),
              opts.classifyClaimedInput ? undefined : isNull(pendingAgentInputs.dispatchClaimedAt),
            ),
          )
          .for("update")
          .limit(1)
      : [];
    if (opts?.pendingInputId && !pending) return noWake("refused");
    if (pending && !(await pendingChildWakeInputIsCurrent(tx, pending))) {
      await dropObsoleteGoalChildNotice(tx, pending.id);
      return noWake("refused");
    }
    if (pending && pending.dispatchClaimedAt !== null) return noWake("in_flight");
    await tx
      .update(tasks)
      .set({ dormancyStartedAt: null, dormancyBlockedReason: null, updatedAt: now })
      .where(eq(tasks.id, taskId));
    return noWake("not_dormant");
  }
  if (!episode) return noWake("refused");
  const [pending] = opts?.pendingInputId
    ? await tx
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.id, opts.pendingInputId),
            eq(pendingAgentInputs.taskId, taskId),
            opts.classifyClaimedInput ? undefined : isNull(pendingAgentInputs.dispatchClaimedAt),
          ),
        )
        .for("update")
        .limit(1)
    : [];
  if (opts?.pendingInputId && !pending) return noWake("refused");
  if (pending && !(await pendingChildWakeInputIsCurrent(tx, pending))) {
    await dropObsoleteGoalChildNotice(tx, pending.id);
    return noWake("refused");
  }

  if (pending && pending.dispatchClaimedAt !== null) return noWake("in_flight");

  const commandId = opts?.commandId ?? `dormancy-wake:${episode.dormantEventId}`;
  if (lockedCoordinator) {
    const stopped =
      lockedCoordinator.pid === null &&
      (lockedCoordinator.state === "unknown" || lockedCoordinator.state === "errored");
    if (stopOwner || stopped) {
      let repairKey = conversationWakeRepairKey(
        lockedCoordinator.id,
        lockedCoordinator.executionGeneration,
        episode.dormantEventId,
      );
      const binding = opts?.manualInvalidationBinding;
      if (binding) {
        if (
          lockedCoordinator.errorType !== EXECUTION_REPO_INVALIDATED ||
          !opts.commandId ||
          opts.pendingInputId
        )
          return noWake("refused");
        const [live] = await tx
          .select({ key: sql<string>`${taskEffects.payload}->>'repairKey'` })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.target, String(lockedCoordinator.id)),
              eq(taskEffects.effectKind, "db_repair"),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
              sql`split_part(${taskEffects.payload}->>'repairKey',':',1)='conversation_wake' AND ${taskEffects.payload} ? 'invalidationBinding'`,
            ),
          )
          .for("update");
        if (live && !live.key.startsWith(repairKey + ":" + binding + ":")) return noWake("refused");
        repairKey =
          live?.key ?? repairKey + ":" + binding + ":" + hashDormantEventId(opts.commandId);
      }
      const [wakeEffect] = await armOriginKeyEffects(
        tx,
        {
          taskId,
          originKey: stableTaskEffectOriginKey("conversation_wake", repairKey),
          originCycle: state.cycle,
        },
        preallocateEffectIntents([
          {
            kind: "db_repair",
            target: String(lockedCoordinator.id),
            payload: { repairKey, ...(binding ? { invalidationBinding: binding } : {}) },
          },
        ]),
      );
      if (wakeEffect === undefined) throw new Error("conversation wake owner was not armed");
      await tx
        .update(taskEffects)
        .set({
          conversationWakeRequiresPendingInput:
            opts?.pendingInputId === undefined
              ? false
              : sql`coalesce(${taskEffects.conversationWakeRequiresPendingInput}, true)`,
          updatedAt: dbNow(),
        })
        .where(eq(taskEffects.id, wakeEffect.id));
      // The current episode can outlive a repair that settled with no demand.
      // A repair that armed a runtime wake has a result and is never re-armed.
      if (!binding && wakeEffect.state === "succeeded" && wakeEffect.result === null) {
        await rearmEffect(tx, wakeEffect.id, {
          reset: true,
          predicate: and(eq(taskEffects.state, "succeeded"), isNull(taskEffects.result)),
        });
      }
      if (opts?.recordCard !== false) {
        await recordTaskCardUpsert(tx, {
          projectId: task.projectId,
          taskId,
          writerKind: "task",
        });
      }
      return {
        ...noWake("deferred"),
        wakeOwnerAgentId: lockedCoordinator.id,
        attemptId: wakeEffect.id,
      };
    }
  }

  const returnPhase =
    (await readDeliverableReviewOwnerId(tx, taskId, state.cycle)) !== null
      ? "assess"
      : episode.returnPhase;
  const appended = await appendAndProjectTaskLifecycle(tx, {
    taskId,
    dedupeKey: `dormancy-resume:${commandId}`,
    previousLifecycleEventId: stateRow.lastLifecycleEventId,
    source:
      opts?.source ??
      (pending?.kind === "goal_child_notice" || pending?.kind === "child_status_notice"
        ? "system"
        : "user"),
    payload: {
      type: "TaskResumed",
      cycle: state.cycle,
      dormantEventId: episode.dormantEventId,
      phase: returnPhase,
    },
    lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, taskId, state.cycle),
    onApplied: async (ownerTx) => {
      await ownerTx
        .update(tasks)
        .set({
          dormantReleasedAt: null,
          dormancyStartedAt: null,
          dormancyBlockedReason: null,
          updatedAt: now,
        })
        .where(eq(tasks.id, taskId));
      return { value: undefined, taskViewsChanged: true };
    },
  });
  if (!appended.applied) return noWake("refused");
  await requestCanvasPulls(tx, { taskId });
  if (opts?.recordCard !== false) {
    await recordTaskCardUpsert(tx, {
      projectId: task.projectId,
      taskId,
      writerKind: "task",
    });
  }
  return {
    verdict: "resumed",
    resumed: true,
    lifecycleEventId: appended.event.id,
    wakeOwnerAgentId: null,
    attemptId: null,
    reviewRestored: returnPhase === "assess",
    pendingLeaseToken: null,
  };
}

interface PendingInputOwner {
  taskId: string;
  targetAgentId: number;
}

const inputSuppression = alias(events, "wake_input_suppression");

/**
 * Emission commits with insertion; every non-consumption removal of an emitted input
 * commits its suppression with deletion. A missing row alone proves nothing.
 */
async function readSettledPendingInput(
  db: AppDb,
  pendingInputId: string,
  owner: PendingInputOwner,
): Promise<ConversationalWakeResult> {
  const [witness] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, owner.taskId),
        eq(events.agentId, owner.targetAgentId),
        eq(events.eventType, "SystemInput"),
        sql`${events.payload}->>'pendingInputId' = ${pendingInputId}`,
        notExists(
          db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, pendingInputId)),
        ),
        notExists(
          db
            .select({ id: inputSuppression.id })
            .from(inputSuppression)
            .where(
              and(
                eq(inputSuppression.taskId, owner.taskId),
                eq(inputSuppression.dedupeKey, pendingInputSuppressionKey(pendingInputId)),
                eq(inputSuppression.agentId, owner.targetAgentId),
                eq(inputSuppression.eventType, "SystemInputSuppressed"),
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return noWake(witness ? "settled" : "refused");
}

/**
 * Wake the dormant task that owns `pendingInputId`. Any unclaimed row of the
 * task wakes it. Background dispatch returns only after wake admission commits;
 * its publications, repair sweep and runtime ACK settlement stay tracked.
 *
 * `redrainIfNotDormant: false` is for callers that already run the drain
 * (`ensurePendingInputsDrainable`); re-entering it would recurse when the task
 * state reads dormant but the wake owner sees a task that is not parked.
 */
export async function ensureAgentRunningForPendingInput(
  db: AppDb,
  pendingInputId: string,
  opts: {
    redrainIfNotDormant?: boolean;
    dispatchInBackground?: boolean;
    /** Opt in to in-flight and settled verdicts for this exact owner. */
    expectedOwner?: PendingInputOwner;
  } = {},
): Promise<ConversationalWakeResult> {
  const { expectedOwner } = opts;
  const classifyRefusal = () =>
    expectedOwner ? readSettledPendingInput(db, pendingInputId, expectedOwner) : noWake("refused");
  const [reference] = await db
    .select({
      taskId: pendingAgentInputs.taskId,
      targetAgentId: pendingAgentInputs.targetAgentId,
      kind: tasks.kind,
      parentTaskId: tasks.parentTaskId,
      goalTaskId: tasks.goalTaskId,
    })
    .from(pendingAgentInputs)
    .innerJoin(tasks, eq(tasks.id, pendingAgentInputs.taskId))
    .where(eq(pendingAgentInputs.id, pendingInputId))
    .limit(1);
  if (!reference) return classifyRefusal();
  if (
    expectedOwner &&
    (reference.taskId !== expectedOwner.taskId ||
      reference.targetAgentId !== expectedOwner.targetAgentId)
  )
    return noWake("refused");
  let result: ConversationalWakeResult;
  try {
    result = await db.transaction((tx) =>
      wakeConversationalTaskInTransaction(tx, reference.taskId, new Date(), {
        commandId: `pending-input:${pendingInputId}`,
        pendingInputId,
        classifyClaimedInput: expectedOwner !== undefined,
        recipient: reference,
      }),
    );
  } catch (error) {
    if (error instanceof LifecycleDuplicateError) return classifyRefusal();
    throw error;
  }
  if (result.verdict === "refused") return classifyRefusal();
  if (result.resumed || result.verdict === "deferred") {
    const dispatch = async (root: AppDb) => {
      await publishDormantWakeMutation(root, reference.taskId, { drain: result.resumed });
      if (!result.resumed) await runDeferredWakeAfterCommit(root, reference.taskId, result);
    };
    if (opts.dispatchInBackground)
      runInBackground("pending input dormant wake", () => dispatch(withoutSchedulerAdmission(db)));
    else await dispatch(db);
  } else if (result.verdict === "not_dormant" && opts.redrainIfNotDormant !== false) {
    if (!deferPendingInputDrain(reference.targetAgentId) && "$client" in db) {
      await requestPendingInputDrain(db, reference.targetAgentId, { kind: "ensure" });
    }
  }
  return result;
}

export async function recoverDormantConversationWake(
  db: AppDb,
  input: { taskId: string; targetAgentId: number; repairKey: string; lease?: EffectLeaseRef },
): Promise<
  | "recovered"
  | "settled_without_wake"
  | "lost_lease"
  | "already_converged"
  | "waiting_removal"
  | "retryable_no_runtime"
  | "retryable_inadmissible"
  | { refused: string }
  | { waitForRetryAt: Date }
> {
  if (await readTaskExecutionPaused(db, { taskId: input.taskId, agentId: input.targetAgentId }))
    return "retryable_inadmissible";
  const identity = parseConversationWakeRepairKey(input.repairKey);
  if (identity?.agentId !== input.targetAgentId) {
    throw new Error("invalid dormant conversation wake repair identity");
  }
  const binding = identity.binding;
  const [repairOwner] = await db
    .select({
      id: taskEffects.id,
      requiresPendingInput: taskEffects.conversationWakeRequiresPendingInput,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "db_repair"),
        eq(taskEffects.target, String(input.targetAgentId)),
        sql`${taskEffects.payload}->>'repairKey' = ${input.repairKey}`,
      ),
    )
    .limit(1);
  if (repairOwner === undefined) return "already_converged";
  const [snapshot] = await db
    .select({ task: tasks, agent: agents })
    .from(tasks)
    .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.id, input.targetAgentId)))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (
    !snapshot ||
    isPatHost(snapshot.task) ||
    snapshot.agent.executionGeneration !== identity.executionGeneration
  ) {
    return "already_converged";
  }
  const [stateRow] = await db
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (stateRow?.phase !== "assess" || stateRow.assessMode !== "dormant") {
    return "already_converged";
  }
  const [episode] = await db
    .select()
    .from(taskDormantEpisodeOwners)
    .where(eq(taskDormantEpisodeOwners.taskId, input.taskId))
    .limit(1);
  if (!episode) return "already_converged";
  if (hashDormantEventId(episode.dormantEventId) !== identity.episodeHash) {
    return "already_converged";
  }
  if (repairOwner.requiresPendingInput === null) return "retryable_inadmissible";

  // Finish the no-demand lease inside the same task lock as the demand read.
  // New input or Start either wins the read, or sees a re-armable settled repair.
  const settleWithoutDemand = async (
    tx: Tx,
  ): Promise<"retryable_inadmissible" | "settled_without_wake" | "lost_lease"> => {
    // With no lease to settle, the current dormant episode still lacks wake admission.
    if (!input.lease) return "retryable_inadmissible";
    if (input.lease.id !== repairOwner.id) return "lost_lease";
    const completed = await completeEffect(tx, input.lease);
    return completed.outcome === "applied" ? "settled_without_wake" : "lost_lease";
  };

  const ownsBoundRepair = async (tx: Tx) => {
    if (
      !input.lease ||
      repairOwner.id !== input.lease.id ||
      (await lockActiveEffectLeaseForCommit(tx, input.lease)).outcome === "lost_lease"
    )
      return false;
    const [row] = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, repairOwner.id),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, input.lease.leaseToken),
          isNull(taskEffects.result),
          eq(taskEffects.conversationWakeRequiresPendingInput, false),
          sql`${taskEffects.payload}->>'invalidationBinding' = ${binding} AND ${taskEffects.payload}->>'repairKey' = ${input.repairKey}`,
        ),
      )
      .for("update");
    return !!row;
  };

  // Retire stale demand before placement or handing off a reversible stop.
  const prepared = await db.transaction(async (tx) => {
    const [lockedTask] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK);
    const [lockedState] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
    if (lockedState?.phase !== "assess" || lockedState.assessMode !== "dormant")
      return { kind: "obsolete" } as const;
    const [lockedEpisode] = await tx
      .select({ id: taskDormantEpisodeOwners.dormantEventId })
      .from(taskDormantEpisodeOwners)
      .where(eq(taskDormantEpisodeOwners.taskId, input.taskId))
      .limit(1);
    if (lockedEpisode?.id !== episode.dormantEventId) return { kind: "obsolete" } as const;
    await retireDormantTodoReminders(tx, input.taskId);
    const [demand] = await tx
      .select({ requiresPendingInput: taskEffects.conversationWakeRequiresPendingInput })
      .from(taskEffects)
      .where(eq(taskEffects.id, repairOwner.id))
      .limit(1);
    if (demand?.requiresPendingInput) {
      const [pending] = await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, input.taskId),
            isNull(pendingAgentInputs.dispatchClaimedAt),
          ),
        )
        .limit(1);
      if (!pending) return { kind: "no_demand", outcome: await settleWithoutDemand(tx) } as const;
    }
    if (!demand || demand.requiresPendingInput === null) return { kind: "obsolete" } as const;
    if (await readTaskExecutionPaused(tx, { taskId: input.taskId, agentId: snapshot.agent.id }))
      return { kind: "blocked" } as const;
    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, snapshot.agent.id), eq(agents.taskId, input.taskId)))
      .for("update")
      .limit(1);
    if (!agent || agent.executionGeneration !== identity.executionGeneration)
      return { kind: "obsolete" } as const;
    if (binding) {
      if (agent.runtimeId !== null) {
        const removal = await agentDataLaunchDecision(tx, agent.runtimeId, agent.id);
        if (removal.kind === "failed") return { kind: "refused", reason: removal.error } as const;
        if (removal.kind === "wait") return { kind: "removal" } as const;
      }
      if (!lockedTask || !(await ownsBoundRepair(tx))) return { kind: "lost" } as const;
      const check = await checkInvalidatedCoordinator(tx, lockedTask, agent, binding);
      if (check.outcome === "refused") return { kind: "refused", reason: check.reason } as const;
    } else if (agent.errorType === EXECUTION_REPO_INVALIDATED) return { kind: "obsolete" } as const;
    if (isSpawnFailureFence(agent.errorType)) return { kind: "obsolete" } as const;
    // If the exit beat this attempt's handoff, retry from the stopped owner.
    // Do not switch from replacing an observed process to starting an absent one.
    if (
      agent.pid === null &&
      snapshot.agent.pid !== null &&
      (snapshot.agent.stopReason === DORMANCY_PARK_STOP_REASON ||
        isReversibleIdleRest(snapshot.agent))
    ) {
      return { kind: "blocked" } as const;
    }
    // A wake may replace a process held by a park or idle-rest stop.
    if (
      agent.pid !== null &&
      (agent.stopReason === DORMANCY_PARK_STOP_REASON || isReversibleIdleRest(agent))
    ) {
      const handoff = await handOffReversibleStopForStart(tx, agent.id, {
        dormancyPark: true,
      });
      if (
        handoff.kind !== "handed_off" ||
        handoff.agent.executionGeneration !== identity.executionGeneration
      )
        return { kind: "blocked" } as const;
      return { kind: "ready", agent: handoff.agent } as const;
    }
    return { kind: "ready", agent } as const;
  });
  if (prepared.kind === "refused") return { refused: prepared.reason };
  if (prepared.kind === "lost") return "lost_lease";
  if (prepared.kind === "removal") return "waiting_removal";
  if (prepared.kind === "no_demand") return prepared.outcome;
  if (prepared.kind === "obsolete") return "already_converged";
  if (prepared.kind === "blocked") return "retryable_inadmissible";
  snapshot.agent = prepared.agent;
  if (
    snapshot.agent.pid !== null ||
    (snapshot.agent.state !== "unknown" && snapshot.agent.state !== "errored")
  ) {
    return "retryable_inadmissible";
  }
  // A future retry marker means the agent's last start failed and the
  // retry-park resume owns the next one. Waking earlier meets the same failure.
  if (
    automaticRecoveryRefusal(
      snapshot.agent,
      new Date(),
      await quotaAutoResumeForAgent(db, snapshot.agent),
    ) === "quota_delay" &&
    snapshot.agent.retryNotBefore !== null
  ) {
    return {
      waitForRetryAt: new Date(
        Math.max(snapshot.agent.retryNotBefore.getTime(), Date.now() + 10_000),
      ),
    };
  }

  let candidates;
  try {
    candidates = await resolveTaskRuntimeCandidates(db, snapshot.task, {
      ...(binding && snapshot.agent.runtimeId
        ? { explicitRuntimeId: snapshot.agent.runtimeId }
        : {}),
      agentId: snapshot.agent.id,
    });
  } catch {
    return "retryable_no_runtime";
  }
  for (const runtime of candidates) {
    try {
      const outcome = await transitionAgentToLiveAtomically(
        db,
        {
          runtimeId: runtime.id,
          agentId: snapshot.agent.id,
          expectedExecutionGeneration: identity.executionGeneration,
          values: {},
          capacity: { kind: "unreserved" },
          deferCapacityToStartEffect: true,
          liveState: "working",
          expectedStates: ["unknown", "errored"],
          expectedPid: null,
        },
        async ({ tx, agent, runtime: lockedRuntime, taskState: lockedState }) => {
          if (
            !(await isRuntimePlaceableDb(tx, lockedRuntime.id)) ||
            !(await lockRuntimeEligibilityForTask(tx, lockedRuntime.id, snapshot.task.id))
          ) {
            return declineAgentLiveTransition("candidate_no_longer_eligible");
          }
          const [lockedEpisode] = await tx
            .select()
            .from(taskDormantEpisodeOwners)
            .where(eq(taskDormantEpisodeOwners.taskId, input.taskId))
            .limit(1)
            .for("update");
          if (
            lockedState?.phase !== "assess" ||
            lockedState.assessMode !== "dormant" ||
            lockedEpisode === undefined
          ) {
            return declineAgentLiveTransition("task_no_longer_dormant");
          }
          if (hashDormantEventId(lockedEpisode.dormantEventId) !== identity.episodeHash) {
            return declineAgentLiveTransition("dormant_wake_episode_obsolete");
          }
          if (await readTaskExecutionPaused(tx, { taskId: input.taskId, agentId: agent.id }))
            return declineAgentLiveTransition("task_paused");
          if (isSpawnFailureFence(agent.errorType))
            return declineAgentLiveTransition("dormant_wake_episode_obsolete");
          if (
            automaticRecoveryRefusal(
              agent,
              new Date(),
              await quotaAutoResumeForAgent(tx, agent),
            ) === "quota_delay"
          )
            return declineAgentLiveTransition("retryable_inadmissible");
          let replacement;
          if (binding) {
            const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId));
            if (
              !task ||
              (agent.runtimeId !== null && agent.runtimeId !== lockedRuntime.id) ||
              !(await ownsBoundRepair(tx))
            )
              return declineAgentLiveTransition("lost_lease");
            const checked = await checkInvalidatedCoordinator(tx, task, agent, binding);
            if (checked.outcome !== "ready")
              return declineAgentLiveTransition("retryable_inadmissible");
            replacement = {
              snapshot: checked.snapshot,
              parent:
                checked.snapshot.kind === "git"
                  ? taskBaseBranch(task, checked.snapshot)
                  : undefined,
            };
          } else if (agent.errorType === EXECUTION_REPO_INVALIDATED)
            return declineAgentLiveTransition("dormant_wake_episode_obsolete");
          const lockedStopOwner = await exactDormantStopOwner(tx, {
            taskId: input.taskId,
            dormantEventId: lockedEpisode.dormantEventId,
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
          });
          const state = await readTaskLifecycleState(tx, input.taskId);
          if (state === null) return declineAgentLiveTransition("task_no_longer_dormant");
          const nextGeneration = agent.executionGeneration + 1;
          const incarnation = wakeIncarnation(input.repairKey, lockedRuntime.id);
          const [currentTask] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId));
          if (!currentTask) return declineAgentLiveTransition("task_no_longer_dormant");
          const park = replacement
            ? undefined
            : await legacyParkedResume(tx, currentTask, agent, lockedRuntime.id, true);
          if (park === null) return declineAgentLiveTransition("park_unverified");
          await retireDormantTodoReminders(tx, input.taskId);
          const [lockedDemand] = await tx
            .select({ requiresPendingInput: taskEffects.conversationWakeRequiresPendingInput })
            .from(taskEffects)
            .where(eq(taskEffects.id, repairOwner.id))
            .limit(1);
          const wakeInputs = await tx
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.taskId, input.taskId),
                isNull(pendingAgentInputs.dispatchClaimedAt),
              ),
            )
            .orderBy(asc(pendingAgentInputs.id))
            .for("update");
          const validWakeInputs: (typeof wakeInputs)[number][] = [];
          for (const row of wakeInputs) {
            const valid = await pendingChildWakeInputIsCurrent(tx, row);
            if (valid) {
              validWakeInputs.push(row);
            } else {
              await dropObsoleteGoalChildNotice(tx, row.id);
            }
          }
          if (!lockedDemand || lockedDemand.requiresPendingInput === null) {
            return declineAgentLiveTransition("dormant_wake_input_obsolete");
          }
          if (lockedDemand.requiresPendingInput && validWakeInputs.length === 0) {
            return declineAgentLiveTransition(await settleWithoutDemand(tx));
          }
          const resumed = await appendAndProjectTaskLifecycle(tx, {
            taskId: input.taskId,
            dedupeKey: `dormancy-resume:${input.repairKey}`,
            previousLifecycleEventId: lockedState.lastLifecycleEventId,
            source: "system",
            payload: {
              type: "TaskResumed",
              cycle: state.cycle,
              dormantEventId: lockedEpisode.dormantEventId,
              phase:
                (await readDeliverableReviewOwnerId(tx, input.taskId, state.cycle)) !== null
                  ? "assess"
                  : lockedEpisode.returnPhase,
            },
            lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, input.taskId, state.cycle),
            onApplied: async (ownerTx) => {
              await ownerTx
                .update(tasks)
                .set({
                  dormantReleasedAt: null,
                  dormancyStartedAt: null,
                  dormancyBlockedReason: null,
                  runtimeId: lockedRuntime.id,
                })
                .where(eq(tasks.id, input.taskId));
              return { value: undefined, taskViewsChanged: true };
            },
          });
          if (!resumed.applied) return declineAgentLiveTransition("resume_obsolete");
          await requestCanvasPulls(tx, { taskId: input.taskId });
          const spawned = await appendAndProjectAgentLifecycle(tx, {
            taskId: input.taskId,
            agentId: agent.id,
            dedupeKey: `conversation-wake-spawn:${input.repairKey}`,
            previousLifecycleEventId: agent.lastLifecycleEventId,
            source: "system",
            subjectAlreadyLocked: true,
            payload: {
              type: "AgentLifecycleSpawnRequested",
              agentId: agent.id,
              runtimeId: lockedRuntime.id,
              executionGeneration: nextGeneration,
              spawnIncarnationId: incarnation,
            },
          });
          if (!spawned.applied) return declineAgentLiveTransition("spawn_obsolete");
          // The wake resurrects the agent: the dormancy_park marker left on the
          // live row refuses Stop and reconnect would enforce it.
          await tx
            .update(agents)
            .set({
              ...CLEARED_INTENTIONAL_STOP,
              ...CLEARED_RETRY_MARKER,
              ...(park ? { executionRepo: park } : {}),
              ...(replacement
                ? {
                    ...agentDataResetValues("agent", replacement.snapshot),
                    executionRepo: replacement.snapshot,
                    executionProjectId: replacement.snapshot.projectId,
                    errorType: null,
                    autoStartCount: 0,
                    restartAttempts: 0,
                    turnEpoch: 0,
                  }
                : {}),
            })
            .where(eq(agents.id, agent.id));
          const [wake] = await armLifecycleEffects(
            tx,
            {
              taskId: input.taskId,
              lifecycleEventId: resumed.event.id,
              originCycle: state.cycle,
            },
            preallocateEffectIntents([
              {
                kind: "runtime_wake",
                target: String(agent.id),
                payload: {
                  reason: "conversational input",
                  restartBudget: replacement ? "manual_reset" : automaticRestartBudget(agent),
                  ...(replacement?.snapshot.kind === "git" && !replacement.snapshot.readOnly
                    ? { firstStartParentBranch: replacement.parent }
                    : {}),
                },
                runtimeOwner: {
                  runtimeId: lockedRuntime.id,
                  agentId: String(agent.id),
                  executionGeneration: nextGeneration,
                  spawnIncarnationId: incarnation,
                },
              },
            ]),
          );
          if (wake === undefined) throw new Error("conversation wake runtime owner was not armed");
          // The binding commits with the wake it names, independent of the
          // repair's lease, so a Start attempt joined to this repair resolves
          // through its exact process owner.
          // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- task_effects result ledger only; the live transition holds the task and agent owners.
          await tx
            .update(taskEffects)
            .set({
              result: {
                childEffectId: wake.id,
                spawnIncarnationId: incarnation,
                executionGeneration: nextGeneration,
              },
              updatedAt: dbNow(),
            })
            .where(and(eq(taskEffects.id, repairOwner.id), isNull(taskEffects.result)));
          await recordTaskCardUpsert(tx, {
            projectId: snapshot.task.projectId,
            taskId: input.taskId,
            writerKind: "agent",
          });
          // Bookkeeping only: an open park stop with exact exit evidence is
          // settled. Without evidence it stays open; its StopAgent names the
          // old generation and incarnation, so it cannot stop this wake.
          if (
            lockedStopOwner !== undefined &&
            lockedStopOwner.state !== "succeeded" &&
            (await hasExactAgentExitEvidence(tx, input.taskId, agent.id, lockedStopOwner))
          ) {
            await settleDormantStopFromExitEvidence(tx, input.taskId, lockedStopOwner);
          }
          return resumed.event.id;
        },
        {
          lockTaskStateBeforeAgent: true,
          afterRuntimeAuthority: async (tx) => {
            await lockLinkedChildInputsForTask(tx, input.taskId, snapshot.task);
          },
        },
      );
      if (outcome.kind === "committed") {
        await publishDormantWakeMutation(db, input.taskId, { agentChanged: true });
        return "recovered";
      }
      if (outcome.reason === "mutate_declined") {
        switch (outcome.declineReason) {
          case "park_unverified":
            return { refused: "Parked repository or branch could not be verified" };
          case "settled_without_wake":
          case "lost_lease":
          case "retryable_inadmissible":
            return outcome.declineReason;
          case "dormant_wake_episode_obsolete":
          case "dormant_wake_input_obsolete":
            return "already_converged";
        }
      }
    } catch (error) {
      if (error instanceof LifecycleDuplicateError) return "already_converged";
      throw error;
    }
  }
  const [converged] = await db
    .select({
      executionGeneration: agents.executionGeneration,
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
    })
    .from(agents)
    .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .where(and(eq(agents.id, input.targetAgentId), eq(agents.taskId, input.taskId)))
    .limit(1);
  if (
    !converged ||
    converged.executionGeneration !== identity.executionGeneration ||
    converged.phase !== "assess" ||
    converged.assessMode !== "dormant"
  ) {
    return "already_converged";
  }
  return candidates.length === 0 ? "retryable_no_runtime" : "retryable_inadmissible";
}

/**
 * Rowless wake for a parked task whose agent holds input stored on another
 * task (a validator owned by a parked goal, reviewing a child). No row of this
 * task names the input, so the wake arms the member-style rowless owner.
 */
export async function wakeDormantTaskForForeignInput(
  db: AppDb,
  taskId: string,
  opts: { dispatchInBackground?: boolean } = {},
): Promise<ConversationalWakeResult> {
  let result: ConversationalWakeResult;
  try {
    result = await db.transaction((tx) =>
      wakeConversationalTaskInTransaction(tx, taskId, new Date()),
    );
  } catch (error) {
    if (error instanceof LifecycleDuplicateError) return noWake("refused");
    throw error;
  }
  if (result.resumed || result.verdict === "deferred") {
    const dispatch = async (root: AppDb) => {
      await publishDormantWakeMutation(root, taskId, { drain: result.resumed });
      if (!result.resumed) await runDeferredWakeAfterCommit(root, taskId, result);
    };
    if (opts.dispatchInBackground)
      runInBackground("foreign input dormant wake", () => dispatch(withoutSchedulerAdmission(db)));
    else await dispatch(db);
  }
  return result;
}

/**
 * Run a deferred wake's `conversation_wake` repair once its transaction has
 * committed. Under the MCP fence it runs after the fence commits; on a root
 * handle it runs now. A bare transaction handle leaves it to the scheduler.
 */
async function runDeferredWakeAfterCommit(
  db: AppDb,
  taskId: string,
  result: ConversationalWakeResult,
): Promise<void> {
  const repairEffectId = result.attemptId;
  const agentId = result.wakeOwnerAgentId;
  if (repairEffectId === undefined || repairEffectId === null || agentId === null) return;
  const input = { taskId, agentId, repairEffectId };
  if (deferredArmedSpawns.getStore() !== undefined) {
    runAfterCommit(db, "dormant wake repair", (root) => dispatchDormantWakeRepair(root, input));
    return;
  }
  if (!("$client" in db)) return;
  await dispatchDormantWakeRepair(db, input);
}

/**
 * Run one `conversation_wake` repair and dispatch the `runtime_wake` it arms.
 * A repair that finds no runtime or no capacity stays pending for the
 * scheduler. Failures are logged; the durable effects remain.
 */
export async function dispatchDormantWakeRepair(
  root: AppDb,
  input: { taskId: string; agentId: number; repairEffectId: string },
): Promise<void> {
  try {
    await runEffectSweep(root, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: [input.repairEffectId],
      limit: 1,
      reconciliationProvider: reconcileRuntimeEffectOwner,
    });
    // A competing or later generation is not a continuation of this repair.
    const [parent] = await root
      .select({ result: taskEffects.result })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, input.repairEffectId),
          eq(taskEffects.taskId, input.taskId),
          eq(taskEffects.effectKind, "db_repair"),
          eq(taskEffects.target, String(input.agentId)),
        ),
      );
    if (parent?.result && "childEffectId" in parent.result)
      await dispatchAgentSpawnRepair(root, parent.result.childEffectId);
  } catch (error) {
    console.warn(
      `[dormancy-wake] eager wake repair ${input.repairEffectId} failed; leaving it to the scheduler:`,
      error,
    );
  }
}

export async function wakeConversationalTask(
  db: AppDb,
  taskId: string,
  now: Date,
): Promise<boolean> {
  const execute = (tx: Tx) => wakeConversationalTaskInTransaction(tx, taskId, now);
  let result: ConversationalWakeResult | undefined;
  try {
    result = await db.transaction(execute);
  } catch (error) {
    if (error instanceof LifecycleDuplicateError) return false;
    throw error;
  }
  if (!result.resumed) return false;
  await publishDormantWakeMutation(db, taskId);
  return true;
}

/** `pending` is the full row, already locked by the caller in this transaction. */
async function pendingChildWakeInputIsCurrent(
  tx: Tx,
  pending: typeof pendingAgentInputs.$inferSelect,
): Promise<boolean> {
  const permission = await readLinkedChildInputForTask(tx, pending);
  if (!(await authorizePendingLinkedChildInput(tx, pending, permission))) return false;
  const current = pending;
  if (current.kind === "child_status_notice")
    return childStatusInputIsCurrent(tx, current, { lockChild: true });
  if (current.kind === "goal_replacement_notice")
    return goalReplacementInputIsCurrent(tx, current, { lockChild: true });
  if (current.kind === "goal_relation_notice")
    return draftNoticeIsCurrent(tx, current, { lockChild: true });
  return (
    current.kind !== "goal_child_notice" ||
    (current.sourceChildTaskId !== null &&
      (await directGoalChildRelationExists(tx, current.taskId, current.sourceChildTaskId)) &&
      (await goalChildInputIsCurrent(tx, current, { lockChild: true })))
  );
}
