import { hasInvalidationStopProof, readStopListing } from "./stop-journal";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { invalidationProgress } from "@/server/engine/agent-execution-repo";
import { verifiedGitRepositorySchema } from "@/server/git/verified-repository-owner";
import { describeLockContention } from "@/server/db/error";
import {
  createSendWitness,
  classifyUnsentContention,
  isLockContention,
  withUnsentDispatchContention,
} from "./lock-contention";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import {
  isCommandAckLostError,
  TaskExecutionPausedBeforeDispatchError,
} from "@/server/runtime/command-errors";
import { isTaskPauseStopPayload } from "@/server/runtime/task-pause";
import {
  projectTaskPauseProcessAbsence,
  runTaskPauseEffectTransaction,
} from "@/server/runtime/task-pause";
import { handleTaskQuiescence } from "@/server/engine/review";
import { promoteDeferredValidationPasses } from "@/server/engine/validation-rounds";
import { CLEANUP_PERMISSION_DENIED_PREFIX } from "@/server/engine/worktree-cleanup";
import { cleanWorkspaceIfRetired } from "@/server/engine/workspace-clean";
import { holdTeardownForClosureReviewDream } from "@/server/engine/closure-review-dream";
import {
  confirmManualAgentReplacementStop,
  rejectManualAgentReplacementStop,
} from "@/server/engine/manual-agent-replacement";
import {
  deletionLeaseLive,
  workspaceDispatchAllowed,
  invalidationOwnerSchema,
  type InvalidationOwner,
} from "@/server/engine/workspace-deletion";
import { runEffectSweep } from "./dispatcher";
import { confirmValidatorRecycleStop } from "./validator-recycle-confirmation";
import { lockActiveEffectLeaseForCommit, lockEffectLeaseForSend } from "./lease";
import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  effectDispatchWitnessSchema,
  effectDispatchWitness,
  loadDispatchEffect,
} from "./dispatch-policy";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { reportPublicFailure, reportRuntimeDispatchFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  reviewPreviewHolds,
  reviewPreviewIdleTimeoutSeconds,
} from "@/server/engine/review-preview-hold";
import { wireCommandId } from "@/server/runtime/command-id";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import { effectRetryReset } from "./retry-state";
import {
  IDLE_TTL_STOP_REASON,
  idleProcessEligible,
  requestIdleParkRescheduleInTx,
} from "@/server/engine/idle-agent-park";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, runtimes, events, taskEffects, tasks, taskStates } from "@/server/db/schema";
import {
  purgeAgentSessionCommand,
  removeWorktreeCommand,
  sendRuntimeCommand,
  stopAgentCommand,
} from "@/server/runtime/commands";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import { CommandNotDispatchedError, authorityForRuntime } from "@/server/runtime/connection";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import type { TaskEffectRow } from "./claim";
import type { Tx } from "@/server/task-state/tx";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { runEffectOwnerTransaction } from "./settlement";
import { markDispatched, completeEffect } from "./lease";
import type { EffectHandlerContext, EffectHandlerResult } from "./routing";
import { runtimeStopPayloadSchema } from "./intents";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { dbNow } from "@/server/db/sql-clock";

/**
 * Re-evaluate task quiescence and deferred assignments after a confirmed validator stop,
 * then clean the workspace when the confirmed row is done with it.
 * Confirmation replay repeats all three when the validator emits no more signals.
 */
async function completeValidatorRecycleStop(
  db: AppDb,
  taskId: string,
  agentId: number,
  effectId: string,
): Promise<void> {
  if (await readTaskExecutionPaused(db, { taskId, agentId })) return;
  await handleTaskQuiescence(db, taskId);
  // A round admitted inside the armed window left its pass `queued` rather than
  // binding it to the incarnation this stop just buried. The generation it was
  // waiting for exists now, so hand it over before the next runtime pass.

  await promoteDeferredValidationPasses(db, agentId);
  // Last, after promotion: a pass handed to this validator takes it live, and
  // the re-read inside declines then. Disk hygiene never fails the stop.

  try {
    await cleanWorkspaceIfRetired(db, agentId, {
      commandId: wireCommandId(effectId, "recycle-workspace-clean"),
    });
  } catch (error) {
    console.warn(
      `[runtime-stop] workspace clean after validator recycle ${String(agentId)}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

class RuntimeStopLeaseLostError extends Error {
  constructor() {
    super("runtime_stop lease was lost before dispatch");
    this.name = "RuntimeStopLeaseLostError";
  }
}

class RuntimeStopOwnerStaleError extends Error {
  constructor() {
    super("runtime_stop owner or eligibility changed before dispatch");
    this.name = "RuntimeStopOwnerStaleError";
  }
}

async function confirmGoalAcceptanceFreezeFromExitInTransaction(
  tx: AppDbOrTx,
  input: {
    taskId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string | null;
    freezeToken: string;
  },
  proof: "exit" | "process_loss" = "exit",
): Promise<boolean> {
  const [owner] = await tx
    .select({
      state: agents.state,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      freezeToken: agents.goalAcceptanceFreezeToken,
      confirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt,
    })
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
    .for("update")
    .limit(1);
  if (
    owner?.runtimeId !== input.runtimeId ||
    owner.executionGeneration !== input.executionGeneration ||
    owner.turnIncarnationId !== input.spawnIncarnationId ||
    owner.freezeToken !== input.freezeToken ||
    owner.state !== "unknown"
  ) {
    return false;
  }
  const [exactExit] =
    proof === "process_loss"
      ? [{ id: "process_loss" }]
      : await tx
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, input.taskId),
              eq(events.agentId, input.agentId),
              eq(events.lifecycleSubjectKind, "agent"),
              eq(events.lifecycleAgentId, input.agentId),
              eq(events.eventType, "AgentLifecycleExited"),
              eq(events.source, "runtime"),
              sql`${events.payload}->>'runtimeId' = ${input.runtimeId}`,
              sql`(${events.payload}->>'executionGeneration')::integer = ${input.executionGeneration}`,
              input.spawnIncarnationId === null
                ? sql`${events.payload}->>'spawnIncarnationId' IS NULL`
                : sql`${events.payload}->>'spawnIncarnationId' = ${input.spawnIncarnationId}`,
              sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
            ),
          )
          .limit(1);
  if (!exactExit) return false;
  if (owner.confirmedAt !== null) return true;
  const [confirmed] = await tx
    .update(agents)
    .set({ goalAcceptanceFreezeStopConfirmedAt: dbNow() })
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.runtimeId, input.runtimeId),
        eq(agents.executionGeneration, input.executionGeneration),
        input.spawnIncarnationId === null
          ? isNull(agents.turnIncarnationId)
          : eq(agents.turnIncarnationId, input.spawnIncarnationId),
        eq(agents.goalAcceptanceFreezeToken, input.freezeToken),
        eq(agents.state, "unknown"),
        isNull(agents.goalAcceptanceFreezeStopConfirmedAt),
      ),
    )
    .returning({ id: agents.id });
  if (confirmed?.id === input.agentId) await requestDispatch(tx, input.runtimeId);
  return confirmed?.id === input.agentId;
}

/**
 * Confirm a goal-acceptance freeze whose stop the runtime lost together with
 * its target process, and settle that stop `succeeded`. The exact exit
 * confirms it when durable; otherwise the lost-command proof
 * (`engine/lost-runtime-commands.ts`) is the evidence the process is gone.
 * The caller holds the task, agent and effect locks and has re-checked that
 * proof on the locked effect.
 */
export async function confirmGoalAcceptanceFreezeFromLoss(
  tx: AppDbOrTx,
  input: Parameters<typeof confirmGoalAcceptanceFreezeFromExitInTransaction>[1] & {
    effectId: string;
  },
): Promise<boolean> {
  const confirmed =
    (await confirmGoalAcceptanceFreezeFromExitInTransaction(tx, input)) ||
    (await confirmGoalAcceptanceFreezeFromExitInTransaction(tx, input, "process_loss"));
  if (!confirmed) return false;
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
        eq(taskEffects.id, input.effectId),
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        inArray(taskEffects.state, ["leased", "ambiguous"]),
        eq(taskEffects.attemptState, "dispatched"),
        sql`${taskEffects.payload}->>'goalAcceptanceFreezeToken' = ${input.freezeToken}`,
      ),
    )
    .returning({ id: taskEffects.id });
  return settled !== undefined;
}

export async function confirmGoalAcceptanceFreezeFromExit(
  db: AppDbOrTx,
  input: Parameters<typeof confirmGoalAcceptanceFreezeFromExitInTransaction>[1],
): Promise<boolean> {
  return "$client" in db
    ? db.transaction((tx) => confirmGoalAcceptanceFreezeFromExitInTransaction(tx, input))
    : confirmGoalAcceptanceFreezeFromExitInTransaction(db, input);
}

/**
 * Confirm the exact exit and settle the freeze's stop atomically. The caller
 * may release the freeze after this returns true, so no stop obligation may
 * outlive it: exact exit settles the token's stop whether it is still
 * `pending` (retry gate, recovered lease), held by a lease, or `ambiguous`,
 * and revokes any lease. Returns true only once the stop is `succeeded`.
 */
export async function confirmGoalAcceptanceFreezeStop(
  db: AppDb,
  input: Parameters<typeof confirmGoalAcceptanceFreezeFromExitInTransaction>[1] & {
    effectId: string;
  },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const confirmed = await confirmGoalAcceptanceFreezeFromExitInTransaction(tx, input);
    if (!confirmed) return false;
    const stop = and(
      eq(taskEffects.id, input.effectId),
      eq(taskEffects.taskId, input.taskId),
      eq(taskEffects.effectKind, "runtime_stop"),
      eq(taskEffects.agentId, String(input.agentId)),
      eq(taskEffects.runtimeId, input.runtimeId),
      eq(taskEffects.executionGeneration, input.executionGeneration),
      input.spawnIncarnationId === null
        ? isNull(taskEffects.spawnIncarnationId)
        : eq(taskEffects.spawnIncarnationId, input.spawnIncarnationId),
      sql`${taskEffects.payload}->>'goalAcceptanceFreezeToken' = ${input.freezeToken}`,
    );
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
      .where(and(stop, inArray(taskEffects.state, ["pending", "leased", "ambiguous"])))
      .returning({ id: taskEffects.id });
    if (settled) return true;
    const [already] = await tx
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(and(stop, eq(taskEffects.state, "succeeded")))
      .limit(1);
    return already !== undefined;
  });
}

/**
 * A lost freeze stop, or a StopAgent the runtime answers `unknown agent`,
 * proves its exact process is gone. Project that loss the
 * way an exit does (state `unknown`, no pid) when the frozen owner still holds
 * the stopped incarnation in another state, such as errored on a quota.
 * Returns whether it projected, so the caller declares the `agents` source.
 */
export async function projectFrozenOwnerProcessLoss(
  tx: Tx,
  effect: TaskEffectRow,
  identity: {
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
    freezeToken: string;
  },
): Promise<boolean> {
  const agentId = Number(effect.agentId);
  const [owner] = await tx
    .select({
      state: agents.state,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      freezeToken: agents.goalAcceptanceFreezeToken,
      lastLifecycleEventId: agents.lastLifecycleEventId,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.taskId, effect.taskId)))
    .for("update")
    .limit(1);
  if (
    owner === undefined ||
    owner.state === "unknown" ||
    owner.lastLifecycleEventId === null ||
    owner.runtimeId !== identity.runtimeId ||
    owner.executionGeneration !== identity.executionGeneration ||
    owner.turnIncarnationId !== identity.spawnIncarnationId ||
    owner.freezeToken !== identity.freezeToken
  ) {
    return false;
  }

  await appendAndProjectAgentLifecycle<undefined>(tx, {
    taskId: effect.taskId,
    agentId,
    dedupeKey: `lost-freeze-stop:${effect.id}:${identity.spawnIncarnationId}`,
    previousLifecycleEventId: owner.lastLifecycleEventId,
    source: "agent",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleDisconnected",
      agentId,
      runtimeId: identity.runtimeId,
      executionGeneration: identity.executionGeneration,
      spawnIncarnationId: identity.spawnIncarnationId,
      state: "unknown",
      runtimeObservedAt: new Date().toISOString(),
    },
    lockOwners: () => Promise.resolve(),
    onApplied: () => Promise.resolve({ value: undefined, taskViewsChanged: true }),
  });
  return true;
}

/** Dispatch one generation-bound StopAgent using the currently durable session. */
async function runStopBoundary(
  db: AppDb,
  authority: SessionAuthority,
  effect: TaskEffectRow,
  leaseToken: string,
  now?: Date,
  dispatch?: () => void,
  recordDispatch = true,
  deletion?: InvalidationOwner,
  listingId?: string | null,
): Promise<void> {
  const payload = runtimeStopPayloadSchema.parse(effect.payload);
  const runtimeId = effect.runtimeId;
  if (runtimeId === null || effect.executionGeneration === null)
    throw new RuntimeStopOwnerStaleError();
  const executionGeneration = effect.executionGeneration;
  const spawnIncarnationId = effect.spawnIncarnationId;
  const idleRest = "idleRest" in payload ? payload.idleRest : undefined;
  const abandonedDreamShutdown =
    "abandonedDreamShutdown" in payload ? payload.abandonedDreamShutdown : undefined;
  const workspaceRetention =
    "workspaceRetention" in payload ? payload.workspaceRetention : undefined;
  const goalAcceptanceFreezeToken =
    "goalAcceptanceFreezeToken" in payload ? payload.goalAcceptanceFreezeToken : undefined;
  const invalidationCleanup =
    "executionInvalidationCleanup" in payload ? payload.executionInvalidationCleanup : undefined;
  const agentId = Number(effect.agentId);
  const taskPause = isTaskPauseStopPayload(effect.payload);

  await db.transaction(async (tx) => {
    await authority.assertHeld(tx);
    if (
      invalidationCleanup &&
      !(await workspaceDispatchAllowed(tx, effect.taskId, agentId, deletion))
    )
      throw new CommandNotDispatchedError("Workspace deletion ownership changed");
    const [idleRuntime] = idleRest
      ? await tx
          .select({ timeoutSeconds: runtimes.agentIdleTimeoutSeconds })
          .from(runtimes)
          .where(eq(runtimes.id, runtimeId))
          .for("share")
      : [];
    if (idleRest && !idleRuntime) throw new RuntimeStopOwnerStaleError();
    const [lockedTask] = await tx
      .select({ id: tasks.id, runDevServer: tasks.runDevServer })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId))
      .for(TASK_ROW_LOCK);
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, effect.taskId))
      .for("update")
      .limit(1);
    if (
      invalidationCleanup &&
      (listingId === undefined || ((await readStopListing(tx, effect))?.id ?? null) !== listingId)
    )
      throw new CommandNotDispatchedError("Invalidation listing changed");
    // The policy can load its effect before a snapshot joins the lease.
    // Under the task lock distinguish that retry from a foreign path.
    if (invalidationCleanup) {
      const [current] = await tx
        .select({ result: taskEffects.result })
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      if (
        !current ||
        invalidationProgress(current)?.witness?.eventId !==
          invalidationProgress(effect)?.witness?.eventId
      )
        throw new CommandNotDispatchedError("Invalidation witness changed");
    }
    const [owner] = await tx
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.id, agentId),
          eq(agents.taskId, effect.taskId),
          taskPause ? undefined : eq(agents.runtimeId, runtimeId),
          taskPause
            ? undefined
            : eq(
                agents.executionGeneration,
                invalidationCleanup?.supersedingExecutionGeneration ?? executionGeneration,
              ),
          taskPause
            ? undefined
            : spawnIncarnationId === null
              ? isNull(agents.turnIncarnationId)
              : eq(agents.turnIncarnationId, spawnIncarnationId),
          workspaceRetention === undefined
            ? undefined
            : eq(agents.worktreePath, workspaceRetention.worktreePath),
          invalidationCleanup === undefined
            ? undefined
            : and(
                eq(agents.errorType, "execution_repo_invalidated"),
                eq(
                  agents.worktreePath,
                  invalidationProgress(effect)?.witness?.worktreePath ??
                    invalidationCleanup.worktreePath,
                ),
              ),
          goalAcceptanceFreezeToken === undefined
            ? undefined
            : eq(agents.goalAcceptanceFreezeToken, goalAcceptanceFreezeToken),
        ),
      )
      .limit(1)
      .for("update");
    if (owner === undefined) throw new RuntimeStopOwnerStaleError();
    if (
      !taskPause &&
      state?.phase !== "closed" &&
      !invalidationCleanup &&
      !goalAcceptanceFreezeToken &&
      (await readTaskExecutionPaused(tx, { taskId: effect.taskId, agentId }))
    )
      throw new TaskExecutionPausedBeforeDispatchError();
    if (
      "manualReplacement" in payload &&
      payload.manualReplacement &&
      owner.stopReason !== `manual_replacement:${effect.id}`
    )
      throw new RuntimeStopOwnerStaleError();
    if (
      idleRest &&
      (state?.phase === "closed" ||
        owner.stopReason !== IDLE_TTL_STOP_REASON ||
        owner.intentionalStopAt?.toISOString() !== idleRest.requestedAt ||
        owner.runtimeIdleSince?.toISOString() !== idleRest.idleSince ||
        owner.turnEpoch !== idleRest.turnEpoch ||
        !idleRuntime ||
        !idleProcessEligible(
          { ...owner, intentionalStopAt: null },
          effect.dispatchedAt === null
            ? reviewPreviewIdleTimeoutSeconds(
                idleRuntime.timeoutSeconds,
                lockedTask !== undefined &&
                  state !== undefined &&
                  reviewPreviewHolds(lockedTask, state, owner),
              )
            : null,
          now ?? new Date(),
          () => true,
          idleRest.eligibilityAt === undefined ? undefined : new Date(idleRest.eligibilityAt),
        ))
    ) {
      throw new RuntimeStopOwnerStaleError();
    }
    if (
      abandonedDreamShutdown &&
      (owner.shutdownRequestedAt?.toISOString() !== abandonedDreamShutdown.shutdownRequestedAt ||
        owner.dreamingRequestedAt !== null)
    ) {
      throw new RuntimeStopOwnerStaleError();
    }
    const locked = await lockEffectLeaseForSend(tx, { id: effect.id, leaseToken });
    if (locked.outcome !== "applied") throw new RuntimeStopLeaseLostError();
    if (
      invalidationCleanup &&
      !recordDispatch &&
      (listingId === undefined ||
        !hasInvalidationStopProof(invalidationProgress(locked.effect), listingId))
    )
      throw new CommandNotDispatchedError("Invalidation stop proof changed");
    if (recordDispatch) {
      const result = await markDispatched(
        tx,
        { id: effect.id, leaseToken },
        { runtimeId: authority.runtimeId, connectionSeq: authority.activeConnectionSeq },
      );
      if (result.outcome === "lost_lease") throw new RuntimeStopLeaseLostError();
      if (invalidationCleanup) {
        const progress = invalidationProgress(result.effect);
        await tx
          .update(taskEffects)
          .set({
            result: {
              invalidation: {
                ...(progress?.witness ? { witness: progress.witness } : {}),
                dispatchedWitnessId: progress?.witness?.eventId ?? null,
                dispatchedListingId: listingId,
              },
            },
          })
          .where(eq(taskEffects.id, effect.id));
      }
    }
    if (deletion && "token" in deletion && !(await deletionLeaseLive(tx, deletion)))
      throw new CommandNotDispatchedError("Deletion lease expired");
    dispatch?.();
  });
}
const runtimeStopPolicyArgs = effectDispatchWitnessSchema.extend({
  now: z.date().optional(),
  cleanup: z.boolean().optional(),
  deletion: invalidationOwnerSchema.optional(),
  liveEventId: z.string().optional(),
});

async function dispatchRuntimeStop(
  { db, authority }: { db: AppDb; authority: SessionAuthority },
  args: z.infer<typeof runtimeStopPolicyArgs> & { listingId?: string | null },
  dispatch?: () => void,
) {
  return withUnsentDispatchContention(
    "runtime stop policy",
    async (send) => {
      const effect = await loadDispatchEffect(db, args);
      if (invalidationProgress(effect)?.witness?.eventId !== args.liveEventId)
        throw new CommandNotDispatchedError("Invalidation witness changed");
      await runStopBoundary(
        db,
        authority,
        effect,
        args.leaseToken,
        args.now,
        send,
        args.cleanup !== true,
        args.deletion,
        args.listingId,
      );
    },
    dispatch,
  );
}

const runtimeStopPolicy = defineDispatchPolicy(
  "runtime-stop",
  runtimeStopPolicyArgs,
  dispatchRuntimeStop,
);
const invalidationStopPolicy = defineDispatchPolicy(
  "invalidation-runtime-stop",
  runtimeStopPolicyArgs.extend({ listingId: z.string().nullable() }),
  dispatchRuntimeStop,
);
registerRuntimePolicyError("RuntimeStopOwnerStaleError", RuntimeStopOwnerStaleError.prototype);
registerRuntimePolicyError("RuntimeStopLeaseLostError", RuntimeStopLeaseLostError.prototype);

export async function handleRuntimeStopEffect(
  db: AppDb,
  effect: TaskEffectRow,
  context?: EffectHandlerContext,
): Promise<EffectHandlerResult> {
  const witness = context?.sendWitness ?? createSendWitness();
  try {
    if (
      effect.effectKind !== "runtime_stop" ||
      effect.runtimeId === null ||
      effect.agentId === null ||
      effect.executionGeneration === null
    ) {
      return { outcome: "compensated", error: "runtime_stop effect is missing owner identity" };
    }
    const payload = runtimeStopPayloadSchema.parse(effect.payload);
    const runtimeId = effect.runtimeId;
    const executionGeneration = effect.executionGeneration;
    const spawnIncarnationId = effect.spawnIncarnationId;
    const idleRest = "idleRest" in payload ? payload.idleRest : undefined;
    const abandonedDreamShutdown =
      "abandonedDreamShutdown" in payload ? payload.abandonedDreamShutdown : undefined;
    const validatorRecycleToken =
      "validatorRecycleToken" in payload ? payload.validatorRecycleToken : undefined;
    const goalAcceptanceFreezeToken =
      "goalAcceptanceFreezeToken" in payload ? payload.goalAcceptanceFreezeToken : undefined;
    const invalidationCleanup =
      "executionInvalidationCleanup" in payload ? payload.executionInvalidationCleanup : undefined;
    const agentId = Number(effect.agentId);
    if (!Number.isSafeInteger(agentId) || agentId <= 0 || String(agentId) !== effect.agentId) {
      return { outcome: "compensated", error: "runtime_stop effect has an invalid agent id" };
    }

    if (!isTaskPauseStopPayload(effect.payload)) {
      const held = await holdTeardownForClosureReviewDream(db, effect);
      if (held !== null) return held;
    }
    if (validatorRecycleToken !== undefined) {
      const [owner] = await db
        .select({
          executionGeneration: agents.executionGeneration,
          turnIncarnationId: agents.turnIncarnationId,
          validatorRecycleToken: agents.validatorRecycleToken,
          validatorRecycleStopConfirmedAt: agents.validatorRecycleStopConfirmedAt,
        })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.taskId, effect.taskId)))
        .limit(1);
      if (
        owner?.validatorRecycleToken === validatorRecycleToken &&
        owner.validatorRecycleStopConfirmedAt !== null &&
        owner.executionGeneration === effect.executionGeneration + 1 &&
        owner.turnIncarnationId === effect.spawnIncarnationId
      ) {
        // Replay of a confirmed stop. The row is already terminal, but this path
        // is also the one a crash between the confirmation and the effect's
        // settlement comes back through, and that crash may have eaten the
        // quiescence kick. Repeat it — idempotent — and refuse to settle if it
        // fails, so the retry keeps ownership of the repair.
        try {
          await completeValidatorRecycleStop(db, effect.taskId, agentId, effect.id);
        } catch (error) {
          return {
            outcome: "retryable",
            error: reportPublicFailure(error, "runtime-stop"),
          };
        }
        return { outcome: "succeeded" };
      }
    }
    if (goalAcceptanceFreezeToken !== undefined) {
      if (
        await confirmGoalAcceptanceFreezeFromExit(db, {
          taskId: effect.taskId,
          agentId,
          runtimeId,
          executionGeneration,
          spawnIncarnationId,
          freezeToken: goalAcceptanceFreezeToken,
        })
      ) {
        return { outcome: "succeeded" };
      }
    }
    let authority;
    try {
      authority = authorityForRuntime(effect.runtimeId);
    } catch (error) {
      return {
        outcome: "retryable",
        error: reportPublicFailure(error, "runtime-stop"),
      };
    }
    if (!authority) {
      return isTaskPauseStopPayload(effect.payload)
        ? { outcome: "waiting", reason: "Task pause stop waits for runtime evidence" }
        : {
            outcome: "retryable",
            error: `Runtime not connected before stop dispatch: ${effect.runtimeId}`,
          };
    }
    if (effect.leaseToken === null) return { outcome: "lost_lease" };
    const leaseToken = effect.leaseToken;

    const live = invalidationCleanup ? invalidationProgress(effect)?.witness : undefined;
    const cleanupGeneration = live?.executionGeneration ?? executionGeneration;
    const listing = invalidationCleanup ? await readStopListing(db, effect) : null;
    const listingId = listing?.id ?? null;
    const listedGeneration =
      listing?.payload &&
      typeof listing.payload === "object" &&
      "executionGeneration" in listing.payload
        ? listing.payload.executionGeneration
        : undefined;
    const stopGeneration =
      typeof listedGeneration === "number" &&
      (listedGeneration === executionGeneration ||
        listedGeneration === invalidationCleanup?.supersedingExecutionGeneration)
        ? listedGeneration
        : cleanupGeneration;
    const skipStop =
      invalidationCleanup !== undefined &&
      hasInvalidationStopProof(invalidationProgress(effect), listingId);
    const stopCommandId = wireCommandId(
      effect.id,
      ...(live ? ["live-stop"] : []),
      ...(listingId === null ? [] : [listingId]),
    );
    const stopArgs = {
      ...effectDispatchWitness(effect),
      now: context?.now,
      liveEventId: live?.eventId,
      deletion: context?.workspaceDeletion,
    };
    const stopFence = invalidationCleanup
      ? invalidationStopPolicy.fence({ db, authority }, { ...stopArgs, listingId })
      : runtimeStopPolicy.fence({ db, authority }, stopArgs);
    const observeSend = (fence: typeof stopFence) =>
      Object.assign(
        (dispatch: () => void) =>
          withUnsentDispatchContention(
            "runtime stop fence",
            async (send) => {
              if (send) await fence(send);
            },
            dispatch,
            witness,
          ),
        { policy: fence.policy },
      );
    const localStopFence = observeSend(stopFence);
    const stopBefore = runtimeStopPolicy.before({ db, authority }, stopArgs);
    const localStopBefore = Object.assign(
      async () => {
        await stopBefore();
        // This hook cannot observe the subsequent send; after success stay conservative.
        witness.sendStarted = true;
      },
      { policy: stopBefore.policy },
    );
    let stopAccepted = false;
    let runtimeAbsent = false;
    try {
      if (!skipStop) {
        try {
          if (spawnIncarnationId === null) {
            return {
              outcome: "retryable",
              error: "Cannot stop a process without an exact spawn incarnation",
            };
          }
          const command = stopAgentCommand(
            effect.agentId,
            payload.reason,
            true,
            stopGeneration,
            spawnIncarnationId,
          );
          if (
            isTaskPauseStopPayload(effect.payload) ||
            idleRest ||
            abandonedDreamShutdown ||
            ("manualReplacement" in payload && payload.manualReplacement)
          ) {
            await sendRuntimeCommand(
              effect.runtimeId,
              command,
              undefined,
              authority,
              wireCommandId(effect.id),
              undefined,
              localStopFence,
            );
          } else {
            await sendRuntimeCommand(
              effect.runtimeId,
              command,
              undefined,
              authority,
              stopCommandId,
              invalidationCleanup ? undefined : localStopBefore,
              invalidationCleanup ? localStopFence : undefined,
            );
          }
        } catch (error) {
          // The runtime answers exactly `unknown agent: <id>` only when it holds no
          // live or spawning record of the agent: there is no process left, so the
          // stop has achieved its goal and each kind continues as after an accepted
          // ACK. A recycle confirms against its own token; every other kind must
          // still name the row's exact owner. A changed owner and every other
          // rejection keep failing.
          const unknownAgent =
            error instanceof CommandAckRejectedError &&
            error.ackError === `unknown agent: ${effect.agentId}`;
          const exactOwner =
            (unknownAgent && isTaskPauseStopPayload(effect.payload)) ||
            (unknownAgent &&
              validatorRecycleToken === undefined &&
              (await authority.runFenced(db, async (tx) => {
                const [owner] = await tx
                  .select({ id: agents.id })
                  .from(agents)
                  .where(
                    and(
                      eq(agents.id, agentId),
                      eq(agents.taskId, effect.taskId),
                      eq(agents.runtimeId, runtimeId),
                      eq(
                        agents.executionGeneration,
                        invalidationCleanup?.supersedingExecutionGeneration ?? executionGeneration,
                      ),
                      spawnIncarnationId === null
                        ? isNull(agents.turnIncarnationId)
                        : eq(agents.turnIncarnationId, spawnIncarnationId),
                      invalidationCleanup === undefined
                        ? undefined
                        : eq(agents.errorType, "execution_repo_invalidated"),
                    ),
                  )
                  .limit(1);
                return owner !== undefined;
              })));
          if (!unknownAgent || (validatorRecycleToken === undefined && !exactOwner)) {
            throw error;
          }
          runtimeAbsent = true;
        }
        witness.sendStarted = true;
        stopAccepted = true;
      }
      if (isTaskPauseStopPayload(effect.payload)) {
        if (runtimeAbsent) {
          await runTaskPauseEffectTransaction(
            db,
            effect,
            (tx) =>
              projectTaskPauseProcessAbsence(tx, effect, {
                kind: "absent",
                id: `stop-notfound:${effect.id}:${String(authority.activeConnectionSeq)}`,
              }),
            authority,
          );
          return { outcome: "already_settled" };
        }
        return {
          outcome: "ambiguous",
          detail: {
            kind: "stop_dispatch_outcome_unresolved",
            summary: "Task pause stop accepted; exact process exit or absence is still required",
            context: { stopEffectId: effect.id },
          },
        };
      }
      if ("manualReplacement" in payload && payload.manualReplacement) {
        const continuationId = await confirmManualAgentReplacementStop(db, effect, { leaseToken });
        if (!continuationId) return { outcome: "lost_lease" };

        await runEffectSweep(db, {
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          effectIds: [continuationId],
          limit: 1,
        });
        return { outcome: "settled" };
      }
      if (invalidationCleanup !== undefined) {
        if (spawnIncarnationId === null) return { outcome: "lost_lease" };
        if (!skipStop) {
          const accepted = await authority.runFenced(db, async (tx) => {
            await tx
              .update(taskEffects)
              .set({
                result: {
                  invalidation: {
                    ...(live ? { witness: live } : {}),
                    dispatchedWitnessId: live?.eventId ?? null,
                    dispatchedListingId: listingId,
                    stopAccepted: true,
                    stopListingId: listingId,
                  },
                },
              })
              .where(
                and(
                  eq(taskEffects.id, effect.id),
                  eq(taskEffects.state, "leased"),
                  eq(taskEffects.leaseToken, leaseToken),
                  sql`${taskEffects.result} #>> '{invalidation,witness,eventId}' IS NOT DISTINCT FROM ${live?.eventId ?? null}::text`,
                  sql`(${taskEffects.result} #>> '{invalidation,stopAccepted}') IS DISTINCT FROM 'true'`,
                ),
              );
            return true;
          });
          if (accepted !== true)
            return { outcome: "waiting", reason: "Invalidation stop authority changed" };
        }
        const cleanupFence = observeSend(
          invalidationStopPolicy.fence(
            { db, authority },
            { ...stopArgs, cleanup: true, listingId },
          ),
        );
        const sendCleanup = async (
          command: Parameters<typeof sendRuntimeCommand>[1],
          commandId: ReturnType<typeof wireCommandId>,
        ) => {
          await sendRuntimeCommand(
            runtimeId,
            command,
            undefined,
            authority,
            commandId,
            undefined,
            cleanupFence,
          );
          // A relay runs the synchronous send callback beside the remote socket.
          witness.sendStarted = true;
        };
        try {
          const repository = invalidationCleanup.verifiedOwner
            ? verifiedGitRepositorySchema.parse({
                repoUrl: invalidationCleanup.repoUrl,
                verifiedOwner: invalidationCleanup.verifiedOwner,
              })
            : undefined;
          if (
            invalidationCleanup.worktreePath !== "" &&
            live?.worktreePath !== invalidationCleanup.worktreePath
          )
            await sendCleanup(
              removeWorktreeCommand(repository, invalidationCleanup.worktreePath, {
                agentId: effect.agentId,
                executionGeneration,
                spawnIncarnationId,
              }),
              wireCommandId(effect.id, "remove-worktree"),
            );
          if (live) {
            await sendCleanup(
              removeWorktreeCommand(repository, live.worktreePath, {
                agentId: effect.agentId,
                executionGeneration: cleanupGeneration,
                spawnIncarnationId,
              }),
              wireCommandId(effect.id, "live-remove"),
            );
          }
          if (invalidationCleanup.purgeSession) {
            await sendCleanup(
              purgeAgentSessionCommand({
                agentId: effect.agentId,
                taskId: effect.taskId,
                executionGeneration: cleanupGeneration,
                spawnIncarnationId,
                worktreePath: live?.worktreePath ?? invalidationCleanup.worktreePath,
                repoUrl:
                  invalidationCleanup.verifiedOwner || invalidationCleanup.worktreePath
                    ? invalidationCleanup.repoUrl
                    : null,
                verifiedOwner: invalidationCleanup.verifiedOwner,
              }),
              wireCommandId(effect.id, live ? "live-purge" : "purge-session"),
            );
          }
        } catch (error) {
          if (
            error instanceof RuntimeStopOwnerStaleError ||
            error instanceof UnsentDispatchContentionError
          )
            throw error;
          if (
            error instanceof CommandNotDispatchedError ||
            (error instanceof SessionSupersededError && !isCommandAckLostError(error))
          )
            return { outcome: "waiting", reason: "Invalidation cleanup awaits dispatch authority" };
          if (error instanceof RuntimeStopLeaseLostError) return { outcome: "lost_lease" };
          if (
            error instanceof CommandAckRejectedError &&
            error.errorCode === "cleanup_permission_denied"
          )
            return {
              outcome: "compensated",
              error: `${CLEANUP_PERMISSION_DENIED_PREFIX}${error.ackError}`,
            };
          // Both subcommands have stable identities and runtime receipts. Do not
          // resolve an uncertain purge from StopAgent ACK/exit evidence.
          return {
            outcome: "retryable",
            error: reportRuntimeDispatchFailure(error, "runtime-stop"),
          };
        }

        const settled = await authority.runFenced(db, async (tx) => {
          if ("$client" in tx) throw new Error("Invalidation settlement requires a transaction");
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, effect.taskId))
            .for(TASK_ROW_LOCK);
          if (((await readStopListing(tx, effect))?.id ?? null) !== listingId) return "waiting";
          const [owner] = await tx
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.taskId, effect.taskId), eq(agents.id, agentId)))
            .for("update");
          if (!owner) return false;
          const locked = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
          if (locked.outcome !== "applied") throw new RuntimeStopLeaseLostError();
          const progress = invalidationProgress(locked.effect);
          if (
            !hasInvalidationStopProof(progress, listingId) ||
            progress?.witness?.eventId !== live?.eventId
          )
            return "waiting";
          const projected = await tx
            .update(agents)
            .set({
              worktreePath: "",
              ...(invalidationCleanup.purgeSession
                ? {
                    sessionId: null,
                    sessionProvisional: false,
                    promptSnapshot: null,
                    promptSnapshotFingerprint: null,
                  }
                : {}),
            })
            .where(
              and(
                eq(agents.id, agentId),
                eq(agents.taskId, effect.taskId),
                eq(agents.runtimeId, runtimeId),
                eq(agents.executionGeneration, invalidationCleanup.supersedingExecutionGeneration),
                eq(agents.turnIncarnationId, spawnIncarnationId),
                eq(agents.errorType, "execution_repo_invalidated"),
                eq(agents.worktreePath, live?.worktreePath ?? invalidationCleanup.worktreePath),
              ),
            )
            .returning({ id: agents.id });
          if (projected.length !== 1) return false;
          // Commit the projection and its durable receipt together. A lost
          // lease must leave the original path available to the next retry.
          if ((await completeEffect(tx, { id: effect.id, leaseToken })).outcome === "lost_lease")
            throw new RuntimeStopLeaseLostError();
          return true;
        });
        if (settled === "waiting" || settled === undefined)
          return { outcome: "waiting", reason: "Invalidation stop proof or authority changed" };
        return settled
          ? { outcome: "settled" }
          : {
              outcome: "retryable",
              error: "Execution invalidation cleanup owner changed before settlement",
            };
      }
      if (validatorRecycleToken !== undefined) {
        // The generation bump and terminal owner update are one boundary write.
        //
        // Both halves matter. The bump alone leaves whatever the doomed process
        // reported during the armed window durable — the recycle projected the
        // row terminal, but a live-state report that landed before the bump had
        // already overwritten it, and after the bump nothing from that process
        // can correct it. And a row repaired without its projection is a task
        // still holding `activity: working`, which is the shape that blocks
        // `park_for_review`.
        let confirmed;
        try {
          confirmed = await authority.runFenced(db, (tx) =>
            confirmValidatorRecycleStop(tx, effect, {
              leaseToken: effect.leaseToken ?? undefined,
            }),
          );
        } catch (error) {
          // Retry a lost owner CAS as a race while preserving the stop owner.
          if (!(error instanceof TaskOwnerMutationConflictError)) throw error;
          confirmed = null;
        }
        if (confirmed === "superseded") return { outcome: "succeeded" };
        if (confirmed !== "confirmed" && confirmed !== "already_confirmed") {
          return {
            outcome: "ambiguous",
            detail: {
              kind: "runtime_owner_changed_during_dispatch",
              summary: "validator recycle stop was accepted after its generation owner changed",
              context: {
                runtimeId: effect.runtimeId,
                agentId: effect.agentId,
                executionGeneration: effect.executionGeneration,
                spawnIncarnationId,
                validatorRecycleToken,
              },
            },
          };
        }
        try {
          await completeValidatorRecycleStop(db, effect.taskId, agentId, effect.id);
        } catch (error) {
          return {
            outcome: "retryable",
            error: reportPublicFailure(error, "runtime-stop"),
          };
        }
      }
      if (goalAcceptanceFreezeToken !== undefined) {
        const freezeToken = goalAcceptanceFreezeToken;
        const identity = {
          taskId: effect.taskId,
          agentId,
          runtimeId,
          executionGeneration,
          spawnIncarnationId,
          freezeToken,
        };
        // An absent agent never reports an exit, so the absence ACK is the
        // process-loss proof: project the exact owner's loss and confirm from it.
        const confirmed = runtimeAbsent
          ? await runEffectOwnerTransaction(
              db,
              effect,
              async (tx) => {
                await lockLifecycleTaskPrefix(tx, effect.taskId);
                if (spawnIncarnationId !== null)
                  await projectFrozenOwnerProcessLoss(tx, effect, {
                    runtimeId,
                    executionGeneration,
                    spawnIncarnationId,
                    freezeToken,
                  });
                return confirmGoalAcceptanceFreezeFromExitInTransaction(
                  tx,
                  identity,
                  "process_loss",
                );
              },
              { sources: ["agents"] },
            )
          : await authority.runFenced(db, (tx) =>
              confirmGoalAcceptanceFreezeFromExitInTransaction(tx, identity),
            );
        if (!confirmed) {
          return {
            outcome: "ambiguous",
            detail: {
              kind: "stop_dispatch_outcome_unresolved",
              summary: "goal acceptance freeze is waiting for exact runtime exit evidence",
              context: {
                runtimeId: effect.runtimeId,
                agentId: effect.agentId,
                executionGeneration: effect.executionGeneration,
                spawnIncarnationId,
                goalAcceptanceFreezeToken: freezeToken,
              },
            },
          };
        }
      }
      if (runtimeAbsent && "conversationRolloverId" in payload) {
        const settled = await authority.runFenced(db, (tx) =>
          completeEffect(tx, { id: effect.id, leaseToken }, undefined, {
            kind: "runtime_stop",
            value: { conversationStopConfirmed: true },
          }),
        );
        return !settled || settled.outcome === "lost_lease"
          ? { outcome: "lost_lease" }
          : { outcome: "settled" };
      }
      return { outcome: "succeeded" };
    } catch (error) {
      if (
        error instanceof Error &&
        classifyUnsentContention(error, { witness, claimedDispatchedAt: effect.dispatchedAt })
      )
        return {
          outcome: "contention_waiting",
          site: describeLockContention(error, "runtime stop dispatch"),
        };
      if (error instanceof Error && witness.sendStarted && isLockContention(error))
        return {
          outcome: "ambiguous",
          detail: {
            kind: "dispatch_outcome_unresolved",
            summary: "Runtime command was invoked before owner contention",
            context: { effectId: effect.id },
          },
        };
      if (error instanceof RuntimeStopLeaseLostError) return { outcome: "lost_lease" };
      if (
        invalidationCleanup &&
        (error instanceof CommandNotDispatchedError ||
          (error instanceof SessionSupersededError && !isCommandAckLostError(error)))
      )
        return { outcome: "waiting", reason: "Invalidation awaits dispatch authority" };
      if (error instanceof TaskExecutionPausedBeforeDispatchError)
        return { outcome: "waiting", reason: "Task paused by user" };
      if (isTaskPauseStopPayload(effect.payload)) {
        if (
          error instanceof CommandNotDispatchedError ||
          error instanceof SessionSupersededError ||
          error instanceof RuntimeStopOwnerStaleError
        ) {
          return { outcome: "waiting", reason: "Task pause stop awaits exact runtime evidence" };
        }
        return {
          outcome: "ambiguous",
          detail: {
            kind: "stop_dispatch_outcome_unresolved",
            summary: reportPublicFailure(error, "runtime-stop"),
            context: {
              runtimeId,
              agentId: effect.agentId,
              executionGeneration,
              spawnIncarnationId,
              commandId: effect.id,
            },
          },
        };
      }
      if (error instanceof RuntimeStopOwnerStaleError) {
        console.warn("[runtime-stop] stale owner", { effectId: effect.id, reason: error.message });
        if (idleRest) {
          await db.transaction(async (tx) => {
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, effect.taskId))
              .for(TASK_ROW_LOCK);
            await tx
              .select({ taskId: taskStates.taskId })
              .from(taskStates)
              .where(eq(taskStates.taskId, effect.taskId))
              .for("update");
            const [owner] = await tx
              .select()
              .from(agents)
              .where(eq(agents.id, agentId))
              .for("update")
              .limit(1);
            const [cancelled] = await tx
              .update(taskEffects)
              .set({
                state: "dead",
                leaseToken: null,
                leaseExpiresAt: null,
                lastError: error.message,
                updatedAt: dbNow(),
              })
              .where(
                and(
                  eq(taskEffects.id, effect.id),
                  eq(taskEffects.leaseToken, leaseToken),
                  isNull(taskEffects.dispatchedAt),
                ),
              )
              .returning({ id: taskEffects.id });
            if (
              cancelled &&
              owner?.runtimeId === runtimeId &&
              owner.executionGeneration === executionGeneration &&
              owner.turnIncarnationId === spawnIncarnationId &&
              owner.stopReason === IDLE_TTL_STOP_REASON &&
              owner.intentionalStopAt?.toISOString() === idleRest.requestedAt
            ) {
              // This transaction records a proven-unsent cancellation; process fields remain unchanged.
              // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary
              await tx
                .update(agents)
                .set({
                  intentionalStopAt: null,
                  stopReason: null,
                  ...strandedRepairEpisodeValues({ intentionalStopAt: null }),
                })
                .where(eq(agents.id, agentId));
              await requestIdleParkRescheduleInTx(tx, runtimeId);
            }
          });
        }
        return { outcome: "compensated", error: error.message };
      }
      if (stopAccepted && "manualReplacement" in payload && payload.manualReplacement) {
        return {
          outcome: "ambiguous",
          detail: {
            kind: "stop_dispatch_outcome_unresolved",
            summary: "Accepted manual replacement stop is waiting for durable confirmation",
            context: { stopEffectId: effect.id },
          },
        };
      }
      if (
        error instanceof Error &&
        isCommandAckLostError(error) &&
        validatorRecycleToken !== undefined
      ) {
        const confirmed = await authority.runFenced(db, (tx) =>
          confirmValidatorRecycleStop(tx, effect, {
            leaseToken: effect.leaseToken ?? undefined,
            requireConfirmed: true,
          }),
        );
        if (confirmed === "superseded") return { outcome: "succeeded" };
        if (confirmed === "already_confirmed") {
          try {
            await completeValidatorRecycleStop(db, effect.taskId, agentId, effect.id);
            return { outcome: "succeeded" };
          } catch (continuationError) {
            return {
              outcome: "retryable",
              error: reportPublicFailure(continuationError, "runtime-stop"),
            };
          }
        }
      }
      if (error instanceof Error && isCommandAckLostError(error)) {
        return {
          outcome: "ambiguous",
          detail: {
            kind: "stop_dispatch_outcome_unresolved",
            summary: reportRuntimeDispatchFailure(error, "runtime-stop"),
            context: {
              runtimeId: effect.runtimeId,
              agentId: effect.agentId,
              executionGeneration: effect.executionGeneration,
              spawnIncarnationId,
              commandId: stopCommandId,
            },
          },
        };
      }
      if (error instanceof CommandNotDispatchedError || error instanceof SessionSupersededError) {
        return { outcome: "retryable", error: reportRuntimeDispatchFailure(error, "runtime-stop") };
      }
      if (
        error instanceof CommandAckRejectedError &&
        "manualReplacement" in payload &&
        payload.manualReplacement
      ) {
        await rejectManualAgentReplacementStop(db, effect);
      }
      return {
        outcome: "compensated",
        error: reportPublicFailure(error, "runtime-stop"),
      };
    }
  } catch (error) {
    if (
      error instanceof Error &&
      classifyUnsentContention(error, { witness, claimedDispatchedAt: effect.dispatchedAt })
    )
      return {
        outcome: "contention_waiting",
        site: describeLockContention(error, "runtime stop preparation"),
      };
    throw error;
  }
}
