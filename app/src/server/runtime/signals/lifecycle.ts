import { SessionSupersededError } from "@/server/runtime/session-authority";
import { settlePendingAcceptanceOnAttemptExit } from "@/server/engine/result-accept-outcome-notice";
import { taskEntitySchema } from "@/lib/task-state/entity";
import {
  collectPrecommitPreparation,
  takeTaskEntitySources,
} from "@/server/scheduler/dispatch-collection";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { taskEntityDependencySourceEnum } from "@/server/task-state/entity-dependencies";
import {
  lifecycleTaskPrefixFromLockedRows,
  type LockedLifecycleTaskPrefix,
} from "@/server/lifecycle/owner-locks";
import {
  usableRuntimeSignalOwners,
  type RuntimeSignalLifecycleOwnerRows,
} from "../signal-owner-rows";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  type AgentLifecycleEventPayload,
  type TaskLifecycleEventPayload,
} from "@/lib/lifecycle-events";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  publishCommittedTaskMutation,
  seedCommittedTaskCard,
  publishCommittedTaskMutationWithoutPreImage,
  publishTaskEntitySources,
} from "@/server/engine/user-signals";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
  type LifecycleAppendResult,
  type LifecyclePublicationIntent,
} from "@/server/lifecycle/projector";
import type { AgentLifecycleProjection } from "@/server/lifecycle/reducer";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { mapWireStateToDbAgentState } from "@/server/runtime/signals/agent-state";
import {
  applyTaskOwnerMutations,
  taskEntitySourcesForOwnerMutations,
  type TaskOwnerMutation,
} from "@/server/task-state/owner-mutations";
import {
  cancelTaskCardMutation,
  lockTaskCardMutation,
  recordTaskCardUpsert,
  type TaskCardMutation,
  type TaskViewWriterKind,
} from "@/server/task-state/card-publication";
import {
  lockLifecycleOwnerProjection,
  type LockedLifecycleOwnerProjection,
} from "@/server/task-state/lifecycle-owner-projection";
import type { Tx } from "@/server/task-state/tx";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
  type LockedValidationCancellation,
  type ValidationCancellationPrelock,
  type ValidationCancellationRequest,
} from "@/server/engine/validation-rounds";

export interface RuntimeAgentLifecycleInput<TApplied = never> {
  taskId: string;
  agentId: number;
  signalId: string;
  payload: AgentLifecycleEventPayload;
  obsoleteReason?: string;
  agentAlreadyLocked?: boolean;
  /** A batch caller will allocate one shared task card cursor after all facts apply. */
  deferTaskCardCursor?: boolean;
  /** False for idle process rest bookkeeping, which leaves `tasks.updated_at` alone. */
  touchUpdatedAt?: boolean;
  taskCard?: RuntimeSignalTaskCard;
  projectionOverride?: Partial<AgentLifecycleProjection>;
  lockOwners?: (tx: Tx) => Promise<void>;
  onApplied?: Parameters<typeof appendAndProjectAgentLifecycle<TApplied>>[1]["onApplied"];
}

export interface RuntimeSignalTaskCard {
  reservation: TaskCardMutation;
  owners?: RuntimeSignalLifecycleOwnerRows;
  /** Set only through `markRuntimeSignalTaskCardChanged`. */
  readonly changed: boolean;
  /** Some change in this signal is task activity, so the card write stamps `updated_at`. */
  readonly activity: boolean;
}

export function newRuntimeSignalTaskCard(reservation: TaskCardMutation): RuntimeSignalTaskCard {
  return { reservation, changed: false, activity: false };
}

export function markRuntimeSignalTaskCardChanged(
  card: RuntimeSignalTaskCard,
  options: { activity: boolean },
): void {
  const mutable = card as { changed: boolean; activity: boolean };
  mutable.changed = true;
  if (options.activity) mutable.activity = true;
}

async function lockRuntimeLifecycleTask(
  tx: Tx,
  taskId: string,
  writerKind: TaskViewWriterKind,
  taskCard?: RuntimeSignalTaskCard,
) {
  if (usableRuntimeSignalOwners(tx, taskCard?.owners) && taskCard.owners.task.id === taskId)
    return {
      task: taskCard.owners.task,
      target: taskCard.reservation,
      prefix: lifecycleTaskPrefixFromLockedRows(tx, taskCard.owners.task, taskCard.owners.state),
    };
  const [identity] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!identity) throw new Error(`Task ${taskId} does not exist`);
  const target = { projectId: identity.projectId, taskId, writerKind };
  const reservation = taskCard?.reservation ?? (await lockTaskCardMutation(tx, target));
  if (reservation.projectId !== identity.projectId || reservation.taskId !== taskId) {
    throw new Error(`runtime task-card reservation does not own task ${taskId}`);
  }
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) throw new Error(`Task ${taskId} does not exist`);
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (!state) throw new Error(`Task ${taskId} has no lifecycle projection`);
  return { task, target: reservation, prefix: lifecycleTaskPrefixFromLockedRows(tx, task, state) };
}

async function appendRuntimeAgentLifecycleAfterTaskLocks<TApplied>(
  tx: Tx,
  input: RuntimeAgentLifecycleInput<TApplied>,
  prefix: LockedLifecycleTaskPrefix,
  options: { ownersAlreadyLocked?: true } = {},
): Promise<LifecycleAppendResult<TApplied>> {
  if (prefix.taskId !== input.taskId || prefix.transaction !== tx)
    throw new Error("Runtime lifecycle task prefix does not match its transaction and task");
  const agentQuery = tx
    .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.id, input.agentId)));
  const owner = usableRuntimeSignalOwners(tx, input.taskCard?.owners)
    ? input.taskCard.owners
    : undefined;
  const [agent] =
    owner?.agent.id === input.agentId
      ? [owner.agent]
      : input.agentAlreadyLocked
        ? await agentQuery.limit(1)
        : await agentQuery.for("update").limit(1);
  if (!agent)
    throw new Error(`Agent ${String(input.agentId)} does not belong to task ${input.taskId}`);
  const base = {
    taskId: input.taskId,
    lockedTaskPrefix: prefix,
    agentId: input.agentId,
    dedupeKey: `runtime-signal:${input.signalId}:agent`,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    ...(owner?.agent.id === input.agentId
      ? {
          lockedSubject: owner.agent,
          onSubjectUpdated: (row: typeof agents.$inferSelect) => {
            owner.agent = row;
          },
        }
      : {}),
    source: "runtime" as const,
    payload: input.payload,
    ...(input.projectionOverride ? { projectionOverride: input.projectionOverride } : {}),
    ...(input.agentAlreadyLocked ? { subjectAlreadyLocked: true } : {}),
    ...(input.obsoleteReason ? { preclassifiedObsoleteReason: input.obsoleteReason } : {}),
  };
  if (options.ownersAlreadyLocked) {
    return appendAndProjectAgentLifecycle(tx, {
      ...base,
      ownersAlreadyLocked: true,
      ...(input.onApplied ? { onApplied: input.onApplied } : {}),
    });
  }
  if (input.lockOwners) {
    return appendAndProjectAgentLifecycle(tx, {
      ...base,
      lockOwners: input.lockOwners,
      ...(input.onApplied ? { onApplied: input.onApplied } : {}),
    });
  }
  return appendAndProjectAgentLifecycle(tx, base);
}

export async function appendRuntimeAgentLifecycle<TApplied = never>(
  tx: Tx,
  input: RuntimeAgentLifecycleInput<TApplied>,
): Promise<LifecycleAppendResult<TApplied>> {
  const { target, prefix } = await lockRuntimeLifecycleTask(
    tx,
    input.taskId,
    "agent",
    input.taskCard,
  );
  const result = await appendRuntimeAgentLifecycleAfterTaskLocks(tx, input, prefix);
  if (result.publicationIntent && input.taskCard) {
    markRuntimeSignalTaskCardChanged(input.taskCard, {
      activity: input.touchUpdatedAt !== false,
    });
  } else if (result.publicationIntent && !input.deferTaskCardCursor) {
    await recordTaskCardUpsert(tx, target, { touchUpdatedAt: input.touchUpdatedAt !== false });
  } else if (!input.taskCard) {
    await cancelTaskCardMutation(tx, target);
  }
  return result;
}

/** Lock the bounded task and agent owners shared by repository lifecycle facts. */
export async function lockRuntimeRepositoryLifecycleOwners(
  tx: Tx,
  taskId: string,
  signalAgentId: number,
  taskCard?: RuntimeSignalTaskCard,
): Promise<{
  coordinatorAgentId: number | null;
  agentIds: number[];
  validationCancellationRequest: ValidationCancellationRequest | null;
  validationCancellationPrelock: ValidationCancellationPrelock | null;
}> {
  const validationCancellationRequest = await readCurrentResultValidationCancellationRequest(tx, {
    taskId,
    reason: "Validation cancelled because the submitted Result became stale.",
  });
  const validationCancellationPrelock = validationCancellationRequest
    ? await prelockValidationCancellationOwners(tx, validationCancellationRequest)
    : null;
  const { task, target } = await lockRuntimeLifecycleTask(tx, taskId, "agent", taskCard);
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId)).limit(1);
  if (!state) throw new Error(`Task ${taskId} has no lifecycle projection`);
  const [coordinator] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
  const agentIds = [...new Set([signalAgentId, ...(coordinator ? [coordinator.id] : [])])].sort(
    (left, right) => left - right,
  );
  await lockLifecycleOwnerProjection(tx, task, state, [], agentIds);
  if (!taskCard) await cancelTaskCardMutation(tx, target);
  return {
    coordinatorAgentId: coordinator?.id ?? null,
    agentIds,
    validationCancellationRequest,
    validationCancellationPrelock,
  };
}

export async function appendRuntimeAgentLifecycleWithMutations(
  tx: Tx,
  input: Omit<RuntimeAgentLifecycleInput<void>, "lockOwners" | "onApplied"> & {
    ownerMutations: readonly TaskOwnerMutation[];
    lockedOwnerProjection?: LockedLifecycleOwnerProjection;
    afterOwnerMutations?: (tx: Tx) => Promise<readonly TaskEntityDependencySource[]>;
  },
): Promise<LifecycleAppendResult<void>> {
  const processPayload = input.payload;
  if (!("runtimeId" in processPayload)) {
    throw new TypeError("runtime agent lifecycle mutation requires process identity");
  }
  const { task, target, prefix } = await lockRuntimeLifecycleTask(
    tx,
    input.taskId,
    "agent",
    input.taskCard,
  );
  const [state] = usableRuntimeSignalOwners(tx, input.taskCard?.owners)
    ? [input.taskCard.owners.state]
    : await tx.select().from(taskStates).where(eq(taskStates.taskId, input.taskId)).limit(1);
  if (!state) throw new Error(`Task ${input.taskId} has no lifecycle projection`);
  if (!input.lockedOwnerProjection && !usableRuntimeSignalOwners(tx, input.taskCard?.owners)) {
    await lockLifecycleOwnerProjection(tx, task, state, input.ownerMutations);
  }
  const matchingAgentMutation = input.ownerMutations.find(
    (mutation): mutation is Extract<TaskOwnerMutation, { ownerKind: "agent" }> =>
      mutation.ownerKind === "agent" && mutation.ownerId === input.agentId,
  );
  const changes = matchingAgentMutation?.changes;
  const statusRefreshAgentId = changes?.state !== undefined ? input.agentId : undefined;
  const projectionOverride = changes
    ? ({
        ...(changes.state !== undefined ? { state: changes.state } : {}),
        ...(changes.runtimeId !== undefined ? { runtimeId: changes.runtimeId } : {}),
        ...(changes.executionGeneration !== undefined
          ? { executionGeneration: changes.executionGeneration }
          : {}),
        ...(changes.pid !== undefined ? { pid: changes.pid } : {}),
        ...(changes.turnIncarnationId !== undefined
          ? { turnIncarnationId: changes.turnIncarnationId }
          : {}),
        ...(changes.turnEpoch !== undefined ? { turnEpoch: changes.turnEpoch } : {}),
        ...(changes.runtimeObservedState !== undefined
          ? { runtimeObservedState: changes.runtimeObservedState }
          : {}),
        ...(changes.runtimeObservedAt !== undefined
          ? { runtimeObservedAt: changes.runtimeObservedAt }
          : {}),
        ...(changes.runtimeObservedSpawnIncarnationId !== undefined
          ? { runtimeObservedSpawnIncarnationId: changes.runtimeObservedSpawnIncarnationId }
          : {}),
        ...(changes.runtimeObservedTurnEpoch !== undefined
          ? { runtimeObservedTurnEpoch: changes.runtimeObservedTurnEpoch }
          : {}),
        ...(changes.stoppedAt !== undefined ? { stoppedAt: changes.stoppedAt } : {}),
        ...(changes.lastSpawnAt !== undefined ? { lastSpawnAt: changes.lastSpawnAt } : {}),
        ...(changes.runningMs !== undefined ? { runningMs: changes.runningMs } : {}),
        ...(changes.runningSince !== undefined ? { runningSince: changes.runningSince } : {}),
      } satisfies Partial<AgentLifecycleProjection>)
    : undefined;
  const result = await appendRuntimeAgentLifecycleAfterTaskLocks(
    tx,
    {
      ...input,
      ...(projectionOverride ? { projectionOverride } : {}),
      onApplied: async (ownerTx) => {
        await applyTaskOwnerMutations(ownerTx, task, input.ownerMutations, {
          agentStatusRefreshOwnedByLifecycle: statusRefreshAgentId,
        });
        const additionalSources = (await input.afterOwnerMutations?.(ownerTx)) ?? [];
        // Exact, not `true`. A runtime fact often moves only the
        // `runtimeObserved*` columns, which no task view reads; a blanket
        // change would publish a frame naming `plans`, `results`, `agents` and
        // `task.actions` for each of them.
        return {
          value: undefined,
          taskViewsChanged: true,
          channelStatusRefreshRequired: statusRefreshAgentId !== undefined,
          sources: [
            ...taskEntitySourcesForOwnerMutations(input.ownerMutations),
            ...additionalSources,
          ],
        };
      },
    },
    prefix,
    { ownersAlreadyLocked: true },
  );
  if (result.publicationIntent && input.taskCard) {
    markRuntimeSignalTaskCardChanged(input.taskCard, {
      activity: input.touchUpdatedAt !== false,
    });
  } else if (result.publicationIntent && !input.deferTaskCardCursor) {
    await recordTaskCardUpsert(tx, target, { touchUpdatedAt: input.touchUpdatedAt !== false });
  } else if (!input.taskCard) {
    await cancelTaskCardMutation(tx, target);
  }
  return result;
}

export function runtimeLifecyclePayloadIdentity(input: {
  agentId: number;
  runtimeId: string;
  executionGeneration?: number;
  spawnIncarnationId?: string;
}) {
  const executionGeneration = input.executionGeneration ?? 0;
  if (!input.spawnIncarnationId && executionGeneration !== 0) return null;
  return {
    agentId: input.agentId,
    runtimeId: input.runtimeId,
    executionGeneration,
    spawnIncarnationId: input.spawnIncarnationId ?? null,
  } as const;
}

type RuntimeAgentLifecycleSignal = Extract<
  RuntimeSignal,
  {
    type:
      | "AgentSpawned"
      | "SpawnFailed"
      | "AgentStateChanged"
      | "AgentExited"
      | "AgentInactivityObserved"
      | "WorktreeChanged"
      | "CommitDetected";
  }
>;

export function agentLifecyclePayloadForSignal(
  signal: RuntimeAgentLifecycleSignal,
  runtimeId: string,
): AgentLifecycleEventPayload | null {
  const agentId = Number.parseInt(signal.agentId, 10);
  const identity = runtimeLifecyclePayloadIdentity({
    agentId,
    runtimeId,
    executionGeneration: signal.executionGeneration,
    spawnIncarnationId: signal.spawnIncarnationId,
  });
  if (!Number.isSafeInteger(agentId) || !identity) return null;
  // runtimeObservedAt is app processing time, not runtime emission time.
  // The transport span carries the emission timestamp as signal.emitted_at.
  switch (signal.type) {
    case "AgentSpawned":
      return {
        type: "AgentLifecycleSpawned",
        ...identity,
        pid: signal.pid,
        turnEpoch: signal.turnEpoch ?? 0,
      };
    case "SpawnFailed":
      return { type: "AgentLifecycleSpawnFailed", ...identity, error: signal.error };
    case "AgentStateChanged":
      if (signal.turnEpoch === undefined && identity.executionGeneration !== 0) return null;
      return {
        type: "AgentLifecycleStateChanged",
        ...identity,
        turnEpoch: signal.turnEpoch ?? 0,
        state: mapWireStateToDbAgentState(signal.state.newState),
        runtimeObservedAt: new Date().toISOString(),
      };
    case "AgentExited":
      return {
        type: "AgentLifecycleExited",
        ...identity,
        exitCode: signal.exitCode,
        signal: signal.signal,
        reason: signal.exitReason,
        runtimeObservedAt: new Date().toISOString(),
      };
    case "AgentInactivityObserved":
      return {
        type: "AgentLifecycleInactivityObserved",
        ...identity,
        lastActivityAt: signal.lastActivity,
      };
    case "WorktreeChanged":
      return {
        type: "WorktreeChanged",
        ...identity,
        dirty: signal.dirty,
        changedFileCount: signal.changedFiles.length,
        ...(signal.assignedBranch ? { assignedBranch: signal.assignedBranch } : {}),
        ...(signal.assignedBranchHead ? { assignedBranchHead: signal.assignedBranchHead } : {}),
        uncommittedOnly: true,
        ...(signal.summaryOnly ? { summaryOnly: true } : {}),
        ...(signal.streamEpoch ? { streamEpoch: signal.streamEpoch } : {}),
        ...(signal.stateSequence ? { stateSequence: signal.stateSequence } : {}),
        ...(signal.observedAt ? { observedAt: signal.observedAt } : {}),
      };
    case "CommitDetected":
      return {
        type: "CommitDetected",
        ...identity,
        sha: signal.sha,
        branch: signal.branch.slice(0, 512),
        message: signal.message.slice(0, 1_000),
        changedFileCount: signal.changedFiles.length,
        ...(signal.streamEpoch ? { streamEpoch: signal.streamEpoch } : {}),
        ...(signal.stateSequence ? { stateSequence: signal.stateSequence } : {}),
        ...(signal.observedAt ? { observedAt: signal.observedAt } : {}),
      };
  }
}

/**
 * Did this signal observe the branch AFTER the attempt froze it?
 *
 * The fence is frozen per attempt at submission: the runtime's own
 * emitted-signal high-water when the `WorktreeStatus` probe answers, the
 * control plane's applied high-water when it does not. Either way a sequence
 * at or below it belongs to an observation that predates the submission, and
 * the head it reports is history, not a contradiction. Without this an agent
 * that commits, resets back, and then submits gets its fresh attempt killed by
 * the in-flight signal describing the commit it already undid.
 *
 * A missing or malformed fence rejects. Only attempts submitted before the
 * fence existed have one, and they are exactly the rows that have never been
 * invalidatable; leaving them alone is the conservative reading.
 */
const storedFenceSchema = z.object({
  runtimeId: z.string().min(1),
  streamEpoch: z.string().nullish(),
  stateSequenceHighWater: z.number().int().nonnegative(),
});

function observationIsAfterSubmission(
  barrier: JsonValue | undefined,
  signal: { runtimeId: string; streamEpoch?: string; stateSequence?: number },
): boolean {
  const fence = storedFenceSchema.safeParse(barrier);
  if (!fence.success) return false;
  const { runtimeId, streamEpoch, stateSequenceHighWater } = fence.data;
  // The agent moved runtimes since the fence was taken. Only the runtime that
  // owns the agent row reaches this code at all, so whatever it is reporting
  // was observed after the move, and therefore after the submission.
  if (runtimeId !== signal.runtimeId) return true;
  // No stream was installed when the fence was taken, so there is no sequence
  // to compare against and nothing could have been applied before it.
  if (streamEpoch === null || streamEpoch === undefined) return true;
  if (!signal.streamEpoch || signal.stateSequence === undefined) return false;
  // A new epoch means the stream restarted after the fence; its sequences are
  // not comparable to the frozen one, and every one of them is later.
  if (streamEpoch !== signal.streamEpoch) return true;
  return signal.stateSequence > stateSequenceHighWater;
}

export async function invalidateCurrentRepositoryResult(
  tx: Tx,
  input: {
    taskId: string;
    runtimeId: string;
    signalId: string;
    agentId: number;
    streamEpoch?: string;
    stateSequence?: number;
    coordinatorAgentId?: number | null;
    prelockedAgentIds?: readonly number[];
    validationCancellationRequest?: ValidationCancellationRequest | null;
    validationCancellationPrelock?: ValidationCancellationPrelock | null;
    taskCard?: RuntimeSignalTaskCard;
    /** The surrounding entity boundary owns the one durable version allocation. */
    deferTaskCardCursor?: boolean;
    /**
     * Where a branch ref points, as the signal saw it. A frozen item is
     * contradicted when this names ITS branch and a different sha.
     *
     * Not "the worktree's HEAD": a Result freezes a branch, and that branch
     * can move while another one is checked out, or stay put while the agent
     * works on a detour. Matching on the branch is also what keeps a worker's
     * commits away from the coordinator's Result.
     *
     * `headSha: null` is a named ref that does NOT resolve, which the runtime
     * reports when the branch was deleted or renamed away. That is the frozen
     * sha leaving in the most complete way available, so it contradicts. It is
     * distinct from the caller passing no observation for an agent without an
     * assigned branch.
     */
    observed: { branch: string; headSha: string | null };
  },
): Promise<RepositoryResultInvalidation | null> {
  const { task, target } = await lockRuntimeLifecycleTask(
    tx,
    input.taskId,
    "result",
    input.taskCard,
  );
  const candidates = await tx
    .select({
      itemId: resultItems.id,
      resultId: taskResults.id,
      attemptId: resultAttempts.id,
      cycle: resultAttempts.cycle,
      snapshotBranch: resultItems.snapshotBranch,
      snapshotHeadSha: resultItems.snapshotHeadSha,
      displayMetadata: resultItems.displayMetadata,
    })
    .from(taskResults)
    .innerJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, taskResults.currentAttemptId),
        eq(resultAttempts.state, "submitted"),
      ),
    )
    .innerJoin(
      resultItems,
      and(
        eq(resultItems.attemptId, resultAttempts.id),
        inArray(resultItems.registeredType, ["repository_snapshot", "goal_child_snapshot"]),
        inArray(resultItems.role, ["primary", "supporting"]),
        eq(resultItems.snapshotSourceTaskId, input.taskId),
      ),
    )
    .where(and(eq(taskResults.taskId, input.taskId), eq(taskResults.state, "open")))
    .orderBy(asc(resultItems.position), asc(resultItems.id));
  const candidate = candidates.find(({ snapshotBranch, snapshotHeadSha, displayMetadata }) => {
    if (!snapshotBranch || !snapshotHeadSha) return false;
    if (snapshotBranch !== input.observed.branch) return false;
    if (snapshotHeadSha.toLowerCase() === input.observed.headSha?.toLowerCase()) return false;
    return observationIsAfterSubmission(displayMetadata.runtimeStreamBarrier, input);
  });
  if (!candidate) {
    if (!input.taskCard) await cancelTaskCardMutation(tx, target);
    return null;
  }

  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .for("update")
    .limit(1);
  if (!state) {
    if (!input.taskCard) await cancelTaskCardMutation(tx, target);
    return null;
  }
  const [discoveredCoordinator] =
    input.coordinatorAgentId === undefined
      ? await tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
          .limit(1)
      : input.coordinatorAgentId === null
        ? []
        : [{ id: input.coordinatorAgentId }];
  const coordinator = discoveredCoordinator;
  const exactAgentIds = [input.agentId, ...(coordinator ? [coordinator.id] : [])].sort(
    (left, right) => left - right,
  );
  if (
    input.prelockedAgentIds &&
    exactAgentIds.some((id) => !input.prelockedAgentIds?.includes(id))
  ) {
    throw new Error("repository lifecycle owner set is incomplete");
  }
  await lockLifecycleOwnerProjection(
    tx,
    task,
    state,
    [],
    exactAgentIds,
    input.prelockedAgentIds !== undefined,
  );
  const payload: TaskLifecycleEventPayload = {
    type: "ResultInvalidated",
    cycle: candidate.cycle,
    resultId: candidate.resultId,
    attemptId: candidate.attemptId,
    itemId: candidate.itemId,
  };
  let activeValidationChanged = false;
  let validationCancellation: LockedValidationCancellation | null = null;
  let validationOwnerTaskIds: string[] = [];
  const result = await appendAndProjectTaskLifecycle(tx, {
    taskId: input.taskId,
    dedupeKey: `runtime-signal:${input.signalId}:result-invalidated`,
    previousLifecycleEventId: state.lastLifecycleEventId,
    source: "runtime",
    payload,
    lockOwners: async (ownerTx) => {
      const [lockedResult] = await ownerTx
        .select({
          resultId: taskResults.id,
          attemptId: taskResults.currentAttemptId,
        })
        .from(taskResults)
        .where(and(eq(taskResults.id, candidate.resultId), eq(taskResults.taskId, input.taskId)))
        .for("update", { of: taskResults })
        .limit(1);
      const [lockedAttempt] = lockedResult?.attemptId
        ? await ownerTx
            .select({ id: resultAttempts.id })
            .from(resultAttempts)
            .where(
              and(
                eq(resultAttempts.id, lockedResult.attemptId),
                eq(resultAttempts.state, "submitted"),
              ),
            )
            .for("update")
            .limit(1)
        : [];
      if (
        input.validationCancellationRequest &&
        input.validationCancellationPrelock &&
        input.validationCancellationRequest.target.kind === "result" &&
        input.validationCancellationRequest.target.attemptId === candidate.attemptId
      ) {
        validationCancellation = await discoverAndLockValidationCancellation(
          ownerTx,
          input.validationCancellationRequest,
          input.validationCancellationPrelock,
        );
        validationOwnerTaskIds = validationCancellation.validatorAgents.map(
          (agent) => agent.taskId,
        );
      }
      return {
        ...(await readLifecycleOwnerIds(ownerTx, input.taskId, candidate.cycle)),
        currentResultId: lockedResult?.resultId ?? null,
        currentResultAttemptId: lockedAttempt?.id ?? null,
      };
    },
    onApplied: async (ownerTx) => {
      const updated = await ownerTx
        .update(resultAttempts)
        .set({ state: "invalidated", updatedAt: new Date() })
        .where(
          and(eq(resultAttempts.id, candidate.attemptId), eq(resultAttempts.state, "submitted")),
        )
        .returning({ id: resultAttempts.id });
      if (updated.length === 1) {
        await settlePendingAcceptanceOnAttemptExit(ownerTx, {
          attemptId: candidate.attemptId,
          code: "result_invalidated",
        });
        if (validationCancellation) {
          const cancelled = await applyLockedValidationCancellation(
            ownerTx,
            validationCancellation,
          );
          activeValidationChanged = cancelled.cancelledValidationIds.length > 0;
        }
      }
      return { value: updated.length === 1, taskViewsChanged: updated.length === 1 };
    },
  });
  if (result.publicationIntent && input.taskCard)
    markRuntimeSignalTaskCardChanged(input.taskCard, { activity: true });
  else if (result.publicationIntent && !input.deferTaskCardCursor)
    await recordTaskCardUpsert(tx, target);
  else if (!input.taskCard) await cancelTaskCardMutation(tx, target);
  return {
    ...result,
    activeValidationChanged,
    validationOwnerTaskIds,
  };
}

export interface RepositoryResultInvalidation extends LifecycleAppendResult<boolean> {
  activeValidationChanged: boolean;
  validationOwnerTaskIds: readonly string[];
}

/**
 * Publish one entity mutation per task named by these intents.
 *
 * A batch can mix intents that know their exact sources (everything appended
 * through `appendRuntimeAgentLifecycleWithMutations`) with intents that do not
 * (`appendRuntimeAgentLifecycle` passes no `onApplied`, so it reports none), and
 * runtime reconciliation does exactly that. Coarse wins: one source-less intent
 * for a task publishes the whole declaration for that task and discards the
 * narrowing, because a narrowing derived from a subset of a task's writes can
 * only be wrong. Only when every intent for a task carries sources does their
 * union go out as an exact `entitySources` declaration.
 */
/** Capture single-task signal frames after owner writes, under their existing owner locks. */
export function prepareRuntimeLifecyclePublication(
  tx: Tx,
  taskId: string,
  intents: readonly (LifecyclePublicationIntent | null | undefined)[],
  key: string,
  owners?: RuntimeSignalLifecycleOwnerRows,
): boolean {
  const applied = intents.filter((intent) => intent?.taskViewsChanged);
  if (applied.some((intent) => intent?.taskId !== taskId || intent.sources === undefined))
    return false;
  if (applied.length === 0) return true;
  return collectPrecommitPreparation(tx, key, async (ownerTx, root) => {
    const sources = new Set(applied.flatMap((intent) => intent?.sources ?? []));
    const declared = takeTaskEntitySources(ownerTx, taskId);
    for (const source of taskEntityDependencySourceEnum)
      if (declared.includes(source)) sources.add(source);
    const boundary = productionTaskEntityMutationBoundary(root);
    const publication = await boundary.captureCommittedBatchInTransaction(
      ownerTx as Tx,
      [{ taskId, sources }],
      usableRuntimeSignalOwners(ownerTx as Tx, owners) && owners.task.id === taskId
        ? {
            lockedTaskPrefix: lifecycleTaskPrefixFromLockedRows(
              ownerTx as Tx,
              owners.task,
              owners.state,
            ),
          }
        : {},
    );
    // This immutable publication fact is the final, fully recomputed post-image,
    // not an initial owner row or authority carried into another transaction.
    const snapshot = publication.installs.find((install) => install.snapshot.entity.id === taskId)
      ?.snapshot.entity;
    if (snapshot) {
      // Validate the owner fields without evaluating the pending version getter.
      const candidate = Object.fromEntries(
        Object.keys(snapshot).map((key) => [
          key,
          key === "version" ? null : snapshot[key as keyof typeof snapshot],
        ]),
      );
      const card = taskEntitySchema.safeParse(candidate);
      if (card.success) {
        Object.defineProperty(card.data, "version", {
          enumerable: true,
          get: () => snapshot.version,
        });
        seedCommittedTaskCard(ownerTx, card.data);
      }
    }
    boundary.publishAfterCommit(
      ownerTx as Tx,
      publication,
      [taskId],
      key,
      async (db, settlement) => {
        await publishCommittedTaskMutation(db, {
          taskId,
          signals: [{ tag: "taskStateChanged" }, { tag: "agentChanged" }],
          settlement,
        });
      },
    );
  });
}

export async function publishRuntimeLifecycleIntents(
  db: AppDb,
  intents: readonly (LifecyclePublicationIntent | null | undefined)[],
  authority?: SessionAuthority,
  options?: { containTaskFailures?: boolean },
): Promise<void> {
  void authority;
  const exactByTask = new Map<string, Set<TaskEntityDependencySource> | null>();
  for (const intent of intents) {
    if (!intent?.taskViewsChanged) continue;
    const resident = exactByTask.get(intent.taskId);
    if (resident === null) continue;
    if (intent.sources === undefined) {
      exactByTask.set(intent.taskId, null);
      continue;
    }
    const sources = resident ?? new Set<TaskEntityDependencySource>();
    for (const source of intent.sources) sources.add(source);
    exactByTask.set(intent.taskId, sources);
  }
  const publishTask = async (taskId: string, publish: () => Promise<void>) => {
    try {
      await publish();
    } catch (error) {
      if (!options?.containTaskFailures || error instanceof SessionSupersededError) throw error;
      console.error("[runtime-reconciliation] task lifecycle publication failed", taskId, error);
    }
  };
  for (const [taskId, sources] of exactByTask) {
    if (sources?.size === 0) continue;
    // The legacy signal pair is the same either way: `entitySources` overrides
    // only how the entity frame is derived, and the compatibility
    // `taskCardChanged` fan-out still has to reach card lists. What changes is
    // that a no-op signal now produces no intent at all, so neither fires.
    await publishTask(taskId, () =>
      publishCommittedTaskMutationWithoutPreImage(db, {
        taskId,
        signals: [{ tag: "taskStateChanged" }, { tag: "agentChanged" }],
        ...(sources === null
          ? { slices: ["taskState", "agents", "results"] as const }
          : { entitySources: [...sources] }),
      }),
    );
  }
  const goalExecutionChildren = [...exactByTask]
    .filter(([, sources]) => sources?.has("agents.goal_execution"))
    .map(([taskId]) => taskId);
  if (goalExecutionChildren.length > 0) {
    const childRows = await db
      .select({ goalTaskId: tasks.goalTaskId })
      .from(tasks)
      .where(inArray(tasks.id, goalExecutionChildren));
    const goalTaskIds = [
      ...new Set(
        childRows.flatMap((child) => (child.goalTaskId === null ? [] : [child.goalTaskId])),
      ),
    ];
    if (options?.containTaskFailures) {
      for (const taskId of goalTaskIds)
        await publishTask(taskId, () =>
          publishTaskEntitySources(db, [{ taskId, sources: ["agents.goal_execution"] }]),
        );
    } else {
      await publishTaskEntitySources(
        db,
        goalTaskIds.map((taskId) => ({ taskId, sources: ["agents.goal_execution"] })),
      );
    }
  }
}
