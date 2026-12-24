import { removalPending } from "./agent-data-removal-state";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import {
  readTaskExecutionPaused,
  TaskExecutionPausedError,
} from "@/server/task-state/pause-policy";
import { forkSourceOwnerSchema, forkSourceOwnerValid } from "./fork-source-owner";
import { requestPendingInputDrain } from "./delivery";
import { isMemoryEnabledForTask } from "./lifecycle";
import { initiateDormancyDream, defaultDormancyDeps } from "./dormancy";
import { initiateCoordinatorDreaming } from "./lifecycle";
import { dispatchNextWorkerDreamWithRuntimeAuthority } from "./lifecycle";
import { findNextWorkerDreamCandidate } from "./lifecycle";
import { dispatchDeferredForkBatch } from "./plan";
import { failDeferredForkBatch } from "./plan";
import { FORK_FAILURE_REASONS } from "@/server/engine/messages";
import { agentMayDream } from "./dream-eligibility";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { rearmEffect, wakeEffectRecipients } from "@/server/task-state/effects/rearm";
import { renewLease } from "@/server/task-state/effects/lease";
import { agentIsAwaitingResponse } from "./awaiting-response";
import { throwIfCloseAborted } from "@/server/runtime/close-aborted-error";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, like, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  forkSpawnAttempts,
  pendingAgentInputs,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  automaticRecoveryRefusal,
} from "@/server/db/lifecycle";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { isRuntimePlaceableDb } from "@/server/runtime/presence";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import { lockRuntimeEligibilityForTask } from "./runtime-pinning";
import { resolveTaskRuntimeCandidates } from "./runtime-pinning";
import { settleIdleRestStopFromExit } from "./idle-agent-park";
import { handOffReversibleStopForStart } from "./reversible-stop-handoff";
import {
  coordinatorReviewDreamNeeded,
  needsReviewDream,
  dormancyDreamCutoff,
} from "./dream-eligibility";
import { automaticRestartBudget, isReversibleIdleRest } from "./idle-agent-rest";
import { taskHasRetryMarkerSql } from "@/server/task-state/seams/dormancy";
import { publishCommittedTaskMutationWithoutPreImage } from "./user-signals";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";

const PREFIX = "dream_wake:";
/** Effect states in which a dream wake still owns its agent. */
export const DREAM_WAKE_ACTIVE_STATES = ["pending", "leased", "ambiguous"] as const;
const activeStates = DREAM_WAKE_ACTIVE_STATES;
const forkBatchSchema = z
  .array(
    z.object({
      agentId: z.number().int().positive(),
      wireName: z.string(),
      assignment: z.string(),
    }),
  )
  .min(1)
  .max(8);
export const dreamWakeSchema = z.object({
  agentId: z.number().int().positive(),
  executionGeneration: z.number().int().nonnegative(),
  witness: z.iso.datetime(),
  mode: z.enum(["dormancy", "coordinator_review", "worker_shutdown", "fork_source"]),
  batch: forkBatchSchema.optional(),
  assignerAgentId: z.number().int().positive().optional(),
  assignerWire: z.string().optional(),
  sourceAssignment: z.string().optional(),
  forkDispatched: z.boolean().optional(),
  batchId: z.string().optional(),
  sourceOwner: forkSourceOwnerSchema.optional(),
  stoppedSourceActivation: z.boolean().optional(),
  noSendChildId: z.string().optional(),
  wakeAttempt: z.number().int().nonnegative().optional(),
});
export type DreamWakeDemand = z.infer<typeof dreamWakeSchema>;
export function dreamWakeDemandFromEffect(effect: Pick<TaskEffectRow, "payload">): DreamWakeDemand {
  return z.object({ dreamWake: dreamWakeSchema }).parse(effect.payload).dreamWake;
}
export function isDreamWakeRepairKey(key: string): boolean {
  return /^dream_wake:[a-f0-9]{64}$/.test(key);
}

export async function readDreamWakeOwners(
  db: AppDb | Tx,
  taskId: string,
): Promise<TaskEffectRow[]> {
  return db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "db_repair"),
        sql`${taskEffects.payload}->>'repairKey' LIKE 'dream_wake:%'`,
        inArray(taskEffects.state, [...activeStates]),
      ),
    );
}
export async function hasPendingDreamWake(
  db: AppDb | Tx,
  taskId: string,
  agentId: number,
): Promise<boolean> {
  return (await readDreamWakeOwners(db, taskId)).some(
    (row) => dreamWakeDemandFromEffect(row).agentId === agentId,
  );
}
export async function hasPendingForkTarget(
  db: AppDb | Tx,
  taskId: string,
  agentId: number,
): Promise<boolean> {
  const [attempt] = await db
    .select({ id: forkSpawnAttempts.attemptId })
    .from(forkSpawnAttempts)
    .innerJoin(
      agents,
      and(
        eq(agents.id, forkSpawnAttempts.agentId),
        eq(agents.executionGeneration, forkSpawnAttempts.generation),
        eq(agents.turnIncarnationId, forkSpawnAttempts.incarnation),
        eq(agents.runtimeId, forkSpawnAttempts.runtimeId),
      ),
    )
    .where(
      and(
        eq(forkSpawnAttempts.taskId, taskId),
        eq(forkSpawnAttempts.agentId, agentId),
        inArray(forkSpawnAttempts.state, ["waiting_slot", "dispatching", "reissue_pending"]),
      ),
    )
    .limit(1);
  if (attempt) return true;
  return (await readDreamWakeOwners(db, taskId)).some((row) => {
    const demand = dreamWakeDemandFromEffect(row);
    return (
      demand.mode === "fork_source" &&
      demand.batch?.some((target) => target.agentId === agentId) === true
    );
  });
}

const VALIDATION_SETTLEMENT_NOTICE = /^validation-round:[^:]+:settlement$/;
export function isValidationSettlementNotificationId(notificationId: string | null): boolean {
  return notificationId !== null && VALIDATION_SETTLEMENT_NOTICE.test(notificationId);
}

export interface DreamWakeFencedRow {
  kind: string;
  notificationId: string | null;
}

/**
 * A pending dream wake holds its agent's input so the dream prompt lands on
 * the resumed process's first Idle. The dream prompt itself always passes. A
 * coordinator review also passes a validation settlement notice: the review
 * claim declines while that notice is unsent, so the coordinator reads it
 * first. Without `row` (a runtime_input effect), every demand fences.
 * `selectPendingInputCandidate`'s fence-exempt filter selects these two shapes.
 */
export async function dreamWakeBlocksDelivery(
  db: AppDb | Tx,
  taskId: string,
  agentId: number,
  row?: DreamWakeFencedRow,
  /** The task's active dream-wake owners, when the caller already read them. */
  owners?: readonly TaskEffectRow[],
): Promise<boolean> {
  if (row?.kind === "memory_review") return false;
  const [barrier] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "db_repair"),
        inArray(taskEffects.state, [...activeStates]),
        sql`${taskEffects.payload}->>'repairKey' LIKE 'fork_batch:%'`,
        sql`${taskEffects.payload}->'forkBatch'->>'sourceAgentId'=${String(agentId)}`,
        sql`${taskEffects.payload}->'forkBatch'->>'sourceGeneration'=(SELECT execution_generation::text FROM agents WHERE id=${agentId})`,
      ),
    )
    .limit(1);
  if (barrier) return true;
  const settlementNotice = isValidationSettlementNotificationId(row?.notificationId ?? null);
  for (const effect of owners ?? (await readDreamWakeOwners(db, taskId))) {
    const demand = dreamWakeDemandFromEffect(effect);
    if (demand.mode === "fork_source" && demand.batch?.some((target) => target.agentId === agentId))
      return true;
    if (demand.agentId !== agentId) continue;
    if (demand.mode === "coordinator_review" && settlementNotice) continue;
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
    if (agent && (await witnessValid(db, agent, demand))) return true;
  }
  return false;
}

/** Caller holds the task row, then the agent row. No runtime I/O under these locks. */
export async function armDreamWakeInTransaction(
  tx: AppDb | Tx,
  taskId: string,
  demand: DreamWakeDemand,
  /** The caller's read of its locked task-state row, when it has one. */
  lockedState?: Pick<typeof taskStates.$inferSelect, "phase" | "assessMode" | "cycle">,
): Promise<string> {
  if ("$client" in tx)
    return tx.transaction(async (inner) => {
      await inner
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .for(TASK_ROW_LOCK);
      await inner
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .for("update");
      await inner
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, demand.agentId))
        .for("update");
      return armDreamWakeInTransaction(inner, taskId, demand);
    });
  if (await readTaskExecutionPaused(tx, { taskId, agentId: demand.agentId }))
    throw new TaskExecutionPausedError();
  const repairKey = PREFIX + createHash("sha256").update(JSON.stringify(demand)).digest("hex");
  const [state] = lockedState
    ? [lockedState]
    : await tx
        .select({
          phase: taskStates.phase,
          assessMode: taskStates.assessMode,
          cycle: taskStates.cycle,
        })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .limit(1);
  if (!state || state.phase === "closed" || state.assessMode === "dormant")
    throw new Error("dream wake requires an open task");
  const [existing] = await tx
    .select({ id: taskEffects.id, state: taskEffects.state, payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.effectKind, "db_repair"),
        sql`${taskEffects.payload}->>'repairKey' = ${repairKey}`,
      ),
    )
    .limit(1);
  if (existing) {
    if (
      (existing.state !== "dead" && existing.state !== "succeeded") ||
      demand.mode === "fork_source"
    ) {
      if (existing.state === "pending") {
        await rearmEffect(tx, existing.id, {
          availableAt: sql`least(${taskEffects.availableAt}, ${dbNow()})`,
          predicate: eq(taskEffects.state, "pending"),
        });
      } else {
        await wakeEffectRecipients(tx, [existing.id]);
      }
      return existing.id;
    }
    const previous = dreamWakeDemandFromEffect(existing);
    await rearmEffect(tx, existing.id, {
      reset: true,
      changes: {
        payload: {
          repairKey,
          dreamWake: { ...demand, wakeAttempt: (previous.wakeAttempt ?? 0) + 1 },
        },
      },
    });
    return existing.id;
  }
  const [owner] = await armOriginKeyEffects(
    tx,
    {
      taskId,
      originKey: stableTaskEffectOriginKey("dream_wake", repairKey),
      originCycle: state.cycle,
    },
    preallocateEffectIntents([
      {
        kind: "db_repair",
        target: String(demand.agentId),
        payload: { repairKey, dreamWake: demand },
      },
    ]),
  );
  if (!owner) throw new Error("dream wake failed to arm");
  return owner.id;
}
export async function requestDreamWake(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  demand: DreamWakeDemand,
  /** Checked once the task and agent locks are held, before arming. */
  opts: { signal?: AbortSignal } = {},
): Promise<string | null> {
  const id = await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, agent.taskId))
      .for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, agent.taskId))
      .for("update");
    const [owner] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, agent.id))
      .for("update")
      .limit(1);
    throwIfCloseAborted(opts.signal);
    if (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId: agent.id })) return null;
    const [startup] =
      owner && demand.mode === "worker_shutdown"
        ? await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, owner.taskId),
                eq(taskEffects.agentId, String(owner.id)),
                eq(taskEffects.executionGeneration, owner.executionGeneration),
                eq(taskEffects.spawnIncarnationId, owner.turnIncarnationId ?? ""),
                inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
                inArray(taskEffects.state, [...activeStates, "succeeded"]),
              ),
            )
            .limit(1)
        : [];
    const waking =
      owner !== undefined &&
      demand.mode === "coordinator_review" &&
      !isReversibleIdleRest(owner) &&
      (await awaitingStartupIdle(tx, owner));
    if (
      !owner ||
      owner.executionGeneration !== demand.executionGeneration ||
      (!isReversibleIdleRest(owner) && !startup && !waking) ||
      !(await witnessValid(tx, owner, demand))
    )
      return null;
    return armDreamWakeInTransaction(tx, agent.taskId, demand);
  });
  if (id) dispatchDreamWakeAfterCommit(db, id);
  return id;
}
/**
 * The agent's current incarnation was started but the runtime has not reported
 * a state for it yet: a rest wake-up between SpawnAgent and its first Idle.
 * Runtime disconnect records the turn incarnation as observed, so a lost
 * process is not startup pending.
 */
export async function awaitingStartupIdle(
  db: AppDb | Tx,
  agent: Pick<
    typeof agents.$inferSelect,
    | "id"
    | "state"
    | "intentionalStopAt"
    | "executionGeneration"
    | "turnIncarnationId"
    | "runtimeObservedSpawnIncarnationId"
  >,
): Promise<boolean> {
  if (
    agent.state === "errored" ||
    agent.intentionalStopAt !== null ||
    agent.turnIncarnationId === null ||
    agent.runtimeObservedSpawnIncarnationId === agent.turnIncarnationId
  )
    return false;
  const [start] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        inArray(taskEffects.state, [...activeStates, "succeeded"]),
      ),
    )
    .limit(1);
  return start !== undefined;
}

export function dispatchDreamWakeAfterCommit(db: AppDb, effectId: string): void {
  runAfterCommit(db, "dream wake", (root) =>
    root.transaction((tx) => wakeEffectRecipients(tx, [effectId])),
  );
}

async function witnessValid(
  db: AppDb | Tx,
  agent: typeof agents.$inferSelect,
  demand: DreamWakeDemand,
  options?: { settleSpawnFailure?: boolean },
): Promise<boolean> {
  if (agent.executionGeneration !== demand.executionGeneration) return false;
  const refusal = automaticRecoveryRefusal(agent);
  if (
    refusal === "retired" ||
    refusal === "nudge_loop" ||
    agent.errorType === "execution_repo_invalidated" ||
    (isSpawnFailureFence(agent.errorType) && !options?.settleSpawnFailure) ||
    (agent.intentionalStopAt !== null && !isReversibleIdleRest(agent))
  )
    return false;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, agent.taskId)).limit(1);
  const [state] = await db
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, agent.taskId))
    .limit(1);
  if (!task || !state || state.phase === "closed" || state.assessMode === "dormant") return false;
  if (
    (demand.mode === "dormancy" || demand.mode === "coordinator_review") &&
    !agentMayDream({ taskKind: task.kind, wireName: agent.wireName })
  )
    return false;
  switch (demand.mode) {
    case "dormancy": {
      if (task.dormancyStartedAt?.toISOString() !== demand.witness) return false;
      const [input] = await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, agent.taskId))
        .limit(1);
      return !input && !(await taskHasRetryMarker(db, agent.taskId));
    }
    case "coordinator_review":
      return (
        state.phase === "assess" &&
        state.assessMode === "deliverable" &&
        state.phaseChangedAt.toISOString() === demand.witness &&
        !(await agentIsAwaitingResponse(db, agent.id))
      );
    case "worker_shutdown":
      return agent.dreamingQueuedAt?.toISOString() === demand.witness;
    case "fork_source":
      return (
        (!demand.sourceOwner ||
          (await forkSourceOwnerValid(
            db,
            agent,
            demand.executionGeneration,
            demand.sourceOwner,
          ))) &&
        demand.batch !== undefined &&
        demand.assignerAgentId !== undefined &&
        demand.assignerWire !== undefined
      );
  }
}

async function taskHasRetryMarker(db: AppDb | Tx, taskId: string): Promise<boolean> {
  const [demand] = await db
    .select({ retryPending: taskHasRetryMarkerSql(taskId) })
    .from(sql`(SELECT 1) AS retry_owner_lookup`);
  return demand?.retryPending === true;
}

async function sendQueuedSettlementNotice(db: AppDb, agentId: number): Promise<void> {
  const [notice] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        isNull(pendingAgentInputs.dispatchClaimedAt),
        like(pendingAgentInputs.notificationId, "validation-round:%:settlement"),
      ),
    )
    .limit(1);
  if (!notice) return;
  try {
    await requestPendingInputDrain(db, agentId, { kind: "dispatch" });
  } catch (error) {
    console.warn(
      `[dream-wake] settlement notice drain for agent ${String(agentId)} failed; the wake retries:`,
      error,
    );
  }
}

/** Waiting for capacity or startup Idle never consumes the repair attempt budget. */
async function waitForDreamWake(
  db: AppDb,
  effect: TaskEffectRow,
  message: string,
  availableAt: Date | SQL = dbNowPlus(sql`interval '10 seconds'`),
): Promise<EffectHandlerResult> {
  const [saved] = await rearmEffect(db, effect.id, {
    availableAt,
    predicate: and(
      eq(taskEffects.state, "leased"),
      eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
    ),
    changes: { attempts: 0, attemptState: null, lastError: message },
  });
  return saved ? { outcome: "retry_scheduled" } : { outcome: "lost_lease" };
}

/**
 * Dream work builds a review prompt from changelog and metrics reads, which can
 * outlast the 30-second claim lease on a large task.
 */
export const DREAM_WAKE_LEASE_SECONDS = 120;

async function sourceWakeBlockedByRemoval(tx: Tx, source: typeof agents.$inferSelect) {
  return (
    source.runtimeId !== null &&
    (source.pid === null || isReversibleIdleRest(source)) &&
    (await removalPending(tx, source.runtimeId, source.id)) !== undefined
  );
}

export async function recoverDreamWake(
  db: AppDb,
  effect: TaskEffectRow,
  options?: { testHooks?: { beforeConversionTaskLock?: () => Promise<void> } },
): Promise<EffectHandlerResult> {
  const payload = z
    .object({ repairKey: z.string(), dreamWake: dreamWakeSchema })
    .parse(effect.payload);
  const demand = payload.dreamWake;
  if (await readTaskExecutionPaused(db, { taskId: effect.taskId, agentId: demand.agentId }))
    return { outcome: "waiting", reason: "Task paused by user" };
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, demand.agentId), eq(agents.taskId, effect.taskId)))
    .limit(1);
  if (
    demand.mode === "fork_source" &&
    agent &&
    (agent.pid === null || isReversibleIdleRest(agent))
  ) {
    const blocked = await db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, effect.taskId))
        .for(TASK_ROW_LOCK);
      const [source] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agent.id), eq(agents.taskId, effect.taskId)))
        .for("update");
      return source && (await sourceWakeBlockedByRemoval(tx, source));
    });
    if (blocked) {
      const error = FORK_FAILURE_REASONS.sourceRemovalPending;
      await failRestedForkBatch(db, effect, demand, error);
      return { outcome: "compensated", error };
    }
  }
  if (!agent || !(await witnessValid(db, agent, demand, { settleSpawnFailure: true }))) {
    if (demand.mode === "fork_source")
      await failRestedForkBatch(db, effect, demand, FORK_FAILURE_REASONS.sourceSuperseded);
    return { outcome: "succeeded" };
  }
  // An exact failed wake still owns its terminal settlement, but cannot admit
  // another child until a user clears the fence.
  if (isSpawnFailureFence(agent.errorType)) {
    const error = FORK_FAILURE_REASONS.dreamSpawnFailed;
    if (demand.mode === "fork_source") await failRestedForkBatch(db, effect, demand, error);
    return { outcome: "compensated", error };
  }
  if (demand.forkDispatched) {
    await failRestedForkBatch(db, effect, demand, FORK_FAILURE_REASONS.captureInterrupted);
    return { outcome: "succeeded" };
  }
  if (demand.mode !== "fork_source" && agent.dreamingRequestedAt !== null)
    return { outcome: "succeeded" };
  if (demand.mode === "coordinator_review" || demand.mode === "dormancy") {
    if (!(await isMemoryEnabledForTask(db, agent.taskId))) return { outcome: "succeeded" };
    const [task] = await db.select().from(tasks).where(eq(tasks.id, effect.taskId)).limit(1);
    const cutoff =
      demand.mode === "dormancy" && task
        ? dormancyDreamCutoff(task, agent.wireName, new Date(demand.witness))
        : null;
    const owed =
      cutoff === null
        ? await coordinatorReviewDreamNeeded(db, agent.id)
        : needsReviewDream(agent.lastDreamCompletedAt, cutoff);
    if (!owed) return { outcome: "succeeded" };
  }
  if (
    agent.state === "idle" &&
    agent.pid !== null &&
    agent.intentionalStopAt === null &&
    agent.runtimeObservedState === "idle" &&
    agent.runtimeObservedSpawnIncarnationId === agent.turnIncarnationId
  ) {
    const renewed = await renewLease(
      db,
      { id: effect.id, leaseToken: effect.leaseToken ?? "" },
      DREAM_WAKE_LEASE_SECONDS,
    );
    if (renewed.outcome === "lost_lease") return { outcome: "lost_lease" };
    switch (demand.mode) {
      case "dormancy": {
        const [task] = await db.select().from(tasks).where(eq(tasks.id, effect.taskId)).limit(1);
        if (!task) return { outcome: "succeeded" };
        if (
          !(await initiateDormancyDream(
            db,
            agent,
            task,
            new Date(demand.witness),
            defaultDormancyDeps,
          ))
        )
          return waitForDreamWake(db, effect, "dream claim deferred");
        break;
      }
      case "coordinator_review": {
        await initiateCoordinatorDreaming(db, agent);
        const [current] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
        if (
          current?.dreamingRequestedAt === null &&
          (await coordinatorReviewDreamNeeded(db, agent.id))
        ) {
          // The claim declines while a settlement notice is unsent, and this
          // wake owns the resumed process's Idle, so no other drain runs.
          await sendQueuedSettlementNotice(db, agent.id);
          return waitForDreamWake(db, effect, "review dream claim deferred");
        }
        break;
      }
      case "worker_shutdown": {
        await dispatchNextWorkerDreamWithRuntimeAuthority(db, effect.taskId);
        const [current] = await db.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
        if (current?.dreamingQueuedAt?.toISOString() === demand.witness)
          return waitForDreamWake(db, effect, "worker dream queue waiting");
        break;
      }
      case "fork_source":
        if (!(await dispatchRestedForkBatch(db, effect, agent, demand)))
          return waitForDreamWake(db, effect, "fork continuation deferred");
        return { outcome: "already_settled" };
    }
    return { outcome: "succeeded" };
  }
  const provenFailedChild =
    demand.noSendChildId === undefined
      ? undefined
      : (
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.id, demand.noSendChildId),
                eq(taskEffects.state, "dead"),
                eq(taskEffects.agentId, String(agent.id)),
                eq(taskEffects.executionGeneration, agent.executionGeneration),
                eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId ?? ""),
              ),
            )
            .limit(1)
        )[0];
  // A failed child under a future retry marker belongs to the retry-park
  // resume; waking now would only race it into the same failure.
  if (
    automaticRecoveryRefusal(agent, new Date(), await quotaAutoResumeForAgent(db, agent)) ===
      "quota_delay" &&
    agent.retryNotBefore !== null
  )
    return waitForDreamWake(
      db,
      effect,
      "waiting for the agent retry",
      new Date(Math.max(agent.retryNotBefore.getTime(), Date.now() + 10_000)),
    );
  if (
    agent.pid === null &&
    agent.state === "errored" &&
    !isReversibleIdleRest(agent) &&
    !provenFailedChild &&
    !(await hasOpenStartEffect(db, agent))
  ) {
    // Only a SpawnFailed that armed a retry records a no-send child. Without
    // one the failure was permanent or out of budget, and no owner will
    // start this process, so the dream is given up.
    const error = FORK_FAILURE_REASONS.dreamSpawnFailed;
    if (demand.mode === "fork_source") await failRestedForkBatch(db, effect, demand, error);
    return { outcome: "compensated", error };
  }
  const stoppedActivation =
    demand.mode === "fork_source" &&
    demand.stoppedSourceActivation === true &&
    demand.sourceOwner?.wakeIncarnationId !== undefined &&
    agent.state === "unknown" &&
    agent.turnIncarnationId === demand.sourceOwner.incarnationId &&
    agent.lastLifecycleEventId === demand.sourceOwner.lifecycleEventId;
  // A process still held under the idle-rest stop is handed to the runtime in
  // the locked arm below; the start replaces it.
  if (
    (agent.pid !== null && !isReversibleIdleRest(agent)) ||
    (!isReversibleIdleRest(agent) && !provenFailedChild && !stoppedActivation)
  )
    return waitForDreamWake(db, effect, "waiting for resumed Idle");
  const [task] = await db.select().from(tasks).where(eq(tasks.id, effect.taskId)).limit(1);
  if (!task) return { outcome: "succeeded" };
  let candidates;
  try {
    candidates = await resolveTaskRuntimeCandidates(db, task, { agentId: agent.id });
  } catch {
    return waitForDreamWake(db, effect, "waiting for runtime");
  }
  await options?.testHooks?.beforeConversionTaskLock?.();
  let armed: string | null = null;
  for (const runtime of candidates) {
    armed = await withUnsentDispatchContention("dream wake conversion", () =>
      db.transaction(async (tx) => {
        const lockedRuntime = await lockRuntimeCapacity(tx, runtime.id);
        if (
          !lockedRuntime ||
          !(await isRuntimePlaceableDb(tx, runtime.id)) ||
          !(await lockRuntimeEligibilityForTask(tx, runtime.id, task.id))
        )
          return null;
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .for(TASK_ROW_LOCK);
        if (demand.mode === "worker_shutdown") {
          const head = await findNextWorkerDreamCandidate(tx, effect.taskId);
          if (head?.id !== agent.id) return null;
        }
        const [state] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, effect.taskId))
          .for("update")
          .limit(1);
        const [locked] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, agent.id))
          .for("update")
          .limit(1);
        if (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId: agent.id }))
          return null;
        if (demand.mode === "dormancy" && (await taskHasRetryMarker(tx, effect.taskId)))
          return null;
        if (
          demand.mode === "fork_source" &&
          locked &&
          (await sourceWakeBlockedByRemoval(tx, locked))
        )
          return "source_removal" as const;
        const handoff =
          locked && isReversibleIdleRest(locked)
            ? await handOffReversibleStopForStart(tx, locked.id)
            : ({ kind: "none" } as const);
        const owner = handoff.kind === "handed_off" ? handoff.agent : locked;
        if (
          !owner ||
          !state ||
          owner.pid !== null ||
          (!isReversibleIdleRest(owner) &&
            !provenFailedChild &&
            !(
              stoppedActivation &&
              owner.state === "unknown" &&
              owner.turnIncarnationId === demand.sourceOwner?.incarnationId &&
              owner.lastLifecycleEventId === demand.sourceOwner.lifecycleEventId
            )) ||
          (provenFailedChild !== undefined &&
            (owner.executionGeneration !== provenFailedChild.executionGeneration ||
              owner.turnIncarnationId !== provenFailedChild.spawnIncarnationId)) ||
          !(await witnessValid(tx, owner, demand))
        )
          return null;
        // Bookkeeping only: settles the rest's stop when exit evidence exists.
        if (isReversibleIdleRest(owner)) await settleIdleRestStopFromExit(tx, owner);
        const [parent] = await tx
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.id, effect.id),
              eq(taskEffects.state, "leased"),
              eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
            ),
          )
          .for("update")
          .limit(1);
        if (!parent) return null;
        const [competitor] = await tx
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.agentId, String(owner.id)),
              eq(taskEffects.executionGeneration, owner.executionGeneration),
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
              inArray(taskEffects.state, [...activeStates]),
            ),
          )
          .limit(1);
        if (competitor) {
          await wakeEffectRecipients(tx, [competitor.id]);
          return competitor.id;
        }

        // A proven no-send child can transfer this continuation to one fresh
        // incarnation. The locked witness check above excludes intervening stops.
        if (provenFailedChild && demand.mode === "fork_source" && demand.sourceOwner) {
          demand.sourceOwner = {
            lifecycleEventId: owner.lastLifecycleEventId,
            incarnationId: owner.turnIncarnationId,
            sessionId: owner.sessionId,
            wakeIncarnationId: randomUUID(),
          };
          const payload = z
            .object({ repairKey: z.string(), dreamWake: dreamWakeSchema })
            .parse(parent.payload);
          await tx
            .update(taskEffects)
            .set({ payload: { ...payload, dreamWake: demand } })
            .where(eq(taskEffects.id, parent.id));
        }
        const incarnation =
          demand.mode === "fork_source" && demand.sourceOwner?.wakeIncarnationId
            ? demand.sourceOwner.wakeIncarnationId
            : randomUUID();
        const spawned = await appendAndProjectAgentLifecycle(tx, {
          taskId: effect.taskId,
          agentId: owner.id,
          dedupeKey: `dream-wake-spawn:${effect.id}:${String(demand.wakeAttempt ?? 0)}:${provenFailedChild?.id ?? "first"}`,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          source: "system",
          subjectAlreadyLocked: true,
          // recordTaskCardUpsert below writes the task row with its deadlines.
          taskRowArmed: true,
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: owner.id,
            runtimeId: runtime.id,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: incarnation,
          },
          lockOwners: () => Promise.resolve(),
          onApplied: async (writer) => {
            await writer
              .update(agents)
              .set({
                ...CLEARED_INTENTIONAL_STOP,
                ...CLEARED_RETRY_MARKER,
                dreamingRequestedAt: null,
                shutdownRequestedAt: null,
              })
              .where(eq(agents.id, owner.id));
            await requestDispatch(writer, [owner.runtimeId, runtime.id]);
            return { value: undefined, taskViewsChanged: true };
          },
        });
        if (!spawned.applied) return null;
        const [child] = await armOriginKeyEffects(
          tx,
          {
            taskId: effect.taskId,
            originCycle: state.cycle,
            originKey: stableTaskEffectOriginKey("lifecycle", spawned.event.id),
          },
          preallocateEffectIntents([
            {
              kind: "runtime_wake",
              target: String(owner.id),
              payload: {
                reason: `dream wake:${effect.id}`,
                restartBudget: automaticRestartBudget(owner),
              },
              runtimeOwner: {
                runtimeId: runtime.id,
                agentId: String(owner.id),
                executionGeneration: owner.executionGeneration,
                spawnIncarnationId: incarnation,
              },
            },
          ]),
        );
        if (child && demand.mode === "fork_source" && demand.batchId) {
          await tx
            .update(taskEffects)
            .set({
              demandAt: sql`(SELECT demand_at FROM task_effects WHERE id=${effect.id})`,
              demandOrderId: sql`(SELECT coalesce(demand_order_id,id) FROM task_effects WHERE id=${effect.id})`,
            })
            .where(eq(taskEffects.id, child.id));
        }
        await recordTaskCardUpsert(tx, {
          projectId: task.projectId,
          taskId: task.id,
          writerKind: "agent",
        });
        return child?.id ?? null;
      }),
    );
    if (armed === "source_removal") {
      const error = FORK_FAILURE_REASONS.sourceRemovalPending;
      await failRestedForkBatch(db, effect, demand, error);
      return { outcome: "compensated", error };
    }
    if (armed) break;
  }
  if (armed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: task.id,
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    });
  }
  return waitForDreamWake(db, effect, "waiting for resumed Idle");
}

async function hasOpenStartEffect(
  db: AppDb,
  agent: Pick<typeof agents.$inferSelect, "id" | "executionGeneration">,
): Promise<boolean> {
  const [open] = await db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
        inArray(taskEffects.state, [...activeStates]),
      ),
    )
    .limit(1);
  return open !== undefined;
}

/**
 * Durable non-delivery evidence that lets the parent arm a fresh child: a
 * compensated send, or a SpawnFailed that armed a transient retry.
 */
export async function recordDreamWakeNoSend(db: AppDb, child: TaskEffectRow): Promise<void> {
  const parsed = z.object({ reason: z.string() }).safeParse(child.payload);
  if (!parsed.success || !parsed.data.reason.startsWith("dream wake:")) return;
  const parentId = parsed.data.reason.slice("dream wake:".length);
  await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, child.taskId))
      .for(TASK_ROW_LOCK);
    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, Number(child.agentId)))
      .for("update")
      .limit(1);
    if (
      agent?.pid !== null ||
      agent.executionGeneration !== child.executionGeneration ||
      agent.turnIncarnationId !== child.spawnIncarnationId
    )
      return;
    const [parent] = await tx
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.id, parentId), inArray(taskEffects.state, [...activeStates])))
      .for("update")
      .limit(1);
    if (!parent) return;
    const payload = z
      .object({ repairKey: z.string(), dreamWake: dreamWakeSchema })
      .parse(parent.payload);
    await tx
      .update(taskEffects)
      .set({
        payload: { ...payload, dreamWake: { ...payload.dreamWake, noSendChildId: child.id } },
      })
      .where(eq(taskEffects.id, parent.id));
  });
}

/**
 * Rearm durable dream work after committed Idle. Signal ingress acknowledges
 * before the scheduler runs dream admission or fork capture.
 */
export async function continueDreamWakeAfterIdle(
  db: AppDb,
  agentId: number,
  executionGeneration: number,
  spawnIncarnationId: string,
  _options: { deferForkCapture?: boolean } = {},
): Promise<boolean> {
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (
    !agent ||
    agent.executionGeneration !== executionGeneration ||
    agent.turnIncarnationId !== spawnIncarnationId
  )
    return false;
  const owners = (await readDreamWakeOwners(db, agent.taskId)).filter((effect) => {
    const demand = dreamWakeDemandFromEffect(effect);
    return demand.agentId === agentId && demand.executionGeneration === executionGeneration;
  });
  if (!owners.length) return false;
  await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, agent.taskId))
      .for(TASK_ROW_LOCK);
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
    if (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId })) return;
    for (const owner of [...owners].sort((a, b) => a.id.localeCompare(b.id))) {
      await rearmEffect(tx, owner.id, { predicate: eq(taskEffects.state, "pending") });
    }
  });
  return true;
}

async function dispatchRestedForkBatch(
  db: AppDb,
  effect: TaskEffectRow,
  source: typeof agents.$inferSelect,
  demand: DreamWakeDemand,
): Promise<boolean> {
  const started = await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, source.id)).for("update");
    if (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId: source.id }))
      return undefined;
    const [fresh] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.id, effect.id),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
        ),
      )
      .for("update");
    if (
      !fresh ||
      (typeof fresh.payload === "object" &&
        fresh.payload !== null &&
        "taskPauseCancelled" in fresh.payload &&
        fresh.payload.taskPauseCancelled === true)
    )
      return undefined;
    const current = dreamWakeDemandFromEffect(fresh);
    if (current.forkDispatched) return undefined;
    const [row] = await tx
      .update(taskEffects)
      .set({
        leaseExpiresAt: dbNowPlus(sql`interval '10 minutes'`),
        payload: {
          repairKey: (fresh.payload as { repairKey: string }).repairKey,
          dreamWake: { ...current, forkDispatched: true },
        },
      })
      .where(
        and(
          eq(taskEffects.id, effect.id),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, effect.leaseToken ?? ""),
        ),
      )
      .returning({ id: taskEffects.id });
    return row;
  });
  if (!started) return false;
  await dispatchDeferredForkBatch(db, effect, source, demand);
  return true;
}
async function failRestedForkBatch(
  db: AppDb,
  effect: TaskEffectRow,
  demand: DreamWakeDemand,
  error: string,
): Promise<void> {
  await failDeferredForkBatch(db, effect, demand, error);
}
