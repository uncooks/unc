import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { isRetryEnabled } from "@/server/db/agent-retry";
import type { AppDb } from "@/server/db/client";
import type { AgentConfig } from "@/server/db/json-types";
import {
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  RETIRED_STOP_REASON,
  validatorRecycleStopArmed,
} from "@/server/db/lifecycle";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  agents,
  events,
  projects,
  roles,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  validations,
  workflows,
} from "@/server/db/schema";
import {
  EXECUTION_REPO_INVALIDATED,
  ExecutionRepoUnavailableError,
  resolveStoredReadOnlyExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import {
  pinnedRepositoryMatchesSnapshot,
  readPinnedRepositoryReadiness,
  readTaskExecutionRepository,
  TaskRepositoryExecutionHeld,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { isFinalDeliberateStop } from "@/server/engine/agent-input-capability";
import { RESUME_CONTINUE_NUDGE } from "@/server/engine/messages";
import { recordRetryContinueTranscript } from "@/server/engine/recovery-continue";
import type { Tx } from "@/server/task-state/tx";
import { projectRepoSelection } from "@/server/engine/repo";
import { activeConversationBranchRolloverSql } from "@/server/engine/results/conversation-branch-rollover-query";
import { lockRuntimeEligibilityForTask } from "@/server/engine/runtime-pinning";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { NUDGE_LOOP_ERROR_TYPE } from "@/server/engine/system-input-counter";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import {
  armValidatorRestartLoss,
  dispatchValidatorRestartLoss,
} from "@/server/engine/manual-agent-replacement";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { logStateDecision } from "@/server/logging/state-decisions";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { withSchedulerAdmission, type SchedulerAdmissionHooks } from "@/server/scheduler/admission";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runtimeWakeAttemptFromEffect } from "@/server/task-state/effects/runtime-spawn";
import { type GoalStartWitness } from "@/server/task-state/goal-start-witness";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import {
  executeCanonicalFirstStart,
  type FirstStartActionEnvelope,
} from "@/server/task-state/seams/first-start";
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { createHash } from "node:crypto";
/** Commit canonical first start and its durable coordinator assignment. */
export async function spawnCoordinatorAndDeliverTask(
  db: AppDb,
  opts: {
    task: typeof tasks.$inferSelect;
    project: typeof projects.$inferSelect;
    coordinatorRoleId: string;
    rt: Pick<typeof runtimes.$inferSelect, "id">;
    spawnConfig: AgentConfig;
    autoResumeOnQuota: boolean;
    action: FirstStartActionEnvelope;
    ingress: "browser" | "scheduler";
    actorUserId?: string;
    participantUserId?: string;
    onCommittedFirstStart?: (receipt: { eventId: string; effectId: string }) => void;
    existingAgent?: typeof agents.$inferSelect;
    goalStartWitness?: GoalStartWitness;
    pinTaskRuntime?: boolean;
    requireRoutedStartDemand?: boolean;
    hooks?: { afterStateLock?: () => void | Promise<void> };
  },
): Promise<{ agentId: number; spawned: true }> {
  const result = await executeCanonicalFirstStart(db, {
    task: opts.task,
    coordinatorRoleId: opts.coordinatorRoleId,
    runtimeId: opts.rt.id,
    pinTaskRuntime: opts.pinTaskRuntime,
    spawnConfig: opts.spawnConfig,
    autoResumeOnQuota: opts.autoResumeOnQuota,
    action: opts.action,
    ingress: opts.ingress,
    actorUserId: opts.actorUserId,
    participantUserId: opts.participantUserId,
    onCommittedFirstStart: opts.onCommittedFirstStart,
    ...(opts.goalStartWitness === undefined ? {} : { goalStartWitness: opts.goalStartWitness }),
    ...(opts.existingAgent === undefined ? {} : { existingAgent: opts.existingAgent }),
    ...(opts.hooks === undefined ? {} : { hooks: opts.hooks }),
    ...(opts.requireRoutedStartDemand ? { requireRoutedStartDemand: true } : {}),
  });
  return { agentId: result.agentId, spawned: true };
}

export interface ScheduledDispatchConfiguration {
  workflow: typeof workflows.$inferSelect;
  coordinatorRole: typeof roles.$inferSelect;
  project: typeof projects.$inferSelect;
}

/** Recheck the retained checkout before a scheduled retry claims a new generation. */
async function retryCheckoutEntitled(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  snapshot: typeof agents.$inferSelect.executionRepo,
) {
  try {
    const repository = await readTaskExecutionRepository(tx, task);
    if (
      repository.kind === "pinned" &&
      !(await readPinnedRepositoryReadiness(tx, repository))?.ready
    )
      return false;
    if (snapshot?.readOnly) {
      const target = await resolveStoredReadOnlyExecutionTarget(tx, task.projectId, snapshot);
      return (
        !target.pinnedRepository ||
        (await readPinnedRepositoryReadiness(tx, target.pinnedRepository))?.ready === true
      );
    }
    return (
      repository.kind !== "pinned" ||
      (snapshot !== null && pinnedRepositoryMatchesSnapshot(repository, snapshot))
    );
    // oxlint-disable-next-line unc/no-swallowed-tx-catch -- Only typed checkout refusals become a hold; SQL errors escape.
  } catch (error) {
    if (
      error instanceof TaskRepositoryExecutionHeld ||
      error instanceof TaskRepositoryUnavailable ||
      error instanceof ExecutionRepoUnavailableError
    )
      return false;
    throw error;
  }
}

/** Advisory immutable launch snapshots; canonical first start owns locked admission. */
export async function readScheduledDispatchConfigurations(
  db: AppDb,
  taskIds: readonly string[],
): Promise<Map<string, ScheduledDispatchConfiguration>> {
  if (!taskIds.length) return new Map();
  const rows = await db
    .select({
      taskId: tasks.id,
      workflow: workflows,
      coordinatorRole: roles,
      project: projectRepoSelection(),
    })
    .from(tasks)
    .innerJoin(workflows, eq(workflows.id, tasks.workflowId))
    .innerJoin(roles, eq(roles.id, workflows.coordinatorRoleId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(inArray(tasks.id, taskIds));
  return new Map(rows.map(({ taskId, ...configuration }) => [taskId, configuration]));
}

/**
 * The refusals `resumeRetryParkedAgent` will never take back: a repository
 * fence, a nudge loop, a retired agent, and a deliberate stop (a user stop
 * keeps the retry marker). Read from a snapshot at selection
 * time and re-read under the lock, so the cleanup below acts on the same fact
 * the decision was made on.
 */
type RetryResumeRefusalFacts = Pick<
  typeof agents.$inferSelect,
  "errorType" | "stopReason" | "intentionalStopAt" | "shutdownRequestedAt" | "dreamingRequestedAt"
>;

function isPermanentResumeRefusal(agent: RetryResumeRefusalFacts): boolean {
  return (
    agent.errorType === EXECUTION_REPO_INVALIDATED ||
    agent.errorType === NUDGE_LOOP_ERROR_TYPE ||
    isSpawnFailureFence(agent.errorType) ||
    (agent.stopReason === RETIRED_STOP_REASON && agent.intentionalStopAt !== null) ||
    isFinalDeliberateStop(agent)
  );
}

function armRetryDropLoss(
  tx: Tx,
  agent: Pick<typeof agents.$inferSelect, "taskId" | "id" | "executionGeneration">,
  originCycle: number,
) {
  return armValidatorRestartLoss(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
    originCycle,
    ownerId: `retry-drop:${crypto.randomUUID()}`,
    reason: "the validator's scheduled retry was dropped",
  });
}

/**
 * Clear the retry marker for an agent this pass will never resume.
 *
 * Leaving the marker armed for a permanent refusal has the resume pass
 * re-select the same row every tick and refuse it again forever, while the
 * health derivation keeps reporting the task healthy on the strength of a
 * marker that will never fire. Dropping the marker puts the row in the
 * errored-with-nothing-armed shape the derivation turns into degraded +
 * recovery, which is how a human hears about it.
 *
 * `selected` is the unlocked snapshot the refusal was decided on, and it is the
 * fence. Between that decision and this transaction a user Start can clear the
 * fence and a fresh provider failure can arm a NEW, perfectly valid marker;
 * clearing that one would silently degrade a task that is mid-retry. So the
 * permanent reason is re-checked under the lock against the live row, and the
 * marker plus the execution generation must still be the ones the decision saw.
 * Anything else is abandoned and the next tick re-decides, the same shape as
 * the `selection_snapshot_stale` fence on the live-transition path below.
 *
 * A lost CAS means the row moved under us, so the next tick re-decides too.
 */
async function clearRetryMarkerForRefusedResume(
  db: AppDb,
  agentId: number,
  selected: RetryResumeRefusalFacts & {
    taskId: string;
    state: typeof agents.$inferSelect.state;
    executionGeneration: number;
    retryNotBefore: Date;
  },
): Promise<string | null> {
  const cleared = await commitOptionalTaskCardMutation<string | null>(
    db,
    {
      taskId: selected.taskId,
      writerKind: "agent",
      entitySources: ["agents", "task_effects"],
      signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
    },
    async (tx) => {
      const reject = () => ({ changed: false, value: null });
      const [live] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.taskId, selected.taskId)))
        .for("update")
        .limit(1);
      if (
        !live ||
        live.retryNotBefore === null ||
        !isPermanentResumeRefusal(live) ||
        live.state !== selected.state ||
        live.executionGeneration !== selected.executionGeneration ||
        live.retryNotBefore.getTime() !== selected.retryNotBefore.getTime()
      ) {
        return reject();
      }
      if (await readTaskExecutionPaused(tx, { taskId: selected.taskId, agentId })) return reject();
      const [updated] = await tx
        .update(agents)
        .set({ retryNotBefore: null, retryReason: null })
        .where(
          and(
            eq(agents.id, live.id),
            eq(agents.taskId, selected.taskId),
            eq(agents.executionGeneration, selected.executionGeneration),
            eq(agents.state, selected.state),
            eq(agents.retryNotBefore, selected.retryNotBefore),
          ),
        )
        .returning({ id: agents.id });
      if (!updated) return reject();
      await requestTaskDispatch(tx, selected.taskId);
      const [state] = await tx
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, live.taskId));
      if (!state) throw new Error("retry marker owner state missing");
      return { changed: true, value: await armRetryDropLoss(tx, live, state.cycle) };
    },
  );
  return cleared.value;
}

/**
 * Replace a retry-parked process once its marker comes due. A live old process
 * first gets an exact lifecycle stop request and durable stop effect. No wake
 * crosses that owner. After an exact exit reaches the lifecycle head, a second
 * pass advances generation and incarnation together, journals SpawnRequested,
 * and arms the replacement wake plus `continue` input for that new identity.
 */
export async function resumeRetryParkedAgent(
  db: AppDb,
  opts: {
    agentId: number;
    admission?: SchedulerAdmissionHooks;
    now?: Date;
    testHooks?: { afterSelection?: () => Promise<void> };
  },
): Promise<void> {
  db = withSchedulerAdmission(db, opts.admission);
  const rows = await db.select().from(agents).where(eq(agents.id, opts.agentId)).limit(1);
  const agent = rows[0];
  const selectedAt = opts.now ?? new Date();
  if (
    !agent?.runtimeId ||
    !isRuntimeConnected(agent.runtimeId) ||
    (agent.state !== "errored" && agent.state !== "unknown") ||
    agent.retryNotBefore === null ||
    agent.retryNotBefore > selectedAt
  ) {
    return;
  }
  const selected = {
    taskId: agent.taskId,
    runtimeId: agent.runtimeId,
    state: agent.state,
    errorType: agent.errorType,
    stopReason: agent.stopReason,
    intentionalStopAt: agent.intentionalStopAt,
    shutdownRequestedAt: agent.shutdownRequestedAt,
    dreamingRequestedAt: agent.dreamingRequestedAt,
    retryNotBefore: agent.retryNotBefore,
    executionGeneration: agent.executionGeneration,
    turnIncarnationId: agent.turnIncarnationId,
    pid: agent.pid,
    lastLifecycleEventId: agent.lastLifecycleEventId,
  } as const;
  await opts.testHooks?.afterSelection?.();
  if (await readTaskExecutionPaused(db, { taskId: agent.taskId, agentId: agent.id })) return;
  // The permanent refusals, checked here so the marker can be dropped.
  //
  // The two fences are enforced anyway, one layer down: this call passes
  // `runtimeEvidence: true` and `runtime-capacity.ts` blocks an
  // `execution_repo_invalidated` row and an errored `nudge_loop` row. But it
  // blocks them silently and leaves the marker, so the pass would keep coming
  // back. The retired check reads `stopReason`, which no other fence on this
  // path does, because generalizing the marker widens the set of rows that
  // reach here.
  if (isPermanentResumeRefusal(selected)) {
    const lossId = await clearRetryMarkerForRefusedResume(db, agent.id, selected);
    if (lossId !== null) await dispatchValidatorRestartLoss(db, lossId);
    return;
  }
  if (selected.turnIncarnationId === null || selected.lastLifecycleEventId === null) return;
  const selectedLifecycleEventId = selected.lastLifecycleEventId;
  const selectedSpawnIncarnationId = selected.turnIncarnationId;
  const occurrence = [
    String(agent.id),
    String(selected.executionGeneration),
    selected.turnIncarnationId,
    selected.retryNotBefore.toISOString(),
  ].join(":");

  if (selected.pid !== null) {
    // Runtime capacity is taken BEFORE the task, matching first-start and goal
    // validation. Opening the boundary around the whole transaction would flip
    // that order and give those paths a deadlock partner, so the boundary starts
    // after the runtime row is held.
    const stopBoundary = productionTaskEntityMutationBoundary(db);
    const stopSettlement = await stopBoundary.settleForPublication(
      db.transaction(async (tx) => {
        const runtime = await lockRuntimeCapacity(tx, selected.runtimeId);
        if (runtime?.status !== "connected") return { value: null, installs: [] };
        const [identity] = await tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, selected.taskId))
          .limit(1);
        if (!identity) return { value: null, installs: [] };
        const [quotaPolicy] = await tx
          .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
          .from(projects)
          .where(eq(projects.id, identity.projectId))
          .for("share")
          .limit(1);
        if (!quotaPolicy) return { value: null, installs: [] };
        return stopBoundary.mutateInTransaction<
          | { effectId: string; created: boolean }
          | { effectId: null; lossId: string | null; created: true }
          | null
        >(tx, selected.taskId, async (tx) => {
          const reject = (): { value: null; sources: [] } => ({ value: null, sources: [] });
          const [stateRow] = await tx
            .select({
              cycle: taskStates.cycle,
              phase: taskStates.phase,
              rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
            })
            .from(taskStates)
            .where(eq(taskStates.taskId, selected.taskId))
            .for("update")
            .limit(1);
          const [lockedAgent] = await tx
            .select()
            .from(agents)
            .where(and(eq(agents.id, agent.id), eq(agents.taskId, selected.taskId)))
            // Validation cancellation takes the validator row before its target
            // task. A skipped owner leaves the retry marker for the next tick.
            .for("update", { skipLocked: true })
            .limit(1);
          if (
            !stateRow ||
            !lockedAgent ||
            lockedAgent.runtimeId !== selected.runtimeId ||
            lockedAgent.state !== selected.state ||
            lockedAgent.retryNotBefore?.getTime() !== selected.retryNotBefore.getTime() ||
            lockedAgent.retryNotBefore > selectedAt ||
            lockedAgent.executionGeneration !== selected.executionGeneration ||
            lockedAgent.turnIncarnationId !== selected.turnIncarnationId ||
            lockedAgent.pid !== selected.pid ||
            lockedAgent.lastLifecycleEventId !== selectedLifecycleEventId ||
            validatorRecycleStopArmed(lockedAgent)
          ) {
            return reject();
          }
          if (await readTaskExecutionPaused(tx, { taskId: selected.taskId, agentId: agent.id }))
            return reject();
          if (stateRow.phase === "closed") {
            await tx
              .update(agents)
              .set({ retryNotBefore: null, retryReason: null })
              .where(
                and(
                  eq(agents.id, lockedAgent.id),
                  eq(agents.retryNotBefore, selected.retryNotBefore),
                  eq(agents.executionGeneration, selected.executionGeneration),
                  eq(agents.lastLifecycleEventId, selectedLifecycleEventId),
                ),
              );
            await requestTaskDispatch(tx, selected.taskId);
            const lossId = await armRetryDropLoss(tx, lockedAgent, stateRow.cycle);
            return {
              value: { effectId: null, created: true, lossId },
              sources: lossId ? ["agents", "task_effects"] : ["agents"],
            };
          }
          if (stateRow.rolloverActive) return reject();
          if (!isRetryEnabled(lockedAgent, quotaPolicy.autoResumeOnQuota)) return reject();
          if (!(await lockRuntimeEligibilityForTask(tx, runtime.id, selected.taskId))) {
            return reject();
          }
          const [existingStop] = await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, selected.taskId),
                eq(taskEffects.effectKind, "runtime_stop"),
                eq(taskEffects.target, String(agent.id)),
                eq(taskEffects.runtimeId, selected.runtimeId),
                eq(taskEffects.executionGeneration, selected.executionGeneration),
                selected.turnIncarnationId === null
                  ? isNull(taskEffects.spawnIncarnationId)
                  : eq(taskEffects.spawnIncarnationId, selected.turnIncarnationId),
                ne(taskEffects.state, "dead"),
              ),
            )
            .orderBy(taskEffects.id)
            .limit(1);
          if (existingStop) {
            return { value: { effectId: existingStop.id, created: false }, sources: [] };
          }
          if (!lockedAgent.lastLifecycleEventId) return reject();
          const originKey = stableTaskEffectOriginKey("retry_resume_stop", occurrence);
          const [intent] = preallocateEffectIntents([
            {
              kind: "runtime_stop" as const,
              target: String(lockedAgent.id),
              payload: { reason: "scheduled retry replacement" },
              runtimeOwner: {
                runtimeId: selected.runtimeId,
                agentId: String(lockedAgent.id),
                executionGeneration: selected.executionGeneration,
                ...(selected.turnIncarnationId === null
                  ? {}
                  : { spawnIncarnationId: selected.turnIncarnationId }),
              },
            },
          ]);
          if (!intent) return reject();
          const lifecycle = await appendAndProjectAgentLifecycle<string>(tx, {
            taskId: selected.taskId,
            agentId: lockedAgent.id,
            dedupeKey: `retry-resume-stop:${occurrence}:agent`,
            previousLifecycleEventId: lockedAgent.lastLifecycleEventId,
            source: "system",
            subjectAlreadyLocked: true,
            payload: {
              type: "AgentLifecycleStopRequested",
              agentId: lockedAgent.id,
              runtimeId: selected.runtimeId,
              executionGeneration: selected.executionGeneration,
              spawnIncarnationId: selected.turnIncarnationId,
              reason: "scheduled retry replacement",
            },
            lockOwners: () => Promise.resolve(),
            onApplied: async (ownerTx) => {
              const [effect] = await armOriginKeyEffects(
                ownerTx,
                { taskId: selected.taskId, originKey, originCycle: stateRow.cycle },
                [intent],
              );
              if (!effect) throw new Error("retry replacement stop effect was not armed");
              return { value: effect.id, taskViewsChanged: true };
            },
          });
          if (!lifecycle.applied || lifecycle.appliedResult === undefined) return reject();
          // The stop stamps the agent lifecycle and arms its runtime_stop effect.
          return {
            value: { effectId: lifecycle.appliedResult, created: true },
            sources: ["agents", "task_effects"],
          };
        });
      }),
      [selected.taskId],
    );
    const stop = stopSettlement.value;
    if (!stop) return;
    if (stop.created) {
      await publishCommittedTaskMutation(db, {
        taskId: selected.taskId,
        signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
        settlement: stopSettlement,
      });
    }
    if (stop.effectId !== null) {
      await runEffectSweep(db, {
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        effectIds: [stop.effectId],
        limit: 1,
      });
    } else if (stop.lossId) {
      await dispatchValidatorRestartLoss(db, stop.lossId);
    }
    return;
  }

  // Same runtime-then-task order as the stop branch above.
  const replacementBoundary = productionTaskEntityMutationBoundary(db);
  const replacementSettlement = await replacementBoundary.settleForPublication(
    db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, selected.runtimeId);
      if (runtime?.status !== "connected") return { value: null, installs: [] };
      const [identity] = await tx
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, selected.taskId))
        .limit(1);
      if (!identity) return { value: null, installs: [] };
      const [quotaPolicy] = await tx
        .select({ autoResumeOnQuota: projects.autoResumeOnQuota })
        .from(projects)
        .where(eq(projects.id, identity.projectId))
        .for("share")
        .limit(1);
      if (!quotaPolicy) return { value: null, installs: [] };
      return replacementBoundary.mutateInTransaction<
        | { kind: "settled"; lossId: string | null }
        | { kind: "replacement"; wakeEffectId: string; inputEffectId: string | null }
        | null
      >(tx, selected.taskId, async (tx) => {
        const reject = (): { value: null; sources: [] } => ({ value: null, sources: [] });
        const [task] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, selected.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const [stateRow] = await tx
          .select({
            cycle: taskStates.cycle,
            phase: taskStates.phase,
            rolloverActive: activeConversationBranchRolloverSql(taskStates.taskId),
          })
          .from(taskStates)
          .where(eq(taskStates.taskId, selected.taskId))
          .for("update")
          .limit(1);
        const [lockedAgent] = await tx
          .select()
          .from(agents)
          .where(and(eq(agents.id, agent.id), eq(agents.taskId, selected.taskId)))
          // Validation cancellation takes the validator row before its target
          // task. A skipped owner leaves the retry marker for the next tick.
          .for("update", { skipLocked: true })
          .limit(1);
        if (
          !task ||
          !stateRow ||
          !lockedAgent ||
          lockedAgent.runtimeId !== selected.runtimeId ||
          lockedAgent.state !== selected.state ||
          lockedAgent.pid !== null ||
          lockedAgent.retryNotBefore?.getTime() !== selected.retryNotBefore.getTime() ||
          lockedAgent.retryNotBefore > selectedAt ||
          lockedAgent.executionGeneration !== selected.executionGeneration ||
          lockedAgent.turnIncarnationId !== selected.turnIncarnationId ||
          lockedAgent.lastLifecycleEventId !== selectedLifecycleEventId ||
          validatorRecycleStopArmed(lockedAgent)
        ) {
          return reject();
        }
        if (stateRow.phase === "closed") {
          await tx
            .update(agents)
            .set({ retryNotBefore: null, retryReason: null })
            .where(
              and(
                eq(agents.id, lockedAgent.id),
                eq(agents.retryNotBefore, selected.retryNotBefore),
                eq(agents.executionGeneration, selected.executionGeneration),
                eq(agents.lastLifecycleEventId, selectedLifecycleEventId),
              ),
            );
          await requestTaskDispatch(tx, selected.taskId);
          const lossId = await armRetryDropLoss(tx, lockedAgent, stateRow.cycle);
          return {
            value: { kind: "settled" as const, lossId },
            sources: lossId ? ["agents", "task_effects"] : ["agents"],
          };
        }
        if (stateRow.rolloverActive) return reject();
        if (!(await retryCheckoutEntitled(tx, task, lockedAgent.executionRepo))) return reject();
        if (!isRetryEnabled(lockedAgent, quotaPolicy.autoResumeOnQuota)) return reject();
        if (!(await lockRuntimeEligibilityForTask(tx, runtime.id, selected.taskId))) {
          return reject();
        }
        const runningPasses = await tx
          .select()
          .from(validations)
          .where(
            and(
              eq(validations.validatorAgentId, lockedAgent.id),
              eq(validations.validatorExecutionGeneration, selected.executionGeneration),
              eq(validations.status, "running"),
            ),
          )
          .for("update");
        if (runningPasses.length > 1) return reject();
        const [runningPass] = runningPasses;
        // A validator only works on an assignment. With no running pass there is
        // nothing to continue, and a `continue` would replay the settled one.
        const [role] = await tx
          .select({ isValidator: roles.isValidator })
          .from(roles)
          .where(eq(roles.id, lockedAgent.roleId))
          .limit(1);

        const [terminal] = lockedAgent.lastLifecycleEventId
          ? await tx
              .select()
              .from(events)
              .where(eq(events.id, lockedAgent.lastLifecycleEventId))
              .limit(1)
          : [];
        const terminalPayload = terminal?.payload as
          | {
              type?: string;
              runtimeId?: string;
              executionGeneration?: number;
              spawnIncarnationId?: string | null;
              streamObsoleteReason?: string;
              pid?: number | null;
              runtimeObservedState?: string;
            }
          | undefined;
        if (isSpawnFailureFence(lockedAgent.errorType)) return reject();
        // A transient SpawnFailed parks the agent with no process behind it.
        const spawnFailedHead =
          terminalPayload?.type === "AgentLifecycleSpawnFailed" &&
          terminalPayload.streamObsoleteReason === undefined;
        // An ActiveAgents snapshot that no longer lists the process proves it
        // gone, like an exit does; a bare socket close does not.
        const reconciledAbsentHead =
          terminalPayload?.type === "AgentLifecycleReconciled" &&
          terminalPayload.pid === null &&
          terminalPayload.runtimeObservedState === "unknown";
        if (
          terminal?.lifecycleSubjectKind !== "agent" ||
          terminal.lifecycleTaskId !== selected.taskId ||
          terminal.lifecycleAgentId !== lockedAgent.id ||
          (terminalPayload?.type !== "AgentLifecycleExited" &&
            !spawnFailedHead &&
            !reconciledAbsentHead) ||
          terminalPayload.runtimeId !== selected.runtimeId ||
          terminalPayload.executionGeneration !== selected.executionGeneration ||
          terminalPayload.spawnIncarnationId !== selected.turnIncarnationId
        ) {
          logStateDecision({
            subject: "agent",
            subjectId: lockedAgent.id,
            decision: "rejected",
            reason: "retry_head_not_process_loss",
            site: "scheduled-dispatch.retry-resume",
            runtimeId: selected.runtimeId,
            agentId: lockedAgent.id,
            taskId: selected.taskId,
            executionGeneration: selected.executionGeneration,
            detail: { head_type: terminalPayload?.type ?? null },
          });
          return reject();
        }
        // Carry launch intent only from the failed process in this task cycle.
        // A process that exited after running uses ordinary resume semantics.
        const [failedWake] = spawnFailedHead
          ? await tx
              .select()
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.taskId, selected.taskId),
                  eq(taskEffects.originCycle, stateRow.cycle),
                  eq(taskEffects.effectKind, "runtime_wake"),
                  eq(taskEffects.state, "dead"),
                  eq(taskEffects.runtimeId, selected.runtimeId),
                  eq(taskEffects.agentId, String(lockedAgent.id)),
                  eq(taskEffects.target, String(lockedAgent.id)),
                  eq(taskEffects.executionGeneration, selected.executionGeneration),
                  eq(taskEffects.spawnIncarnationId, selectedSpawnIncarnationId),
                ),
              )
              .limit(1)
          : [];

        const failedAttempt =
          failedWake === undefined ? undefined : runtimeWakeAttemptFromEffect(failedWake);
        const freshBranch = failedAttempt?.freshBranch === true;
        // A failed spawn never started a turn, so only an interrupted turn or a
        // validation pass has anything to continue; queued input drains behind
        // the wake.
        const sendContinue = spawnFailedHead
          ? runningPass !== undefined || lockedAgent.resumeNudgePending
          : runningPass !== undefined || role?.isValidator !== true;
        // Same generation after a failed spawn: there is no old process to
        // fence, and a bump would invalidate dream-wake demand and move the
        // spawn-request target. The reducer accepts a new incarnation in the
        // same generation for an errored row.
        const nextGeneration = spawnFailedHead
          ? selected.executionGeneration
          : selected.executionGeneration + 1;
        const digest = createHash("sha256").update(`${occurrence}:replacement`).digest("hex");
        const nextIncarnation = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
        const originKey = stableTaskEffectOriginKey("retry_resume", occurrence);
        const wakeIntent = {
          kind: "runtime_wake" as const,
          target: String(lockedAgent.id),
          payload: {
            reason:
              failedAttempt?.codeTargetLaunch?.mode === "adopt"
                ? "code_target_reopen"
                : "scheduled retry replacement",
            ...(failedAttempt?.codeTargetLaunch
              ? { codeTargetLaunch: failedAttempt.codeTargetLaunch }
              : {}),
            restartBudget: "charge" as const,
            ...(freshBranch ? { freshBranch: true as const } : {}),
          },
          runtimeOwner: {
            runtimeId: runtime.id,
            agentId: String(lockedAgent.id),
            executionGeneration: nextGeneration,
            spawnIncarnationId: nextIncarnation,
          },
        };
        const continueIntent = (triggeringEventId: string) => ({
          kind: "runtime_input" as const,
          target: String(lockedAgent.id),
          payload: runningPass
            ? { input: RESUME_CONTINUE_NUDGE, triggeringEventId, validationId: runningPass.id }
            : { input: RESUME_CONTINUE_NUDGE, triggeringEventId },
          runtimeOwner: {
            runtimeId: runtime.id,
            agentId: String(lockedAgent.id),
            executionGeneration: nextGeneration,
            spawnIncarnationId: nextIncarnation,
          },
        });
        // Fail a malformed wake before the lifecycle callback runs.
        preallocateEffectIntents([wakeIntent]);
        const lifecycle = await appendAndProjectAgentLifecycle<{
          wakeEffectId: string;
          inputEffectId: string | null;
        }>(tx, {
          taskId: selected.taskId,
          agentId: lockedAgent.id,
          dedupeKey: `retry-resume:${occurrence}:agent`,
          previousLifecycleEventId: lockedAgent.lastLifecycleEventId,
          source: "system",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleSpawnRequested",
            agentId: lockedAgent.id,
            runtimeId: runtime.id,
            executionGeneration: nextGeneration,
            spawnIncarnationId: nextIncarnation,
          },
          lockOwners: () => Promise.resolve(),
          onApplied: async (ownerTx) => {
            if (runningPass) {
              const [rebound] = await ownerTx
                .update(validations)
                .set({ validatorExecutionGeneration: nextGeneration })
                .where(
                  and(
                    eq(validations.id, runningPass.id),
                    eq(validations.status, "running"),
                    eq(validations.validatorAgentId, lockedAgent.id),
                    eq(validations.validatorExecutionGeneration, selected.executionGeneration),
                  ),
                )
                .returning({ id: validations.id });
              if (!rebound) throw new Error("retry replacement validation owner changed");
            }
            await applyTaskOwnerMutations(ownerTx, task, [
              {
                ownerKind: "agent",
                ownerId: lockedAgent.id,
                expected: {
                  retryNotBefore: lockedAgent.retryNotBefore,
                  retryReason: lockedAgent.retryReason,
                  lastErrorKind: lockedAgent.lastErrorKind,
                  lastErrorProviderCode: lockedAgent.lastErrorProviderCode,
                  lastErrorMessage: lockedAgent.lastErrorMessage,
                  lastErrorAt: lockedAgent.lastErrorAt,
                  intentionalStopAt: lockedAgent.intentionalStopAt,
                  stopReason: lockedAgent.stopReason,
                },
                changes: {
                  ...CLEARED_RETRY_MARKER,
                  lastErrorKind: null,
                  lastErrorProviderCode: null,
                  lastErrorMessage: null,
                  lastErrorAt: null,
                  ...CLEARED_INTENTIONAL_STOP,
                },
              },
            ]);
            // The continue reaches the chat as its own row; transfers to the
            // pending-input queue reuse it through the payload's event id.
            const effects = preallocateEffectIntents(
              sendContinue
                ? [
                    wakeIntent,
                    continueIntent(
                      await recordRetryContinueTranscript(ownerTx, {
                        taskId: selected.taskId,
                        agentId: lockedAgent.id,
                        dedupeKey: `retry-resume:${occurrence}:continue`,
                        text: RESUME_CONTINUE_NUDGE,
                      }),
                    ),
                  ]
                : [wakeIntent],
            );
            const armed = await armOriginKeyEffects(
              ownerTx,
              { taskId: selected.taskId, originKey, originCycle: stateRow.cycle },
              effects,
            );
            await requestTaskDispatch(ownerTx, selected.taskId);
            const wake = armed.find((effect) => effect.effectKind === "runtime_wake");
            const input = armed.find((effect) => effect.effectKind === "runtime_input");
            if (!wake || (sendContinue && !input))
              throw new Error("retry replacement effects were not armed");
            return {
              value: { wakeEffectId: wake.id, inputEffectId: input?.id ?? null },
              taskViewsChanged: true,
            };
          },
        });
        if (!lifecycle.applied || lifecycle.appliedResult === undefined) return reject();
        // The replacement re-spawns the agent and arms its wake and input effects.
        return {
          value: { kind: "replacement" as const, ...lifecycle.appliedResult },
          sources: runningPass
            ? (["agents", "task_effects", "validations"] as const)
            : (["agents", "task_effects"] as const),
        };
      });
    }),
    [selected.taskId],
  );
  const replacement = replacementSettlement.value;
  if (!replacement) return;
  await publishCommittedTaskMutation(db, {
    taskId: selected.taskId,
    signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
    settlement: replacementSettlement,
  });
  if (replacement.kind === "settled") {
    if (replacement.lossId !== null) await dispatchValidatorRestartLoss(db, replacement.lossId);
    return;
  }
  await runEffectSweep(db, {
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds: [replacement.wakeEffectId],
    limit: 1,
  });
  if (replacement.inputEffectId !== null) {
    await runEffectSweep(db, {
      kinds: NORMAL_RUNTIME_EFFECT_KINDS,
      effectIds: [replacement.inputEffectId],
      limit: 1,
    });
  }
}
