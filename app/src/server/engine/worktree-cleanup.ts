import {
  executionCleanupRepository,
  sameCleanupRepository,
  verifiedGitRepositorySchema,
  type VerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import { EXECUTION_REPO_INVALIDATED } from "@/server/engine/agent-execution-repo";
import {
  purgeRepository,
  sessionPurgeAddressSchema,
  type SessionPurgeAddress,
} from "@/server/engine/session-purge-owner";
import { SessionSupersededError } from "@/server/runtime/session-superseded-error";
import { isRuntimeDrainingError } from "@/server/runtime/command-errors";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { endedSpawnReservationValues } from "@/server/engine/spawn-reservation";
import { z } from "zod";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import {
  effectDispatchWitnessSchema,
  effectDispatchWitness,
  loadDispatchEffect,
  assertDispatchEffect,
} from "@/server/task-state/effects/dispatch-policy";
import { deleteUploads } from "@/server/storage/uploads";
import { noDurableUploadReference } from "@/server/engine/upload-detach";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { wireCommandId } from "@/server/runtime/command-id";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import {
  agents,
  type AgentExecutionRepo,
  tasks,
  uploads,
  taskStates,
  taskEffects,
  runtimes,
} from "@/server/db/schema";
import { runningTimeFor, stoppedAtFor, validatorRecycleStopArmed } from "@/server/db/lifecycle";
import {
  CommandAckRejectedError,
  sendRuntimeCommand,
  stopAgentCommand,
  removeWorktreeCommand,
  purgeAgentSessionCommand,
} from "@/server/runtime/commands";
import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";
import { stopAgentReplacementOwned } from "@/server/runtime/protocol";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { endTaskPollGuardrailEpisodes } from "@/server/engine/poll-guardrails";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import type { getDb } from "@/server/db/client";
import {
  lockEffectLeaseForSend,
  lockActiveEffectLeaseForCommit,
  renewLease,
} from "@/server/task-state/effects/lease";
import { recheckEffectExecution } from "@/server/task-state/effects/pre-execution";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";

const worktreeStopPolicy = defineDispatchPolicy(
  "worktree-stop",
  z.object({
    agentId: z.number().int(),
    taskId: z.string(),
    runtimeId: z.string(),
    executionGeneration: z.number().int(),
    spawnIncarnationId: z.string().nullable(),
    worktreePath: z.string(),
    repository: verifiedGitRepositorySchema.nullable(),
    lease: effectDispatchWitnessSchema.optional(),
  }),
  async ({ db, authority }, input, dispatch) => {
    if (authority.runtimeId !== input.runtimeId) throw new CleanupAuthorityLostError();
    const stillOwned = await authority.runFenced(db, async (tx) => {
      if (input.lease) {
        // Acquire task and state in order. Read the witness with the state, but
        // lock the lease only after the agent so expiry covers all owner waits.
        const [task] = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for(TASK_ROW_LOCK);
        if (!task) throw new CleanupAuthorityLostError();
        const [origin] = await tx
          .select({ state: taskStates, effect: taskEffects })
          .from(taskStates)
          .innerJoin(taskEffects, eq(taskEffects.id, input.lease.effectId))
          .where(eq(taskStates.taskId, input.taskId))
          .for("update", { of: taskStates });
        const effect = assertDispatchEffect(origin?.effect, input.lease);
        if (
          !origin ||
          origin.state.cycle !== effect.originCycle ||
          effect.taskId !== input.taskId ||
          effect.target !== String(input.agentId) ||
          effect.effectKind !== "worktree_cleanup"
        )
          throw new CleanupAuthorityLostError();
        if ((await recheckEffectExecution(tx, effect, origin.state)).outcome !== "approved")
          throw new CleanupAuthorityLostError();
      }
      const [owner] = await tx
        .select({ executionRepo: agents.executionRepo })
        .from(agents)
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.taskId, input.taskId),
            eq(agents.runtimeId, input.runtimeId),
            eq(agents.executionGeneration, input.executionGeneration),
            input.spawnIncarnationId === null
              ? isNull(agents.turnIncarnationId)
              : eq(agents.turnIncarnationId, input.spawnIncarnationId),
            eq(agents.worktreePath, input.worktreePath),
          ),
        )
        .limit(1)
        .for("share");
      if (
        !owner ||
        !sameCleanupRepository(input.repository, executionCleanupRepository(owner.executionRepo))
      )
        throw new CleanupAuthorityLostError();
      if (input.lease) {
        const lease = await lockEffectLeaseForSend(tx as Tx, {
          id: input.lease.effectId,
          leaseToken: input.lease.leaseToken,
        });
        if (lease.outcome === "lost_lease") throw new CleanupAuthorityLostError();
        assertDispatchEffect(lease.effect, input.lease);
      }
      dispatch?.();
      return true;
    });
    if (stillOwned !== true) throw new CleanupAuthorityLostError();
  },
);

/** Remove unprotected task uploads. Provider units stay intact until the task cascade. */
export async function deleteAllTaskUploads(
  db: ReturnType<typeof getDb>,
  taskId: string,
  beforeCleanup?: () => Promise<void>,
): Promise<void> {
  await beforeCleanup?.();
  await db.transaction((tx) =>
    deleteUploads(tx, and(eq(uploads.taskId, taskId), ...noDurableUploadReference(tx))),
  );
}

/** Delete unprotected uploads under the terminal effect's lease. */
export async function purgeTaskDataEffect(
  db: ReturnType<typeof getDb>,
  input: {
    effectId: string;
    taskId: string;
    cycle: number;
    leaseToken: string;
    deleteAllUploads?: boolean;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK);
    const [state] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .limit(1);
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: input.effectId,
      leaseToken: input.leaseToken,
    });
    if (state?.cycle !== input.cycle || lease.outcome === "lost_lease")
      throw new CleanupAuthorityLostError();
    if (input.deleteAllUploads) {
      await deleteUploads(
        tx,
        and(eq(uploads.taskId, input.taskId), ...noDurableUploadReference(tx)),
      );
    }
  });
}

async function invalidatedPurgeStatus(
  db: AppDbOrTx,
  effect: TaskEffectRow,
  session: SessionPurgeAddress,
) {
  const [agent] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.taskId, effect.taskId),
        eq(agents.id, session.agentId),
        eq(agents.errorType, EXECUTION_REPO_INVALIDATED),
      ),
    );
  return agent ? "settled" : "ordinary";
}

/** Retry metadata belongs to the entire runtime batch, never an individual member. */
export async function purgeHandedOff(db: AppDbOrTx, effect: TaskEffectRow) {
  const parsed = EFFECT_INTENT_SPECS.agent_session_purge.payloadSchema.safeParse(effect.payload);
  if (
    !parsed.success ||
    !parsed.data.sessions.length ||
    effect.target !== parsed.data.runtimeId ||
    (await recheckEffectExecution(db, effect)).outcome !== "approved"
  )
    return false;
  for (const session of parsed.data.sessions) {
    const status = await invalidatedPurgeStatus(db, effect, session);
    if (status !== "settled") return false;
  }
  return true;
}

const sessionPurgePolicy = defineDispatchPolicy(
  "session-purge",
  effectDispatchWitnessSchema.extend({ session: sessionPurgeAddressSchema }),
  async ({ db, authority }, args, dispatch) => {
    if (!dispatch) return;
    const effect = await loadDispatchEffect(db, args);
    const payload = EFFECT_INTENT_SPECS.agent_session_purge.payloadSchema.parse(effect.payload);
    if (
      effect.effectKind !== "agent_session_purge" ||
      effect.target !== payload.runtimeId ||
      authority.runtimeId !== payload.runtimeId ||
      !payload.sessions.some((session) => samePurgeAddress(session, args.session))
    )
      throw new CleanupAuthorityLostError();

    const sent = await authority.runFenced(db, async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, effect.taskId))
        .for(TASK_ROW_LOCK);
      if ((await invalidatedPurgeStatus(tx, effect, args.session)) !== "ordinary")
        throw new CleanupAuthorityLostError();
      const applicable = await recheckEffectExecution(tx, effect);
      const lease = await lockEffectLeaseForSend(tx as Tx, {
        id: effect.id,
        leaseToken: effect.leaseToken ?? "",
      });
      if (applicable.outcome !== "approved" || lease.outcome === "lost_lease") {
        throw new CleanupAuthorityLostError();
      }
      dispatch();
      return true;
    });
    if (sent !== true) throw new CleanupAuthorityLostError();
  },
);

class CleanupAuthorityLostError extends Error {
  constructor() {
    super("Cleanup authority changed before dispatch");
    this.name = "CleanupAuthorityLostError";
  }
}

function cleanupAuthorityLost(error: Error): boolean {
  return (
    error instanceof SessionSupersededError ||
    error.name === "SessionSupersededError" ||
    error.name === "CommandAckLostError" ||
    error.name === "CleanupAuthorityLostError" ||
    error.name === "CommandNotDispatchedError" ||
    isRuntimeDrainingError(error)
  );
}

function samePurgeAddress(a: SessionPurgeAddress, b: SessionPurgeAddress): boolean {
  return (
    a.agentId === b.agentId &&
    a.executionGeneration === b.executionGeneration &&
    a.spawnIncarnationId === b.spawnIncarnationId &&
    a.worktreePath === b.worktreePath &&
    a.repoUrl === b.repoUrl &&
    a.verifiedOwner?.provider === b.verifiedOwner?.provider &&
    a.verifiedOwner?.forgeOrigin === b.verifiedOwner?.forgeOrigin &&
    a.verifiedOwner?.repositoryId === b.verifiedOwner?.repositoryId
  );
}

function exactPurgeCommand(taskId: string, address: SessionPurgeAddress) {
  const { agentId, executionGeneration, spawnIncarnationId, verifiedOwner, worktreePath } = address;
  if (executionGeneration === undefined || !spawnIncarnationId)
    throw new Error("Session purge is missing its original execution identity");
  return purgeAgentSessionCommand({
    agentId: String(agentId),
    taskId,
    executionGeneration,
    spawnIncarnationId,
    worktreePath,
    repoUrl: verifiedOwner || worktreePath ? address.repoUrl : null,
    verifiedOwner,
  });
}

/** Session addresses remain valid independently of the agent projection. */
export async function purgeAgentSessionsEffect(
  db: ReturnType<typeof getDb>,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  const payload = EFFECT_INTENT_SPECS.agent_session_purge.payloadSchema.parse(effect.payload);
  const [runtime] = await db
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(eq(runtimes.id, payload.runtimeId))
    .limit(1);
  if (!runtime) return { outcome: "compensated", error: "source_runtime_deleted" };
  const authority = authorityForRuntime(payload.runtimeId);
  const refused: number[] = [];
  for (const session of payload.sessions) {
    const renewed = await renewLease(
      db,
      { id: effect.id, leaseToken: effect.leaseToken ?? "" },
      40,
    );
    if (renewed.outcome === "lost_lease") return { outcome: "lost_lease" };
    const status = await invalidatedPurgeStatus(db, effect, session);
    if (status === "settled") continue;
    if (!authority || !isRuntimeConnected(payload.runtimeId))
      return { outcome: "retryable", error: "Owning runtime unavailable for session purge" };
    try {
      await sendRuntimeCommand(
        payload.runtimeId,
        exactPurgeCommand(effect.taskId, session),
        undefined,
        authority,
        wireCommandId(effect.id, "purge-session", String(session.agentId)),
        undefined,
        sessionPurgePolicy.fence({ db, authority }, { ...effectDispatchWitness(effect), session }),
      );
    } catch (error) {
      if (error instanceof Error && cleanupAuthorityLost(error)) {
        const current = await invalidatedPurgeStatus(db, effect, session);
        if (current === "settled") continue;
      }
      refused.push(session.agentId);
    }
  }
  if (refused.length > 0)
    return {
      outcome: "retryable",
      error: `Session purge unresolved for agents: ${refused.join(", ")}`,
    };

  return { outcome: "succeeded" };
}

/**
 * A coordinator `stop_agent` on a memory-enabled worker that waits behind
 * another worker's dream leaves `dreamingQueuedAt` as the only record of the
 * stop. Terminal cleanup ends that dream queue, and the ordinary `AgentExited`
 * projection its StopAgent causes clears the queue marker without touching
 * `shutdownRequestedAt`. The exit can commit before or after cleanup's final
 * write, so the stop is copied into `shutdownRequestedAt` before any runtime
 * command. A reopened task then keeps this worker out of reconnect auto-resume
 * and the stop reminders; a new todo still revives it.
 *
 * Exact-owner fenced. A dream dispatch that already promoted the worker leaves
 * no queue marker, and this write matches nothing.
 */
const retainedShutdownRequestedAt = sql<Date | null>`COALESCE(${agents.shutdownRequestedAt}, ${agents.dreamingQueuedAt})`;

async function retainQueuedShutdownIntent(
  db: ReturnType<typeof getDb>,
  owner: {
    taskId: string;
    agentId: number;
    runtimeId: string | null;
    executionGeneration: number;
    spawnIncarnationId: string | null;
    worktreePath?: string;
  },
): Promise<void> {
  await commitOptionalTaskCardMutation(
    db,
    { taskId: owner.taskId, writerKind: "agent", signals: [{ tag: "agentChanged" }] },
    async (tx) => {
      const updated = await tx
        .update(agents)
        .set({ shutdownRequestedAt: retainedShutdownRequestedAt, dreamingQueuedAt: null })
        .where(
          and(
            eq(agents.id, owner.agentId),
            eq(agents.taskId, owner.taskId),
            eq(agents.executionGeneration, owner.executionGeneration),
            owner.runtimeId === null
              ? isNull(agents.runtimeId)
              : eq(agents.runtimeId, owner.runtimeId),
            owner.spawnIncarnationId === null
              ? isNull(agents.turnIncarnationId)
              : eq(agents.turnIncarnationId, owner.spawnIncarnationId),
            owner.worktreePath === undefined
              ? undefined
              : eq(agents.worktreePath, owner.worktreePath),
            isNotNull(agents.dreamingQueuedAt),
          ),
        )
        .returning({ id: agents.id });
      return { changed: updated.length > 0, value: undefined };
    },
  );
}

/**
 * Clean up all agents and worktrees for a task reaching terminal state.
 * - Live agents (pid != null, connected runtime): StopAgent with keepWorktree: false
 * - Dead agents (pid == null, state == "unknown") with worktreePath: RemoveWorktree
 * Control-plane upload rows and blobs are preserved
 * by default: they're part of the task record — still viewable on the finished
 * task (brief/content and chat transcript) and copied when the task is
 * duplicated/restarted (see `task.duplicate`). They're reclaimed only on a hard
 * delete of the task/project via `opts.deleteAllUploads`.
 *
 * With `opts.purgeSessions`, deletion waits for exact runtime settlement.
 * Normal terminal teardown retains session data for resume. Both modes use
 * opaque runtime paths, never a path inferred from the current project URL.
 */
export async function cleanupTaskWorktrees(
  db: ReturnType<typeof getDb>,
  taskId: string,
  _repoUrl: string | null,
  opts: {
    deleteAllUploads?: boolean;
    /**
     * Agents the caller has ALREADY marked `unknown` in its own transaction,
     * and which were live when it read them.
     *
     * The liveness test below reads the agent rows fresh, so a caller that
     * retires them first (`task.archiveFailure` does, to make the retirement
     * atomic with its marker) would hide its own live processes from it: the
     * rows say `unknown`, StopAgent is skipped, and RemoveWorktree goes out
     * against a worktree the runtime still holds open — which it refuses,
     * leaving both the process and the directory behind. Naming those ids here
     * restores the stop-before-unknown ordering the rest of this function is
     * built on.
     */
    knownLiveAgentIds?: ReadonlySet<number>;
    /** Re-prove permanent-retention ownership before each cleanup step. */
    beforeCleanup?: () => Promise<void>;
  } = {},
): Promise<void> {
  await opts.beforeCleanup?.();
  await endTaskPollGuardrailEpisodes(db, taskId);

  const agentRows = await db.select().from(agents).where(eq(agents.taskId, taskId));

  for (const agent of agentRows) {
    await opts.beforeCleanup?.();
    // Invalidation owns the predecessor tuple, not the superseding row.
    if (agent.errorType === EXECUTION_REPO_INVALIDATED) continue;

    // Stop the agent on its runtime whenever the runtime is connected and the
    // row isn't already marked down. We intentionally do NOT gate on
    // `pid != null` or a non-errored state: an agent mid-spawn (worktree clone
    // in progress) has no pid yet, and an agent the control plane wrongly
    // believes is errored may actually be running on the runtime — in both
    // cases the runtime must be told to stop, or it leaves a live process that
    // outlives the cancelled task. The runtime stops a live agent, aborts an
    // in-flight spawn, or returns a (tolerated) error for an unknown id. The
    // StopAgent is sent BEFORE we mark the row `unknown`, preserving the
    // stop-before-unknown ordering the AgentExited cascade relies on.
    const authority =
      agent.runtimeId !== null && isRuntimeConnected(agent.runtimeId)
        ? authorityForRuntime(agent.runtimeId)
        : null;
    const runtimeConnected = authority !== null;
    const repository = executionCleanupRepository(agent.executionRepo);
    if (repository === undefined) {
      if (opts.beforeCleanup) throw new CleanupAuthorityLostError();
      continue;
    }
    const ownerFence = authority
      ? worktreeStopPolicy.fence(
          { db, authority },
          {
            agentId: agent.id,
            taskId,
            runtimeId: authority.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            worktreePath: agent.worktreePath,
            repository,
          },
        )
      : undefined;
    const mayOwnLiveProcess =
      agent.state !== "unknown" ||
      agent.pid !== null ||
      (opts.knownLiveAgentIds?.has(agent.id) ?? false);
    if (
      agent.runtimeId !== null &&
      !runtimeConnected &&
      (mayOwnLiveProcess || agent.worktreePath)
    ) {
      // The durable worktree_cleanup intent captured by the terminal winner is
      // the reconnect retry. Do not invalidate its owner/path fence before it
      // has had a chance to stop a legacy or modern live process.
      console.warn(
        `[worktree-cleanup] agent ${String(agent.id)}: owning runtime ${agent.runtimeId} ` +
          "unavailable — retaining exact cleanup owner for reconnect",
      );
      continue;
    }
    if (agent.dreamingQueuedAt !== null) {
      await opts.beforeCleanup?.();
      await retainQueuedShutdownIntent(db, {
        taskId: agent.taskId,
        agentId: agent.id,
        runtimeId: agent.runtimeId,
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: agent.turnIncarnationId,
      });
    }
    if (mayOwnLiveProcess && authority) {
      if (agent.turnIncarnationId === null) {
        // The durable effect owns the authority-fenced legacy compatibility
        // stop. This eager compatibility path cannot prove the live owner at
        // the socket boundary, so leave its exact row untouched for retry.
        continue;
      }
      if (agent.dreamingRequestedAt) {
        console.warn(
          `[worktree-cleanup] interrupting mid-dream agent ${String(agent.id)} for task terminal cleanup`,
        );
      }
      await opts.beforeCleanup?.();
      try {
        const ack = await sendRuntimeCommand(
          agent.runtimeId ?? "",
          stopAgentCommand(
            String(agent.id),
            "task terminal",
            repository !== null,
            agent.executionGeneration,
            agent.turnIncarnationId,
          ),
          undefined,
          authority,
          undefined,
          undefined,
          ownerFence,
        );
        if (stopAgentReplacementOwned(ack)) {
          // A later execution of this agent holds the tree. Its row, path and
          // session are its own: no purge, no projection.
          continue;
        }
      } catch (err) {
        console.warn(`[worktree-cleanup] stop agent ${String(agent.id)}:`, err);
        if (opts.beforeCleanup) throw err;
        // A rejected stop means no safe reclamation happened. The
        // durable effect must keep the exact owner for retry/manual recovery;
        // never fall through to RemoveWorktree or an `unknown` projection.
        continue;
      }
    }
    if (agent.worktreePath && (!mayOwnLiveProcess || repository !== null)) {
      // A stopped process can still own a worktree. Send RemoveWorktree
      // to the runtime that OWNS the path, not to any connected runtime: a
      // worktree lives on exactly one host, and a RemoveWorktree delivered to a
      // different one finds nothing at that path and silently succeeds — the
      // command "worked" while the bytes stayed on the real owner's disk
      // forever. When the owning runtime is unknown or offline we deliberately
      // do nothing and leave the directory for the retention sweeper
      // (`worktree-sweep.ts`), which reclaims it once that host reconnects.
      const owner = agent.runtimeId;
      if (owner !== null && agent.turnIncarnationId !== null && authority) {
        await opts.beforeCleanup?.();
        try {
          await sendRuntimeCommand(
            owner,
            removeWorktreeCommand(repository ?? undefined, agent.worktreePath, {
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
            }),
            undefined,
            authority,
            undefined,
            undefined,
            ownerFence,
          );
        } catch (err) {
          console.warn(`[worktree-cleanup] remove worktree for agent ${String(agent.id)}:`, err);
          if (opts.beforeCleanup) throw err;
          continue;
        }
      } else {
        console.warn(
          `[worktree-cleanup] agent ${String(agent.id)}: owning runtime ${owner ?? "(none)"} ` +
            `unavailable — leaving ${agent.worktreePath} for the retention sweeper`,
        );
        continue;
      }
    }

    // Clear the exact projection only after the runtime settled teardown.
    await opts.beforeCleanup?.();
    await commitOptionalTaskCardMutation(
      db,
      {
        taskId: agent.taskId,
        writerKind: "agent",
        signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
      },
      async (tx) => {
        const updated = await tx
          .update(agents)
          .set({
            ...endedSpawnReservationValues(),
            state: "unknown",
            pid: null,
            worktreePath: "",
            ...clearResourceUsageOnProcessChange({ pid: null }),
            devServerId: null,
            devServerUrl: null,
            playwrightSessions: null,
            // A coordinator stop is the record that this worker is finished,
            // and it must outlive the close: see `retainQueuedShutdownIntent`.
            shutdownRequestedAt: retainedShutdownRequestedAt,
            dreamingRequestedAt: null,
            dreamingQueuedAt: null,
            ...stoppedAtFor("unknown"),
            ...runningTimeFor("unknown"),
          })
          // The generation + incarnation + runtime fence stays on the WHERE: a
          // delayed cleanup for an old execution must never blank a replacement
          // row that has advanced past it. An ordinary respawn
          // keeps the generation and changes only the incarnation.
          .where(
            and(
              eq(agents.id, agent.id),
              eq(agents.taskId, taskId),
              eq(agents.worktreePath, agent.worktreePath),
              agent.executionRepo === null
                ? isNull(agents.executionRepo)
                : eq(agents.executionRepo, agent.executionRepo),
              eq(agents.executionGeneration, agent.executionGeneration),
              agent.turnIncarnationId == null
                ? isNull(agents.turnIncarnationId)
                : eq(agents.turnIncarnationId, agent.turnIncarnationId),
              agent.runtimeId == null
                ? isNull(agents.runtimeId)
                : eq(agents.runtimeId, agent.runtimeId),
            ),
          )
          .returning({ id: agents.id });
        return { changed: updated.length > 0, value: undefined };
      },
    );
  }

  // Terminal-status cleanup PRESERVES the control-plane upload rows + files so a
  // finished task stays viewable and duplicable (see the doc comment above).
  // Only a hard delete of the task/project reclaims them.
  if (opts.deleteAllUploads) {
    await deleteAllTaskUploads(db, taskId, opts.beforeCleanup);
  }
}

/** Execute one durable terminal cleanup intent against the exact agent owner
 * captured by the closure transition. Runtime commands carry the same
 * generation/incarnation fences, and the DB projection uses an exact CAS, so a
 * delayed lease cannot stop or blank a replacement owner after reopen.
 *
 * Armed by a reclaiming closure or explicit failed-child retirement.
 * A failed close arms `runtime_stop` instead and
 * leaves the tree, the uploads and the task tmp dir untouched, so the user can
 * resume the failure with the work in them (`terminal-writers.ts`). Reclaiming
 * them is user action — cancelling the reopened task, or deleting it. */
/** `lastError` prefix of a cleanup effect the runtime refused permanently. */
export const CLEANUP_PERMISSION_DENIED_PREFIX = "cleanup_permission_denied: ";

/**
 * A runtime that could not hand a container-owned directory back answers with
 * `cleanup_permission_denied`. Retrying the same command cannot succeed, and
 * every due retry would wake a sleeping hosted runtime, so the cleanup ends
 * here with the runtime's owner/mode diagnostic. `worktreePath` is left as is:
 * the tree is still on disk.
 */
function cleanupPermissionDenied(
  error: CommandAckRejectedError,
): { outcome: "unrecoverable"; code: "cleanup_permission_denied"; detail: string } | null {
  if (error.errorCode !== "cleanup_permission_denied") return null;
  return { outcome: "unrecoverable", code: "cleanup_permission_denied", detail: error.ackError };
}

/**
 * A validator recycle confirmed after its task closed advanced the agent's
 * generation by one without starting anything: no process follows a closed
 * owner's recycle. The closure cleanup frozen at the earlier generation still
 * owns that execution. The successor is proven only by the exact recycle token
 * for the frozen generation, its confirmation, the unchanged runtime and spawn
 * incarnation, the frozen path (or the cleared path such a cleanup leaves), and
 * the task still closed at the cleanup's own cycle. A reopen respawns under a
 * new incarnation and cycle, so it never matches.
 */
async function closedOwnerRecycleSuccessor(
  db: ReturnType<typeof getDb>,
  input: {
    taskId: string;
    agentId: number;
    worktreePath: string;
    runtimeId: string | null;
    executionGeneration: number;
    spawnIncarnationId: string | null;
    originCycle?: number;
  },
): Promise<boolean> {
  if (input.originCycle === undefined || input.runtimeId === null) return false;
  const [owner] = await db
    .select({ agent: agents, phase: taskStates.phase, cycle: taskStates.cycle })
    .from(agents)
    .innerJoin(taskStates, eq(taskStates.taskId, agents.taskId))
    .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
    .limit(1);
  return (
    owner?.phase === "closed" &&
    owner.cycle === input.originCycle &&
    owner.agent.runtimeId === input.runtimeId &&
    owner.agent.turnIncarnationId === input.spawnIncarnationId &&
    owner.agent.executionGeneration === input.executionGeneration + 1 &&
    owner.agent.validatorRecycleToken ===
      `validator:${String(input.agentId)}:recycle:${String(input.executionGeneration)}` &&
    owner.agent.validatorRecycleStopConfirmedAt !== null &&
    (owner.agent.worktreePath === input.worktreePath || owner.agent.worktreePath === "")
  );
}

interface CleanupOwner {
  effectId: string;
  taskId: string;
  agentId: number;
  worktreePath: string;
  runtimeId: string | null;
  executionGeneration: number;
  spawnIncarnationId: string | null;
  repository?: VerifiedGitRepository;
  purgeSessions?: boolean;
  lease?: ReturnType<typeof effectDispatchWitness>;
  deleteAllUploads?: boolean;
  /** Process liveness frozen before an archive retirement projects unknown. */
  mustStop?: boolean;
  /**
   * The closure cycle that armed this cleanup. Lets a closed owner's cleanup
   * recognize a validator recycle confirmed after the close (see
   * {@link closedOwnerRecycleSuccessor}).
   */
  originCycle?: number;
}

async function projectCleanupOwner(
  db: ReturnType<typeof getDb>,
  input: CleanupOwner,
  disposition: "removed" | "runtime_lost",
  observedRepo?: AgentExecutionRepo | null,
) {
  const lost = disposition === "runtime_lost";
  return commitOptionalTaskCardMutation(
    db,
    {
      taskId: input.taskId,
      writerKind: "agent",
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    },
    async (tx) => {
      if (lost) {
        // Runtime deletion isn't a removal receipt. Retire only a cancelled
        // owner under its task lock, preserving the path as evidence.
        if (input.originCycle === undefined || input.purgeSessions || input.deleteAllUploads)
          return { changed: false, value: false };
        const [state] = await tx
          .select({ cycle: taskStates.cycle, outcome: taskStates.outcome })
          .from(taskStates)
          .where(eq(taskStates.taskId, input.taskId));
        if (state?.cycle !== input.originCycle || state.outcome !== "abandoned")
          return { changed: false, value: false };
      }
      const updated = await tx
        .update(agents)
        .set({
          ...endedSpawnReservationValues(),
          state: "unknown",
          pid: null,
          ...clearResourceUsageOnProcessChange({ pid: null }),
          ...(lost ? {} : { worktreePath: "" }),
          devServerId: null,
          devServerUrl: null,
          playwrightSessions: null,
          // A coordinator stop is the record that this worker is finished,
          // and it must outlive the close: see `retainQueuedShutdownIntent`.
          shutdownRequestedAt: retainedShutdownRequestedAt,
          dreamingRequestedAt: null,
          dreamingQueuedAt: null,
          ...(input.purgeSessions
            ? {
                sessionId: null,
                sessionProvisional: false,
                promptSnapshot: null,
                promptSnapshotFingerprint: null,
              }
            : {}),
          ...stoppedAtFor("unknown"),
          ...runningTimeFor("unknown"),
        })
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.taskId, input.taskId),
            eq(agents.executionGeneration, input.executionGeneration),
            lost || input.runtimeId === null
              ? isNull(agents.runtimeId)
              : eq(agents.runtimeId, input.runtimeId),
            input.spawnIncarnationId === null
              ? isNull(agents.turnIncarnationId)
              : eq(agents.turnIncarnationId, input.spawnIncarnationId),
            eq(agents.worktreePath, input.worktreePath),
            observedRepo === undefined
              ? undefined
              : observedRepo === null
                ? isNull(agents.executionRepo)
                : eq(agents.executionRepo, observedRepo),
          ),
        )
        .returning({ id: agents.id });
      return { changed: updated.length > 0, value: updated.length === 1 };
    },
  );
}

function resolveCleanupRepository(input: CleanupOwner, executionRepo: AgentExecutionRepo | null) {
  const repository = executionCleanupRepository(executionRepo);
  if (repository === undefined) return undefined;
  if (input.repository && !sameCleanupRepository(input.repository, repository)) return undefined;
  return repository;
}

export async function cleanupTaskWorktreeEffect(
  db: ReturnType<typeof getDb>,
  input: CleanupOwner,
): Promise<
  | { outcome: "removed" | "already_removed" }
  | {
      outcome: "unrecoverable";
      code:
        | "source_runtime_deleted"
        | "source_agent_record_missing"
        | "source_cleanup_owner_changed";
    }
  | {
      outcome: "unrecoverable";
      code: "cleanup_permission_denied";
      /** The runtime's rejection, naming the blocking directory's owner and mode. */
      detail: string;
    }
> {
  const [agent] = await db
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.executionGeneration, input.executionGeneration),
        input.runtimeId === null ? isNull(agents.runtimeId) : eq(agents.runtimeId, input.runtimeId),
        input.spawnIncarnationId === null
          ? isNull(agents.turnIncarnationId)
          : eq(agents.turnIncarnationId, input.spawnIncarnationId),
        eq(agents.worktreePath, input.worktreePath),
      ),
    )
    .limit(1);
  if (agent === undefined) {
    const [current] = await db
      .select({
        runtimeId: agents.runtimeId,
        executionRepo: agents.executionRepo,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
        worktreePath: agents.worktreePath,
      })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
      .limit(1);
    if (!current) return { outcome: "unrecoverable", code: "source_agent_record_missing" };
    if (
      current.runtimeId === input.runtimeId &&
      current.executionGeneration === input.executionGeneration &&
      current.spawnIncarnationId === input.spawnIncarnationId &&
      current.worktreePath === ""
    ) {
      const repository = resolveCleanupRepository(input, current.executionRepo);
      if (repository === undefined)
        return { outcome: "unrecoverable", code: "source_cleanup_owner_changed" };
      if (input.purgeSessions) {
        // A path-clear projection alone is not a purge receipt. Retry the
        // original purge under the same runtime and execution identity.
        const runtimeId = input.runtimeId;
        if (!runtimeId) throw new Error("Owning runtime unavailable for session purge");
        const authority = authorityForRuntime(runtimeId);
        if (!authority || !isRuntimeConnected(runtimeId)) throw new CleanupAuthorityLostError();
        await sendRuntimeCommand(
          runtimeId,
          exactPurgeCommand(input.taskId, {
            ...purgeRepository(current.executionRepo),
            agentId: input.agentId,
            executionGeneration: input.executionGeneration,
            spawnIncarnationId: input.spawnIncarnationId,
            worktreePath: input.worktreePath,
          }),
          undefined,
          authority,
          wireCommandId(input.effectId, "purge-session"),
          undefined,
          worktreeStopPolicy.fence(
            { db, authority },
            {
              agentId: input.agentId,
              taskId: input.taskId,
              runtimeId,
              executionGeneration: input.executionGeneration,
              spawnIncarnationId: input.spawnIncarnationId,
              worktreePath: "",
              repository,
              lease: input.lease,
            },
          ),
        );
      }
      if (input.deleteAllUploads) await deleteAllTaskUploads(db, input.taskId);
      return { outcome: "already_removed" };
    }
    if (!input.purgeSessions && (await closedOwnerRecycleSuccessor(db, input))) {
      // The same execution under its recycle-confirmed generation: clean it up
      // as that owner. The successor input carries no cycle, so this recurses once.
      return cleanupTaskWorktreeEffect(db, {
        ...input,
        executionGeneration: input.executionGeneration + 1,
        originCycle: undefined,
      });
    }
    if (
      input.runtimeId !== null &&
      current.runtimeId === null &&
      current.executionGeneration === input.executionGeneration &&
      current.spawnIncarnationId === input.spawnIncarnationId &&
      current.worktreePath === input.worktreePath
    ) {
      await projectCleanupOwner(db, input, "runtime_lost");
      return { outcome: "unrecoverable", code: "source_runtime_deleted" };
    }
    return { outcome: "unrecoverable", code: "source_cleanup_owner_changed" };
  }

  if (agent.errorType === EXECUTION_REPO_INVALIDATED && input.worktreePath !== "")
    throw new CleanupAuthorityLostError();
  const repository = resolveCleanupRepository(input, agent.executionRepo);
  if (repository === undefined)
    return { outcome: "unrecoverable", code: "source_cleanup_owner_changed" };
  const connected = input.runtimeId !== null && isRuntimeConnected(input.runtimeId);

  // A durable cleanup intent is the reconnect retry record for this exact
  // runtime/generation/incarnation/path owner. Do not consume that evidence or
  // project the agent down merely because its owning runtime is temporarily
  // offline: no external reclamation has happened yet, and blanking the path
  // would make the next attempt indistinguishable from success.
  if (input.runtimeId !== null && !connected) {
    throw new Error(`Owning runtime not connected for worktree cleanup: ${input.runtimeId}`);
  }
  if (input.runtimeId === null && input.worktreePath.length > 0) {
    const retired = await projectCleanupOwner(db, input, "runtime_lost");
    if (retired.value) return { outcome: "unrecoverable", code: "source_runtime_deleted" };
    throw new Error("Owning runtime is unavailable for worktree cleanup");
  }

  const authority = input.runtimeId === null ? null : authorityForRuntime(input.runtimeId);
  if (connected && !authority) throw new CleanupAuthorityLostError();
  const ownerFence =
    authority && input.runtimeId !== null
      ? worktreeStopPolicy.fence(
          { db, authority },
          {
            agentId: input.agentId,
            taskId: input.taskId,
            runtimeId: input.runtimeId,
            executionGeneration: input.executionGeneration,
            spawnIncarnationId: input.spawnIncarnationId,
            worktreePath: input.worktreePath,
            repository,
            lease: input.lease,
          },
        )
      : undefined;

  if (agent.dreamingQueuedAt !== null) {
    await retainQueuedShutdownIntent(db, {
      taskId: input.taskId,
      agentId: input.agentId,
      runtimeId: input.runtimeId,
      executionGeneration: input.executionGeneration,
      spawnIncarnationId: input.spawnIncarnationId,
      worktreePath: input.worktreePath,
    });
  }

  // Stop/abort always precedes worktree/session/upload removal. Both StopAgent
  // and RemoveWorktree carry the exact owner generation; StopAgent additionally
  // carries the spawn incarnation.
  let removeWorktree = connected && input.worktreePath.length > 0;
  // Recycle arming can project unknown/null before process absence is proven.
  // Terminal takeover must stop that exact execution before removing its tree.
  if (
    connected &&
    (input.mustStop === true ||
      validatorRecycleStopArmed(agent) ||
      agent.state !== "unknown" ||
      agent.pid !== null)
  ) {
    if (input.spawnIncarnationId === null) {
      throw new Error("Cannot clean a live workspace without an exact spawn incarnation");
    }
    const stopCommand = stopAgentCommand(
      String(input.agentId),
      "task terminal",
      repository !== null,
      input.executionGeneration,
      input.spawnIncarnationId,
    );
    try {
      const stopAck = await sendRuntimeCommand(
        input.runtimeId ?? "",
        stopCommand,
        undefined,
        authority ?? undefined,
        wireCommandId(input.effectId, "stop"),
        undefined,
        ownerFence,
      );
      if (stopAgentReplacementOwned(stopAck)) {
        // The runtime retired this execution without removing anything: a later
        // execution of the agent holds the tree. The frozen owner no longer owns
        // it, so the path, row state, session and uploads stay as they are.
        return { outcome: "unrecoverable", code: "source_cleanup_owner_changed" };
      }
      // Qualified Git deletion requires its own store-bound receipt.
      if (repository === null) removeWorktree = false;
    } catch (error) {
      // The runtime answers `unknown agent: <id>` only when it holds no live,
      // spawning, exited or superseded record of the agent at all (e.g. after a
      // runtime restart): nothing is left to stop, so the exact-owner
      // RemoveWorktree below reclaims the tree. Generation/incarnation
      // mismatches and every other rejection mean an owner may still run, so
      // they stay retryable.
      const denied =
        error instanceof CommandAckRejectedError ? cleanupPermissionDenied(error) : null;
      if (denied !== null) return denied;
      if (
        !(error instanceof CommandAckRejectedError) ||
        error.ackError !== `unknown agent: ${String(input.agentId)}`
      ) {
        throw error;
      }
    }
  }
  if (removeWorktree) {
    // Recycle confirmation advances the DB fence without spawning a new
    // checkout. The runtime still owns the stopped validator generation.
    const stoppedGeneration = input.executionGeneration - 1;
    const recycled =
      repository !== null &&
      stoppedGeneration >= 0 &&
      agent.state === "unknown" &&
      agent.validatorRecycleToken ===
        `validator:${String(input.agentId)}:recycle:${String(stoppedGeneration)}` &&
      agent.validatorRecycleStopConfirmedAt !== null &&
      (!agent.lastSpawnAt || agent.lastSpawnAt <= agent.validatorRecycleStopConfirmedAt);
    try {
      await sendRuntimeCommand(
        input.runtimeId ?? "",
        removeWorktreeCommand(repository ?? undefined, input.worktreePath, {
          agentId: String(input.agentId),
          executionGeneration: recycled ? stoppedGeneration : input.executionGeneration,
          spawnIncarnationId: input.spawnIncarnationId,
        }),
        undefined,
        authority ?? undefined,
        wireCommandId(input.effectId, "remove-worktree"),
        undefined,
        ownerFence,
      );
    } catch (error) {
      if (!(error instanceof CommandAckRejectedError)) throw error;
      const denied = cleanupPermissionDenied(error);
      if (denied !== null) return denied;
      throw error;
    }
  }

  if (input.purgeSessions) {
    if (!connected || !authority) throw new Error("Owning runtime unavailable for session purge");
    await sendRuntimeCommand(
      authority.runtimeId,
      exactPurgeCommand(input.taskId, {
        agentId: input.agentId,
        executionGeneration: input.executionGeneration,
        spawnIncarnationId: input.spawnIncarnationId,
        worktreePath: input.worktreePath,
        ...purgeRepository(agent.executionRepo),
      }),
      undefined,
      authority,
      wireCommandId(input.effectId, "purge-session"),
      undefined,
      ownerFence,
    );
  }
  const committed = await projectCleanupOwner(db, input, "removed", agent.executionRepo);
  if (!committed.value) {
    const [current] = await db
      .select({
        runtimeId: agents.runtimeId,
        executionRepo: agents.executionRepo,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
        worktreePath: agents.worktreePath,
      })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
      .limit(1);
    if (!current) return { outcome: "unrecoverable", code: "source_agent_record_missing" };
    // Equivalent cleanup can finish while the runtime acknowledgement is in
    // flight. Its cleared path is the same exact-owner receipt as on replay.
    if (
      current.runtimeId === input.runtimeId &&
      current.executionGeneration === input.executionGeneration &&
      current.spawnIncarnationId === input.spawnIncarnationId &&
      current.worktreePath === "" &&
      sameCleanupRepository(repository, resolveCleanupRepository(input, current.executionRepo))
    ) {
      if (input.deleteAllUploads) await deleteAllTaskUploads(db, input.taskId);
      return { outcome: "already_removed" };
    }
    if (
      input.runtimeId !== null &&
      current.runtimeId === null &&
      current.executionGeneration === input.executionGeneration &&
      current.spawnIncarnationId === input.spawnIncarnationId &&
      current.worktreePath === input.worktreePath
    ) {
      await projectCleanupOwner(db, input, "runtime_lost");
      return { outcome: "unrecoverable", code: "source_runtime_deleted" };
    }
    return { outcome: "unrecoverable", code: "source_cleanup_owner_changed" };
  }

  if (input.deleteAllUploads) {
    await deleteAllTaskUploads(db, input.taskId);
  }
  return { outcome: "removed" };
}
