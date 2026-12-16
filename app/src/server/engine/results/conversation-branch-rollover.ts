import { isDeepStrictEqual } from "node:util";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { automaticRestartBudget } from "@/server/engine/idle-agent-rest";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { TOOLCHAINS_PREPARING_MAX } from "@/server/runtime/toolchains-install-status";
import { taskStateDbNow } from "@/server/task-state/time";
import { runtimeConnectedSql } from "@/server/runtime/presence";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  projects,
  runtimes,
  roles,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { completeEffect, lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import {
  appendAndProjectAgentLifecycle,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { conversationBranchRolloverPayloadSchema } from "./conversation-branch-rollover-contract";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { allocateAgentBranchNames } from "@/server/engine/branch-names";

// Matches the runtime's bounded SpawnAgent startup window.
export const CONVERSATION_REPLACEMENT_TIMEOUT_MS = 5 * 60_000;

/** Freeze the task's base and attachment, never the configured default of a pinned remote. */
async function rolloverRepository(
  tx: Tx,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
) {
  if (task.remoteId) {
    const selected = await readTaskExecutionRepository(tx, task, project);
    if (selected.kind !== "pinned") throw new Error("Missing rollover repository");
    return {
      pinned: { ...selected.ref, verifiedOwner: selected.verifiedOwner },
      repoUrl: selected.savedUrl,
      gitProvider: selected.verifiedOwner.provider,
      baseBranch: selected.baseBranch,
    };
  }
  if (!project.repoUrl || !project.defaultBranch || !project.gitProvider) return null;
  return {
    repoUrl: project.repoUrl,
    gitProvider: project.gitProvider,
    baseBranch: task.baseBranch ?? project.defaultBranch,
  };
}

/** Acceptance owns the sole immutable participant set and all replacement names. */
export async function armConversationBranchRollover(
  tx: Tx,
  input: {
    task: typeof tasks.$inferSelect;
    cycle: number;
    resultId: string;
    attemptId: string;
    reviewId: string;
    acceptanceEventId: string;
    mergeSha: string;
    acceptedHeadSha: string;
  },
): Promise<void> {
  const { task } = input;
  if (
    task.executionPolicy.retention !== "conversation" ||
    task.resultRequirement !== "optional" ||
    task.deliveryCode !== "required" ||
    task.codeTarget ||
    !task.runtimeId
  )
    return;
  const originKey = stableTaskEffectOriginKey(
    "conversation_branch_rollover",
    `${input.cycle}:${input.attemptId}`,
  );
  const [existing] = await tx
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.originKey, originKey)))
    .limit(1);
  if (existing) return;
  const rows = await tx
    .select({ agent: agents })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(
      and(eq(agents.taskId, task.id), eq(agents.source, "runtime"), eq(roles.isValidator, false)),
    )
    .orderBy(asc(agents.id))
    .for("update", { of: agents });
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (!project) return;
  const repository = await rolloverRepository(tx, task, project);
  if (!repository) return;
  const writers = rows.filter(
    ({ agent }) =>
      // A legacy null snapshot denotes the writable host; this task requires its repository.
      (agent.executionRepo === null ||
        (agent.executionRepo.kind === "git" && !agent.executionRepo.readOnly)) &&
      agent.stopReason !== "retired" &&
      !isSpawnFailureFence(agent.errorType),
  );
  if (writers.some(({ agent }) => agent.runtimeId !== null && agent.turnIncarnationId === null))
    throw new Error("conversation rollover requires exact execution incarnation authority");
  if (writers.length === 0) return;
  const branches = await allocateAgentBranchNames(
    tx,
    task,
    writers.map(({ agent }) => ({
      wireName: agent.wireName,
      suffix: `-checkpoint-${ulid().toLowerCase()}`,
    })),
    project.branchNameTemplate,
  );
  const participants = writers.map(({ agent }, index) => {
    const branch = branches[index];
    if (branch === undefined) throw new Error("Expected a rollover branch for each writer");
    return {
      agentId: agent.id,
      runtimeId: agent.runtimeId,
      generation: agent.executionGeneration,
      incarnation: agent.turnIncarnationId,
      sessionId: agent.sessionId,
      branch,
      nextIncarnation: crypto.randomUUID(),
      stopEffectId: ulid(),
      wakeEffectId: ulid(),
      needsStop: agent.runtimeId !== null && agent.turnIncarnationId !== null,
    };
  });
  const [intent] = preallocateEffectIntents([
    {
      kind: "conversation_branch_rollover",
      target: input.attemptId,
      payload: {
        resultId: input.resultId,
        attemptId: input.attemptId,
        reviewId: input.reviewId,
        mergeSha: input.mergeSha,
        acceptedHeadSha: input.acceptedHeadSha,
        acceptanceEventId: input.acceptanceEventId,
        runtimeId: task.runtimeId,
        participants,
        ...repository,
      },
    },
  ]);
  if (!intent) throw new Error("conversation rollover intent is missing");
  await armOriginKeyEffects(tx, { taskId: task.id, originKey, originCycle: input.cycle }, [intent]);
}

function exactParticipant(
  agent: typeof agents.$inferSelect,
  participant: { runtimeId: string | null; generation: number; incarnation: string | null },
) {
  return (
    agent.runtimeId === participant.runtimeId &&
    agent.executionGeneration === participant.generation &&
    agent.turnIncarnationId === participant.incarnation
  );
}

function exactReplacement(
  agent: typeof agents.$inferSelect,
  participant: { generation: number; nextIncarnation: string; branch: string },
  runtimeId: string,
) {
  return (
    agent.runtimeId === runtimeId &&
    agent.executionGeneration === participant.generation + 1 &&
    agent.turnIncarnationId === participant.nextIncarnation &&
    agent.branchName === participant.branch
  );
}

function replacementLaunchBudget(
  wake: TaskEffectRow,
  runtime:
    | {
        activeInstanceId: string | null;
        toolchainsInstanceId: string | null;
        toolchainsInstallRunId: string | null;
        toolchainsStartedAt: Date | null;
        toolchainsFinishedAt: Date | null;
      }
    | undefined,
) {
  const createdAt = wake.createdAt.getTime();
  const previous = wake.rolloverToolchainsBudget;
  let pin = previous;
  if (
    runtime?.toolchainsInstallRunId &&
    runtime.toolchainsInstanceId &&
    (runtime.activeInstanceId ?? runtime.toolchainsInstanceId) === runtime.toolchainsInstanceId
  ) {
    const { toolchainsInstallRunId: runId, toolchainsInstanceId: instanceId } = runtime;
    const startedAt = runtime.toolchainsStartedAt?.getTime();
    const finishedAt = runtime.toolchainsFinishedAt?.getTime() ?? null;
    if (
      !pin &&
      startedAt !== undefined &&
      startedAt < createdAt + CONVERSATION_REPLACEMENT_TIMEOUT_MS
    ) {
      pin = {
        runId,
        instanceId,
        preparingUntil: startedAt + TOOLCHAINS_PREPARING_MAX,
        finishedAt,
      };
    } else if (
      pin?.runId === runId &&
      pin.instanceId === instanceId &&
      pin.finishedAt === null &&
      finishedAt !== null
    ) {
      pin = { ...pin, finishedAt };
    }
  }
  if (!pin) return { origin: createdAt, updated: null };
  // A dropped terminal is bounded by the first run, even after a reboot.
  const finishedAt = pin.finishedAt ?? pin.preparingUntil;
  return {
    origin: Math.max(createdAt, Math.min(finishedAt, pin.preparingUntil)),
    updated: pin === previous ? null : pin,
  };
}

/** Each pass commits only durable child work; the effect sweeper owns runtime I/O. */
export async function handleConversationBranchRollover(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = conversationBranchRolloverPayloadSchema.parse(effect.payload);
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, effect.taskId, async (ownerTx) => {
        const [task] = await ownerTx
          .select()
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .limit(1);
        const [state] = await ownerTx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, effect.taskId))
          .for("update")
          .limit(1);
        const rows = await ownerTx
          .select()
          .from(agents)
          .where(eq(agents.taskId, effect.taskId))
          .orderBy(asc(agents.id))
          .for("update");
        const lease = await lockActiveEffectLeaseForCommit(ownerTx, {
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
        });
        let effectRowsChanged = false;
        const result = (value: EffectHandlerResult, changed = false) => ({
          value,
          sources: changed
            ? ["agents" as const, "task_effects" as const]
            : effectRowsChanged
              ? ["task_effects" as const]
              : [],
        });
        const finish = async (changed = false) => {
          const completed = await completeEffect(ownerTx, {
            id: effect.id,
            leaseToken: effect.leaseToken ?? "",
          });
          if (completed.outcome === "lost_lease") return result({ outcome: "lost_lease" }, changed);
          effectRowsChanged = true;
          if (task) await requestTaskDispatch(ownerTx, task.id);
          return result({ outcome: "settled" }, changed);
        };
        if (lease.outcome === "lost_lease") return result({ outcome: "lost_lease" });
        if (
          !task ||
          !state ||
          state.cycle !== effect.originCycle ||
          state.phase === "closed" ||
          task.runtimeId !== payload.runtimeId ||
          task.codeTarget ||
          task.deliveryCode !== "required" ||
          task.resultRequirement !== "optional" ||
          task.executionPolicy.retention !== "conversation"
        )
          return finish();
        const [project] = await ownerTx
          .select()
          .from(projects)
          .where(eq(projects.id, task.projectId))
          .limit(1);
        if (!project || (payload.pinned?.remoteId ?? null) !== task.remoteId) return finish();
        const repository = await rolloverRepository(ownerTx, task, project);
        if (
          !repository ||
          repository.repoUrl !== payload.repoUrl ||
          repository.gitProvider !== payload.gitProvider ||
          (payload.pinned &&
            (repository.baseBranch !== payload.baseBranch ||
              !isDeepStrictEqual(repository.pinned, payload.pinned)))
        )
          return finish();
        const replay = await loadTaskLifecycleReplay(ownerTx, task.id);
        const accepted = replay.orderedEvents.find((row) => row.id === payload.acceptanceEventId);
        if (
          !accepted ||
          !replay.appliedEventIds.has(accepted.id) ||
          accepted.payload.type !== "ResultAccepted" ||
          accepted.payload.resultId !== payload.resultId ||
          accepted.payload.attemptId !== payload.attemptId ||
          accepted.payload.reviewId !== payload.reviewId
        )
          return result({
            outcome: "compensated",
            error: "conversation rollover acceptance evidence is unavailable",
          });
        let changed = false;
        let waitingForStop = false;
        for (const participant of payload.participants) {
          const agent = rows.find((row) => row.id === participant.agentId);
          if (
            !agent ||
            agent.stopReason === "retired" ||
            agent.errorType === "execution_repo_invalidated" ||
            isSpawnFailureFence(agent.errorType)
          )
            continue;
          // A different writer is not proof of a safe branch transition. Do not
          // stop or overwrite it, and retain the continuation fence until resolved.
          if (!exactParticipant(agent, participant)) {
            if (!exactReplacement(agent, participant, payload.runtimeId)) waitingForStop = true;
            continue;
          }
          if (!participant.needsStop) continue;
          const [stop] = await ownerTx
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, participant.stopEffectId))
            .limit(1);
          if (!stop) {
            if (!agent.lastLifecycleEventId || !participant.runtimeId || !participant.incarnation)
              throw new Error("rollover writer has no exact stop authority");
            await appendAndProjectAgentLifecycle(ownerTx, {
              taskId: task.id,
              agentId: agent.id,
              dedupeKey: `conversation-rollover-stop:${effect.id}:${agent.id}`,
              previousLifecycleEventId: agent.lastLifecycleEventId,
              source: "system",
              subjectAlreadyLocked: true,
              payload: {
                type: "AgentLifecycleStopRequested",
                agentId: agent.id,
                runtimeId: participant.runtimeId,
                executionGeneration: participant.generation,
                spawnIncarnationId: participant.incarnation,
                reason: "conversation branch rollover",
              },
              lockOwners: () => Promise.resolve(),
              onApplied: async (tx) => {
                await tx
                  .update(agents)
                  .set({
                    intentionalStopAt: new Date(),
                    stopReason: `conversation branch rollover:${effect.id}`,
                  })
                  .where(eq(agents.id, agent.id));
                return { value: undefined, taskViewsChanged: true };
              },
            });
            await armOriginKeyEffects(
              ownerTx,
              {
                taskId: task.id,
                originCycle: effect.originCycle,
                originKey: stableTaskEffectOriginKey(
                  "conversation_rollover_stop",
                  `${effect.id}:${agent.id}`,
                ),
              },
              [
                {
                  id: participant.stopEffectId,
                  kind: "runtime_stop",
                  target: String(agent.id),
                  delaySeconds: 0,
                  payload: {
                    reason: "conversation branch rollover",
                    conversationRolloverId: effect.id,
                  },
                  runtimeOwner: {
                    runtimeId: participant.runtimeId,
                    agentId: String(agent.id),
                    executionGeneration: participant.generation,
                    spawnIncarnationId: participant.incarnation,
                  },
                },
              ],
            );
            waitingForStop = true;
            changed = true;
            continue;
          }
          const exits = await ownerTx
            .select({ payload: events.payload })
            .from(events)
            .where(
              and(
                eq(events.lifecycleTaskId, task.id),
                eq(events.lifecycleAgentId, agent.id),
                eq(events.eventType, "AgentLifecycleExited"),
              ),
            );
          const exited = exits.some(
            (row) =>
              row.payload.type === "AgentLifecycleExited" &&
              !row.payload.streamObsoleteReason &&
              row.payload.executionGeneration === participant.generation &&
              row.payload.spawnIncarnationId === participant.incarnation &&
              row.payload.runtimeId === participant.runtimeId,
          );
          const absent =
            stop.result &&
            "conversationStopConfirmed" in stop.result &&
            stop.result.conversationStopConfirmed;
          if (exited && stop.state !== "succeeded") {
            // Exact exit revokes a stalled or ambiguous stop lease before any replacement.
            await ownerTx
              .update(taskEffects)
              .set({
                state: "succeeded",
                leaseToken: null,
                leaseExpiresAt: null,
                lastError: null,
                attemptState: "acked",
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(taskEffects.id, participant.stopEffectId),
                  eq(taskEffects.executionGeneration, participant.generation),
                  eq(taskEffects.spawnIncarnationId, participant.incarnation ?? ""),
                ),
              );
            effectRowsChanged = true;
          } else if (stop.state !== "succeeded" || (!exited && !absent)) waitingForStop = true;
        }
        if (waitingForStop)
          return result(
            { outcome: "waiting", reason: "conversation rollover waits for exact writer exits" },
            changed,
          );
        let waitingForSpawn = false;
        for (const participant of payload.participants) {
          const agent = rows.find((row) => row.id === participant.agentId);
          if (
            !agent ||
            agent.stopReason === "retired" ||
            agent.errorType === "execution_repo_invalidated" ||
            isSpawnFailureFence(agent.errorType)
          )
            continue;
          const replacement = exactReplacement(agent, participant, payload.runtimeId);
          if (!replacement && !exactParticipant(agent, participant)) {
            waitingForSpawn = true;
            continue;
          }
          if (!replacement) {
            if (!agent.lastLifecycleEventId)
              throw new Error("rollover writer has no lifecycle baseline");
            await appendAndProjectAgentLifecycle(ownerTx, {
              taskId: task.id,
              agentId: agent.id,
              dedupeKey: `conversation-rollover-spawn:${effect.id}:${agent.id}`,
              previousLifecycleEventId: agent.lastLifecycleEventId,
              source: "system",
              subjectAlreadyLocked: true,
              payload: {
                type: "AgentLifecycleSpawnRequested",
                agentId: agent.id,
                runtimeId: payload.runtimeId,
                executionGeneration: participant.generation + 1,
                spawnIncarnationId: participant.nextIncarnation,
              },
              lockOwners: () => Promise.resolve(),
              onApplied: async (tx) => {
                await tx
                  .update(agents)
                  .set({
                    branchName: participant.branch,
                    worktreePath: "",
                    branchStatus: null,
                    intentionalStopAt: null,
                    stopReason: null,
                    errorType: null,
                    shutdownRequestedAt: null,
                  })
                  .where(eq(agents.id, agent.id));
                return { value: undefined, taskViewsChanged: true };
              },
            });
            await armOriginKeyEffects(
              ownerTx,
              {
                taskId: task.id,
                originCycle: effect.originCycle,
                originKey: stableTaskEffectOriginKey(
                  "conversation_rollover_spawn",
                  `${effect.id}:${agent.id}`,
                ),
              },
              [
                {
                  id: participant.wakeEffectId,
                  kind: "runtime_wake",
                  target: String(agent.id),
                  delaySeconds: 0,
                  payload: {
                    reason: "conversation branch rollover",
                    freshBranch: true,
                    restartBudget: automaticRestartBudget(agent),
                    firstStartParentBranch: payload.baseBranch,
                  },
                  runtimeOwner: {
                    runtimeId: payload.runtimeId,
                    agentId: String(agent.id),
                    executionGeneration: participant.generation + 1,
                    spawnIncarnationId: participant.nextIncarnation,
                  },
                },
              ],
            );
            changed = true;
            waitingForSpawn = true;
          } else {
            const [wake] = await ownerTx
              .select()
              .from(taskEffects)
              .where(
                and(
                  eq(taskEffects.id, participant.wakeEffectId),
                  eq(taskEffects.taskId, task.id),
                  eq(taskEffects.effectKind, "runtime_wake"),
                  eq(taskEffects.runtimeId, payload.runtimeId),
                  eq(taskEffects.agentId, String(agent.id)),
                  eq(taskEffects.executionGeneration, participant.generation + 1),
                  eq(taskEffects.spawnIncarnationId, participant.nextIncarnation),
                ),
              )
              .for("update")
              .limit(1);
            if (!wake) {
              waitingForSpawn = true;
              continue;
            }
            const parkUnsentReservation = async () => {
              if (
                agent.pid !== null ||
                wake.dispatchedAt !== null ||
                agent.state === "unknown" ||
                agent.state === "errored"
              )
                return;
              await appendAndProjectAgentLifecycle(ownerTx, {
                taskId: task.id,
                agentId: agent.id,
                previousLifecycleEventId: agent.lastLifecycleEventId,
                dedupeKey: `conversation-rollover-unsent:${wake.id}`,
                source: "system",
                subjectAlreadyLocked: true,
                payload: {
                  type: "AgentLifecycleDisconnected",
                  agentId: agent.id,
                  runtimeId: payload.runtimeId,
                  executionGeneration: participant.generation + 1,
                  spawnIncarnationId: participant.nextIncarnation,
                  state: "unknown",
                },
                lockOwners: () => Promise.resolve(),
              });
              changed = true;
            };
            const armExactRetirement = async () => {
              if (agent.stopReason?.startsWith("manual_replacement:")) return;
              // Time does not prove absence. The exact retirement barrier owns
              // recovery before a new incarnation may start on this fresh branch.
              const { armManualAgentReplacement } =
                await import("@/server/engine/manual-agent-replacement");
              await armManualAgentReplacement(
                db,
                ownerTx,
                agent,
                state.cycle,
                `conversation-rollover-timeout:${wake.id}`,
                "charge",
              );
              changed = true;
            };
            // Terminality ends the branch transition, not the recovery contract.
            // In particular, deterministic no-send preparation failures are dead.
            if (wake.state === "succeeded") continue;
            if (wake.state === "dead") {
              await parkUnsentReservation();
              if (
                agent.pid === null &&
                wake.dispatchedAt !== null &&
                agent.state !== "unknown" &&
                agent.state !== "errored"
              )
                await armExactRetirement();
              continue;
            }
            const now = await taskStateDbNow(ownerTx);
            const [runtime] = await ownerTx
              .select({
                connected: runtimeConnectedSql(),
                activeInstanceId: runtimes.activeInstanceId,
                toolchainsInstanceId: runtimes.toolchainsInstanceId,
                toolchainsInstallRunId: runtimes.toolchainsInstallRunId,
                toolchainsStartedAt: runtimes.toolchainsStartedAt,
                toolchainsFinishedAt: runtimes.toolchainsFinishedAt,
              })
              .from(runtimes)
              .where(eq(runtimes.id, payload.runtimeId))
              .limit(1);
            const offlineNoSend = wake.dispatchedAt === null && !runtime?.connected;
            if (agent.pid === null && !offlineNoSend) {
              const budget = replacementLaunchBudget(wake, runtime);
              if (budget.updated) {
                await ownerTx
                  .update(taskEffects)
                  .set({ rolloverToolchainsBudget: budget.updated })
                  .where(eq(taskEffects.id, wake.id));
                effectRowsChanged = true;
              }
              if (now.getTime() - budget.origin < CONVERSATION_REPLACEMENT_TIMEOUT_MS) {
                waitingForSpawn = true;
                continue;
              }
            }
            // Revocation shares the owners used by the final send fence, so an
            // in-flight preparer cannot send after its child is terminalized.
            await ownerTx
              .update(taskEffects)
              .set({
                state: agent.pid !== null ? "succeeded" : "dead",
                attemptState: agent.pid !== null ? "acked" : wake.attemptState,
                leaseToken: null,
                leaseExpiresAt: null,
                lastError:
                  agent.pid !== null
                    ? null
                    : offlineNoSend
                      ? "rollover replacement runtime disconnected before send"
                      : "rollover replacement startup deadline expired",
                updatedAt: now,
              })
              .where(eq(taskEffects.id, wake.id));
            effectRowsChanged = true;
            await parkUnsentReservation();
            if (agent.pid === null && wake.dispatchedAt !== null) await armExactRetirement();
          }
        }
        if (!waitingForSpawn) return finish(changed);
        return result(
          { outcome: "waiting", reason: "conversation rollover waits for replacement spawns" },
          changed,
        );
      }),
    ),
    [effect.taskId],
  );
}
