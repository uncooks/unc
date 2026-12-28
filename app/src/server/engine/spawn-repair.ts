import { agentDataResetValues } from "./agent-data-removal-state";
import { legacyParkedResume } from "./legacy-park";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { TaskRepositoryUnavailable } from "@/server/git/task-repository";
import { agentBranchName } from "@/server/engine/branch-names";
import { rearmCatalogRefusedFirstStart } from "@/server/task-state/effects/first-start-finalization";
import {
  AUTO_START_MAX,
  chargeUnsentStart,
  clearAutoStartCharges,
} from "@/server/engine/auto-start-budget";
import { releaseDeadTaskResumeLaunchInTransaction } from "@/server/engine/task-pause-terminal";
import {
  lockLifecycleTaskPrefix,
  lockLifecycleTaskPrefixState,
} from "@/server/lifecycle/owner-locks";
import { withUnsentDispatchContention } from "@/server/task-state/effects/lock-contention";
import { fenceRestartLoopInTransaction } from "@/server/engine/restart-loop-fence";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { activeConversationBranchRolloverSql } from "@/server/engine/results/conversation-branch-rollover-query";
import {
  isRuntimeEligibleForTask,
  isRuntimeOfflineError,
  lockRuntimeEligibilityForTask,
  readTaskRuntimeCandidates,
  type TaskOwnership,
  taskBaseBranch,
} from "@/server/engine/runtime-pinning";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import {
  competingSpawnOwnerIdSql,
  succeededWakeInputOwnerIdSql,
} from "@/server/engine/spawn-owner-query";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import { reportPublicFailure } from "@/server/public-error";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import {
  collectPostcommitPublication,
  collectPrecommitPreparation,
  takeTaskEntitySources,
} from "@/server/scheduler/dispatch-collection";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { claimEffects } from "@/server/task-state/effects/claim";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { rearmEffect, wakeEffectRecipients } from "@/server/task-state/effects/rearm";
import { dependencyOwnsRetry, effectRetryReset } from "@/server/task-state/effects/retry-state";
import { taskEntityDependencySourceEnum } from "@/server/task-state/entity-dependencies";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { effectiveRuntimeMaxAgents } from "@/lib/runtime-limits";
import { runtimeCommittedAgentIdsSql } from "@/server/task-state/runtime-occupancy-sql";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import {
  IDLE_TTL_STOP_REASON,
  automaticRestartBudget,
  isReversibleIdleRest,
} from "./idle-agent-rest";
import {
  coordinatorWakeEvidenceSql,
  spawnRequestConversionEligibilitySql,
} from "./spawn-request-eligibility";
// Durable ownership for a spawn required by queued delivery.
//
// The pending input and one database-only agent_spawn_request commit together.
// A current runtime session converts that parent to one ordinary runtime_spawn
// child. Only the child owns a wire command. A null PID in a live agent state
// remains in-flight evidence and never permits another command.
//
// The request identity is `(agentId, executionGeneration)`, encoded in target
// as `<agentId>:<generation>`. Legacy db_repair rows with an agent_spawn key use
// the same converter and uniqueness rule until they drain.
import { hasConversationRetention } from "@/lib/task-policy";
import { quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import type { AppDb } from "@/server/db/client";
import {
  automaticRecoveryRefusal,
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  DEAD_SPAWN_STATES,
  VALIDATOR_RECYCLE_STOP_PENDING,
  validatorRecycleStopArmed,
} from "@/server/db/lifecycle";
import {
  agents,
  events,
  pendingAgentInputs,
  projects,
  taskEffects,
  tasks,
  taskStates,
  type AgentExecutionRepo,
} from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { isRuntimeConnectedDb, isRuntimePlaceableDb } from "@/server/runtime/presence";
import {
  lockPlaceableRuntimeCapacity,
  resolveValidationRuntimeReservation,
  RuntimeCapacityExhaustedError,
  runtimeOccupancyWithinBound,
  runtimeReservationCountSql,
} from "@/server/task-state/runtime-capacity";
import { and, asc, eq, getColumns, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";

import { runInBackground } from "@/server/engine/background";
import { describeErrorForLog } from "@/server/logging/console-errors";
import { StaleTaskStateRevisionError } from "@/server/task-state/errors";
import {
  canonicalOwnerMutationDate,
  TaskOwnerMutationConflictError,
} from "@/server/task-state/owner-mutations";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";

import {
  EXECUTION_REPO_INVALIDATED,
  ExecutionRepoUnavailableError,
  resolveNewAgentExecutionTarget,
  insertSpawnFailureMarkerEvent,
  spawnFailureMarkerFields,
  type SpawnFailureMarker,
} from "@/server/engine/agent-execution-repo";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { RESUME_CONTINUE_NUDGE } from "@/server/engine/messages";
import { recordRecoveryContinue } from "@/server/engine/recovery-continue";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { readTaskInputExecutionBlocked } from "@/server/task-state/input-readiness";
import { currentPublicationBatch, failPublicationBatch } from "@/server/replica/publication-batch";
import { awaitPublicationGates } from "@/server/replica/publication-gate";
import {
  AGENT_SPAWN_REPAIR_PREFIX,
  agentSpawnRepairKey,
  agentSpawnRepairTarget,
  parseAgentSpawnRepairTarget,
  type AgentSpawnRepairIdentity,
  type AgentSpawnRequestPurpose,
} from "@/server/task-state/effects/agent-spawn-identity";
import {
  collectCommitEffects,
  deferArmedSpawn,
  deferPendingInputDrain,
  handOffCommittedEffects,
  hasCommitCollector,
  outsideCommitCollector,
  withDeferredSpawnScope,
  type CommitEffects,
} from "@/server/task-state/effects/deferred-dispatch";
import type { EffectExecutionFence } from "@/server/task-state/effects/handler-fence";
import type { EffectExecutionFenceFailure } from "@/server/task-state/effects/pre-execution";
import { runEffectOwnerTransaction } from "@/server/task-state/effects/settlement";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import type { Tx } from "@/server/task-state/tx";

import { rearmStaleClaimsInTransaction, requestPendingInputDrain } from "@/server/engine/delivery";
import {
  armConversationReviveRepair,
  ensureAgentRunningForPendingInput,
} from "@/server/engine/dormancy-wake";
import { hasPendingForkTarget, recordDreamWakeNoSend } from "@/server/engine/dream-wake";
import { settleIdleRestStopFromExit } from "@/server/engine/idle-agent-park";
import {
  AGENT_DATA_REMOVAL_FAILURE_CODE,
  AgentDataRemovalPendingError,
  agentDataLaunchDecision,
} from "./agent-data-removal";
import {
  retireDormantTodoReminders,
  unclaimPendingInputsForIncarnation,
} from "@/server/engine/pending-input-outbox";
import { handOffReversibleStopForStart } from "@/server/engine/reversible-stop-handoff";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { deferEffectForRuntime } from "@/server/task-state/effects/lease";
import { noteEffectWaiting } from "@/server/logging/effect-waiting";
import { reconcileRuntimeEffectOwner } from "@/server/task-state/effects/routing";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import {
  killFailedRuntimeStartEffect,
  settleExactRuntimeSpawnEffectFromEvidence,
} from "@/server/task-state/effects/runtime-spawn-settlement";
export {
  agentSpawnRepairTarget,
  isAgentSpawnRepairKey,
  parseAgentSpawnRepairKey,
  parseAgentSpawnRepairTarget,
  type AgentSpawnRepairIdentity,
  type AgentSpawnRequestPurpose,
} from "@/server/task-state/effects/agent-spawn-identity";

/** The index that makes one live claim per agent generation a DB invariant. */
const LIVE_CLAIM_INDEX = "task_effects_live_agent_spawn_request_uidx";

interface PgErrorWithConstraint extends Error {
  code: string;
  constraint?: string;
}

function hasPgCode(error: Error): error is PgErrorWithConstraint {
  return "code" in error && typeof (error as PgErrorWithConstraint).code === "string";
}

/** Drizzle puts the underlying pg DatabaseError on `Error.cause`. */
function isLiveClaimUniqueViolation(error: Error): boolean {
  let current: Error | undefined = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (hasPgCode(current)) {
      return current.code === "23505" && current.constraint === LIVE_CLAIM_INDEX;
    }
    current = current.cause instanceof Error ? current.cause : undefined;
  }
  return false;
}

async function readLiveClaim(
  writer: Tx | AppDb,
  taskId: string,
  target: string,
): Promise<string | null> {
  const [row] = await writer
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        or(
          eq(taskEffects.effectKind, "agent_spawn_request"),
          and(
            eq(taskEffects.effectKind, "db_repair"),
            sql`${taskEffects.payload}->>'repairKey' LIKE ${`${AGENT_SPAWN_REPAIR_PREFIX}%`}`,
          ),
        ),
        eq(taskEffects.target, target),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * A declarative spawn attempt already owns this agent.
 *
 * `runtime_spawn` (reconnect auto-resume, first start) and `runtime_wake`
 * (dormancy, assess) are durable single owners in their own right: one leased
 * effect row per attempt, retried by id. Two owners for one generation would
 * put two SpawnAgent commands on the wire, so a claim never arms beside one —
 * the attempt spawns the agent and the queued input drains behind it.
 */
export class CompetingSpawnOwnerError extends Error {
  constructor(readonly effectId: string) {
    super(`a runtime spawn effect (${effectId}) already owns this agent`);
    this.name = "CompetingSpawnOwnerError";
  }
}

class SpawnRequestLeaseLostError extends Error {
  constructor() {
    super("agent spawn request lease changed during conversion");
    this.name = "SpawnRequestLeaseLostError";
  }
}

/** Keep queued input behind its exact successful wake until process presence or absence is proved. */
export async function readSucceededWakeInputOwner(
  writer: Tx | AppDb,
  identity: AgentSpawnRepairIdentity & { taskId?: string },
  notificationId?: string,
): Promise<string | null> {
  const [row] = await writer
    .select({ id: succeededWakeInputOwnerIdSql(identity, notificationId) })
    .from(sql`(SELECT 1) AS wake_owner_lookup`);
  return row?.id ?? null;
}

async function readCompetingSpawnOwner(
  writer: Tx | AppDb,
  identity: AgentSpawnRepairIdentity & { taskId?: string },
): Promise<string | null> {
  const [row] = await writer
    .select({ id: competingSpawnOwnerIdSql(identity) })
    .from(sql`(SELECT 1) AS spawn_owner_lookup`);
  return row?.id ?? null;
}

export interface ArmedAgentSpawnRepair {
  effectId: string;
  /** Agent whose queued input this owner makes drainable, when known. */
  agentId?: number;
  /** Null when this call adopted a claim someone else already committed. */
  publish: { taskId: string } | null;
}

export type QueuedInputOwnerRoute =
  | { kind: "spawn"; armed: ArmedAgentSpawnRepair }
  | { kind: "dormant_wake"; pendingInputId: string }
  | { kind: "refused" }
  | { kind: "not_needed" };

export function ordinarySpawnFromQueuedInputRoute(
  route: QueuedInputOwnerRoute,
): ArmedAgentSpawnRepair | null {
  switch (route.kind) {
    case "spawn":
      return route.armed;
    case "dormant_wake":
      throw new Error("dormant wake route requires a post-commit dispatcher");
    case "refused":
    case "not_needed":
      return null;
  }
}

/** Delivery detaches dispatch only after the route's durable owner commits. */
export async function dispatchQueuedInputOwnerRoute(
  db: AppDb,
  route: QueuedInputOwnerRoute,
  opts: { dispatchInBackground?: boolean } = {},
): Promise<void> {
  switch (route.kind) {
    case "spawn":
      if (opts.dispatchInBackground) {
        runInBackground("queued input spawn", () =>
          publishAndDispatchArmedSpawns(withoutSchedulerAdmission(db), [route.armed]),
        );
        return;
      }
      await publishAndDispatchArmedSpawns(db, [route.armed]);
      return;
    case "dormant_wake": {
      await ensureAgentRunningForPendingInput(db, route.pendingInputId, opts);
      return;
    }
    case "refused":
    case "not_needed":
      return;
  }
}

/**
 * The effect that currently owns bringing this exact generation to life: a
 * live `agent_spawn_request` claim, an unresolved `runtime_spawn` or
 * `runtime_wake`, or a succeeded wake awaiting process projection for queued input.
 * Null means nobody owns the start. A writer
 * that creates a dead row and queues work for it checks this before commit,
 * because a delivery that merely persists an input does not arm an owner.
 */
export async function readLiveSpawnOwner(
  writer: Tx | AppDb,
  identity: AgentSpawnRepairIdentity & { taskId: string },
): Promise<string | null> {
  return (
    (await readLiveClaim(writer, identity.taskId, agentSpawnRepairTarget(identity))) ??
    (await readCompetingSpawnOwner(writer, identity))
  );
}

/**
 * Flush what one commit collector gathered, after its transaction committed:
 * 1. start each armed spawn's publication and dispatch;
 * 2. request one background drain per queued agent without an armed spawn of
 *    its own (the spawn consumes that agent's rows);
 * 3. start the post-commit work in the background;
 * 4. run the publications in order, awaited; a commit's gated publication
 *    group first waits for its admitted row's frame (or the row's other
 *    settlement, or the liveness timeout), so no publication SQL runs ahead
 *    of that frame.
 * With `awaitStarted` the started spawns and drain requests are awaited too;
 * otherwise they continue in the background. A failure is logged and skipped:
 * the rows already committed, and the producer's scheduler wakeup delivers
 * them on the next runtime pass. Runs outside every collector, so the effects
 * act now instead of queueing again.
 */
export function flushCommitEffects(
  db: AppDb,
  effects: CommitEffects,
  opts: { awaitStarted: boolean; retainSettledConversationRevive: boolean },
): Promise<void> {
  // Committed work can outlive the pass; its durable effect and runtime fences
  // own dispatch and failure settlement independently of the wakeup lease.
  db = withoutSchedulerAdmission(db);
  return outsideCommitCollector(async () => {
    const started: Promise<void>[] = effects.spawns.map(async (claim) => {
      try {
        await publishArmedAgentSpawnRepair(db, claim);
        await dispatchAgentSpawnRepair(db, claim.effectId);
      } catch (err) {
        console.error(`[post-commit spawn] ${claim.effectId}:`, err);
      }
    });
    const armedTargets = new Set(effects.spawns.flatMap((claim) => claim.agentId ?? []));
    const targets = [...effects.targets].filter((agentId) => !armedTargets.has(agentId));
    if (targets.length > 0) {
      for (const agentId of targets) {
        started.push(
          requestPendingInputDrain(db, agentId, {
            kind: "ensure",
            retainSettledConversationRevive: opts.retainSettledConversationRevive,
          }).then(
            () => undefined,
            (err: Error) => {
              console.error(`[post-commit drain] agent ${String(agentId)}:`, err);
            },
          ),
        );
      }
    }
    for (const work of effects.work) runInBackground(work.label, () => work.run(db));
    for (const publication of effects.publications) {
      try {
        if (publication.gates) await awaitPublicationGates(publication.gates);
        await publication.run(db);
      } catch (err) {
        // A publisher that failed before its transport keeps the enclosing
        // batch's recovery marker, so subscribers still resync.
        const batch = currentPublicationBatch();
        if (batch) failPublicationBatch(batch);
        console.error(`[post-commit publish] ${publication.label}:`, err);
      }
    }
    if (started.length === 0) return;
    const settled = Promise.all(started).then(() => undefined);
    if (opts.awaitStarted) await settled;
    else runInBackground("post-commit effects", () => settled);
  });
}

/**
 * Publish, dispatch and drain after the surrounding transaction commits.
 * Nested scopes leave all of it to their outer scope. A throwing body drops
 * its queued work along with its rolled-back rows, but keeps what root
 * transactions inside it handed over after they committed. Root transactions
 * that commit inside the body hand their effects to this scope; the flush
 * (`flushCommitEffects`) awaits the spawns and drain requests it starts.
 */
export async function withDeferredSpawnDispatch<T>(db: AppDb, fn: () => Promise<T>): Promise<T> {
  // Nested inside another collector: the outer flush owns the queue, but a
  // throw here still drops whatever this call queued.
  if (hasCommitCollector()) return withDeferredSpawnScope(fn);
  const collected = await collectCommitEffects("scope", fn);
  // A partial capture around the scope (a test holding post-commit work)
  // keeps what it captures; the rest flushes here.
  await flushCommitEffects(db, handOffCommittedEffects(collected.effects), {
    awaitStarted: true,
    retainSettledConversationRevive: true,
  });
  if (!collected.ok) return collected.rethrow();
  return collected.value;
}

/**
 * Start or feed `agentId` once the caller's transaction has committed.
 *
 * - Inside a collector (a root transaction or a fence scope) the spawn claim
 *   and the drain are queued, and the collector's flush runs them after its
 *   commit.
 * - On a root handle outside a collector they run now. Call this after the
 *   transaction that wrote the row returns.
 * - On a transaction handle outside a collector nothing runs: the work would
 *   land before that transaction commits. The producer's scheduler wakeup
 *   delivers.
 *
 * An armed spawn consumes the queued input itself, so it replaces the drain.
 */
export async function dispatchQueuedInputAfterCommit(
  db: AppDb | Tx,
  input: { agentId: number; armed: ArmedAgentSpawnRepair | null },
): Promise<void> {
  if (hasCommitCollector()) {
    if (input.armed !== null)
      deferArmedSpawn({ ...input.armed, agentId: input.armed.agentId ?? input.agentId });
    else deferPendingInputDrain(input.agentId);
    return;
  }
  if (!("$client" in db)) return;
  if (input.armed !== null) {
    await publishAndDispatchArmedSpawns(db, [input.armed]);
    return;
  }

  await requestPendingInputDrain(db, input.agentId, { kind: "ensure" });
}

/** The armed spawn claim of a queued-input route, or null when there is none. */
export function armedSpawnFromQueuedInputRoute(
  route: QueuedInputOwnerRoute,
): ArmedAgentSpawnRepair | null {
  return route.kind === "spawn" ? route.armed : null;
}

/**
 * Adopt the live owner in its own savepoint (or transaction on a root handle).
 *
 * The adopt reads the agent before the presentation kernel takes the task row
 * lock, so a writer that commits while it waits (a conversion settling the same
 * request) leaves the owner CAS stale. One fresh attempt reads after that
 * commit and joins whatever owner it left. A second conflict returns null, the
 * same "owner changed" answer the arming path gives.
 */
async function adoptExistingSpawnOwner(
  tx: Tx | AppDb,
  input: AdoptSpawnOwnerInput,
): Promise<ArmedAgentSpawnRepair | null> {
  const settledWake = await readSucceededWakeInputOwner(tx, input);
  if (settledWake !== null) {
    return { effectId: settledWake, agentId: input.agentId, publish: null };
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await tx.transaction((inner) => adoptExistingSpawnOwnerInTransaction(inner, input));
    } catch (error) {
      const ownerChanged =
        error instanceof StaleTaskStateRevisionError ||
        error instanceof TaskOwnerMutationConflictError;
      if (!ownerChanged) throw error;
      if (attempt > 0) return null;
    }
  }
}

type AdoptSpawnOwnerInput = {
  taskId: string;
  purpose?: AgentSpawnRequestPurpose;
  restartBudget?: "charge" | "manual_reset" | "none";
} & AgentSpawnRepairIdentity;

async function adoptExistingSpawnOwnerInTransaction(
  tx: Tx,
  input: AdoptSpawnOwnerInput,
): Promise<ArmedAgentSpawnRepair | null> {
  const [agent] = await tx.select().from(agents).where(eq(agents.id, input.agentId)).limit(1);
  if (agent?.taskId !== input.taskId || agent.executionGeneration !== input.executionGeneration) {
    return null;
  }
  const transition = await mutateTaskPresentationInTransaction(
    tx,
    {
      taskId: input.taskId,
      commandId: `agent-spawn-owner-adopt:${agentSpawnRepairTarget(input)}:${input.purpose ?? "pending_input"}`,
      kind: "recompute_projections",
      ingress: "effect_callback",
      // Hash exactly what the command id keys on. The receipt is durable and
      // nothing clears it, so any field in the hash that the id leaves out —
      // `restartBudget`, or a `purpose` the id normalizes and JSON drops —
      // wedges this agent generation for whichever caller adopts second.
      payloadHash: hashTaskStatePayload({
        adopt: {
          taskId: input.taskId,
          agentId: input.agentId,
          executionGeneration: input.executionGeneration,
          purpose: input.purpose ?? "pending_input",
        },
      }),
    },
    serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "agent",
          ownerId: agent.id,
          expected: {
            state: agent.state,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            turnIncarnationId: agent.turnIncarnationId,
          },
          // Adoption preserves process evidence; it must not revoke a spawn reservation.
          changes: {
            state: agent.state,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            turnIncarnationId: agent.turnIncarnationId,
          },
        },
      ],
    }),
  );
  const target = agentSpawnRepairTarget(input);
  const [owner] = await tx
    .select({
      id: taskEffects.id,
      effectKind: taskEffects.effectKind,
      state: taskEffects.state,
      payload: taskEffects.payload,
      attemptState: taskEffects.attemptState,
      dispatchedAt: taskEffects.dispatchedAt,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
        or(
          and(
            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
            eq(taskEffects.agentId, String(input.agentId)),
            eq(taskEffects.executionGeneration, input.executionGeneration),
          ),
          and(
            eq(taskEffects.target, target),
            or(
              eq(taskEffects.effectKind, "agent_spawn_request"),
              and(
                eq(taskEffects.effectKind, "db_repair"),
                sql`${taskEffects.payload}->>'repairKey' LIKE ${`${AGENT_SPAWN_REPAIR_PREFIX}%`}`,
              ),
            ),
          ),
        ),
      ),
    )
    .for("update")
    .limit(1);
  if (owner === undefined) return null;
  if (input.purpose === "runtime_reconnect" && owner.effectKind === "agent_spawn_request") {
    const payload =
      typeof owner.payload === "object" &&
      owner.payload !== null &&
      !Array.isArray(owner.payload) &&
      "restartBudget" in owner.payload &&
      (owner.payload.restartBudget === "charge" ||
        owner.payload.restartBudget === "manual_reset" ||
        owner.payload.restartBudget === "none")
        ? {
            restartBudget: owner.payload.restartBudget,
            purpose: input.purpose,
            ...requestMarkers(owner),
          }
        : { purpose: input.purpose, ...requestMarkers(owner) };
    await tx
      .update(taskEffects)
      .set({ payload, updatedAt: dbNow() })
      .where(eq(taskEffects.id, owner.id));
  }
  // Manual Start stamps the reset policy on an unsent pending owner. For an
  // in-flight owner, reset the row without changing its dispatch contract.
  if (
    input.restartBudget === "manual_reset" &&
    input.purpose !== "runtime_reconnect" &&
    (owner.effectKind === "agent_spawn_request" ||
      owner.effectKind === "runtime_spawn" ||
      owner.effectKind === "runtime_wake")
  ) {
    if (
      owner.state === "pending" &&
      owner.dispatchedAt === null &&
      (owner.attemptState === null || owner.attemptState === "claimed")
    ) {
      await tx
        .update(taskEffects)
        .set({
          payload: sql`${taskEffects.payload} || '{"restartBudget":"manual_reset"}'::jsonb`,
          updatedAt: dbNow(),
        })
        .where(and(eq(taskEffects.id, owner.id), eq(taskEffects.state, "pending")));
    } else {
      await tx
        .update(agents)
        .set({ restartAttempts: 0, autoStartCount: 0 })
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.executionGeneration, input.executionGeneration),
          ),
        );
      await clearAutoStartCharges(tx, { id: input.agentId, taskId: input.taskId });
    }
  }
  await wakeEffectRecipients(tx, [owner.id]);
  return collectArmedSpawnPublication(tx, {
    effectId: owner.id,
    agentId: input.agentId,
    publish: !transition.replayed ? { taskId: transition.taskId } : null,
  });
}

/**
 * A user's Start is the human answer to the error on the row when Start is
 * admitted: that occurrence can no longer close the task
 * (`engine/coordinator-exhaustion.ts` matches `last_error_at`). The clear is
 * fenced to the admitted occurrence, so a later error from the incarnation the
 * Start spawns keeps its close. The kind stays for display until the process
 * reports again.
 */
export async function clearErrorOccurrenceForManualStart(
  tx: Tx | AppDb,
  agent: { agentId: number; executionGeneration: number; lastErrorAt: Date | null },
): Promise<void> {
  if (agent.lastErrorAt === null) return;
  await tx
    .update(agents)
    .set({ lastErrorAt: null })
    .where(
      and(
        eq(agents.id, agent.agentId),
        eq(agents.executionGeneration, agent.executionGeneration),
        eq(agents.lastErrorAt, agent.lastErrorAt),
      ),
    );
}

/**
 * Arm (or adopt) the one live claim for this agent generation, inside the
 * caller's transaction.
 *
 * The arming mutation runs in a nested savepoint so losing the unique index
 * does not poison the caller's transaction — the caller still has to persist
 * the pending input in that same transaction, and an input we cannot attach a
 * live claim to must never be accepted.
 *
 * Returns null when the exact owner changed; the caller retries or aborts.
 */
export async function armAgentSpawnRepairInTransaction(
  tx: Tx | AppDb,
  input: {
    taskId: string;
    restartBudget?: "charge" | "manual_reset" | "none";
    purpose?: AgentSpawnRequestPurpose;
    coordinatorWakeId?: string;
    invalidationBinding?: string;
    /** A newly created request resumes the failed turn; an adopted owner is unchanged. */
    continueTurn?: true;
  } & AgentSpawnRepairIdentity,
): Promise<ArmedAgentSpawnRepair | null> {
  if ("$client" in tx)
    return tx.transaction((inner) => armAgentSpawnRepairInTransaction(inner, input));
  if (!(await lockLifecycleTaskPrefix(tx, input.taskId))) return null;
  const [agent] = await tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.executionGeneration, input.executionGeneration),
      ),
    )
    .for("update")
    .limit(1);
  if (!agent) return null;
  const repairKey = agentSpawnRepairKey(input);
  const requestAttemptId = ulid();
  const target = agentSpawnRepairTarget(input);
  const wireOwner = await readCompetingSpawnOwner(tx, input);
  const existing = await readLiveClaim(tx, input.taskId, target);
  if (input.invalidationBinding || input.coordinatorWakeId) {
    if (
      wireOwner !== null ||
      (input.invalidationBinding && agent.errorType !== EXECUTION_REPO_INVALIDATED)
    )
      return null;
    if (existing !== null) {
      const [claim] = await tx
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, existing))
        .for("update");
      if (
        !claim ||
        requestMarkers(claim).invalidationBinding !== input.invalidationBinding ||
        requestMarkers(claim).coordinatorWakeId !== input.coordinatorWakeId
      )
        return null;
      return { effectId: existing, agentId: agent.id, publish: null };
    }
  }
  if (wireOwner !== null || existing !== null) {
    return await adoptExistingSpawnOwner(tx, input);
  }

  if (
    !input.invalidationBinding &&
    !input.coordinatorWakeId &&
    input.restartBudget === "manual_reset"
  ) {
    const effectId = await rearmCatalogRefusedFirstStart(tx, agent);
    if (effectId !== null)
      return collectArmedSpawnPublication(tx, {
        effectId,
        agentId: agent.id,
        publish: { taskId: agent.taskId },
      });
  }

  try {
    return await tx.transaction(async (inner) => {
      const transition = await mutateTaskPresentationInTransaction(
        inner,
        {
          taskId: input.taskId,
          commandId: `agent-spawn-repair:${repairKey}:${requestAttemptId}`,
          kind: "recompute_projections",
          ingress: "effect_callback",
          payloadHash: hashTaskStatePayload({ repairKey, requestAttemptId }),
        },
        serializeProjectionMutationInput({
          ownerMutations: [],
          effects: [
            {
              kind: "agent_spawn_request",
              target,
              payload: {
                restartBudget: input.restartBudget ?? automaticRestartBudget(agent),
                purpose: input.purpose ?? "pending_input",
                ...(input.coordinatorWakeId ? { coordinatorWakeId: input.coordinatorWakeId } : {}),
                ...(input.invalidationBinding
                  ? { invalidationBinding: input.invalidationBinding }
                  : {}),
                ...(input.continueTurn ? { continueTurn: input.continueTurn } : {}),
              },
            },
          ],
        }),
      );
      const [effect] = await inner
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.originKey, transition.originKey),
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(taskEffects.target, target),
          ),
        )
        .limit(1);
      if (effect === undefined) return null;
      // Under the task row lock the kernel just took, so an attempt armed
      // concurrently for this same agent is serialized against this read.
      // Throwing unwinds the savepoint and the claim with it.
      const competitor = await readCompetingSpawnOwner(inner, input);
      if (competitor !== null) {
        if (input.invalidationBinding || input.coordinatorWakeId)
          throw new CompetingSpawnOwnerError(competitor);
        await inner
          .update(taskEffects)
          .set({
            state: "succeeded",
            ...effectRetryReset,
            attemptState: "acked",
            updatedAt: dbNow(),
          })
          .where(eq(taskEffects.id, effect.id));
      }
      return collectArmedSpawnPublication(inner, {
        effectId: competitor ?? effect.id,
        agentId: input.agentId,
        publish: !transition.replayed ? { taskId: transition.taskId } : null,
      });
    });
  } catch (error) {
    if (
      (input.invalidationBinding || input.coordinatorWakeId) &&
      (error instanceof CompetingSpawnOwnerError ||
        (error instanceof Error && isLiveClaimUniqueViolation(error)))
    )
      return null;
    if (error instanceof CompetingSpawnOwnerError) {
      return { effectId: error.effectId, agentId: input.agentId, publish: null };
    }
    if (error instanceof Error && isLiveClaimUniqueViolation(error)) {
      return await adoptExistingSpawnOwner(tx, input);
    }
    if (
      error instanceof StaleTaskStateRevisionError ||
      error instanceof TaskOwnerMutationConflictError
    ) {
      return null;
    }
    throw error;
  }
}

/** Reconnect reserves the interrupted turn before any replacement can dispatch. */
export async function armReconnectSpawnRepairInTransaction(
  tx: Tx | AppDb,
  input: AgentSpawnRepairIdentity & {
    taskId: string;
    runtimeId: string;
    spawnIncarnationId: string | null;
  },
): Promise<ArmedAgentSpawnRepair | null> {
  if ("$client" in tx)
    return tx.transaction((inner) => armReconnectSpawnRepairInTransaction(inner, input));
  const prefix = await lockLifecycleTaskPrefixState(tx, input.taskId);
  const state = prefix?.state;
  if (!state || state.phase === "closed" || state.assessMode === "dormant") return null;

  const [agent] = await tx
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.runtimeId, input.runtimeId),
        eq(agents.executionGeneration, input.executionGeneration),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !agent ||
    agent.turnIncarnationId !== input.spawnIncarnationId ||
    agent.state !== "unknown" ||
    agent.pid !== null ||
    agent.sessionId === null ||
    agent.stopReason !== null ||
    agent.intentionalStopAt !== null ||
    agent.shutdownRequestedAt !== null ||
    agent.dreamingRequestedAt !== null ||
    agent.retryNotBefore !== null ||
    automaticRecoveryRefusal(agent) !== null ||
    (await readTaskInputExecutionBlocked(tx, input))
  )
    return null;

  const armed = await armAgentSpawnRepairInTransaction(tx, {
    ...input,
    purpose: "runtime_reconnect",
  });
  if (armed && agent.resumeNudgePending) {
    const { event } = await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: input.taskId,
        targetAgentId: input.agentId,
        kind: "resume_continue_nudge",
        payload: RESUME_CONTINUE_NUDGE,
        notificationId: `resume-continue:${String(input.agentId)}:${String(input.executionGeneration)}`,
      },
      { emit: { kind: "resume_continue_nudge", publication: "caller" } },
      { ignoreConflict: true },
    );
    // The reconnect session fences the write, not fanout of a committed fact.
    if (
      event &&
      !collectPostcommitPublication(tx, `task-event:${event.id}`, async (root) => {
        await publishInsertedTaskEvent(root, event);
      })
    ) {
      throw new Error("Reconnect continuation publication requires a collecting transaction");
    }
  }
  return armed;
}

/**
 * Run the armed claim now instead of waiting for the periodic sweep. Best
 * effort: the row is durable, so a failure here only costs latency. Also the
 * reason this path still works under Vitest/Playwright, where the periodic
 * effect sweep stands down.
 */
export async function dispatchAgentSpawnRepair(db: AppDb, effectId: string): Promise<void> {
  // Inside an MCP mutation fence the handle is a transaction that already holds
  // the task row; converting here would take `runtimes FOR NO KEY UPDATE` after it.
  // Hand the claim to the fence, which runs it on the root handle after commit.
  if (deferArmedSpawn({ effectId, publish: null })) return;
  try {
    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: [effectId],
      limit: 1,
      reconciliationProvider: reconcileRuntimeEffectOwner,
    });
    const [source] = await db
      .select({ taskId: taskEffects.taskId, target: taskEffects.target })
      .from(taskEffects)
      .where(eq(taskEffects.id, effectId))
      .limit(1);
    if (source !== undefined) {
      const identity = parseAgentSpawnRepairTarget(source.target);
      const child =
        identity === null
          ? null
          : await readCompetingSpawnOwner(db, {
              taskId: source.taskId,
              ...identity,
            });
      if (child !== null && child !== effectId) {
        await runEffectSweep(db, {
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          effectIds: [child],
          limit: 1,
          reconciliationProvider: reconcileRuntimeEffectOwner,
        });
      }
    }
  } catch (error) {
    console.warn(
      `[spawn-repair] inline dispatch of ${effectId} failed; leaving it to the sweeper:`,
      describeErrorForLog(error),
    );
  }
}

/** Preserve exact request obligations across budget and purpose rewrites. */
function requestMarkers({ payload }: Pick<typeof taskEffects.$inferSelect, "payload">): {
  continueTurn?: true;
  coordinatorWakeId?: string;
  invalidationBinding?: string;
} {
  if (!payload || typeof payload !== "object") return {};
  return {
    ...("continueTurn" in payload && payload.continueTurn === true ? { continueTurn: true } : {}),
    ...("coordinatorWakeId" in payload && typeof payload.coordinatorWakeId === "string"
      ? { coordinatorWakeId: payload.coordinatorWakeId }
      : {}),
    ...("invalidationBinding" in payload && typeof payload.invalidationBinding === "string"
      ? { invalidationBinding: payload.invalidationBinding }
      : {}),
  };
}

/** Manual Start joins a live wire owner or converts the database request with
 * manual-reset budget policy. It never creates an imperative SpawnAgent. */
export async function dispatchManualAgentSpawn(
  db: AppDb,
  input: { taskId: string } & AgentSpawnRepairIdentity,
): Promise<void> {
  const armed = await armAgentSpawnRepairInTransaction(db, {
    ...input,
    restartBudget: "manual_reset",
  });
  if (armed === null) return;
  await publishArmedAgentSpawnRepair(db, armed);
  await dispatchManualAgentSpawnEffect(db, input, armed.effectId);
}

/**
 * Drive the exact spawn owner a manual Start admitted. A Start's post-commit
 * tail calls this with the owner it committed, never re-arming by agent and
 * generation: once that owner has settled, arming again would install a
 * second `manual_reset` owner for a replacement that is already running.
 */
export async function dispatchManualAgentSpawnEffect(
  db: AppDb,
  input: { taskId: string } & AgentSpawnRepairIdentity,
  effectId: string,
): Promise<void> {
  const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)).limit(1);
  if (effect === undefined) return;
  if (effect.effectKind === "runtime_spawn") {
    await dispatchRuntimeSpawnEffectById(db, effect.id);
    return;
  }
  if (effect.effectKind === "runtime_wake" || effect.state !== "pending") return;
  await rearmEffect(db, effect.id, {
    predicate: eq(taskEffects.state, "pending"),
    ...(effect.effectKind === "agent_spawn_request"
      ? { changes: { payload: { restartBudget: "manual_reset", ...requestMarkers(effect) } } }
      : {}),
  });
  const [claimed] = await claimEffects(db, {
    effectIds: [effect.id],
    kinds: ["agent_spawn_request", "db_repair"],
    limit: 1,
  });
  if (claimed === undefined) return;
  const leaseToken = claimed.leaseToken;
  const result = await recoverAgentSpawn(db, {
    taskId: input.taskId,
    identity: input,
    effect: claimed,
    restartBudget: "manual_reset",
  });
  if (result.outcome === "waiting") {
    const deferred = await deferEffectForRuntime(db, { effect: claimed, leaseToken });
    if (deferred.outcome === "applied") noteEffectWaiting(claimed, result);
    return;
  }
  if (result.outcome === "retryable") {
    await rearmEffect(db, claimed.id, {
      predicate: and(eq(taskEffects.state, "leased"), eq(taskEffects.leaseToken, leaseToken)),
      changes: { lastError: result.reason },
    });
    return;
  }
  if (result.outcome !== "already_settled" || result.childEffectId === undefined) return;

  await dispatchRuntimeSpawnEffectById(db, result.childEffectId);
}

function cleanedReplacementMutation(
  owner: typeof agents.$inferSelect,
  executionRepo: AgentExecutionRepo,
) {
  const {
    pid,
    worktreePath,
    sessionId,
    sessionProvisional,
    promptSnapshot,
    promptSnapshotFingerprint,
    sessionStartedAt,
    devServerId,
    devServerUrl,
    playwrightSessions,
  } = agentDataResetValues("agent", executionRepo);
  const reset = {
    pid,
    worktreePath,
    sessionId,
    sessionProvisional,
    promptSnapshot,
    promptSnapshotFingerprint,
    sessionStartedAt,
    devServerId,
    devServerUrl,
    playwrightSessions,
  };
  return {
    ownerKind: "agent" as const,
    ownerId: owner.id,
    expected: {
      executionGeneration: owner.executionGeneration,
      executionRepo: owner.executionRepo,
      executionProjectId: owner.executionProjectId,
      state: owner.state,
      pid: owner.pid,
      errorType: owner.errorType,
      autoStartCount: owner.autoStartCount,
      restartAttempts: owner.restartAttempts,
      worktreePath: owner.worktreePath,
      devServerId: owner.devServerId,
      devServerUrl: owner.devServerUrl,
      playwrightSessions: owner.playwrightSessions,
      sessionStartedAt: owner.sessionStartedAt,
      sessionId: owner.sessionId,
      sessionProvisional: owner.sessionProvisional,
      promptSnapshot: owner.promptSnapshot,
      promptSnapshotFingerprint: owner.promptSnapshotFingerprint,
      intentionalStopAt: owner.intentionalStopAt,
      stopReason: owner.stopReason,
      retryNotBefore: owner.retryNotBefore,
      retryReason: owner.retryReason,
      turnIncarnationId: owner.turnIncarnationId,
      turnEpoch: owner.turnEpoch,
    },
    changes: {
      ...reset,
      executionGeneration: owner.executionGeneration + 1,
      executionRepo,
      executionProjectId: executionRepo.projectId,
      state: owner.state,
      errorType: null,
      autoStartCount: 0,
      restartAttempts: 0,
      intentionalStopAt: null,
      stopReason: null,
      retryNotBefore: null,
      retryReason: null,
      turnIncarnationId: null,
      turnEpoch: 0,
    },
  };
}

export async function invalidatedStartTarget(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
) {
  const { snapshot } = await resolveNewAgentExecutionTarget(
    tx,
    task.projectId,
    agent.roleId,
    task.codeTarget ? "required" : task.deliveryCode,
    task,
  );
  // Cleanup clears worktree and session fields. Only durable identity belongs in this witness.
  const binding = hashTaskStatePayload({
    taskId: task.id,
    projectId: task.projectId,
    runtimePin: task.runtimeId,
    remoteId: task.remoteId,
    baseBranch: task.baseBranch,
    codeTarget: task.codeTarget,
    codeTargetEpoch: task.codeTargetEpoch,
    agentId: agent.id,
    roleId: agent.roleId,
    wireName: agent.wireName,
    branchName: agent.branchName,
    generation: agent.executionGeneration,
    runtimeId: agent.runtimeId,
    incarnation: agent.turnIncarnationId,
    stopReason: agent.stopReason,
    intentionalStopAt: agent.intentionalStopAt,
    executionProjectId: agent.executionProjectId,
    executionRepo: agent.executionRepo,
    snapshot,
  });
  return { binding, snapshot };
}

/**
 * Install a cleaned repository replacement and its database-owned spawn request
 * after checking the exact locked owner has no pending removal.
 */
export async function dispatchInvalidatedManualAgentSpawn(
  db: AppDb,
  input: {
    taskId: string;
    agentId: number;
    executionGeneration: number;
    executionRepo: AgentExecutionRepo;
  },
): Promise<void> {
  const armed = await armInvalidatedManualAgentSpawnInTransaction(db, input);
  if (!armed) return;
  await publishArmedAgentSpawnRepair(db, armed);
  await dispatchManualAgentSpawn(db, {
    ...input,
    executionGeneration: input.executionGeneration + 1,
  });
}

export async function armInvalidatedManualAgentSpawnInTransaction(
  db: AppDb,
  input: {
    taskId: string;
    agentId: number;
    executionGeneration: number;
    executionRepo: AgentExecutionRepo;
  },
): Promise<ArmedAgentSpawnRepair | null> {
  const [owner] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
    .limit(1);
  if (
    owner === undefined ||
    owner.executionGeneration !== input.executionGeneration ||
    owner.state !== "errored" ||
    owner.pid !== null ||
    owner.errorType !== EXECUTION_REPO_INVALIDATED
  ) {
    return null;
  }
  const replacementGeneration = input.executionGeneration + 1;
  const target = agentSpawnRepairTarget({
    agentId: input.agentId,
    executionGeneration: replacementGeneration,
  });
  const mutationInput = {
    ownerMutations: [cleanedReplacementMutation(owner, input.executionRepo)],
    effects: [
      {
        kind: "agent_spawn_request" as const,
        target,
        payload: { restartBudget: "manual_reset" as const },
      },
    ],
  };
  let armed: ArmedAgentSpawnRepair | null = null;
  try {
    const result = await db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK);
      const [current] = await tx
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(
          and(
            eq(agents.taskId, input.taskId),
            eq(agents.id, input.agentId),
            eq(agents.executionGeneration, input.executionGeneration),
          ),
        )
        .for("update");
      if (!current) return null;
      if (current.runtimeId !== null) {
        const removal = await agentDataLaunchDecision(tx, current.runtimeId, input.agentId);
        if (removal.kind !== "clear") return { removal } as const;
      }
      const transition = await mutateTaskPresentationInTransaction(
        tx,
        {
          taskId: input.taskId,
          commandId: `execution-invalidation-replacement:${String(input.agentId)}:${String(input.executionGeneration)}`,
          kind: "recompute_projections",
          ingress: "effect_callback",
          payloadHash: hashTaskStatePayload(mutationInput),
        },
        serializeProjectionMutationInput(mutationInput),
      );
      if (!transition.replayed) {
        await clearAutoStartCharges(tx, owner);
        if (owner.retryNotBefore !== null) await requestTaskDispatch(tx, input.taskId);
      }
      const [effect] = await tx
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.originKey, transition.originKey),
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(taskEffects.target, target),
          ),
        )
        .limit(1);
      return { transition, effectId: effect?.id };
    });
    if (!result) return null;
    if ("removal" in result && result.removal)
      throw new AgentDataRemovalPendingError(
        result.removal.kind === "failed" ? result.removal.error : null,
      );
    const { transition, effectId } = result;
    if (effectId === undefined) return null;
    armed = {
      effectId,
      publish: !transition.replayed ? { taskId: transition.taskId } : null,
    };
  } catch (error) {
    if (
      error instanceof StaleTaskStateRevisionError ||
      error instanceof TaskOwnerMutationConflictError
    ) {
      const [current] = await db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
        .limit(1);
      if (current?.executionGeneration !== replacementGeneration) return null;
      const adopted = await armAgentSpawnRepairInTransaction(db, {
        taskId: input.taskId,
        agentId: input.agentId,
        executionGeneration: replacementGeneration,
        restartBudget: "manual_reset",
      });
      if (adopted === null) return null;
      armed = adopted;
    } else {
      throw error;
    }
  }
  return armed;
}

function publishArmedSpawnOwner(db: AppDb, taskId: string): Promise<void> {
  return publishCommittedTaskMutationWithoutPreImage(db, {
    taskId,
    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
  });
}

/**
 * Register the arming commit's publication in the arming transaction, so it
 * runs in that commit's publication group. The returned claim then carries
 * no publication of its own. Without a collecting transaction the claim keeps
 * it for `publishArmedAgentSpawnRepair`.
 */
function collectArmedSpawnPublication(
  tx: Tx | AppDb,
  armed: ArmedAgentSpawnRepair,
): ArmedAgentSpawnRepair {
  const target = armed.publish;
  if (target === null) return armed;
  const collected = collectPostcommitPublication(
    tx,
    `task-entity:${target.taskId}:zz-armed-spawn:${armed.effectId}`,
    (root) => publishArmedSpawnOwner(root, target.taskId),
  );
  return collected ? { ...armed, publish: null } : armed;
}

/**
 * Publish the committed owner mutation through the caller's database.
 */
export async function publishArmedAgentSpawnRepair(
  db: AppDb,
  armed: ArmedAgentSpawnRepair,
): Promise<void> {
  if (armed.publish === null) return;
  await publishArmedSpawnOwner(db, armed.publish.taskId);
}

/**
 * Publish and eagerly run every claim a transaction armed. Under an MCP
 * mutation fence (a transaction handle with an active deferral store) both the
 * publication and the dispatch wait for the fence to commit; see
 * `task-state/effects/deferred-dispatch.ts`.
 */
export async function publishAndDispatchArmedSpawns(
  db: AppDb,
  armed: readonly ArmedAgentSpawnRepair[],
): Promise<void> {
  if (armed.every((claim) => deferArmedSpawn(claim))) return;
  for (const claim of armed) {
    await publishArmedAgentSpawnRepair(db, claim);
    await dispatchAgentSpawnRepair(db, claim.effectId);
  }
}

type QueuedInputTarget = Pick<
  typeof agents.$inferSelect,
  | "id"
  | "taskId"
  | "state"
  | "pid"
  | "executionGeneration"
  | "runtimeId"
  | "turnIncarnationId"
  | "validatorRecycleToken"
  | "validatorRecycleStopConfirmedAt"
  | "errorType"
  | "stopReason"
  | "intentionalStopAt"
  | "retryNotBefore"
  | "retryReason"
  | "goalAcceptanceFreezeToken"
>;

function targetHasNoProcess(agent: Pick<QueuedInputTarget, "state" | "pid">): boolean {
  return agent.state === "unknown" || (agent.state === "errored" && agent.pid === null);
}

type LockedQueuedInputState = Pick<
  typeof taskStates.$inferSelect,
  "taskId" | "phase" | "assessMode" | "planGate"
>;

/**
 * Choose the owner a queued input needs when its target has no process.
 *
 * An unclaimed row on a dormant task routes to the conversation wake owner.
 * Other open lifecycle states arm or adopt the ordinary spawn request. Closed
 * and stateless tasks refuse the route.
 *
 * Arms on the AGENT's task: a cross-task validator's assignment row sits on the
 * round's task while the request must own the agent where it lives. The caller
 * holds the task lock for that task before it locked the agent row —
 * `mutateTaskPresentationInTransaction` takes `tasks` then `task_states`, and
 * agent→task is the inversion `deliverOrQueueToAgent` names.
 * A caller holding both rows can supply the locked state of the agent's task.
 */
export async function armSpawnForQueuedInputInTransaction(
  tx: Tx | AppDb,
  input: { agent: QueuedInputTarget; lockedState?: LockedQueuedInputState },
): Promise<QueuedInputOwnerRoute> {
  if ("$client" in tx) {
    return tx.transaction((inner) =>
      armSpawnForQueuedInputInTransaction(inner, { agent: input.agent }),
    );
  }
  let agent: QueuedInputTarget = input.agent;

  if (await hasPendingForkTarget(tx, agent.taskId, agent.id)) return { kind: "not_needed" };
  let state: Omit<LockedQueuedInputState, "taskId"> | undefined =
    input.lockedState?.taskId === agent.taskId ? input.lockedState : undefined;
  if (!state) {
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, agent.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!task) return { kind: "refused" };
    [state] = await tx
      .select({
        phase: taskStates.phase,
        assessMode: taskStates.assessMode,
        planGate: taskStates.planGate,
      })
      .from(taskStates)
      .where(eq(taskStates.taskId, agent.taskId))
      .for("update")
      .limit(1);
  }
  if (state === undefined || state.phase === "closed") {
    return { kind: "refused" };
  }
  if (state.phase === "assess" && state.assessMode === "dormant") {
    await retireDormantTodoReminders(tx, agent.taskId);
    if (!targetHasNoProcess(agent) && !isReversibleIdleRest(agent)) return { kind: "not_needed" };
    const refusal = automaticRecoveryRefusal(
      agent,
      new Date(),
      await quotaAutoResumeForAgent(tx, agent),
    );
    if (refusal !== null && refusal !== "recycle_stop_pending") return { kind: "refused" };
    const [wakeInput] = await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, agent.taskId),
          eq(pendingAgentInputs.targetAgentId, agent.id),
          isNull(pendingAgentInputs.dispatchClaimedAt),
        ),
      )
      .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id))
      .limit(1);
    return wakeInput === undefined
      ? { kind: "refused" }
      : { kind: "dormant_wake", pendingInputId: wakeInput.id };
  }
  // A reversible stop still holding a process hands that process to the
  // runtime: the start replaces it. Stop and exit evidence never gate a start.
  // The caller locked the row, so only an idle rest with a pid can hand off.
  if (isReversibleIdleRest(agent) && agent.pid !== null) {
    const handoff = await handOffReversibleStopForStart(tx, agent.id, {
      cancelUnsentIdleStop: true,
    });
    if (handoff.kind !== "none") agent = handoff.agent;
  }
  if (!targetHasNoProcess(agent)) return { kind: "not_needed" };
  // Bookkeeping only: settles the rest's stop when exit evidence exists.
  if (isReversibleIdleRest(agent)) await settleIdleRestStopFromExit(tx, agent);
  const refusal = automaticRecoveryRefusal(
    agent,
    new Date(),
    await quotaAutoResumeForAgent(tx, agent),
  );
  if (refusal !== null && refusal !== "recycle_stop_pending") return { kind: "refused" };
  const armed = await armAgentSpawnRepairInTransaction(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
    purpose: "pending_input",
  });
  return armed === null ? { kind: "refused" } : { kind: "spawn", armed };
}

/**
 * Pending-input rows that demand a start for their target: every unclaimed
 * row, and claimed rows whose target is rested or absent. Claims an accepted
 * spawn reservation holds are in flight to that spawn, not demand. A claim held by a
 * stopped incarnation is only re-armed when the start installs a new one, so
 * it must be able to cause that start. SendInput selection stays
 * unclaimed-only. A reminder bound to one Idle answers a live session: it
 * stays drainable while its target lives and never demands a start.
 */
export function startDemandRowSql(): SQL {
  return sql`(CASE WHEN ${pendingAgentInputs.dispatchGuard} -> 'idle' IS NULL
    THEN (${pendingAgentInputs.dispatchClaimedAt} IS NULL
      OR (${agents.stopReason} = ${IDLE_TTL_STOP_REASON} AND ${agents.intentionalStopAt} IS NOT NULL)
      OR (${agents.state} IN ('unknown', 'errored') AND ${agents.pid} IS NULL
        AND ${agents.runtimeSpawnAcceptedConnectionSeq} IS NULL))
    ELSE ${pendingAgentInputs.dispatchClaimedAt} IS NULL
      AND NOT (${agents.state} IN ('unknown', 'errored') AND ${agents.pid} IS NULL) END)`;
}

/** True when a pending row targeting the agent demands its start. */
export async function hasPendingStartDemand(db: AppDb | Tx, agentId: number): Promise<boolean> {
  const [waiting] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .where(and(eq(pendingAgentInputs.targetAgentId, agentId), startDemandRowSql()))
    .limit(1);
  return waiting !== undefined;
}

/**
 * Give an already-committed undelivered input the owner it is missing.
 *
 * The post-commit form for writers whose row is durable but whose target may
 * have died. Retained conversations arm their revive repair. Finite tasks
 * dispatch the route selected under the task lock. Every owner here adopts or
 * replays an existing one, so the ownerless-input sweep can call it each tick.
 */
export async function ensureQueuedInputOwner(
  db: AppDb,
  input: {
    taskId: string;
    agentId: number;
    retainSettledConversationRevive?: boolean;
    /** Commit the repair before detaching its sweep and runtime ACK settlement. */
    dispatchInBackground?: boolean;
  },
): Promise<void> {
  const [snapshot] = await db
    .select({ task: tasks, phase: taskStates.phase, assessMode: taskStates.assessMode })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  const task = snapshot?.task;
  const [agent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
    .limit(1);
  if (!task || !agent) return;

  if (await hasPendingForkTarget(db, agent.taskId, agent.id)) return;
  const parked = snapshot.phase === "assess" && snapshot.assessMode === "dormant";
  if (!parked && !(await hasPendingStartDemand(db, agent.id))) return;
  let current: typeof agents.$inferSelect = agent;
  if (parked || isReversibleIdleRest(agent)) {
    const owner = await db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
      const [lockedState] = await tx
        .select({ phase: taskStates.phase, assessMode: taskStates.assessMode })
        .from(taskStates)
        .where(eq(taskStates.taskId, task.id))
        .for("update");
      const [locked] = await tx
        .select()
        .from(agents)
        .where(eq(agents.id, agent.id))
        .for("update")
        .limit(1);
      if (!locked || locked.executionGeneration !== agent.executionGeneration) return null;
      if (lockedState?.phase === "assess" && lockedState.assessMode === "dormant") {
        return {
          kind: "route",
          route: await armSpawnForQueuedInputInTransaction(tx, { agent: locked }),
        } as const;
      }
      if (!(await hasPendingStartDemand(tx, locked.id))) return null;
      const handoff = await handOffReversibleStopForStart(tx, locked.id, {
        cancelUnsentIdleStop: true,
      });
      const next = handoff.kind === "none" ? locked : handoff.agent;
      // Bookkeeping only: settles the rest's stop when exit evidence exists.
      if (targetHasNoProcess(next)) await settleIdleRestStopFromExit(tx, next);
      return { kind: "agent", agent: next } as const;
    });
    if (owner === null) return;
    if (owner.kind === "route") {
      await dispatchQueuedInputOwnerRoute(db, owner.route, input);
      return;
    }
    current = owner.agent;
  }
  const refusal = automaticRecoveryRefusal(
    current,
    new Date(),
    await quotaAutoResumeForAgent(db, current),
  );
  if (!targetHasNoProcess(current) || (refusal !== null && refusal !== "recycle_stop_pending"))
    return;
  if (hasConversationRetention(task)) {
    const effectId = await armConversationReviveRepair(db, { taskId: task.id, agent: current });
    if (effectId !== null) {
      const dispatch = async (root: AppDb) => {
        await runEffectSweep(root, { kinds: NORMAL_RUNTIME_EFFECT_KINDS, effectIds: [effectId] });
        if (input.retainSettledConversationRevive !== true) {
          await root
            .delete(taskEffects)
            .where(
              and(
                eq(taskEffects.id, effectId),
                eq(taskEffects.taskId, task.id),
                eq(taskEffects.effectKind, "db_repair"),
                eq(taskEffects.target, String(agent.id)),
                eq(taskEffects.state, "succeeded"),
              ),
            );
        }
      };
      if (input.dispatchInBackground)
        runInBackground("queued conversation revive", () =>
          dispatch(withoutSchedulerAdmission(db)),
        );
      else await dispatch(db);
    }
    return;
  }
  const route = await db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, task.id))
      .for("update");
    const [locked] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, agent.id), eq(agents.taskId, task.id)))
      .for("update")
      .limit(1);
    if (!locked || locked.executionGeneration !== agent.executionGeneration) return null;
    return armSpawnForQueuedInputInTransaction(tx, { agent: locked });
  });
  if (route !== null) await dispatchQueuedInputOwnerRoute(db, route, input);
}

export type AgentSpawnRecovery =
  | { outcome: "already_settled"; childEffectId?: string }
  | { outcome: "wait_deferred" }
  | { outcome: "lost_lease" }
  /** A fenced request completed its effect in the writing transaction. */
  | { outcome: "completed_in_handler"; childEffectId?: string }
  /** A fenced request's in-transaction recheck rejected it; nothing was written. */
  | { outcome: "fence_rejected"; rejection: EffectExecutionFenceFailure }
  | { outcome: "retryable"; reason: string }
  | { outcome: "waiting"; reason: string }
  | { outcome: "refused"; reason: string };

function parentLeaseFence(effect: typeof taskEffects.$inferSelect) {
  if (effect.leaseToken === null) return null;
  return and(
    eq(taskEffects.id, effect.id),
    eq(taskEffects.state, "leased"),
    eq(taskEffects.leaseToken, effect.leaseToken),
  );
}

class SpawnFenceRejected extends Error {
  constructor(readonly rejection: EffectExecutionFenceFailure) {
    super("agent spawn request execution fence rejected");
  }
}

async function wakeSettledSpawnRequest(
  tx: Tx,
  effect: typeof taskEffects.$inferSelect,
): Promise<void> {
  const [owner] = (
    await tx.execute<{ runtimeId: string | null }>(
      sql`SELECT coalesce(t.runtime_id,a.runtime_id) AS "runtimeId" FROM agents a JOIN tasks t ON t.id=a.task_id WHERE a.task_id=${effect.taskId} AND a.id::text=split_part(${effect.target},':',1)`,
    )
  ).rows;
  if (owner?.runtimeId) await requestRuntimeSlotWake(tx, owner.runtimeId);
}

/** A fenced request without a child completes in its owner transaction after its recheck. */
async function settleFencedSpawnRequestWithoutChild(
  db: AppDb,
  effect: typeof taskEffects.$inferSelect,
  fence: EffectExecutionFence,
  reason: string,
): Promise<AgentSpawnRecovery> {
  try {
    return await runEffectOwnerTransaction(db, effect, async (tx) => {
      const checked = await fence.recheck(tx);
      if (checked.outcome === "rejected") throw new SpawnFenceRejected(checked);
      await fence.complete(tx, reason);
      await wakeSettledSpawnRequest(tx, effect);
      return { outcome: "completed_in_handler" as const };
    });
  } catch (error) {
    if (error instanceof SpawnFenceRejected)
      return { outcome: "fence_rejected", rejection: error.rejection };
    throw error;
  }
}

async function settleSpawnRequestWithoutChild(
  db: AppDb | Tx,
  effect: typeof taskEffects.$inferSelect,
  reason: string,
): Promise<AgentSpawnRecovery> {
  if ("$client" in db)
    return db.transaction((tx) => settleSpawnRequestWithoutChild(tx, effect, reason));
  const fence = parentLeaseFence(effect);
  if (fence === null) return { outcome: "retryable", reason: "spawn request lease is missing" };
  const [settled] = await db
    .update(taskEffects)
    .set({
      state: "succeeded",
      ...effectRetryReset,
      attemptState: "acked",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: reason,
      updatedAt: dbNow(),
    })
    .where(fence)
    .returning({ id: taskEffects.id });
  if (settled !== undefined) {
    await declareTaskEntitySources(db, effect.taskId, ["task_effects.start_owner"]);
    await wakeSettledSpawnRequest(db, effect);
    return { outcome: "already_settled" };
  }
  const [current] = await db
    .select({ state: taskEffects.state })
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id))
    .limit(1);
  return current === undefined || current.state === "succeeded" || current.state === "dead"
    ? { outcome: "already_settled" }
    : { outcome: "retryable", reason: "spawn request lease changed" };
}

/** Check before placement to end stale attempts offline, then again at the actual claim. */
async function checkInvalidatedStart(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  binding: string,
) {
  if (
    agent.errorType !== EXECUTION_REPO_INVALIDATED ||
    agent.taskId !== task.id ||
    agent.state !== "errored" ||
    agent.pid !== null ||
    (agent.runtimeId !== null && task.runtimeId !== null && task.runtimeId !== agent.runtimeId) ||
    (task.codeTarget && agent.wireName === "coordinator")
  )
    return { outcome: "refused" as const, reason: "Invalidated execution owner changed" };
  if (
    (await readLiveSpawnOwner(tx, {
      taskId: task.id,
      agentId: agent.id,
      executionGeneration: agent.executionGeneration + 1,
    })) !== null
  )
    return { outcome: "refused" as const, reason: "Invalidated execution owner changed" };
  const resolved = await bestEffortInSavepoint(
    tx,
    "resolve invalidated Start checkout",
    (sp) => invalidatedStartTarget(sp, task, agent),
    {
      isExpected: (error) =>
        error instanceof ExecutionRepoUnavailableError ||
        error instanceof TaskRepositoryUnavailable,
    },
  );
  if (!resolved.ok || resolved.value.binding !== binding)
    return {
      outcome: "refused" as const,
      reason: "The admitted checkout or owner changed. Check project access and start again.",
    };
  return { outcome: "ready" as const, snapshot: resolved.value.snapshot };
}

export async function checkInvalidatedCoordinator(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  agent: typeof agents.$inferSelect,
  binding: string,
) {
  const identity = {
    taskId: task.id,
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
  };
  if (
    agent.wireName !== "coordinator" ||
    (agent.runtimeId !== null && !(await isRuntimeEligibleForTask(tx, agent.runtimeId, task.id))) ||
    (await readCompetingSpawnOwner(tx, identity)) ||
    (await readLiveClaim(tx, task.id, agentSpawnRepairTarget(identity)))
  )
    return { outcome: "refused" as const, reason: "Invalidated coordinator owner changed" };
  return checkInvalidatedStart(tx, task, agent, binding);
}

/** A dependent worker can convert only through the coordinator repair admitted with it. */
async function coordinatorWakeGate(tx: Tx, effect: typeof taskEffects.$inferSelect) {
  const parentId = requestMarkers(effect).coordinatorWakeId;
  if (!parentId) return null;
  const [wake] = (
    await tx.execute<{
      converted: boolean;
      parent_state: string;
      child_state: string | null;
      reason: string | null;
      current_owner: boolean;
    }>(coordinatorWakeEvidenceSql(parentId, effect.taskId, effect.originCycle))
  ).rows;
  if (wake?.converted) {
    if (wake.child_state === "dead" || !wake.current_owner)
      return {
        outcome: "refused" as const,
        reason: wake.reason ?? "Coordinator wake owner changed",
      };
    if (wake.child_state === "succeeded") return null;
  } else if (!wake || (wake.parent_state !== "pending" && wake.parent_state !== "leased")) {
    return {
      outcome: "refused" as const,
      reason: wake?.reason ?? "Coordinator wake did not start",
    };
  }
  return { outcome: "waiting" as const, reason: "Waiting for coordinator wake" };
}

async function preflightBoundStart(
  db: AppDb,
  effect: typeof taskEffects.$inferSelect,
  identity: AgentSpawnRepairIdentity,
  binding: string | undefined,
  fence?: EffectExecutionFence,
): Promise<AgentSpawnRecovery | null> {
  return runEffectOwnerTransaction(db, effect, async (tx) => {
    await lockLifecycleTaskPrefix(tx, effect.taskId);
    if (fence) {
      const checked = await fence.recheck(tx);
      if (checked.outcome === "rejected") return { outcome: "fence_rejected", rejection: checked };
    }
    const [agent] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.taskId, effect.taskId), eq(agents.id, identity.agentId)))
      .for("update");
    if (
      !effect.leaseToken ||
      (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken: effect.leaseToken }))
        .outcome === "lost_lease"
    )
      return { outcome: "retryable", reason: "spawn request lease changed" };
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, effect.taskId));
    if (await dependencyOwnsRetry(tx, effect)) {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Only the locked, unconverted request's inherited dependency clock.
      await tx.update(taskEffects).set(effectRetryReset).where(eq(taskEffects.id, effect.id));
    }
    const parent = await coordinatorWakeGate(tx, effect);
    if (!parent && !binding) return null;
    const block =
      parent ??
      (binding &&
      task &&
      agent &&
      agent.executionGeneration === identity.executionGeneration &&
      (await readCompetingSpawnOwner(tx, { ...identity, taskId: task.id })) === null
        ? await checkInvalidatedStart(tx, task, agent, binding)
        : { outcome: "refused" as const, reason: "Invalidated execution owner changed" });
    if (block.outcome === "ready") return null;
    if (block.outcome === "waiting") return block;
    if (!fence) return settleSpawnRequestWithoutChild(tx, effect, block.reason);
    await fence.complete(tx, block.reason);
    await wakeSettledSpawnRequest(tx, effect);
    return { outcome: "completed_in_handler" };
  });
}

function requestOwnerMutation(
  agent: typeof agents.$inferSelect,
  input: {
    runtimeId: string;
    spawnIncarnationId: string;
    manualReset: boolean;
    branchName?: string;
  },
) {
  return {
    ownerKind: "agent" as const,
    ownerId: agent.id,
    expected: {
      ...(input.branchName === undefined ? {} : { branchName: agent.branchName }),
      errorType: agent.errorType,
      state: agent.state,
      pid: agent.pid,
      runtimeId: agent.runtimeId,
      executionGeneration: agent.executionGeneration,
      turnIncarnationId: agent.turnIncarnationId,
      turnEpoch: agent.turnEpoch,
      agentConfig: agent.agentConfig,
      promptSnapshot: agent.promptSnapshot,
      promptSnapshotFingerprint: agent.promptSnapshotFingerprint,
      intentionalStopAt: canonicalOwnerMutationDate(agent.intentionalStopAt),
      stopReason: agent.stopReason,
      workspaceCleanedAt: canonicalOwnerMutationDate(agent.workspaceCleanedAt),
      workspaceCleanClaimId: agent.workspaceCleanClaimId,
      workspaceCleanClaimedAt: canonicalOwnerMutationDate(agent.workspaceCleanClaimedAt),
      retryNotBefore: canonicalOwnerMutationDate(agent.retryNotBefore),
      retryReason: agent.retryReason,
    },
    changes: {
      ...(input.branchName === undefined ? {} : { branchName: input.branchName }),
      state: agent.state,
      pid: agent.pid,
      runtimeId: input.runtimeId,
      executionGeneration: agent.executionGeneration,
      turnIncarnationId: input.spawnIncarnationId,
      turnEpoch: 0,
      agentConfig: agent.agentConfig,
      promptSnapshot: agent.promptSnapshot,
      promptSnapshotFingerprint: agent.promptSnapshotFingerprint,
      errorType: input.manualReset && isSpawnFailureFence(agent.errorType) ? null : agent.errorType,
      // Arming a spawn resurrects the agent: a stop or retire marker left on
      // the live row refuses validation and Stop, and reconnect enforces it.
      ...CLEARED_INTENTIONAL_STOP,
      // This spawn is the recovery; see CLEARED_RETRY_MARKER.
      ...CLEARED_RETRY_MARKER,
    },
  };
}

/**
 * Convert one exact leased database request into an ordinary runtime_spawn.
 * The task-state kernel takes task, state and exact-agent locks before this
 * function CASes the parent lease. A lost lease therefore unwinds the owner
 * mutation and child insertion with the transaction.
 */
/**
 * Convert a planned request into its child spawn. `resolve` plans inside the
 * converting transaction, so a fenced request reads and writes in one commit.
 */
async function convertLeasedSpawnRequest(
  db: AppDb,
  effect: typeof taskEffects.$inferSelect,
  resolve: (tx: Tx) => Promise<SpawnRecoveryPlan>,
  fence?: EffectExecutionFence,
): Promise<AgentSpawnRecovery> {
  const leaseToken = effect.leaseToken;
  if (leaseToken === null)
    return { outcome: "retryable", reason: "spawn request lease is missing" };
  const spawnIncarnationId = crypto.randomUUID();
  const requestId = ulid();
  const retainRepairUntilProcessEvidence = effect.effectKind === "db_repair";
  try {
    const result = await withUnsentDispatchContention("spawn request conversion", () =>
      db.transaction(async (tx) => {
        const plan = await resolve(tx);
        if (plan.kind === "done") return plan.recovery;
        if (plan.kind === "settle") return { outcome: "settle" as const, reason: plan.reason };
        const { agent, runtimeId, restartBudget, hasDeliveryDemand } = plan;
        const settleWithoutChild = async (reason: string): Promise<AgentSpawnRecovery> => {
          if (!fence) return settleSpawnRequestWithoutChild(tx, effect, reason);
          await fence.complete(tx, reason);
          return { outcome: "completed_in_handler" };
        };
        const locked = await lockPlaceableRuntimeCapacity(tx, runtimeId);
        // An idle candidate is a placement target: the converted child spawn
        // stays durable until the runtime's next handshake claims it.
        if (!locked?.placeable) {
          return { outcome: "waiting" as const, reason: "runtime candidate is offline" };
        }
        const runtime = locked.runtime;
        // The capacity lock holds the runtime row for no-key update.
        if (
          !(await lockRuntimeEligibilityForTask(tx, runtimeId, plan.task ?? effect.taskId, runtime))
        ) {
          return {
            outcome: "retryable" as const,
            reason: "runtime candidate is no longer eligible",
          };
        }
        const [task] = await tx
          .select({
            ...getColumns(tasks),
            branchNameTemplate: sql<
              string | null
            >`(SELECT branch_name_template FROM projects WHERE id = ${tasks.projectId})`,
          })
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const [state] = await tx
          .select({
            ...getColumns(taskStates),
            rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
          })
          .from(taskStates)
          .where(eq(taskStates.taskId, effect.taskId))
          .for("update")
          .limit(1);
        if (fence) {
          const checked = await fence.recheck(tx, state);
          if (checked.outcome === "rejected") throw new SpawnFenceRejected(checked);
        }
        if (task === undefined || state === undefined) {
          return settleWithoutChild("task lifecycle state is missing");
        }
        if (state.phase === "closed") {
          return settleWithoutChild("task is closed");
        }
        const parent = await coordinatorWakeGate(tx, effect);
        if (parent)
          return parent.outcome === "refused" ? settleWithoutChild(parent.reason) : parent;
        // Acceptance and ownership conversion serialize on the task/state locks.
        if (state.rolloverActive) {
          return {
            outcome: "waiting" as const,
            reason: "conversation branch rollover owns replacement",
          };
        }
        if (state.phase === "assess" && state.assessMode === "dormant") {
          return {
            outcome: "retryable" as const,
            reason: "task is waiting for its dormant wake owner",
          };
        }
        if (restartBudget !== "manual_reset" && isSpawnFailureFence(agent.errorType)) {
          return settleWithoutChild("spawn failure requires user recovery");
        }
        if (!hasDeliveryDemand) {
          return settleWithoutChild("no undelivered input is waiting");
        }
        if (validatorRecycleStopArmed(agent)) {
          return { outcome: "retryable" as const, reason: VALIDATOR_RECYCLE_STOP_PENDING };
        }
        // A fenced request's completing CAS is its lease fence.
        if (!fence) {
          const [leasedParent] = await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.id, effect.id),
                eq(taskEffects.state, "leased"),
                eq(taskEffects.leaseToken, leaseToken),
              ),
            )
            .for("update")
            .limit(1);
          if (!leasedParent) throw new SpawnRequestLeaseLostError();
        }
        const [currentAgent] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, agent.id))
          .for("update")
          .limit(1);
        if (!currentAgent) return settleWithoutChild("agent is missing");
        const removal = await agentDataLaunchDecision(tx, runtimeId, currentAgent.id);
        if (removal.kind === "failed") {
          if (currentAgent.pid === null && currentAgent.errorType !== EXECUTION_REPO_INVALIDATED) {
            const boundary = productionTaskEntityMutationBoundary(db);
            const commit = await boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
              await ownerTx
                .update(agents)
                .set({
                  state: "errored",
                  ...spawnFailureMarkerFields({
                    errorType: "spawn_failed",
                    message: removal.error,
                  }),
                  lastErrorProviderCode: AGENT_DATA_REMOVAL_FAILURE_CODE,
                })
                .where(eq(agents.id, currentAgent.id));
              return { value: undefined, sources: ["agents"] };
            });
            boundary.publishAfterCommit(
              tx,
              commit,
              [task.id],
              `removal-blocked-start:${effect.id}`,
              async (root, settlement) =>
                publishCommittedTaskMutation(root, {
                  taskId: task.id,
                  projectId: task.projectId,
                  signals: [{ tag: "agentChanged" }],
                  settlement,
                }),
            );
          }
          await tx
            .update(taskEffects)
            .set({ attempts: sql`greatest(0, ${taskEffects.attempts} - 1)` })
            .where(
              and(
                eq(taskEffects.id, effect.id),
                eq(taskEffects.state, "leased"),
                eq(taskEffects.leaseToken, leaseToken),
              ),
            );
          return settleWithoutChild(removal.error);
        }
        if (removal.kind === "wait") {
          const deferred = await deferEffectForRuntime(tx, {
            effect,
            leaseToken,
            refundAttempt: true,
            waitUntil: removal.until,
          });
          return {
            outcome: deferred.outcome === "applied" ? "wait_deferred" : "lost_lease",
          } as const;
        }
        if (restartBudget !== "manual_reset") {
          const refusal = automaticRecoveryRefusal(
            currentAgent,
            new Date(),
            await quotaAutoResumeForAgent(tx, currentAgent),
          );
          if (refusal === "quota_delay")
            return {
              outcome: "retryable" as const,
              reason: `automatic recovery refused: ${refusal}`,
            };
        }
        const competitor = await readCompetingSpawnOwner(tx, {
          taskId: effect.taskId,
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
        });
        const binding = requestMarkers(effect).invalidationBinding;
        let replacement: AgentExecutionRepo | undefined;
        if (binding || currentAgent.errorType === EXECUTION_REPO_INVALIDATED) {
          if (
            !binding ||
            effect.effectKind !== "agent_spawn_request" ||
            restartBudget !== "manual_reset" ||
            (currentAgent.runtimeId !== null && currentAgent.runtimeId !== runtimeId) ||
            competitor !== null
          )
            return settleWithoutChild("Invalidated execution owner changed");
          const checked = await checkInvalidatedStart(tx, task, currentAgent, binding);
          if (checked.outcome !== "ready") return settleWithoutChild(checked.reason);
          replacement = checked.snapshot;
        }
        if (competitor === null && effect.effectKind === "agent_spawn_request") {
          const [gate] = (
            await tx.execute<{ eligible: boolean }>(sql`SELECT
          ${spawnRequestConversionEligibilitySql({ effect: sql`e`, agent: sql`a`, task: sql`t`, state: sql`s`, now: new Date() })} AS eligible
          FROM task_effects e JOIN agents a ON a.id=${agent.id} JOIN tasks t ON t.id=e.task_id
          JOIN task_states s ON s.task_id=t.id WHERE e.id=${effect.id}`)
          ).rows;
          if (gate?.eligible !== true)
            return {
              outcome: "retryable" as const,
              reason: "spawn request waits for conversion eligibility",
            };
        }
        // Conversion already holds the exact task and agent and publishes their
        // changes. Freeze a new writable branch here, before the runtime child
        // can prepare its first launch, without an independent publication.
        const branchName =
          competitor === null &&
          currentAgent.branchName === "" &&
          agent.branchName === "" &&
          (replacement ?? currentAgent.executionRepo)?.readOnly === false &&
          (task.workflowId !== null || currentAgent.wireName === "coordinator")
            ? currentAgent.wireName === "coordinator" && task.codeTarget
              ? task.codeTarget.branch
              : await agentBranchName(tx, task, currentAgent.wireName, "", task.branchNameTemplate)
            : undefined;
        const continueInput =
          competitor === null &&
          effect.effectKind === "agent_spawn_request" &&
          requestMarkers(effect).continueTurn
            ? await recordRecoveryContinue(tx, {
                task,
                agent: currentAgent,
                runtimeId,
                dedupeKey: `api-key-recovery:${effect.id}:continue`,
              })
            : null;
        const resume =
          !replacement && competitor === null && effect.effectKind === "agent_spawn_request"
            ? await legacyParkedResume(tx, task, currentAgent, runtimeId)
            : undefined;
        if (resume === null)
          return settleWithoutChild("Parked repository or branch could not be verified");
        const mutation = requestOwnerMutation(agent, {
          branchName,
          manualReset: restartBudget === "manual_reset",
          runtimeId: competitor === null ? runtimeId : (agent.runtimeId ?? runtimeId),
          spawnIncarnationId:
            competitor === null
              ? spawnIncarnationId
              : (agent.turnIncarnationId ?? spawnIncarnationId),
        });
        const reset = replacement ? cleanedReplacementMutation(currentAgent, replacement) : null;
        const ownerMutation = reset
          ? {
              ...mutation,
              expected: { ...mutation.expected, ...reset.expected },
              changes: {
                ...mutation.changes,
                ...reset.changes,
                turnIncarnationId: spawnIncarnationId,
              },
            }
          : resume
            ? {
                ...mutation,
                expected: {
                  ...mutation.expected,
                  executionRepo: currentAgent.executionRepo,
                  executionProjectId: currentAgent.executionProjectId,
                  worktreePath: currentAgent.worktreePath,
                },
                changes: {
                  ...mutation.changes,
                  executionRepo: resume,
                  executionProjectId: currentAgent.executionProjectId,
                  worktreePath: currentAgent.worktreePath,
                },
              }
            : mutation;
        const transition = await mutateTaskPresentationInTransaction(
          tx,
          {
            taskId: effect.taskId,
            commandId: `agent-spawn-request-convert:${effect.id}`,
            kind: "recompute_projections",
            ingress: "effect_callback",
            payloadHash: hashTaskStatePayload({
              effectId: effect.id,
              runtimeId,
              competitor,
            }),
          },
          serializeProjectionMutationInput({
            ownerMutations: [ownerMutation],
            effects:
              competitor === null
                ? [
                    {
                      kind: "runtime_spawn",
                      target: String(agent.id),
                      payload: {
                        requestId,
                        restartBudget,
                        recoveryRequestId: effect.id,
                        // The replacement starts a fresh checkout. Freeze its parent across
                        // the gap between conversion and the child's first wire dispatch.
                        ...(replacement?.kind === "git" && !replacement.readOnly
                          ? { firstStartParentBranch: taskBaseBranch(task, replacement) }
                          : {}),
                        ...(continueInput === null ? {} : { continueInput }),
                      },
                      runtimeOwner: {
                        runtimeId,
                        agentId: String(agent.id),
                        executionGeneration: ownerMutation.changes.executionGeneration,
                        spawnIncarnationId,
                      },
                    },
                  ]
                : [],
          }),
          // Reservation validates the snapshot installed by this same owner CAS.
          {
            locked: {
              task,
              state,
              agents: [resume ? { ...currentAgent, executionRepo: resume } : currentAgent],
            },
          },
        );
        if (reset) await clearAutoStartCharges(tx, currentAgent);
        // Claims of an earlier incarnation are owed to this start. They return
        // to the queue before any SendInput can name the new incarnation.
        if (competitor === null)
          await rearmStaleClaimsInTransaction(tx, {
            id: agent.id,
            runtimeId,
            turnIncarnationId: spawnIncarnationId,
          });
        const armedChild = transition.armed.find(
          (row) => row.effectKind === "runtime_spawn" && row.target === String(agent.id),
        );
        const [child] =
          competitor !== null
            ? [{ id: competitor }]
            : armedChild
              ? [armedChild]
              : await tx
                  .select({ id: taskEffects.id })
                  .from(taskEffects)
                  .where(
                    and(
                      eq(taskEffects.originKey, transition.originKey),
                      eq(taskEffects.effectKind, "runtime_spawn"),
                      eq(taskEffects.target, String(agent.id)),
                    ),
                  )
                  .limit(1);
        if (armedChild && competitor === null)
          await tx
            .update(taskEffects)
            .set({
              demandAt: sql`(SELECT parent.demand_at FROM task_effects parent WHERE parent.id=${effect.id})`,
              demandOrderId: effect.demandOrderId ?? effect.id,
            })
            .where(eq(taskEffects.id, armedChild.id));
        await requestRuntimeSlotWake(tx, runtimeId);
        let childResult: (typeof taskEffects.$inferInsert)["result"];
        if (child && effect.effectKind === "agent_spawn_request") {
          const [boundChild] =
            armedChild?.id === child.id
              ? [armedChild]
              : await tx.select().from(taskEffects).where(eq(taskEffects.id, child.id)).limit(1);
          if (!boundChild?.spawnIncarnationId || boundChild.executionGeneration === null)
            throw new Error("Spawn conversion child lacks exact incarnation authority");
          childResult = {
            childEffectId: boundChild.id,
            spawnIncarnationId: boundChild.spawnIncarnationId,
            executionGeneration: boundChild.executionGeneration,
          };
        }
        const [settled] = await tx
          .update(taskEffects)
          .set(
            retainRepairUntilProcessEvidence
              ? {
                  attemptState: "dispatched",
                  dispatchedAt: dbNow(),
                  leaseExpiresAt: dbNowPlus(sql`interval '5 minutes'`),
                  lastError: "awaiting exact live-process evidence",
                  runtimeId,
                  agentId: String(agent.id),
                  executionGeneration: agent.executionGeneration,
                  updatedAt: dbNow(),
                }
              : {
                  state: "succeeded",
                  ...effectRetryReset,
                  ...(childResult == null ? {} : { result: childResult }),
                  attemptState: "acked",
                  ...(fence
                    ? {
                        dispatchedAt: sql`coalesce(${taskEffects.dispatchedAt}, date_trunc('milliseconds', now()))`,
                      }
                    : {}),
                  leaseToken: null,
                  leaseExpiresAt: null,
                  lastError: null,
                  updatedAt: dbNow(),
                },
          )
          .where(
            and(
              eq(taskEffects.id, effect.id),
              eq(taskEffects.state, "leased"),
              eq(taskEffects.leaseToken, leaseToken),
            ),
          )
          .returning({ id: taskEffects.id });
        if (settled === undefined) throw new SpawnRequestLeaseLostError();
        await requestDispatch(tx, [agent.runtimeId, runtimeId]);
        // Arming woke a freshly armed child already.
        if (child && child.id !== armedChild?.id) await wakeEffectRecipients(tx, [child.id]);
        // The conversion's publication joins its commit's publication group.
        const published =
          transition.replayed ||
          collectPrecommitPreparation(
            tx,
            `spawn-conversion:${effect.id}`,
            async (ownerTx, root) => {
              const boundary = productionTaskEntityMutationBoundary(root);
              const declared = takeTaskEntitySources(ownerTx, transition.taskId);
              const publication = await boundary.captureCommittedBatchInTransaction(ownerTx as Tx, [
                {
                  taskId: transition.taskId,
                  sources: [
                    "tasks",
                    "agents",
                    ...taskEntityDependencySourceEnum.filter((source) => declared.includes(source)),
                  ],
                },
              ]);
              boundary.publishAfterCommit(
                ownerTx as Tx,
                publication,
                [transition.taskId],
                `spawn-conversion:${effect.id}`,
                async (db, settlement) => {
                  await publishCommittedTaskMutation(db, {
                    taskId: transition.taskId,
                    signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
                    settlement,
                  });
                },
              );
            },
          );
        return { outcome: "converted" as const, transition, childId: child?.id, published };
      }),
    );
    if (result.outcome === "settle") {
      return fence
        ? await settleFencedSpawnRequestWithoutChild(db, effect, fence, result.reason)
        : await settleSpawnRequestWithoutChild(db, effect, result.reason);
    }
    if (result.outcome !== "converted") return result;
    if (!result.published) await publishArmedSpawnOwner(db, result.transition.taskId);
    return {
      outcome: fence ? "completed_in_handler" : "already_settled",
      ...(result.childId === undefined ? {} : { childEffectId: result.childId }),
    };
  } catch (error) {
    if (error instanceof SpawnFenceRejected)
      return { outcome: "fence_rejected", rejection: error.rejection };
    if (
      error instanceof StaleTaskStateRevisionError ||
      error instanceof TaskOwnerMutationConflictError ||
      error instanceof SpawnRequestLeaseLostError
    ) {
      return {
        outcome: "retryable",
        reason: "spawn request lost its exact conversion fence",
      };
    }
    throw error;
  }
}

/** Everything a request reads before its first write, and what it decided. */
type SpawnRecoveryPlan =
  | { kind: "done"; recovery: AgentSpawnRecovery }
  | { kind: "settle"; reason: string }
  | {
      kind: "convert";
      agent: typeof agents.$inferSelect;
      /** The task's ownership facts, when planning read them. */
      task?: TaskOwnership;
      runtimeId: string;
      restartBudget: "charge" | "manual_reset" | "none";
      hasDeliveryDemand: boolean;
    };

async function planAgentSpawnRecovery(
  db: AppDb | Tx,
  input: {
    taskId: string;
    identity: AgentSpawnRepairIdentity;
    effect: typeof taskEffects.$inferSelect;
    restartBudget?: "charge" | "manual_reset" | "none";
  },
): Promise<SpawnRecoveryPlan> {
  const done = (recovery: AgentSpawnRecovery): SpawnRecoveryPlan => ({ kind: "done", recovery });
  const settle = (reason: string): SpawnRecoveryPlan => ({ kind: "settle", reason });
  const { agentId, executionGeneration } = input.identity;

  if (await hasPendingForkTarget(db, input.taskId, agentId))
    return done({ outcome: "retryable", reason: "waiting for fork source capture" });

  const storedPurpose =
    input.effect.effectKind === "agent_spawn_request" &&
    typeof input.effect.payload === "object" &&
    input.effect.payload !== null &&
    !Array.isArray(input.effect.payload) &&
    "purpose" in input.effect.payload &&
    input.effect.payload.purpose === "runtime_reconnect"
      ? "runtime_reconnect"
      : "pending_input";
  const storedBudget =
    typeof input.effect.payload === "object" &&
    input.effect.payload !== null &&
    !Array.isArray(input.effect.payload) &&
    "restartBudget" in input.effect.payload &&
    (input.effect.payload.restartBudget === "charge" ||
      input.effect.payload.restartBudget === "manual_reset" ||
      input.effect.payload.restartBudget === "none")
      ? input.effect.payload.restartBudget
      : "charge";
  const restartBudget = input.restartBudget ?? storedBudget;
  const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (agent === undefined || agent.taskId !== input.taskId) {
    return settle("agent no longer belongs to this task");
  }
  if (agent.executionGeneration !== executionGeneration) {
    return settle("execution generation moved on");
  }
  if (agent.stopReason?.startsWith("manual_replacement:")) {
    return done({ outcome: "retryable", reason: "manual replacement stop is still pending" });
  }
  if (agent.pid !== null) {
    return settle("matching process evidence is installed");
  }
  const dead = DEAD_SPAWN_STATES.some((state) => state === agent.state);
  if (!dead) {
    return done({
      outcome: "retryable",
      reason: `agent ${agent.state} with a null pid is an in-flight spawn`,
    });
  }
  // Keyed on the agent, not the request's task: a cross-task validator's
  // assignment row sits on the round's task while the agent lives on its own,
  // and agent ids are global, so the target alone names the waiting input.
  const waiting = (await hasPendingStartDemand(db, agentId)) || undefined;
  // The resolved budget, not the caller's: the sweeper passes none, and the
  // request payload is the only place a manual Start's `manual_reset` survives
  // the inline dispatch failing over to the sweep.
  const hasDeliveryDemand =
    waiting !== undefined ||
    restartBudget === "manual_reset" ||
    storedPurpose === "runtime_reconnect";
  const existing = await readCompetingSpawnOwner(db, {
    taskId: input.taskId,
    agentId,
    executionGeneration,
  });
  if (existing !== null) {
    const [owner] = await db
      .select({ runtimeId: taskEffects.runtimeId })
      .from(taskEffects)
      .where(eq(taskEffects.id, existing))
      .limit(1);
    if (owner?.runtimeId == null || !(await isRuntimeConnectedDb(db, owner.runtimeId))) {
      return done({
        outcome: "waiting",
        reason: "existing spawn owner has no current socket",
      });
    }
    return {
      kind: "convert",
      agent,
      runtimeId: owner.runtimeId,
      restartBudget,
      hasDeliveryDemand,
    };
  }

  const [placed] = await db
    .select({ task: tasks, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (placed === undefined) {
    return settle("task is gone");
  }
  const task = { ...placed.task, accountId: placed.accountId };
  const resolveRuntime = async (reader: AppDb | Tx): Promise<SpawnRuntimeResolution> => {
    let runtimeId: string | null = null;
    const reservation = await resolveValidationRuntimeReservation(reader, input.identity);
    if (reservation !== null) {
      if (
        (await isRuntimePlaceableDb(reader, reservation.runtimeId)) &&
        (await isRuntimeEligibleForTask(reader, reservation.runtimeId, task))
      ) {
        runtimeId = reservation.runtimeId;
      }
    } else if (
      (task.runtimeId ?? agent.runtimeId) !== null &&
      (task.runtimeId === null || agent.runtimeId === null || task.runtimeId === agent.runtimeId)
    ) {
      // A pinned or explicit runtime is the only candidate. The conversion
      // locks it and checks its eligibility and placement under that lock.
      runtimeId = task.runtimeId ?? agent.runtimeId;
    } else {
      const placement = await readTaskRuntimeCandidates(reader, task, {
        agentId,
        ...(agent.runtimeId === null || task.runtimeId !== null
          ? {}
          : { explicitRuntimeId: agent.runtimeId }),
      });
      if ("refusal" in placement) return spawnRuntimeRefusal(placement.refusal);
      runtimeId = placement.candidates[0]?.id ?? null;
      const now = new Date();
      for (const candidate of placement.candidates) {
        const maxAgents = effectiveRuntimeMaxAgents(candidate.maxAgents);
        // The exact read excludes this agent only from unsent demand, never from committed agents.
        if (await runtimeOccupancyWithinBound(reader, { runtime: candidate, requested: 1 })) {
          runtimeId = candidate.id;
          break;
        }
        const [row] = (
          await reader.execute<{ occupied: number }>(sql`SELECT
          (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({ runtimeId: candidate.id, limit: maxAgents + 1 })}) committed_agents) +
          ${runtimeReservationCountSql({ runtimeId: candidate.id, dbNow: now, capacity: maxAgents, excludedRuntimeSpawnAgentIds: [agentId] })} AS occupied`)
        ).rows;
        if (row && row.occupied < maxAgents) {
          runtimeId = candidate.id;
          break;
        }
      }
    }
    return { runtimeId };
  };
  const resolution =
    "$client" in db
      ? await resolveSpawnRecoveryRuntimeOnRoot(db, resolveRuntime)
      : await resolveRuntime(db);
  if ("outcome" in resolution) return done(resolution);
  const { runtimeId } = resolution;
  if (runtimeId === null) {
    return done({ outcome: "waiting", reason: "no connected runtime candidate" });
  }
  return { kind: "convert", agent, task, runtimeId, restartBudget, hasDeliveryDemand };
}

type SpawnRuntimeResolution =
  | { runtimeId: string | null }
  | { outcome: "waiting" | "retryable"; reason: string };

function spawnRuntimeRefusal(error: Error): SpawnRuntimeResolution {
  return isRuntimeOfflineError(error)
    ? { outcome: "waiting", reason: error.message }
    : { outcome: "retryable", reason: describeRuntimeRefusal(error) };
}

async function resolveSpawnRecoveryRuntimeOnRoot(
  root: AppDb,
  resolve: (db: AppDb) => Promise<SpawnRuntimeResolution>,
): Promise<SpawnRuntimeResolution> {
  try {
    return await resolve(root);
  } catch (error) {
    if (error instanceof Error) return spawnRuntimeRefusal(error);
    return { outcome: "retryable", reason: describeRuntimeRefusal(error) };
  }
}

/**
 * Convert a delivery-owned request. This function never sends to a runtime.
 * With a handler-owned `fence`, its reads share one transaction and every
 * write follows the fence's recheck in the writing transaction.
 */
export async function recoverAgentSpawn(
  db: AppDb,
  input: {
    taskId: string;
    identity: AgentSpawnRepairIdentity;
    effect: typeof taskEffects.$inferSelect;
    restartBudget?: "charge" | "manual_reset" | "none";
    fence?: EffectExecutionFence;
  },
): Promise<AgentSpawnRecovery> {
  const binding = requestMarkers(input.effect).invalidationBinding;
  if (binding || requestMarkers(input.effect).coordinatorWakeId) {
    const blocked = await preflightBoundStart(
      db,
      input.effect,
      input.identity,
      binding,
      input.fence,
    );
    if (blocked) return blocked;
  }
  const fence = input.fence;
  if (fence) {
    return convertLeasedSpawnRequest(
      db,
      input.effect,
      (tx) => planAgentSpawnRecovery(tx, input),
      fence,
    );
  }
  const plan = await planAgentSpawnRecovery(db, input);
  if (plan.kind === "done") return plan.recovery;
  if (plan.kind === "settle") return settleSpawnRequestWithoutChild(db, input.effect, plan.reason);
  return convertLeasedSpawnRequest(db, input.effect, () => Promise.resolve(plan));
}

/**
 * Hand a failed request-created wire child back to database ownership. The
 * child CAS, null-PID compensation, and replacement request share one commit.
 * A spawn failure marker (a repository without a usable connection) waits for
 * the user: the agent keeps the marker and no replacement request is armed.
 * `startFailed` counts an unsent automatic start; the one that uses up the
 * limit stops the agent instead of arming a replacement.
 */
export async function settleRequestSpawnChildFailure(
  db: AppDb,
  input: {
    effect: typeof taskEffects.$inferSelect;
    leaseToken: string;
    error: string;
    reason?: "auto_start_cap" | "spawn_fenced";
    marker?: SpawnFailureMarker | null;
    startFailed?: true;
  },
): Promise<"applied" | "lost_lease" | "settled_from_evidence"> {
  const marker = input.marker ?? null;
  let reason = input.reason;
  let markerEvent: Awaited<ReturnType<typeof insertSpawnFailureMarkerEvent>>;
  let fenceEvents: Awaited<ReturnType<typeof fenceRestartLoopInTransaction>> = [];
  const runtimeId = input.effect.runtimeId;
  const generation = input.effect.executionGeneration;
  const incarnation = input.effect.spawnIncarnationId;
  const agentIdText = input.effect.agentId;
  const agentId = Number(input.effect.agentId);
  const attemptState = input.effect.attemptState;
  const dispatchedAt = input.effect.dispatchedAt;
  const payload = input.effect.payload;
  const commandId =
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    typeof (payload as { requestId?: string }).requestId === "string"
      ? (payload as { requestId: string }).requestId
      : null;
  const recoveryRequestId =
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload) &&
    typeof (payload as { recoveryRequestId?: string }).recoveryRequestId === "string"
      ? (payload as { recoveryRequestId: string }).recoveryRequestId
      : null;
  if (
    runtimeId === null ||
    generation === null ||
    incarnation === null ||
    agentIdText === null ||
    !Number.isSafeInteger(agentId) ||
    agentId <= 0 ||
    String(agentId) !== agentIdText ||
    commandId === null ||
    recoveryRequestId === null ||
    (attemptState !== null && attemptState !== "claimed" && attemptState !== "dispatched") ||
    ((attemptState === null || attemptState === "claimed") && dispatchedAt !== null) ||
    (attemptState === "dispatched" && dispatchedAt === null)
  ) {
    return "lost_lease";
  }
  try {
    const outcome = await db.transaction(async (tx) => {
      const [task] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.effect.taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const [taskState] = await tx
        .select({ phase: taskStates.phase, assessMode: taskStates.assessMode })
        .from(taskStates)
        .where(eq(taskStates.taskId, input.effect.taskId))
        .for("update")
        .limit(1);
      let [snapshot] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.taskId, input.effect.taskId)))
        .for("update")
        .limit(1);
      if (task === undefined || taskState === undefined) {
        throw new SpawnRequestLeaseLostError();
      }
      const exactEffect = and(
        eq(taskEffects.id, input.effect.id),
        eq(taskEffects.taskId, input.effect.taskId),
        eq(taskEffects.effectKind, "runtime_spawn"),
        eq(taskEffects.state, "leased"),
        eq(taskEffects.leaseToken, input.leaseToken),
        eq(taskEffects.runtimeId, runtimeId),
        eq(taskEffects.agentId, String(agentId)),
        eq(taskEffects.target, String(agentId)),
        eq(taskEffects.executionGeneration, generation),
        eq(taskEffects.spawnIncarnationId, incarnation),
        sql`${taskEffects.attemptState} IS NOT DISTINCT FROM ${attemptState}`,
        sql`${taskEffects.dispatchedAt} IS NOT DISTINCT FROM ${dispatchedAt}`,
        sql`${taskEffects.payload}->>'requestId' IS NOT DISTINCT FROM ${commandId}`,
        sql`${taskEffects.payload}->>'recoveryRequestId' IS NOT DISTINCT FROM ${recoveryRequestId}`,
      );
      const markDead = async () => {
        const [dead] = await tx
          .update(taskEffects)
          .set({
            state: "dead",
            capacityWaitedUntil: sql`CASE WHEN ${taskEffects.capacityWaitingSince} IS NOT NULL THEN ${dbNow()} ELSE ${taskEffects.capacityWaitedUntil} END`,
            capacityWaitingSince: null,
            leaseToken: null,
            leaseExpiresAt: null,
            lastError:
              reason === "auto_start_cap" ? `AutoRespawnRefused: ${input.error}` : input.error,
            updatedAt: dbNow(),
          })
          .where(exactEffect)
          .returning({ id: taskEffects.id });
        if (dead === undefined) throw new SpawnRequestLeaseLostError();
        await releaseDeadTaskResumeLaunchInTransaction(tx, input.effect);
      };
      if (
        snapshot === undefined ||
        snapshot.runtimeId !== runtimeId ||
        snapshot.executionGeneration !== generation ||
        snapshot.turnIncarnationId !== incarnation
      ) {
        const lease = await lockActiveEffectLeaseForCommit(tx, {
          id: input.effect.id,
          leaseToken: input.leaseToken,
        });
        if (
          lease.outcome !== "applied" ||
          lease.effect.dispatchedAt !== null ||
          lease.effect.dispatchConnectionSeq !== null ||
          lease.effect.dispatchInstanceId !== null ||
          lease.effect.attemptState === "dispatched"
        ) {
          throw new SpawnRequestLeaseLostError();
        }
        await markDead();
        await requestRuntimeSlotWake(tx, runtimeId);
        await unclaimPendingInputsForIncarnation(tx, agentId, incarnation);
        return { kind: "superseded" as const };
      }
      if (snapshot.pid !== null || snapshot.runtimeSpawnAcceptedIncarnationId === incarnation) {
        if (
          !(await settleExactRuntimeSpawnEffectFromEvidence(tx, input.effect.id, {
            runtimeId,
            agentId,
            executionGeneration: generation,
            spawnIncarnationId: incarnation,
          }))
        ) {
          throw new SpawnRequestLeaseLostError();
        }
        return { kind: "settled_from_evidence" as const };
      }
      const waiting = await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, agentId),
            isNull(pendingAgentInputs.dispatchClaimedAt),
          ),
        )
        .for("update")
        .limit(1);
      const reconnectParents = await tx
        .select({ payload: taskEffects.payload })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.id, recoveryRequestId),
            eq(taskEffects.taskId, input.effect.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(
              taskEffects.target,
              agentSpawnRepairTarget({ agentId, executionGeneration: generation }),
            ),
          ),
        )
        .for("update")
        .limit(1);
      const reconnectParent = reconnectParents[0];
      const reconnectRecovery =
        typeof reconnectParent?.payload === "object" &&
        reconnectParent.payload !== null &&
        !Array.isArray(reconnectParent.payload) &&
        "purpose" in reconnectParent.payload &&
        reconnectParent.payload.purpose === "runtime_reconnect";
      const shouldCompensate =
        taskState.phase !== "closed" && !isSpawnFailureFence(snapshot.errorType);
      if (input.startFailed && shouldCompensate && marker === null && reason === undefined) {
        const lease = await lockActiveEffectLeaseForCommit(tx, {
          id: input.effect.id,
          leaseToken: input.leaseToken,
        });
        if (lease.outcome !== "applied") throw new SpawnRequestLeaseLostError();
        const charge = await chargeUnsentStart(tx, { agent: snapshot, effect: lease.effect });
        if (charge.kind === "exhausted") {
          snapshot = charge.agent;
          reason = "auto_start_cap";
        }
      }
      const shouldRecover =
        marker === null &&
        reason === undefined &&
        !isSpawnFailureFence(snapshot.errorType) &&
        (waiting.length > 0 || reconnectRecovery) &&
        taskState.phase !== "closed" &&
        // Dormant recovery belongs to the conversational wake; an active
        // assessment can hand a failed start back to ordinary delivery.
        !(taskState.phase === "assess" && taskState.assessMode === "dormant");
      if (reason !== undefined) {
        const lease = await lockActiveEffectLeaseForCommit(tx, {
          id: input.effect.id,
          leaseToken: input.leaseToken,
        });
        if (lease.outcome !== "applied") throw new SpawnRequestLeaseLostError();
        if (
          shouldCompensate &&
          (reason === "spawn_fenced" || snapshot.autoStartCount < AUTO_START_MAX)
        ) {
          const rearmed = await rearmEffect(tx, input.effect.id, {
            reset: true,
            predicate: exactEffect,
          });
          if (rearmed.length === 0) throw new SpawnRequestLeaseLostError();
          await requestRuntimeSlotWake(tx, runtimeId);
          return { kind: "terminal_refusal" as const };
        }
      }
      await markDead();
      if (reason !== undefined) {
        if (reason === "auto_start_cap" && shouldCompensate) {
          fenceEvents = await fenceRestartLoopInTransaction(tx, {
            agent: snapshot,
            limit: "auto_start_cap",
            occurrenceId: input.effect.id,
          });
        }
        await requestRuntimeSlotWake(tx, runtimeId);
        return { kind: "terminal_refusal" as const };
      }
      await requestRuntimeSlotWake(tx, runtimeId);
      const recorded = await mutateTaskPresentationInTransaction(
        tx,
        {
          taskId: input.effect.taskId,
          commandId: `request-spawn-handback:${input.effect.id}`,
          kind: "recompute_projections",
          ingress: "effect_callback",
          payloadHash: hashTaskStatePayload({
            effectId: input.effect.id,
          }),
        },
        serializeProjectionMutationInput({
          ownerMutations: shouldCompensate
            ? [
                {
                  ownerKind: "agent",
                  ownerId: agentId,
                  expected: {
                    state: snapshot.state,
                    pid: null,
                    runtimeId,
                    executionGeneration: generation,
                    turnIncarnationId: incarnation,
                    ...(marker
                      ? {
                          errorType: snapshot.errorType,
                          retryNotBefore: snapshot.retryNotBefore,
                          retryReason: snapshot.retryReason,
                          lastErrorKind: snapshot.lastErrorKind,
                          lastErrorProviderCode: snapshot.lastErrorProviderCode,
                          lastErrorMessage: snapshot.lastErrorMessage,
                          lastErrorAt: snapshot.lastErrorAt,
                        }
                      : {}),
                  },
                  changes: {
                    state: "errored",
                    pid: null,
                    runtimeId,
                    executionGeneration: generation,
                    turnIncarnationId: incarnation,
                    ...(marker ? spawnFailureMarkerFields(marker) : {}),
                  },
                },
              ]
            : [],
          effects: !shouldRecover
            ? []
            : [
                {
                  kind: "agent_spawn_request",
                  target: agentSpawnRepairTarget({
                    agentId,
                    executionGeneration: generation,
                  }),
                  payload: {
                    restartBudget: "charge",
                    purpose: reconnectRecovery ? "runtime_reconnect" : "pending_input",
                  },
                },
              ],
        }),
      );
      if (marker && shouldCompensate)
        markerEvent = await insertSpawnFailureMarkerEvent(
          tx,
          { id: agentId, taskId: input.effect.taskId, executionGeneration: generation },
          marker,
        );
      return { kind: "handed_back" as const, transition: recorded };
    });
    if (outcome.kind === "settled_from_evidence") return "settled_from_evidence";
    if (markerEvent) await publishInsertedTaskEvent(db, markerEvent);
    for (const event of fenceEvents) await publishInsertedTaskEvent(db, event);
    if (outcome.kind !== "handed_back" || !outcome.transition.replayed) {
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: input.effect.taskId,
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      });
    }
    return "applied";
  } catch (error) {
    if (
      error instanceof SpawnRequestLeaseLostError ||
      error instanceof TaskOwnerMutationConflictError ||
      error instanceof StaleTaskStateRevisionError
    ) {
      return "lost_lease";
    }
    throw error;
  }
}

/** Safe failure copy for the durable recovery status. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- the public boundary narrows caught values.
function describeRuntimeRefusal(error: unknown): string {
  if (error instanceof RuntimeCapacityExhaustedError) return error.message;
  return reportPublicFailure(error, "spawn-repair");
}

const STRANDED_SPAWN_FAILED_AMBIGUITY = "spawn_ack_without_evidence";

export function strandedSpawnFailedCandidatesQuery(db: AppDb, limit: number) {
  // The limit keeps this a lookup by id. Without it the event type below joins
  // the lookup, and a partial index on that type can answer it by reading every
  // such event.
  const lastFact = db
    .select({
      eventType: events.eventType,
      payload: events.payload,
      createdAt: events.createdAt,
    })
    .from(events)
    .where(eq(events.id, agents.lastLifecycleEventId))
    .limit(1)
    .as("last_fact");
  return db
    .select({
      effectId: taskEffects.id,
      taskId: taskEffects.taskId,
      agentId: agents.id,
      lastLifecycleEventId: agents.lastLifecycleEventId,
    })
    .from(taskEffects)
    .innerJoin(taskStates, eq(taskStates.taskId, taskEffects.taskId))
    .innerJoin(
      agents,
      and(
        eq(agents.taskId, taskEffects.taskId),
        sql`${agents.id}::text = ${taskEffects.agentId}`,
        eq(agents.runtimeId, taskEffects.runtimeId),
        eq(agents.executionGeneration, taskEffects.executionGeneration),
        eq(agents.turnIncarnationId, taskEffects.spawnIncarnationId),
        isNull(agents.pid),
      ),
    )
    .innerJoinLateral(lastFact, sql`true`)
    .where(
      and(
        sql`${taskEffects.effectKind} IN ('runtime_spawn', 'runtime_wake')`,
        sql`${taskEffects.state} = 'ambiguous'`,
        sql`${taskEffects.attemptState} = 'dispatched'`,
        sql`${taskEffects.ambiguityDetail}->>'kind' = ${STRANDED_SPAWN_FAILED_AMBIGUITY}`,
        sql`(${taskEffects.payload}->>'firstStart') IS DISTINCT FROM 'true'`,
        sql`${taskStates.phase} <> 'closed'`,
        eq(lastFact.eventType, "AgentLifecycleSpawnFailed"),
        sql`${lastFact.payload}->>'executionGeneration' = ${taskEffects.executionGeneration}::text`,
        sql`${lastFact.payload}->>'spawnIncarnationId' = ${taskEffects.spawnIncarnationId}`,
        sql`${lastFact.createdAt} > ${taskEffects.createdAt}`,
      ),
    )
    .orderBy(asc(taskEffects.createdAt), asc(taskEffects.id))
    .limit(limit);
}

/**
 * Settle start effects stranded by a `SpawnFailed` whose lifecycle event the
 * runtime journaled without killing the effect.
 *
 * Such a wake stays `ambiguous`/`dispatched` with the agent at the same
 * generation and incarnation, `pid` null, and its last lifecycle event a
 * `SpawnFailed` for that process (obsolete-tagged events included). Nothing
 * else ever settles it, and its claimed inputs block every later owner. This
 * kills the effect and unclaims the inputs; the ownerless pending-input sweep
 * then arms a breaker-bounded spawn request, and refuses deliberately stopped
 * agents. First-start effects retain their exact first-start recovery owner.
 */
export async function reconcileStrandedSpawnFailedEffects(
  db: AppDb,
  options: { limit: number; signal?: AbortSignal },
): Promise<number> {
  options.signal?.throwIfAborted();
  const candidates = await strandedSpawnFailedCandidatesQuery(db, options.limit);

  let settled = 0;
  for (const candidate of candidates) {
    options.signal?.throwIfAborted();
    try {
      const killed = await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, candidate.taskId))
          .for(TASK_ROW_LOCK);
        const [agent] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, candidate.agentId))
          .for("update")
          .limit(1);
        const [effect] = await tx
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, candidate.effectId))
          .for("update")
          .limit(1);
        if (
          agent === undefined ||
          effect === undefined ||
          agent.pid !== null ||
          agent.lastLifecycleEventId !== candidate.lastLifecycleEventId ||
          effect.state !== "ambiguous" ||
          effect.attemptState !== "dispatched" ||
          effect.spawnIncarnationId === null ||
          agent.turnIncarnationId !== effect.spawnIncarnationId ||
          agent.executionGeneration !== effect.executionGeneration ||
          agent.runtimeId !== effect.runtimeId
        ) {
          return null;
        }
        const [failure] = await tx
          .select({ payload: events.payload })
          .from(events)
          .where(eq(events.id, candidate.lastLifecycleEventId ?? ""))
          .limit(1);
        const reported = z.object({ error: z.string() }).safeParse(failure?.payload);
        const error = reported.success ? reported.data.error : "runtime reported the spawn failed";
        if (!(await killFailedRuntimeStartEffect(tx, effect, error))) return null;
        await unclaimPendingInputsForIncarnation(tx, agent.id, effect.spawnIncarnationId);
        return { effect, runtimeId: agent.runtimeId };
      });
      if (killed === null) continue;
      settled += 1;
      await recordDreamWakeNoSend(db, killed.effect);
      await requestDispatch(db, killed.runtimeId);
    } catch (error) {
      console.error(
        `[spawn-repair] stranded spawn-failed reconcile failed for effect ${candidate.effectId}:`,
        error,
      );
    }
  }
  return settled;
}
