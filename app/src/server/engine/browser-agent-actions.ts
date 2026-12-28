import { FIRST_START_PROVISION_UNVERIFIED } from "@/lib/agent-error-copy";
import { agentDataLaunchDecision, REMOVAL_WAIT_MESSAGE } from "./agent-data-removal";
import {
  armFirstStartPrerequisiteRetry,
  readRefusedFirstStartRecovery,
} from "@/server/task-state/effects/first-start-provision-recovery";
import { recoverableCatalogFirstStartSql } from "@/server/task-state/effects/first-start-finalization";
import { effectiveFirstStartLaunchSpecSchema } from "@/server/task-state/effective-launch";
import { resetCounterForUserActionInTransaction } from "@/server/engine/system-input-counter";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import {
  assertMcpPauseOwnerSetHeld,
  lockMcpPauseTaskOwners,
  withMcpPauseScopeRetry,
} from "@/server/mcp/pause-authority";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  armManualAgentReplacement,
  armValidatorRestartLoss,
  dispatchValidatorRestartLoss,
  MANUAL_REPLACEMENT_PREFIX,
} from "./manual-agent-replacement";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import type { AgentConfig } from "@/server/db/json-types";
import {
  browserCommandMetadata,
  sealBrowserCommandVersion,
} from "@/server/task-state/browser-command-context";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  forkSpawnAttempts,
  roles,
  runtimes,
  secrets,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { normalizeErrorKind } from "@/lib/agent-error-kind";
import { SPAWN_CONTINUE_INPUT_CAPABILITY } from "@/server/runtime/protocol";
import { readTaskInputExecutionBlocked } from "@/server/task-state/input-readiness";
import type { Tx } from "@/server/task-state/tx";
import { publishInsertedTaskEvent, insertTaskEventRowIfAbsent } from "@/server/engine/events";
import {
  armAgentSpawnRepairInTransaction,
  invalidatedStartTarget,
  readLiveSpawnOwner,
  clearErrorOccurrenceForManualStart,
  dispatchManualAgentSpawnEffect,
  publishArmedAgentSpawnRepair,
  type ArmedAgentSpawnRepair,
} from "@/server/engine/spawn-repair";

import { reviveFailedTaskInTransaction } from "@/server/engine/review";
import {
  dispatchDormantWakeRepair,
  wakeConversationalTaskInTransaction,
} from "@/server/engine/dormancy-wake";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  EXECUTION_REPO_INVALIDATED,
  invalidateLockedAgentExecutionTargets,
  readStoredExecutionMismatch,
  removedCheckoutSnapshot,
} from "@/server/engine/agent-execution-repo";
import { CodeTargetRepositoryMismatchError } from "@/server/engine/code-target-launch";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import {
  lockReplacementStartFailureParentRows,
  type ReplacementStartFailureParentLocks,
} from "@/server/engine/goal-child-replacement-start-failure";
import { terminallyRemovePendingInputsForAgent } from "@/server/engine/pending-input-outbox";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { isFinalDeliberateStop } from "@/server/engine/agent-input-capability";

export class BrowserAgentActionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserAgentActionConflictError";
  }
}

export class BrowserAgentActionNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserAgentActionNotFoundError";
  }
}

export class BrowserAgentActionStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserAgentActionStateError";
  }
}

interface BrowserAgentActionInput {
  projectId: string;
  taskId: string;
  agentId: number;
  commandId: string;
  userId: string;
  /** Resolved human principal; absent on internal manual replacements. */
  participantUserId?: string;
  coordinatorConfig?: AgentConfig;
  /** The Start follows saving a Claude API key in the agent's auth panel. */
  apiKeyRecovery?: true;
}

/** The runtime secret Claude signs in with when the account has no login. */
const CLAUDE_API_KEY_SECRET = "ANTHROPIC_API_KEY";

/**
 * Whether a Start after an API-key save resumes the Claude turn that failed
 * signed out: the key must be saved on the agent's runtime after the failed
 * process spawned, and the runtime must deliver a spawn's first input.
 */
async function continuesFailedTurn(
  tx: Tx,
  agent: typeof agents.$inferSelect,
  apiKeyRecovery: true | undefined,
): Promise<boolean> {
  const { sessionId, lastSpawnAt, runtimeId } = agent;
  if (
    apiKeyRecovery !== true ||
    agent.agentConfig.type !== "claude" ||
    agent.state !== "errored" ||
    normalizeErrorKind(agent.lastErrorKind) !== "auth_failure" ||
    sessionId === null ||
    lastSpawnAt === null ||
    runtimeId === null
  )
    return false;
  const [role] = await tx
    .select({ isValidator: roles.isValidator })
    .from(roles)
    .where(eq(roles.id, agent.roleId))
    .limit(1);
  if (role?.isValidator !== false) return false;
  const [key] = await tx
    .select({ id: secrets.id })
    .from(secrets)
    .where(
      and(
        eq(secrets.scope, "runtime"),
        eq(secrets.scopeId, runtimeId),
        eq(secrets.name, CLAUDE_API_KEY_SECRET),
        sql`${secrets.updatedAt} > ${lastSpawnAt}`,
      ),
    )
    .limit(1);
  if (!key) return false;
  const [runtime] = await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(
      and(
        eq(runtimes.id, runtimeId),
        sql`${SPAWN_CONTINUE_INPUT_CAPABILITY} = ANY(${runtimes.capabilities})`,
      ),
    )
    .limit(1);
  return runtime !== undefined;
}

/** Admit one browser stop against the exact live runtime process. */
export function requestBrowserAgentStop(
  db: AppDb,
  input: BrowserAgentActionInput,
): Promise<{ ok: true; stopped: true }> {
  return withMcpPauseScopeRetry(() => requestBrowserAgentStopAttempt(db, input));
}

async function requestBrowserAgentStopAttempt(
  db: AppDb,
  input: BrowserAgentActionInput,
): Promise<{ ok: true; stopped: true }> {
  let replacementNotices = new EmittedSystemInputs();
  let replacementParentLocks: ReplacementStartFailureParentLocks | undefined;
  let heldPauseTasks: readonly string[] = [];
  const admitted = await commitOptionalTaskCardMutation<
    { replayed: true } | { replayed: false; effectId: string }
  >(
    db,
    {
      taskId: input.taskId,
      projectId: input.projectId,
      writerKind: "agent",
      // The stop stamps the agent row and arms the runtime_stop effect.
      entitySources: ["agents", "task_effects"],
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      retryTerminalLease: true,
      beforeTaskLock: async (tx) => {
        heldPauseTasks = await lockMcpPauseTaskOwners(tx, input);
        replacementNotices = new EmittedSystemInputs();
        replacementParentLocks = await lockReplacementStartFailureParentRows(tx, input.taskId);
      },
    },
    async (tx) => {
      const [task] = await tx
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .limit(1);
      if (task?.projectId !== input.projectId) {
        throw new BrowserAgentActionNotFoundError("Task not found");
      }
      const [state] = await tx
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, input.taskId))
        .for("update")
        .limit(1);
      if (!state) throw new BrowserAgentActionNotFoundError("Task state not found");
      const [recorded] = await tx
        .select({ agentId: events.agentId })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.taskId),
            eq(events.dedupeKey, `browser-agent-stop:${input.commandId}`),
          ),
        )
        .limit(1);
      if (recorded) {
        if (recorded.agentId !== input.agentId) {
          throw new BrowserAgentActionConflictError("Agent action command was reused");
        }
        return { changed: false, value: { replayed: true as const } };
      }
      const [agent] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
        .for("update")
        .limit(1);
      if (!agent) throw new BrowserAgentActionNotFoundError("Agent not found on this task");
      await assertMcpPauseOwnerSetHeld(tx, input, heldPauseTasks);
      if (await readTaskExecutionPaused(tx, input))
        throw new BrowserAgentActionStateError(
          "Task paused by user. Resume the task before stopping an agent.",
        );
      const replacing = agent.stopReason?.startsWith(MANUAL_REPLACEMENT_PREFIX) === true;
      if (
        (agent.state === "unknown" && !replacing) ||
        agent.runtimeId === null ||
        agent.turnIncarnationId === null ||
        agent.lastLifecycleEventId === null
      ) {
        throw new BrowserAgentActionStateError("Agent has no current live process to stop");
      }
      if (!replacing && (agent.intentionalStopAt !== null || agent.stopReason !== null)) {
        throw new BrowserAgentActionConflictError("Agent stop is already pending");
      }
      const [existingStop] = await tx
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.runtimeId, agent.runtimeId),
            eq(taskEffects.agentId, String(agent.id)),
            eq(taskEffects.executionGeneration, agent.executionGeneration),
            eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
            ne(taskEffects.state, "dead"),
          ),
        )
        .limit(1);
      if (existingStop && !replacing)
        throw new BrowserAgentActionConflictError("Agent stop is already pending");
      if (replacing) {
        const stopId = agent.stopReason?.slice(MANUAL_REPLACEMENT_PREFIX.length) ?? "";
        await tx
          .update(taskEffects)
          .set({
            state: "dead",
            leaseToken: null,
            leaseExpiresAt: null,
            lastError: "superseded by user stop",
          })
          .where(eq(taskEffects.id, stopId));
      }
      const runtimeId = agent.runtimeId;
      const spawnIncarnationId = agent.turnIncarnationId;

      const [intent] = preallocateEffectIntents([
        {
          kind: "runtime_stop" as const,
          target: String(agent.id),
          payload: { reason: "user stop" },
          runtimeOwner: {
            runtimeId,
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId,
          },
        },
      ]);
      if (!intent) throw new Error("runtime stop intent was not allocated");
      const lifecycle = await appendAndProjectAgentLifecycle<string>(tx, {
        taskId: input.taskId,
        agentId: agent.id,
        dedupeKey: `browser-agent-stop:${input.commandId}`,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        source: "user",
        subjectAlreadyLocked: true,
        payload: {
          type: "AgentLifecycleStopRequested",
          command: browserCommandMetadata(input.commandId) ?? {
            actorId: input.userId,
            requestHash: hashTaskStatePayload({
              projectId: input.projectId,
              taskId: input.taskId,
              agentId: input.agentId,
            }),
          },
          agentId: agent.id,
          runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId,
          reason: "user stop",
        },
        lockOwners: () => Promise.resolve(),
        onApplied: async (ownerTx, event) => {
          await recordHumanTaskAction(ownerTx, { taskId: input.taskId, userId: input.userId });
          const stoppedAt = new Date();
          const marked = await ownerTx
            .update(agents)
            .set({ intentionalStopAt: stoppedAt, stopReason: "user_stop" })
            .where(
              and(
                eq(agents.id, agent.id),
                eq(agents.taskId, input.taskId),
                eq(agents.runtimeId, runtimeId),
                eq(agents.executionGeneration, agent.executionGeneration),
                eq(agents.turnIncarnationId, spawnIncarnationId),
              ),
            )
            .returning({ id: agents.id });
          if (marked.length !== 1) {
            throw new BrowserAgentActionConflictError("Agent process owner changed");
          }
          if (
            isFinalDeliberateStop({
              shutdownRequestedAt: agent.shutdownRequestedAt,
              dreamingRequestedAt: agent.dreamingRequestedAt,
              intentionalStopAt: stoppedAt,
              stopReason: "user_stop",
            })
          ) {
            await terminallyRemovePendingInputsForAgent(ownerTx, {
              taskId: input.taskId,
              agentId: agent.id,
              reason: "deliberate_stop",
              replacementFailure: {
                executionGeneration: agent.executionGeneration,
                spawnIncarnationId,
                error: "replacement coordinator stopped before consuming its initial assignment",
                commandIdPrefix: `${input.commandId}:replacement-start-failure`,
                parentLocks: replacementParentLocks,
                emitted: replacementNotices,
              },
            });
          }
          await armLifecycleEffects(
            ownerTx,
            { taskId: input.taskId, lifecycleEventId: event.id, originCycle: state.cycle },
            [intent],
          );
          return { value: intent.id, taskViewsChanged: true };
        },
      });
      if (!lifecycle.applied || lifecycle.appliedResult === undefined) {
        throw new BrowserAgentActionConflictError("Agent process owner changed");
      }
      return {
        changed: true,
        value: { replayed: false as const, effectId: lifecycle.appliedResult },
      };
    },
  ).then((settled) => settled.value);

  await replacementNotices.publish(db);
  if (!admitted.replayed) {
    runAfterCommit(db, "browser agent stop", async (db) => {
      await runEffectSweep(db, {
        kinds: NORMAL_RUNTIME_EFFECT_KINDS,
        effectIds: [admitted.effectId],
        limit: 1,
      });
    });
  }
  return { ok: true, stopped: true };
}

/** Admit one browser respawn and persist its audit event with the spawn owner. */
export async function requestBrowserAgentRespawn(
  db: AppDb,
  input: BrowserAgentActionInput,
): Promise<{ ok: true }> {
  const auditKey = `${input.coordinatorConfig ? "browser-spawn-coordinator" : "browser-agent-respawn"}:${input.commandId}`;
  const admitted = await withNotificationPublicationTransaction(db, async (tx) => {
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!task) throw new BrowserAgentActionNotFoundError("Task not found");
    const [recorded] = await tx
      .select({ agentId: events.agentId, payload: events.payload })
      .from(events)
      .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, auditKey)))
      .limit(1);
    if (recorded) {
      const [state] = await tx
        .select({ taskId: taskStates.taskId })
        .from(taskStates)
        .where(eq(taskStates.taskId, input.taskId))
        .limit(1);
      if (!state) throw new BrowserAgentActionNotFoundError("Task state not found");
      const [agent] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
        .limit(1);
      if (!agent) throw new BrowserAgentActionNotFoundError("Agent not found on this task");
      const command = browserCommandMetadata(input.commandId);
      const expectedHash =
        command?.requestHash ??
        hashTaskStatePayload({
          projectId: input.projectId,
          taskId: input.taskId,
          agentId: input.agentId,
        });
      const sameIdentity =
        recorded.payload.type === "UserRespawnAgent" ||
        recorded.payload.type === "UserSpawnCoordinator"
          ? recorded.payload.command
            ? recorded.payload.command.actorId === input.userId &&
              recorded.payload.command.requestHash === expectedHash
            : command === undefined && recorded.payload.userId === input.userId
          : false;
      if (
        recorded.agentId !== agent.id ||
        (recorded.payload.type !== "UserRespawnAgent" &&
          recorded.payload.type !== "UserSpawnCoordinator") ||
        !sameIdentity
      ) {
        throw new BrowserAgentActionConflictError("Agent action command was reused");
      }
      return { replayed: true as const };
    }

    let [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
    if (!state) throw new BrowserAgentActionNotFoundError("Task state not found");
    if (task.errorArchivedAt !== null) {
      throw new BrowserAgentActionStateError(
        "Task was archived after it failed; duplicate it to continue",
      );
    }
    let [owner] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
      .for("update");
    const runtimeId = task.runtimeId ?? owner?.runtimeId;
    if (runtimeId) {
      const decision = await agentDataLaunchDecision(tx, runtimeId, input.agentId);
      if (decision.kind !== "clear")
        return { removalWait: decision.kind === "failed" ? decision.error : REMOVAL_WAIT_MESSAGE };
    }
    if (!owner) throw new BrowserAgentActionNotFoundError("Agent not found on this task");
    if (state.phase === "closed" && state.outcome !== "error")
      throw new BrowserAgentActionStateError("Cannot start an agent for a terminal task");
    if (owner.state !== "unknown" && owner.state !== "errored") {
      throw new BrowserAgentActionStateError(
        `Cannot start agent in state ${owner.state}; only unknown or errored agents can be manually started`,
      );
    }
    if (owner.stopReason?.startsWith(MANUAL_REPLACEMENT_PREFIX)) {
      throw new BrowserAgentActionConflictError("Manual replacement is already pending");
    }
    if (owner.pid !== null && (!owner.runtimeId || !owner.turnIncarnationId)) {
      throw new BrowserAgentActionStateError(
        "Manual replacement requires an exact process incarnation",
      );
    }
    if (owner.errorType !== EXECUTION_REPO_INVALIDATED) {
      // The start itself saves the restored repository under its exact lease.
      const mismatch = (await removedCheckoutSnapshot(tx, task, owner))
        ? null
        : await readStoredExecutionMismatch(tx, task, owner);
      if (mismatch) {
        if (task.codeTarget && owner.wireName === "coordinator")
          throw new CodeTargetRepositoryMismatchError(
            `The code target checkout is unavailable: ${mismatch.message}`,
          );
        if (owner.executionRepo?.kind === "git" && owner.executionRepo.legacyPark) throw mismatch;
        const [fork] =
          owner.forkCleanupAttemptId !== null && owner.turnIncarnationId !== null
            ? await tx
                .select({ id: forkSpawnAttempts.attemptId })
                .from(forkSpawnAttempts)
                .where(
                  and(
                    eq(forkSpawnAttempts.attemptId, owner.forkCleanupAttemptId),
                    eq(forkSpawnAttempts.agentId, owner.id),
                    eq(forkSpawnAttempts.generation, owner.executionGeneration),
                    eq(forkSpawnAttempts.incarnation, owner.turnIncarnationId),
                    inArray(forkSpawnAttempts.state, [
                      "waiting_slot",
                      "dispatching",
                      "reissue_pending",
                      "captured",
                    ]),
                  ),
                )
            : [];
        if (
          owner.pid !== null ||
          owner.processUnconfirmedAt !== null ||
          (owner.runtimeSpawnAcceptedIncarnationId !== null &&
            owner.runtimeSpawnAcceptedIncarnationId === owner.turnIncarnationId) ||
          fork !== undefined ||
          (await readLiveSpawnOwner(tx, {
            taskId: task.id,
            agentId: owner.id,
            executionGeneration: owner.executionGeneration,
          })) !== null
        )
          throw new BrowserAgentActionConflictError(
            "Execution cleanup requires the exact stopped owner",
          );
        await invalidatedStartTarget(tx, task, owner);
        await invalidateLockedAgentExecutionTargets(tx, [owner]);
        if (owner.runtimeId !== null) {
          const decision = await agentDataLaunchDecision(tx, owner.runtimeId, owner.id);
          return {
            removalWait: decision.kind === "failed" ? decision.error : REMOVAL_WAIT_MESSAGE,
          };
        }
        [owner] = await tx.select().from(agents).where(eq(agents.id, input.agentId));
        if (!owner) throw new BrowserAgentActionNotFoundError("Agent not found on this task");
      }
    }
    const agent = owner;
    if (state.phase === "closed" && state.outcome === "error") {
      const revival = await reviveFailedTaskInTransaction(tx, task, {
        userId: input.userId,
        source: "user",
        participantUserId: input.participantUserId,
      });
      if (revival === "archived") {
        throw new BrowserAgentActionStateError(
          "Task was archived after it failed; duplicate it to continue",
        );
      }
      [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, input.taskId))
        .limit(1);
      if (!state) throw new BrowserAgentActionNotFoundError("Task state not found");
    }
    if (state.phase === "closed") {
      throw new BrowserAgentActionStateError("Cannot start an agent for a terminal task");
    }
    let wakeReplacement: typeof agents.$inferSelect | undefined;
    if (state.phase === "assess" && state.assessMode === "dormant" && task.workflowId !== null) {
      const [coordinator] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, task.id), eq(agents.wireName, "coordinator")))
        .for("update");
      if (coordinator?.errorType === EXECUTION_REPO_INVALIDATED) {
        if (task.codeTarget)
          throw new CodeTargetRepositoryMismatchError("The code target checkout is unavailable");
        if (
          coordinator.runtimeId !== null &&
          task.runtimeId !== null &&
          task.runtimeId !== coordinator.runtimeId
        )
          throw new BrowserAgentActionStateError(
            "The dormant task runtime no longer owns the invalidated coordinator",
          );
        if (coordinator.pid !== null || coordinator.state !== "errored" || agent.pid !== null)
          throw new BrowserAgentActionStateError("Starting requires the exact stopped coordinator");
        if (coordinator.runtimeId !== null && coordinator.id !== agent.id) {
          const decision = await agentDataLaunchDecision(tx, coordinator.runtimeId, coordinator.id);
          if (decision.kind !== "clear")
            return {
              removalWait: decision.kind === "failed" ? decision.error : REMOVAL_WAIT_MESSAGE,
            };
        }
        wakeReplacement = coordinator;
      }
    }
    const invalidated = agent.errorType === EXECUTION_REPO_INVALIDATED;
    if (invalidated && task.codeTarget && agent.wireName === "coordinator")
      throw new CodeTargetRepositoryMismatchError("The code target checkout is unavailable");
    if (invalidated && agent.pid !== null)
      throw new BrowserAgentActionStateError("Execution cleanup requires the exact stopped owner");
    if (invalidated && agent.runtimeId !== null && agent.runtimeId !== runtimeId) {
      const decision = await agentDataLaunchDecision(tx, agent.runtimeId, agent.id);
      if (decision.kind !== "clear")
        return { removalWait: decision.kind === "failed" ? decision.error : REMOVAL_WAIT_MESSAGE };
    }
    const replacement = invalidated ? await invalidatedStartTarget(tx, task, agent) : null;
    const wakeTarget = wakeReplacement
      ? wakeReplacement.id === agent.id
        ? replacement
        : await invalidatedStartTarget(tx, task, wakeReplacement)
      : null;
    const exactFirstStart =
      agent.runtimeId !== null && agent.turnIncarnationId !== null
        ? and(
            eq(taskEffects.taskId, agent.taskId),
            eq(taskEffects.effectKind, "runtime_spawn"),
            eq(taskEffects.agentId, String(agent.id)),
            eq(taskEffects.target, String(agent.id)),
            eq(taskEffects.runtimeId, agent.runtimeId),
            eq(taskEffects.executionGeneration, agent.executionGeneration),
            eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
            eq(taskEffects.originCycle, state.cycle),
            sql`${taskEffects.payload}->>'firstStart' = 'true'`,
          )
        : sql`false`;
    const continueTurn = await continuesFailedTurn(tx, agent, input.apiKeyRecovery);
    if (continueTurn && (await readTaskInputExecutionBlocked(tx, input)))
      throw new BrowserAgentActionStateError(
        "Task execution is paused. Resume the task before restarting the agent.",
      );
    const refused = await readRefusedFirstStartRecovery(tx, agent);
    if (refused?.proof.provision === "unverified")
      throw new BrowserAgentActionStateError(FIRST_START_PROVISION_UNVERIFIED);
    if (refused && (await readTaskExecutionPaused(tx, input)))
      throw new BrowserAgentActionStateError(
        "Task paused by user. Resume the task before starting an agent.",
      );
    if (input.coordinatorConfig) {
      const [owner] = await tx
        .select({ selection: sql`${taskEffects.payload}->'effectiveLaunch'` })
        .from(taskEffects)
        .where(
          and(
            exactFirstStart,
            or(
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
              recoverableCatalogFirstStartSql(),
            ),
          ),
        )
        .limit(1);
      const refusedPayload = refused?.effect.payload;
      const committed = effectiveFirstStartLaunchSpecSchema.safeParse(
        refusedPayload && typeof refusedPayload === "object" && "effectiveLaunch" in refusedPayload
          ? refusedPayload.effectiveLaunch
          : owner?.selection,
      );
      if (
        committed.success &&
        (input.coordinatorConfig.type !== committed.data.adapterType ||
          input.coordinatorConfig.model !== committed.data.model ||
          (input.coordinatorConfig.effort ?? null) !== committed.data.effort)
      ) {
        throw new BrowserAgentActionConflictError(
          "The coordinator's first-start selection is already committed",
        );
      }
    }
    const resetEvent = await resetCounterForUserActionInTransaction(tx, agent, {
      commandId: `manual-start:${input.commandId}`,
      replaceLive: false,
    });
    await clearErrorOccurrenceForManualStart(tx, {
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      lastErrorAt: agent.lastErrorAt,
    });
    if (input.coordinatorConfig) {
      const config = input.coordinatorConfig;
      await productionTaskEntityMutationBoundary(db).mutateInTransaction(
        tx,
        input.taskId,
        async (ownerTx) => {
          await ownerTx.update(agents).set({ agentConfig: config }).where(eq(agents.id, agent.id));
          return { value: undefined, sources: ["agents"] as const };
        },
      );
    }
    let armed: ArmedAgentSpawnRepair | null = null;
    let dormantWake = false;
    let wakeOwnerAgentId: number | null = null;
    let wakeAttemptId: string | null = null;
    if (state.phase === "assess" && state.assessMode === "dormant") {
      const wake = await wakeConversationalTaskInTransaction(tx, input.taskId, new Date(), {
        commandId: `manual-start:${input.commandId}`,
        recipient: task,
        manualInvalidationBinding: wakeTarget?.binding,
      });
      if (wakeReplacement && (wake.wakeOwnerAgentId !== wakeReplacement.id || !wake.attemptId))
        throw new BrowserAgentActionConflictError("Dormant coordinator owner changed");
      dormantWake = wake.resumed;
      wakeOwnerAgentId = wake.wakeOwnerAgentId;
      wakeAttemptId = wake.attemptId ?? null;
      if (!wake.resumed && wake.wakeOwnerAgentId === null) {
        throw new BrowserAgentActionConflictError("Dormant task wake could not be owned");
      }
      // The user's Start is new evidence for a wake already backing off: it
      // runs now instead of after the remaining retry delay.
      if (wakeAttemptId !== null) {
        await rearmEffect(tx, wakeAttemptId, {
          clearRetryGate: true,
          predicate: eq(taskEffects.state, "pending"),
        });
      }
    }
    const replacementStopId =
      agent.pid !== null
        ? await armManualAgentReplacement(
            db,
            tx,
            agent,
            state.cycle,
            input.commandId,
            "manual_reset",
            continueTurn || undefined,
          )
        : null;
    // Passes the stopped process owned end with it, as they would at its exit.
    const restartLossId = replacementStopId
      ? await armValidatorRestartLoss(tx, {
          taskId: input.taskId,
          originCycle: state.cycle,
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          ownerId: replacementStopId,
          reason: "the validator was restarted by a user's Start",
        })
      : null;
    if (refused && !invalidated) {
      const effectId = await armFirstStartPrerequisiteRetry(
        tx,
        { ...agent, lastLifecycleEventId: resetEvent?.id ?? agent.lastLifecycleEventId },
        refused,
        input.commandId,
      );
      if (!effectId) throw new BrowserAgentActionConflictError("First-start retry owner changed");
      armed = { effectId, agentId: agent.id, publish: null };
    } else if (!replacementStopId && wakeOwnerAgentId !== agent.id) {
      armed = await armAgentSpawnRepairInTransaction(tx, {
        taskId: input.taskId,
        agentId: agent.id,
        executionGeneration: agent.executionGeneration,
        restartBudget: "manual_reset",
        ...(replacement ? { invalidationBinding: replacement.binding } : {}),
        ...(wakeReplacement && wakeAttemptId ? { coordinatorWakeId: wakeAttemptId } : {}),
        ...(continueTurn ? { continueTurn: true as const } : {}),
      });
      if (!armed) throw new BrowserAgentActionConflictError("Agent process owner changed");
    }
    const attemptId = replacementStopId ?? armed?.effectId ?? wakeAttemptId;
    if (!attemptId) throw new BrowserAgentActionConflictError("Spawn attempt owner missing");
    const [attempt] = await tx
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, attemptId))
      .limit(1);
    if (!attempt) throw new BrowserAgentActionConflictError("Spawn attempt owner missing");
    if (
      armed !== null &&
      agent.pid === null &&
      agent.runtimeSpawnAcceptedIncarnationId !== agent.turnIncarnationId &&
      attempt.state === "ambiguous"
    ) {
      // Catalog preflight can prove no send even though it recorded ambiguity.
      await rearmEffect(tx, armed.effectId, {
        reset: true,
        clearRetryGate: true,
        changes: {
          payload: sql`${taskEffects.payload} || '{"restartBudget":"manual_reset"}'::jsonb`,
        },
        predicate: and(
          exactFirstStart,
          eq(taskEffects.state, "ambiguous"),
          eq(taskEffects.attemptState, "claimed"),
          isNull(taskEffects.dispatchedAt),
          isNull(taskEffects.dispatchConnectionSeq),
          isNull(taskEffects.dispatchInstanceId),
          sql`${taskEffects.ambiguityDetail}->>'kind' = 'runtime_launch_capabilities_changed'`,
        ),
      });
    }
    if (armed !== null && attempt.id === armed.effectId && attempt.retryNotBefore !== null) {
      // A user's explicit retry lifts this exact pending owner's backoff;
      // an in-flight lease or unresolved physical attempt retains its fence.
      await rearmEffect(tx, armed.effectId, {
        clearRetryGate: true,
        predicate: and(
          eq(taskEffects.state, "pending"),
          eq(taskEffects.taskId, agent.taskId),
          or(
            and(
              eq(taskEffects.effectKind, "agent_spawn_request"),
              eq(taskEffects.target, `${agent.id}:${agent.executionGeneration}`),
            ),
            and(
              eq(taskEffects.effectKind, "runtime_spawn"),
              eq(taskEffects.target, String(agent.id)),
              eq(taskEffects.agentId, String(agent.id)),
              eq(taskEffects.executionGeneration, agent.executionGeneration),
              agent.runtimeId === null ? sql`false` : eq(taskEffects.runtimeId, agent.runtimeId),
              agent.turnIncarnationId === null
                ? sql`false`
                : eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
            ),
          ),
        ),
      });
    }
    const command = browserCommandMetadata(input.commandId) ?? {
      actorId: input.userId,
      requestHash: hashTaskStatePayload({
        projectId: input.projectId,
        taskId: input.taskId,
        agentId: input.agentId,
      }),
    };
    const process = {
      attemptId: attempt.id,
      executionGeneration: attempt.executionGeneration ?? agent.executionGeneration,
      spawnIncarnationId: attempt.spawnIncarnationId,
    };
    const audit = await insertTaskEventRowIfAbsent(tx, {
      taskId: input.taskId,
      agentId: agent.id,
      dedupeKey: auditKey,
      source: "user",
      eventType: input.coordinatorConfig ? "UserSpawnCoordinator" : "UserRespawnAgent",
      payload: input.coordinatorConfig
        ? { type: "UserSpawnCoordinator", command, agentId: agent.id, ...process }
        : {
            type: "UserRespawnAgent",
            command,
            userId: input.userId,
            agentId: agent.wireName,
            ...process,
          },
    });
    if (!audit.inserted)
      throw new BrowserAgentActionConflictError("Agent command already admitted");
    const participantUserId = input.participantUserId;
    if (participantUserId)
      await productionTaskEntityMutationBoundary(db).mutateInTransaction(
        tx,
        input.taskId,
        async (ownerTx) => {
          await recordHumanTaskAction(ownerTx, {
            taskId: input.taskId,
            userId: participantUserId,
          });
          return { value: undefined, sources: [] };
        },
      );
    sealBrowserCommandVersion();
    return {
      replayed: false as const,
      armed,
      replacementStopId,
      restartLossId,
      resetEvent,
      dormantWake,
      wakeOwnerAgentId,
      wakeAttemptId,
      executionGeneration: agent.executionGeneration,
    };
  });

  if (admitted.removalWait !== undefined)
    throw new BrowserAgentActionStateError(admitted.removalWait);
  if (!admitted.replayed) {
    if (admitted.resetEvent) await publishInsertedTaskEvent(db, admitted.resetEvent);
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: input.taskId,
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    });
    runAfterCommit(db, "browser agent respawn", async (db) => {
      if (admitted.restartLossId) await dispatchValidatorRestartLoss(db, admitted.restartLossId);
      if (admitted.replacementStopId) {
        await runEffectSweep(db, {
          kinds: NORMAL_RUNTIME_EFFECT_KINDS,
          effectIds: [admitted.replacementStopId],
          limit: 1,
        });
        return;
      }
      if (admitted.dormantWake) {
        await ensurePendingInputsDrainableForTask(db, input.taskId);
      } else if (admitted.wakeAttemptId !== null && admitted.wakeOwnerAgentId !== null) {
        await dispatchDormantWakeRepair(db, {
          taskId: input.taskId,
          agentId: admitted.wakeOwnerAgentId,
          repairEffectId: admitted.wakeAttemptId,
        });
      }
      if (admitted.armed) {
        await publishArmedAgentSpawnRepair(db, admitted.armed);
        try {
          await dispatchManualAgentSpawnEffect(
            db,
            {
              taskId: input.taskId,
              agentId: input.agentId,
              executionGeneration: admitted.executionGeneration,
            },
            admitted.armed.effectId,
          );
        } catch (error) {
          console.warn(
            `[browser-agent-actions] respawn dispatch for ${String(input.agentId)} deferred:`,
            error,
          );
        }
      }
    });
  }
  return { ok: true };
}
