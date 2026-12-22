import { invalidationStopShouldResume } from "./stop-journal";
import type { ChatFailureNotice, StoredFailureNotice } from "@/server/engine/chat-failure-events";
import { describeLockContention } from "@/server/db/error";
import { deferEffectForContention } from "./lease";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { createSendWitness, classifyUnsentContention } from "./lock-contention";
import { settleTaskResumeStartFailure } from "@/server/runtime/task-pause";
import { ExternalEffectLeaseLostError } from "./external";
import {
  externalFailureFromError,
  ExternalAdmissionSupersededError,
  clearExternalFailureCause,
  type ExternalFailureReport,
} from "@/server/external-failure";
import { settleRequestSpawnChildFailure } from "@/server/engine/spawn-repair";
import { withSchedulerAdmission } from "@/server/scheduler/admission-context";
import { settleLostRuntimeCommands } from "@/server/engine/lost-runtime-commands";
import { withProviderEffectDispatch } from "./provider-dispatch";
/**
 * One generic effect sweep. Production registration is only an optimization;
 * database leases remain the multi-instance correctness boundary.
 */
import {
  invalidationProgress,
  type SpawnFailureMarker,
} from "@/server/engine/agent-execution-repo";
import type { Tx } from "@/server/task-state/tx";
import { reportPublicFailure } from "@/server/public-error";
import type { TaskEffectKind } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import type { SchedulerAdmissionHooks } from "@/server/scheduler/admission-context";
import { eq } from "drizzle-orm";
import { tasks } from "@/server/db/schema";
import {
  leaseEffects,
  prepareEffectClaims,
  type ClaimedTaskEffect,
  type TaskEffectRow,
  type ClaimEffectsOptions,
} from "./claim";
import { settleRejectedFirstStart } from "./first-start-finalization";
import {
  completeEffect,
  failEffect,
  deferEffectForRuntime,
  killEffect,
  lockActiveEffectLeaseForCommit,
  type LeaseMutationResult,
  markAmbiguous,
  markDispatched,
  requiresRuntimeOwnerReconciliation,
  type RuntimeOwnerReconciliation,
  type RuntimeOwnerReconciliationProvider,
} from "./lease";
import {
  EFFECT_HANDLERS,
  reconcileRuntimeEffectOwner,
  type EffectHandlerRegistry,
} from "./routing";
import {
  recheckEffectExecution,
  recheckRuntimeSpawnBeforeDispatch,
  runtimeEffectExecutionPaused,
  type EffectExecutionFenceFailure,
} from "./pre-execution";
import {
  createEffectExecutionFence,
  EffectLeaseLostError,
  handlerOwnsExecutionFence,
  type EffectExecutionFence,
} from "./handler-fence";
import {
  sanitizeEffectDiagnostic,
  type EffectAmbiguityDetailInput,
  type EffectDiagnostic,
} from "./sanitize";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { settlementSources, settleEffectOwnerMutation } from "./settlement";
import { noteEffectWaiting } from "@/server/logging/effect-waiting";

export interface RunEffectSweepDependencies {
  workspaceDeletion?: import("@/server/engine/workspace-deletion").InvalidationOwner;
  claimedEffects?: readonly ClaimedTaskEffect[];
  lane?: ClaimEffectsOptions["lane"];
  runtimeId?: string;
  localSessions?: ClaimEffectsOptions["localSessions"];
  /**
   * Claim and handler clock. A function is sampled right before each claim, so
   * a long sweep never leases from a stale instant.
   */
  now?: Date | (() => Promise<Date>);
  kinds?: readonly TaskEffectKind[];
  effectIds?: readonly string[];
  limit?: number;
  handlers?: EffectHandlerRegistry;
  reconciliationProvider?: RuntimeOwnerReconciliationProvider;
  afterRuntimeDispatchMarked?: (effect: TaskEffectRow) => Promise<void>;
  /**
   * Scheduler admission for the claim transactions only, so a pass that lost
   * its wakeup lease leases nothing. Handlers and settlement keep their own
   * effect-lease and session fences.
   */
  claimAdmission?: SchedulerAdmissionHooks;
}

export interface RunEffectSweepResult {
  claimed: number;
  completed: number;
  failed: number;
  ambiguous: number;
  notImplemented: number;
  lostLease: number;
}

function settlementApplied(result: "applied" | "lost_lease" | { outcome: string }): boolean {
  return result === "applied" || (typeof result === "object" && result.outcome === "applied");
}

function settlementLost(result: "applied" | "lost_lease" | { outcome: string }): boolean {
  return result === "lost_lease" || (typeof result === "object" && result.outcome === "lost_lease");
}

function isRequestCreatedSpawn(effect: TaskEffectRow): boolean {
  return (
    effect.effectKind === "runtime_spawn" &&
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    !Array.isArray(effect.payload) &&
    typeof (effect.payload as { recoveryRequestId?: string }).recoveryRequestId === "string"
  );
}

async function refreshSettledEffectEntity(db: AppDb, effect: TaskEffectRow): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction((tx) =>
      boundary.captureCommittedBatchInTransaction(tx, [
        { taskId: effect.taskId, sources: settlementSources(effect) },
      ]),
    ),
    [effect.taskId],
  );
}

async function settleRequestCreatedSpawnFailure(
  db: AppDb,
  effect: TaskEffectRow,
  leaseToken: string,
  error: string,
  marker: SpawnFailureMarker | null = null,
  reason?: "auto_start_cap" | "spawn_fenced",
): Promise<"applied" | "lost_lease"> {
  const outcome = await settleRequestSpawnChildFailure(db, {
    effect,
    leaseToken,
    error,
    reason,
    marker,
  });
  return outcome === "lost_lease" ? "lost_lease" : "applied";
}

async function settleRuntimeInput(
  db: AppDb,
  effect: TaskEffectRow,
  leaseToken: string,
  settlement:
    | { state: "succeeded"; lastError: null }
    | { state: "dead"; lastError: string }
    | {
        state: "ambiguous";
        lastError: string;
        detail: EffectAmbiguityDetailInput;
      },
): Promise<"applied" | "lost_lease"> {
  const [task] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, effect.taskId))
    .limit(1);
  if (!task) return "lost_lease";
  const mutation = await db.transaction(async (tx) => {
    const boundary = productionTaskEntityMutationBoundary(db);
    return boundary.mutateInTransaction(tx, effect.taskId, async (ownerTx) => {
      const result =
        settlement.state === "succeeded"
          ? await completeEffect(ownerTx, { id: effect.id, leaseToken })
          : settlement.state === "dead"
            ? await killEffect(ownerTx, { id: effect.id, leaseToken }, settlement.lastError)
            : await markAmbiguous(
                ownerTx,
                { id: effect.id, leaseToken },
                settlement.detail,
                settlement.lastError,
              );
      return {
        value: result,
        sources: result.outcome === "applied" ? settlementSources(effect) : [],
      };
    });
  });
  const boundary = productionTaskEntityMutationBoundary(db);
  const entitySettlement = await boundary.settleForPublication(Promise.resolve(mutation), [
    effect.taskId,
  ]);
  if (entitySettlement.value.outcome === "applied") {
    await publishCommittedTaskMutation(db, {
      taskId: effect.taskId,
      projectId: task.projectId,
      signals: [{ tag: "taskChanged" }],
      settlement: entitySettlement,
    });
  }
  return entitySettlement.value.outcome === "applied" ? "applied" : "lost_lease";
}

function settleDispatchFailure(
  db: AppDb,
  effect: TaskEffectRow,
  leaseToken: string,
  settle: (tx: Tx) => Promise<LeaseMutationResult>,
) {
  return settleEffectOwnerMutation(db, effect, async (tx) => {
    if (
      effect.effectKind === "runtime_stop" &&
      typeof effect.payload === "object" &&
      effect.payload !== null &&
      "executionInvalidationCleanup" in effect.payload
    ) {
      // ActiveAgents can join a new stop address while the predecessor ACK is
      // in flight. Hold the lease row through settlement: the old command's
      // failure says nothing about the unsent witnessed command.
      const current = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (current.outcome === "lost_lease") return current;
      if (
        invalidationProgress(current.effect)?.witness?.eventId !==
        invalidationProgress(effect)?.witness?.eventId
      )
        return deferEffectForRuntime(tx, { effect: current.effect, leaseToken });
    }
    return settle(tx);
  });
}

async function recordFailure(
  db: AppDb,
  effect: TaskEffectRow,
  leaseToken: string,
  error: EffectDiagnostic,
  reconciliation: RuntimeOwnerReconciliation | null,
  external?: ExternalFailureReport,
  chatFailure?: ChatFailureNotice,
  storedFailureNotice?: StoredFailureNotice,
) {
  console.warn("[task-effect] attempt_failed", {
    effectId: effect.id,
    effectKind: effect.effectKind,
    error: sanitizeEffectDiagnostic(error),
  });
  return settleDispatchFailure(db, effect, leaseToken, (tx) =>
    failEffect(tx, {
      effect,
      leaseToken,
      error,
      reconciliation,
      external,
      chatFailure,
      storedFailureNotice,
    }),
  );
}

async function classifyRejectedExecution(
  db: AppDb,
  effect: TaskEffectRow,
  leaseToken: string,
  rejection: EffectExecutionFenceFailure,
) {
  const summary = `pre-execution ${rejection.field} fence rejected the armed effect`;
  const firstStart =
    effect.effectKind === "runtime_spawn" &&
    typeof effect.payload === "object" &&
    effect.payload !== null &&
    !Array.isArray(effect.payload) &&
    (effect.payload as { firstStart?: boolean }).firstStart === true;
  if (firstStart) {
    const finalized = await settleRejectedFirstStart(db, { effect, leaseToken, error: summary });
    if (finalized === "settled") await refreshSettledEffectEntity(db, effect);
    return { outcome: finalized === "settled" ? "applied" : "lost_lease" };
  }
  if (isRequestCreatedSpawn(effect)) {
    const settled = await settleRequestCreatedSpawnFailure(db, effect, leaseToken, summary);
    if (settled === "applied") await refreshSettledEffectEntity(db, effect);
    return settled;
  }
  if (effect.effectKind === "runtime_input") {
    return settleRuntimeInput(db, effect, leaseToken, { state: "dead", lastError: summary });
  }
  if (effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake")
    return settleTaskResumeStartFailure(db, effect, leaseToken, summary);
  return settleEffectOwnerMutation(db, effect, (tx) =>
    killEffect(tx, { id: effect.id, leaseToken }, summary),
  );
}

export async function runEffectSweep(
  db: AppDb,
  deps: RunEffectSweepDependencies = {},
): Promise<RunEffectSweepResult> {
  const handlers: EffectHandlerRegistry = deps.handlers ?? EFFECT_HANDLERS;
  const reconcile = deps.reconciliationProvider ?? reconcileRuntimeEffectOwner;
  const sampleNow = async (): Promise<Date | undefined> =>
    typeof deps.now === "function" ? deps.now() : deps.now;
  const counts: RunEffectSweepResult = {
    claimed: 0,
    completed: 0,
    failed: 0,
    ambiguous: 0,
    notImplemented: 0,
    lostLease: 0,
  };

  if (deps.claimedEffects) {
    for (const claimed of deps.claimedEffects) {
      counts.claimed += 1;
      await runClaimedEffect(claimed, await sampleNow());
    }
    return counts;
  }

  // Each effect is leased right before its handler runs. A batch lease would
  // share one expiry, and a slow handler would expire every effect queued
  // behind it. Unreached effects stay pending for any sweeper to claim. An
  // effect re-armed by its own handler waits for the next sweep.
  const limit = deps.limit ?? 50;
  const claimOptions = {
    lane: deps.lane,
    runtimeId: deps.runtimeId,
    localSessions: deps.localSessions,
    ...(deps.kinds ? { kinds: deps.kinds } : {}),
    ...(deps.effectIds ? { effectIds: deps.effectIds } : {}),
  };
  const claimDb = deps.claimAdmission ? withSchedulerAdmission(db, deps.claimAdmission) : db;
  const prepared = await prepareEffectClaims(claimDb, {
    ...claimOptions,
    limit,
    now: await sampleNow(),
  });
  const ran: string[] = [];
  while (ran.length < limit) {
    const now = await sampleNow();
    const [claimed] = await leaseEffects(
      claimDb,
      { ...claimOptions, excludeEffectIds: ran, limit: 1, now },
      prepared,
    );
    if (!claimed) break;
    ran.push(claimed.id);
    counts.claimed += 1;
    await runClaimedEffect(claimed, now);
  }
  return counts;

  async function rejectExecution(
    claimed: ClaimedTaskEffect,
    rejection: EffectExecutionFenceFailure,
  ) {
    const classified = await classifyRejectedExecution(db, claimed, claimed.leaseToken, rejection);
    if (settlementLost(classified)) counts.lostLease += 1;
    else counts.failed += 1;
  }

  /** A handler-owned fence that returned before any write is rechecked as the dispatcher would have. */
  async function rejectedAfterWriteFreeReturn(
    claimed: ClaimedTaskEffect,
    fence: EffectExecutionFence | undefined,
  ): Promise<boolean> {
    if (fence === undefined || fence.rechecked) return false;
    if (await runtimeEffectExecutionPaused(db, claimed)) return false;
    const executionFence = await recheckEffectExecution(db, claimed);
    if (executionFence.outcome === "approved") return false;
    await rejectExecution(claimed, executionFence);
    return true;
  }

  async function runClaimedEffect(claimed: ClaimedTaskEffect, now: Date | undefined) {
    const ref = { id: claimed.id, leaseToken: claimed.leaseToken };
    const fence = handlerOwnsExecutionFence(claimed)
      ? createEffectExecutionFence(claimed)
      : undefined;
    let routedEffect: TaskEffectRow = claimed;
    const witness = createSendWitness();
    let handlerEntered = false;
    try {
      const startFence =
        fence === undefined && claimed.effectKind === "runtime_spawn"
          ? await recheckRuntimeSpawnBeforeDispatch(db, claimed)
          : undefined;
      if (
        startFence
          ? startFence.outcome === "paused"
          : await runtimeEffectExecutionPaused(db, claimed)
      ) {
        const settled =
          claimed.dispatchedAt === null
            ? await settleEffectOwnerMutation(db, claimed, (tx) =>
                deferEffectForRuntime(tx, {
                  effect: claimed,
                  leaseToken: claimed.leaseToken,
                  now,
                }),
              )
            : await settleEffectOwnerMutation(db, claimed, (tx) =>
                markAmbiguous(tx, ref, {
                  kind: "dispatch_outcome_unresolved",
                  summary: "Paused execution retains prior dispatch evidence",
                  context: { effectKind: claimed.effectKind },
                }),
              );
        if (!settlementApplied(settled)) counts.lostLease += 1;
        return;
      }
      if (fence === undefined) {
        const executionFence = startFence ?? (await recheckEffectExecution(db, claimed));
        if (executionFence.outcome === "rejected") {
          await rejectExecution(claimed, executionFence);
          return;
        }
      }

      // Runtime process commands own their marker at the socket send boundary;
      // claiming work or discovering a disconnected runtime is not dispatch.
      if (
        fence === undefined &&
        claimed.effectKind !== "runtime_spawn" &&
        claimed.effectKind !== "runtime_stop" &&
        claimed.effectKind !== "runtime_wake" &&
        claimed.effectKind !== "runtime_input"
      ) {
        const dispatched = await markDispatched(db, ref);
        if (dispatched.outcome === "lost_lease") {
          counts.lostLease += 1;
          return;
        }
        routedEffect = dispatched.effect;
      }

      handlerEntered = true;
      const routed = await withProviderEffectDispatch(db, ref, () =>
        handlers[claimed.effectKind](routedEffect, {
          db,
          now,
          sendWitness: witness,
          workspaceDeletion: deps.workspaceDeletion,
          recordEffectSnapshot(effect) {
            routedEffect = effect;
          },
          ...(fence === undefined ? {} : { fence }),
          ...(deps.afterRuntimeDispatchMarked === undefined
            ? {}
            : { afterRuntimeDispatchMarked: deps.afterRuntimeDispatchMarked }),
        }),
      );
      if (routed.outcome === "contention_deferred" || routed.outcome === "wait_deferred") {
        await refreshSettledEffectEntity(db, routedEffect);
        return;
      }
      if (routed.outcome === "contention_waiting") {
        const deferred = await deferEffectForContention(db, claimed, { site: routed.site, now });
        if (deferred.outcome === "lost_lease") counts.lostLease += 1;
        return;
      }
      if (routed.outcome === "lost_lease") {
        counts.lostLease += 1;
        return;
      }
      if (routed.outcome === "fence_rejected") {
        await rejectExecution(claimed, routed.rejection);
        return;
      }
      if (routed.outcome === "completed_in_handler") {
        counts.completed += 1;
        return;
      }
      if (await rejectedAfterWriteFreeReturn(claimed, fence)) return;
      if (routed.outcome === "settled" || routed.outcome === "already_settled") {
        await refreshSettledEffectEntity(db, routedEffect);
        counts.completed += 1;
        return;
      }
      if (routed.outcome === "retry_scheduled") {
        await refreshSettledEffectEntity(db, routedEffect);
        counts.failed += 1;
        return;
      }
      if (routed.outcome === "succeeded") {
        const completed =
          claimed.effectKind === "runtime_input"
            ? await settleRuntimeInput(db, routedEffect, claimed.leaseToken, {
                state: "succeeded",
                lastError: null,
              })
            : await settleEffectOwnerMutation(db, routedEffect, (tx) => completeEffect(tx, ref));
        if (settlementApplied(completed)) {
          if (routed.externalSuccess) await clearExternalFailureCause(db, routed.externalSuccess);
          counts.completed += 1;
        } else counts.lostLease += 1;
      } else if (routed.outcome === "ambiguous") {
        const ambiguous =
          claimed.effectKind === "runtime_input"
            ? await settleRuntimeInput(db, routedEffect, claimed.leaseToken, {
                state: "ambiguous",
                lastError: sanitizeEffectDiagnostic(routed.detail.summary),
                detail: routed.detail,
              })
            : await settleDispatchFailure(db, routedEffect, claimed.leaseToken, async (tx) => {
                if (
                  claimed.effectKind === "runtime_stop" &&
                  typeof claimed.payload === "object" &&
                  claimed.payload !== null &&
                  "executionInvalidationCleanup" in claimed.payload &&
                  (await invalidationStopShouldResume(tx, claimed.id))
                ) {
                  return deferEffectForRuntime(tx, {
                    effect: routedEffect,
                    leaseToken: claimed.leaseToken,
                    now,
                  });
                }
                return markAmbiguous(tx, ref, routed.detail);
              });
        if (settlementApplied(ambiguous)) {
          if (
            typeof ambiguous === "string" ||
            ("effect" in ambiguous && ambiguous.effect.state === "ambiguous")
          )
            counts.ambiguous += 1;
          // A same-process snapshot can stamp absence during this start
          // lease; the ACK completes the loss proof.
          if (
            (claimed.effectKind === "runtime_spawn" || claimed.effectKind === "runtime_wake") &&
            routed.detail.kind === "spawn_ack_without_evidence"
          ) {
            await settleLostRuntimeCommands(db, { effectId: claimed.id, limit: 1 });
          }
        } else counts.lostLease += 1;
      } else if (routed.outcome === "waiting" || routed.outcome === "capacity_waiting") {
        const waiting = await settleEffectOwnerMutation(db, claimed, (tx) =>
          deferEffectForRuntime(tx, {
            effect: claimed,
            leaseToken: claimed.leaseToken,
            now,
            capacityWaiting: routed.outcome === "capacity_waiting",
            provisionWaitUntil:
              routed.outcome === "waiting" ? routed.provisionWaitUntil : undefined,
          }),
        );
        if (settlementApplied(waiting)) noteEffectWaiting(claimed, routed, now);
        else counts.lostLease += 1;
      } else if (routed.outcome === "retryable") {
        const retried = await recordFailure(
          db,
          // A proven no-send is classified from the claimed snapshot even if
          // the send-boundary marker briefly committed before a socket race.
          claimed,
          claimed.leaseToken,
          routed.error,
          null,
          routed.external,
          routed.chatFailure,
          routed.storedFailureNotice,
        );
        if (settlementApplied(retried)) counts.failed += 1;
        else counts.lostLease += 1;
      } else if (routed.outcome === "not_implemented_in_wave_1") {
        // A stub must not create a hot retry loop. Wave 3 will replace the
        // handler and decide how pre-cutover dead rows are handled.
        const error = "effect handler not implemented in Wave 1";
        const killed =
          claimed.effectKind === "runtime_input"
            ? await settleRuntimeInput(db, routedEffect, claimed.leaseToken, {
                state: "dead",
                lastError: error,
              })
            : await settleEffectOwnerMutation(db, routedEffect, (tx) => killEffect(tx, ref, error));
        if (settlementApplied(killed)) counts.notImplemented += 1;
        else counts.lostLease += 1;
      } else if (routed.outcome === "compensated") {
        const settlementEffect = routed.settlementEffect ?? routedEffect;
        let killed;
        if (isRequestCreatedSpawn(settlementEffect)) {
          killed = await settleRequestCreatedSpawnFailure(
            db,
            settlementEffect,
            claimed.leaseToken,
            routed.error,
            routed.marker ?? null,
            routed.reason,
          );
          if (killed === "applied") await refreshSettledEffectEntity(db, settlementEffect);
        } else if (claimed.effectKind === "runtime_input") {
          killed = await settleRuntimeInput(db, routedEffect, claimed.leaseToken, {
            state: "dead",
            lastError: routed.error,
          });
        } else if (routed.external) {
          killed = await recordFailure(
            db,
            { ...routedEffect, attemptState: "claimed" },
            claimed.leaseToken,
            routed.error,
            null,
            routed.external,
            routed.chatFailure,
          );
        } else if (
          claimed.effectKind === "runtime_spawn" ||
          claimed.effectKind === "runtime_wake"
        ) {
          killed = await settleTaskResumeStartFailure(
            db,
            settlementEffect,
            claimed.leaseToken,
            routed.error,
            routed.reason,
          );
        } else {
          killed = await settleDispatchFailure(db, routedEffect, claimed.leaseToken, (tx) =>
            killEffect(tx, ref, routed.error, routed.chatFailure),
          );
        }
        if (settlementApplied(killed)) counts.failed += 1;
        else counts.lostLease += 1;
      } else {
        const ownerEvidence = requiresRuntimeOwnerReconciliation(claimed.effectKind)
          ? await reconcile(db, routedEffect)
          : null;
        const failed =
          claimed.effectKind === "runtime_input"
            ? await settleRuntimeInput(db, routedEffect, claimed.leaseToken, {
                state: "ambiguous",
                lastError: routed.error,
                detail: {
                  kind: "dispatch_outcome_unresolved",
                  summary: routed.error,
                  context: { retryPolicy: "manual_only" },
                },
              })
            : await recordFailure(
                db,
                routedEffect,
                claimed.leaseToken,
                routed.error,
                ownerEvidence,
              );
        if (settlementApplied(failed)) counts.failed += 1;
        else counts.lostLease += 1;
      }
    } catch (error) {
      const runtimeHandler = [
        "runtime_spawn",
        "runtime_wake",
        "runtime_stop",
        "runtime_input",
      ].includes(claimed.effectKind);
      if (
        error instanceof Error &&
        (error instanceof UnsentDispatchContentionError || !handlerEntered || runtimeHandler) &&
        classifyUnsentContention(error, { witness, claimedDispatchedAt: claimed.dispatchedAt })
      ) {
        const deferred = await deferEffectForContention(db, claimed, {
          site: describeLockContention(error, "effect dispatch"),
          now,
        });
        if (deferred.outcome === "lost_lease") counts.lostLease += 1;
        return;
      }
      if (error instanceof ExternalEffectLeaseLostError) {
        counts.lostLease += 1;
        return;
      }
      if (error instanceof ExternalAdmissionSupersededError) {
        // Supersession is proven no-send: preserve retry history and use the existing delayed rearm.
        const deferred = await settleEffectOwnerMutation(db, claimed, (tx) =>
          deferEffectForRuntime(tx, {
            effect: claimed,
            leaseToken: claimed.leaseToken,
            now,
            parkUnsent: false,
            refundRestart: false,
          }),
        );
        if (!settlementApplied(deferred)) counts.lostLease += 1;
        return;
      }
      if (error instanceof EffectLeaseLostError) {
        counts.lostLease += 1;
        return;
      }
      if (await rejectedAfterWriteFreeReturn(claimed, fence)) return;
      const message = reportPublicFailure(error, "effect-dispatch");
      if (isRequestCreatedSpawn(routedEffect)) {
        const settled = await settleRequestCreatedSpawnFailure(
          db,
          routedEffect,
          claimed.leaseToken,
          message,
        );
        if (settled === "applied") {
          await refreshSettledEffectEntity(db, routedEffect);
          counts.failed += 1;
        } else counts.lostLease += 1;
        return;
      }
      const ownerEvidence = requiresRuntimeOwnerReconciliation(claimed.effectKind)
        ? await reconcile(db, routedEffect)
        : null;
      const failed =
        claimed.effectKind === "runtime_input"
          ? await settleRuntimeInput(db, routedEffect, claimed.leaseToken, {
              state: "ambiguous",
              lastError: message,
              detail: {
                kind: "dispatch_outcome_unresolved",
                summary: message,
                context: { retryPolicy: "manual_only" },
              },
            })
          : await recordFailure(
              db,
              routedEffect,
              claimed.leaseToken,
              message,
              ownerEvidence,
              externalFailureFromError(error instanceof Error ? error : new Error("effect failed")),
            );
      if (settlementApplied(failed)) counts.failed += 1;
      else counts.lostLease += 1;
    }
  }
}

/** Socket-free job entry point for the independent due-work runner. */
export async function runSocketFreeEffects(
  db: AppDb,
  deps: RunEffectSweepDependencies = {},
): Promise<RunEffectSweepResult> {
  return runEffectSweep(db, { ...deps, lane: "db" });
}
