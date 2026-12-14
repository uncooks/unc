import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { agentOwnTaskUnpausedSql, readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { hasPendingDreamWake } from "./dream-wake";
import { runtimeAgentIdleIntervalSql } from "./idle-agent-timeout";
import {
  reviewPreviewHolds,
  reviewPreviewIdleElapsedSql,
  reviewPreviewIdleIntervalSql,
  reviewPreviewIdleTimeoutSeconds,
} from "./review-preview-hold";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { unclaimPendingInputsForIncarnation } from "./pending-input-outbox";
import { armConversationReviveRepair } from "./dormancy-wake";
import { armAgentSpawnRepairInTransaction } from "./spawn-repair";
import { requestPendingInputDrain } from "./delivery";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { withSchedulerAdmission, type SchedulerAdmissionHooks } from "@/server/scheduler/admission";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { connectedRuntimeIdsDb } from "@/server/runtime/presence";
import type { RuntimeStageResult } from "@/server/scheduler/types";
/* oxlint-disable unc/no-owner-write-outside-task-boundary */
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { timestamptzArg } from "@/server/db/clock-arg";
import { ulid } from "ulid";
import { z } from "zod";
import { getDb, type AppDb } from "@/server/db/client";
import {
  agents,
  events,
  roles,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { rearmEffect, wakeEffectRecipients } from "@/server/task-state/effects/rearm";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { publishCommittedTaskMutationWithoutPreImage } from "./user-signals";
import { hasConversationRetention } from "@/lib/task-policy";
import { RESUME_CONTINUE_NUDGE } from "./messages";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  continueInputTranscript,
  insertPendingAgentInput,
  EmittedSystemInputs,
} from "./pending-input-insert";
import type { Tx } from "@/server/task-state/tx";
import { IDLE_TTL_STOP_REASON, isIdleRestedAgent, isReversibleIdleRest } from "./idle-agent-rest";

export {
  IDLE_AGENT_PROCESS_TTL_MS,
  IDLE_TTL_STOP_REASON,
  isReversibleIdleRest,
  publicAgentState,
} from "./idle-agent-rest";
export interface IdleAgentParkDeps {
  db?: AppDb;
  runtimeId?: string;
  agentId?: number;
  /** Override only idle eligibility; presence, leases and stop requests use now. */
  idleNow?: Date;
  admission?: SchedulerAdmissionHooks;
  isRuntimeConnected?: (runtimeId: string) => boolean;
  dispatch?: (db: AppDb, effectId: string) => Promise<void>;
  concurrency?: number;
}
export function idleProcessEligible(
  agent: typeof agents.$inferSelect,
  // An already-dispatched stop retains its original elapsed-time decision on retry.
  timeoutSeconds: number | null,
  now: Date,
  connected: (id: string) => boolean,
  idleNow: Date = now,
): boolean {
  return (
    agent.state === "idle" &&
    agent.pid !== null &&
    agent.runtimeId !== null &&
    connected(agent.runtimeId) &&
    agent.turnIncarnationId !== null &&
    agent.runtimeObservedState === "idle" &&
    agent.runtimeObservedSpawnIncarnationId === agent.turnIncarnationId &&
    (agent.runtimeObservedTurnEpoch === null ||
      agent.runtimeObservedTurnEpoch === agent.turnEpoch) &&
    agent.runtimeIdleSince !== null &&
    (timeoutSeconds === null ||
      agent.runtimeIdleSince.getTime() <= idleNow.getTime() - timeoutSeconds * 1000) &&
    (agent.idleRestInputGraceUntil == null ||
      agent.idleRestInputGraceUntil.getTime() <= now.getTime()) &&
    agent.intentionalStopAt === null &&
    agent.dreamingRequestedAt === null &&
    agent.shutdownRequestedAt === null &&
    !(agent.validatorRecycleToken !== null && agent.validatorRecycleStopConfirmedAt === null) &&
    agent.errorType !== "execution_repo_invalidated" &&
    (agent.retryNotBefore === null || agent.retryNotBefore.getTime() <= now.getTime())
  );
}
/**
 * SQL form of `idleProcessEligible` (connectivity excepted) plus the start,
 * stop, spawn-request and dream-wake refusals the locked recheck applies, so a
 * vetoed agent is never a candidate. The locked recheck stays authoritative.
 */
export function idleParkCandidateSql(options: {
  now: Date | SQL;
  idleNow?: Date;
  idleInterval?: SQL;
  runtimeId?: string | SQL;
  agentId?: number;
}): SQL {
  const now = timestamptzArg(options.now);
  const idleClock = timestamptzArg(options.idleNow ?? options.now);
  const active = sql`('pending', 'leased', 'ambiguous')`;
  // The partial index keys live work by the task or agent that owns its target.
  // A point probe can stop at the first owner without reading other live work.
  const transport = sql`e.effect_kind IN ('runtime_spawn', 'runtime_wake', 'runtime_stop')`;
  const ownerScope = sql`(CASE WHEN ${transport} THEN e.agent_id ELSE e.task_id END)`;
  const ownerKey = sql`(CASE WHEN e.effect_kind = 'agent_spawn_request' THEN e.target
    WHEN e.effect_kind = 'db_repair' THEN e.payload->'dreamWake'->>'agentId'
    ELSE e.execution_generation::text END)`;
  const spawn = sql`e.effect_kind = 'agent_spawn_request'`;
  const dream = sql`e.effect_kind = 'db_repair' AND e.payload->>'repairKey' LIKE 'dream_wake:%'`;
  const activeOwner = sql`EXISTS (
    SELECT 1 FROM (VALUES
      (0, ${agents.id}::text, ${agents.executionGeneration}::text),
      (1, ${agents.taskId}, ${agents.id}::text || ':' || ${agents.executionGeneration}::text),
      (2, ${agents.taskId}, ${agents.id}::text)
    ) owner(kind, scope, key)
    CROSS JOIN LATERAL (SELECT 1 FROM ${taskEffects} e
      WHERE e.state IN ${active} AND (${transport} OR ${spawn} OR (${dream}))
        AND ${ownerScope} IS NOT NULL AND ${ownerKey} IS NOT NULL
        AND ${ownerScope} = owner.scope AND ${ownerKey} = owner.key
        AND CASE owner.kind WHEN 0 THEN ${transport} WHEN 1 THEN ${spawn} ELSE ${dream} END
      ORDER BY e.id ASC NULLS FIRST LIMIT 1) work
  )`;
  return sql`${agents.state} = 'idle'
    ${options.agentId === undefined ? sql`` : sql`AND ${agents.id} = ${options.agentId}`}
    ${options.runtimeId ? sql`AND ${agents.runtimeId} = ${options.runtimeId}` : sql``}
    AND ${agentOwnTaskUnpausedSql(sql`agents`)}
    AND ${agents.pid} IS NOT NULL
    AND ${agents.runtimeId} IS NOT NULL
    AND ${agents.turnIncarnationId} IS NOT NULL
    AND ${agents.runtimeObservedState} = 'idle'
    AND ${agents.runtimeObservedSpawnIncarnationId} = ${agents.turnIncarnationId}
    AND (${agents.runtimeObservedTurnEpoch} IS NULL OR ${agents.runtimeObservedTurnEpoch} = ${agents.turnEpoch})
    AND ${agents.runtimeIdleSince} IS NOT NULL
    AND ${reviewPreviewIdleElapsedSql(
      sql`${agents.runtimeIdleSince}`,
      idleClock,
      options.idleInterval ??
        runtimeAgentIdleIntervalSql(
          options.runtimeId === undefined ? sql`agents.runtime_id` : sql`${options.runtimeId}`,
        ),
    )}
    AND (${agents.idleRestInputGraceUntil} IS NULL OR ${agents.idleRestInputGraceUntil} <= ${now})
    AND ${agents.intentionalStopAt} IS NULL
    AND ${agents.dreamingRequestedAt} IS NULL
    AND ${agents.shutdownRequestedAt} IS NULL
    AND NOT (${agents.validatorRecycleToken} IS NOT NULL AND ${agents.validatorRecycleStopConfirmedAt} IS NULL)
    AND ${agents.errorType} IS DISTINCT FROM 'execution_repo_invalidated'
    AND (${agents.retryNotBefore} IS NULL OR ${agents.retryNotBefore} <= ${now})
    AND (SELECT ${taskStates.phase} <> 'closed' FROM ${taskStates}
      WHERE ${taskStates.taskId} = ${agents.taskId}) IS TRUE
    AND NOT ${activeOwner}`;
}

async function requeueUnsentRuntimeInputs(
  tx: Tx,
  agent: typeof agents.$inferSelect,
  emitted: EmittedSystemInputs,
): Promise<void> {
  const owners = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, agent.taskId),
        eq(taskEffects.effectKind, "runtime_input"),
        eq(taskEffects.agentId, String(agent.id)),
        eq(taskEffects.runtimeId, agent.runtimeId ?? ""),
        eq(taskEffects.executionGeneration, agent.executionGeneration),
        eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId ?? ""),
        inArray(taskEffects.state, ["pending", "leased"]),
        isNull(taskEffects.dispatchedAt),
      ),
    )
    .for("update");
  for (const owner of owners) {
    const payload = z
      .object({ input: z.string().min(1), triggeringEventId: z.string().optional() })
      .parse(owner.payload);
    const inserted = await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: agent.taskId,
        targetAgentId: agent.id,
        payload: payload.input,
        kind: "resume_continue_nudge",
        triggeringEventId: payload.triggeringEventId ?? null,
        notificationId: `idle-rest-input:${owner.id}`,
      },
      continueInputTranscript(payload.input, payload.triggeringEventId),
      { ignoreConflict: true, idleRestRelocation: true },
    );
    emitted.add(inserted.event);
    await tx
      .update(taskEffects)
      .set({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: "input transferred to pending delivery during idle process rest",
        updatedAt: dbNow(),
      })
      .where(eq(taskEffects.id, owner.id));
  }
}
/** The caller owns cadence and single-flight; this module installs no timer. */
export async function sweepIdleAgentProcesses(
  now: Date,
  deps: IdleAgentParkDeps = {},
): Promise<{ parkedAgentIds: number[]; effectIds: string[] }> {
  const db = withSchedulerAdmission(deps.db ?? getDb(), deps.admission);
  const idleNow = deps.idleNow ?? now;
  const connectedIds = deps.isRuntimeConnected
    ? null
    : new Set(await connectedRuntimeIdsDb(db, { now }));
  const connected = deps.isRuntimeConnected ?? ((id: string) => connectedIds?.has(id) === true);
  let after = 0;
  const parkedTasks = new Set<string>();
  const emitted = new EmittedSystemInputs();
  const parkedAgentIds: number[] = [];
  const effectIds: string[] = [];
  for (;;) {
    const candidates = await db
      .select({ id: agents.id, taskId: agents.taskId, runtimeId: agents.runtimeId })
      .from(agents)
      .where(
        and(
          gt(agents.id, after),
          idleParkCandidateSql({
            now,
            idleNow,
            runtimeId: deps.runtimeId,
            agentId: deps.agentId,
          }),
        ),
      )
      .orderBy(agents.id)
      .limit(500);
    for (const candidate of candidates) {
      const effectId = await db.transaction(async (tx) => {
        if (candidate.runtimeId === null) return null;
        await lockRuntimeAuthorityGates(tx, [candidate.runtimeId]);
        const [runtime] = await tx
          .select({ timeoutSeconds: runtimes.agentIdleTimeoutSeconds })
          .from(runtimes)
          .where(eq(runtimes.id, candidate.runtimeId))
          .for("share");
        if (!runtime) return null;
        const [task] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, candidate.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const [state] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, candidate.taskId))
          .for("update")
          .limit(1);
        const [agent] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, candidate.id))
          .for("update")
          .limit(1);
        if (
          !task ||
          !state ||
          state.phase === "closed" ||
          !agent ||
          agent.runtimeId !== candidate.runtimeId ||
          !idleProcessEligible(
            agent,
            reviewPreviewIdleTimeoutSeconds(
              runtime.timeoutSeconds,
              reviewPreviewHolds(task, state, agent),
            ),
            now,
            connected,
            idleNow,
          ) ||
          !agent.runtimeId ||
          !agent.turnIncarnationId ||
          !agent.runtimeIdleSince
        )
          return null;
        if (await readTaskExecutionPaused(tx, { taskId: candidate.taskId, agentId: candidate.id }))
          return null;
        const [startOrStop] = await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.agentId, String(agent.id)),
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake", "runtime_stop"]),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
              eq(taskEffects.executionGeneration, agent.executionGeneration),
            ),
          )
          .limit(1);
        const [request] = await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, agent.taskId),
              eq(taskEffects.target, `${String(agent.id)}:${String(agent.executionGeneration)}`),
              eq(taskEffects.effectKind, "agent_spawn_request"),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
            ),
          )
          .limit(1);
        if (startOrStop || request || (await hasPendingDreamWake(tx, agent.taskId, agent.id)))
          return null;
        const dedupeKey = `idle-rest:${String(agent.id)}:${agent.turnIncarnationId}:${agent.runtimeIdleSince.toISOString()}:${now.toISOString()}`;
        const restoreStopMarker = async (ownerTx: Tx) => {
          await ownerTx
            .update(agents)
            .set({ intentionalStopAt: now, stopReason: IDLE_TTL_STOP_REASON })
            .where(eq(agents.id, agent.id));
          await requeueUnsentRuntimeInputs(ownerTx, agent, emitted);
          await requestDispatch(ownerTx, agent.runtimeId, { now });
          await recordTaskCardUpsert(
            ownerTx,
            { projectId: task.projectId, taskId: agent.taskId, writerKind: "agent" },
            { touchUpdatedAt: false },
          );
        };
        const [existing] = await tx
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, agent.taskId), eq(events.dedupeKey, dedupeKey)))
          .limit(1);
        if (existing) {
          // The frozen stop identity can retry only after a proven-unsent cancellation.
          const [cancelled] = await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.originKey, `lifecycle:${existing.id}`),
                eq(taskEffects.taskId, agent.taskId),
                eq(taskEffects.agentId, String(agent.id)),
                eq(taskEffects.runtimeId, agent.runtimeId),
                eq(taskEffects.executionGeneration, agent.executionGeneration),
                eq(taskEffects.spawnIncarnationId, agent.turnIncarnationId),
                eq(taskEffects.originCycle, state.cycle),
                eq(taskEffects.effectKind, "runtime_stop"),
                eq(taskEffects.state, "dead"),
                isNull(taskEffects.dispatchedAt),
              ),
            )
            .limit(1);
          if (!cancelled) return null;
          const rearmed = await rearmEffect(tx, cancelled.id, {
            now,
            reset: true,
            predicate: and(eq(taskEffects.state, "dead"), isNull(taskEffects.dispatchedAt)),
          });
          if (rearmed.length === 0) return null;
          await restoreStopMarker(tx);
          return cancelled.id;
        }
        const intents = preallocateEffectIntents([
          {
            kind: "runtime_stop",
            target: String(agent.id),
            payload: {
              reason: IDLE_TTL_STOP_REASON,
              idleRest: {
                idleSince: agent.runtimeIdleSince.toISOString(),
                turnEpoch: agent.turnEpoch,
                requestedAt: now.toISOString(),
                ...(deps.idleNow === undefined ? {} : { eligibilityAt: idleNow.toISOString() }),
              },
            },
            runtimeOwner: {
              runtimeId: agent.runtimeId,
              agentId: String(agent.id),
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: agent.turnIncarnationId,
            },
          },
        ]);
        await appendAndProjectAgentLifecycle(tx, {
          taskId: agent.taskId,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey,
          source: "system",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleStopRequested",
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            reason: IDLE_TTL_STOP_REASON,
          },
          lockOwners: () => Promise.resolve(),
          onApplied: async (ownerTx, event) => {
            await restoreStopMarker(ownerTx);
            await armLifecycleEffects(
              ownerTx,
              { taskId: agent.taskId, lifecycleEventId: event.id, originCycle: state.cycle },
              intents,
              now,
            );
            return { value: undefined, taskViewsChanged: true };
          },
        });
        return intents[0]?.id ?? null;
      });
      if (effectId) {
        parkedTasks.add(candidate.taskId);
        parkedAgentIds.push(candidate.id);
        effectIds.push(effectId);
      }
    }
    const last = candidates.at(-1);
    if (!last || candidates.length < 500) break;
    after = last.id;
  }
  await emitted.publish(db);
  const dispatch =
    deps.dispatch ??
    (deps.runtimeId
      ? async () => {
          /* Runtime effect stage owns durable sends. */
        }
      : undefined) ??
    (async (writer, id) => {
      await runEffectSweep(writer, { kinds: NORMAL_RUNTIME_EFFECT_KINDS, effectIds: [id], now });
    });
  let cursor = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, deps.concurrency ?? 8), effectIds.length) },
      async () => {
        for (;;) {
          const id = effectIds[cursor++];
          if (!id) return;
          await dispatch(db, id);
        }
      },
    ),
  );
  for (const taskId of parkedTasks) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId,
      signals: [{ tag: "agentChanged" }],
    });
  }
  return { parkedAgentIds, effectIds };
}
interface ExactIdleRestOwner {
  taskId: string;
  id: number;
  runtimeId: string | null;
  executionGeneration: number;
  turnIncarnationId: string | null;
}

/** Frozen stop ownership survives marker clearing by a subsequent wake. */
export async function exactIdleRestStop(tx: AppDb | Tx, owner: ExactIdleRestOwner) {
  const [stop] = await exactIdleRestStopQuery(tx, owner);
  return stop;
}

/** The exact idle-rest stop read, composable into a caller's single statement. */
export function exactIdleRestStopQuery(tx: AppDb | Tx, owner: ExactIdleRestOwner) {
  return tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, owner.taskId),
        eq(taskEffects.effectKind, "runtime_stop"),
        eq(taskEffects.agentId, String(owner.id)),
        eq(taskEffects.runtimeId, owner.runtimeId ?? ""),
        eq(taskEffects.executionGeneration, owner.executionGeneration),
        eq(taskEffects.spawnIncarnationId, owner.turnIncarnationId ?? ""),
        sql`${taskEffects.payload}->>'reason' = ${IDLE_TTL_STOP_REASON}`,
        // A dispatched stop the lost-runtime sweep killed is still this rest's
        // stop; an unsent stop that input cancelled never reached the runtime.
        or(ne(taskEffects.state, "dead"), isNotNull(taskEffects.dispatchedAt)),
      ),
    )
    .orderBy(desc(taskEffects.createdAt), desc(taskEffects.id))
    .limit(1);
}

/**
 * The idle instant frozen in an agent's exact TTL stop payload: the idle proof
 * for an agent whose process the idle timeout stopped. Null without an exact
 * stop or a recorded instant.
 */
export async function restedIdleSince(
  tx: AppDb | Tx,
  owner: Parameters<typeof exactIdleRestStop>[1],
): Promise<Date | null> {
  const stop = await exactIdleRestStop(tx, owner);
  const frozen = (stop?.payload as { idleRest?: { idleSince?: string } } | undefined)?.idleRest
    ?.idleSince;
  return frozen ? new Date(frozen) : null;
}

type IdleRestOwner = Pick<
  typeof agents.$inferSelect,
  "id" | "taskId" | "runtimeId" | "executionGeneration" | "turnIncarnationId" | "state" | "pid"
>;

/**
 * Process-death evidence for the exact incarnation an idle-rest stop targeted:
 * its exit, a covered exit replay for an absent owner, or a runtime snapshot
 * reconciliation after the stop that reports it absent. A stop ACK or a socket
 * close is not evidence: the process may still be running.
 */
export async function idleRestExitEvidence(
  tx: AppDb | Tx,
  agent: IdleRestOwner,
  stop: typeof taskEffects.$inferSelect,
): Promise<boolean> {
  const [absence] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.lifecycleAgentId, agent.id),
        eq(events.lifecycleTaskId, agent.taskId),
        sql`${events.payload}->>'runtimeId' = ${stop.runtimeId}`,
        sql`(${events.payload}->>'executionGeneration')::integer = ${stop.executionGeneration}`,
        sql`${events.payload}->>'spawnIncarnationId' = ${stop.spawnIncarnationId}`,
        or(
          and(
            eq(events.eventType, "AgentLifecycleExited"),
            or(
              sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
              // A covered terminal fact remains evidence for an absent exact owner.
              agent.state === "unknown" && agent.pid === null
                ? sql`${events.payload}->>'streamObsoleteReason' = 'sequence_superseded'`
                : undefined,
            ),
          ),
          and(
            eq(events.eventType, "AgentLifecycleReconciled"),
            eq(events.source, "runtime"),
            sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
            gte(events.createdAt, stop.createdAt),
            sql`${events.payload}->>'state' = 'unknown'`,
            sql`${events.payload}->>'runtimeObservedState' = 'unknown'`,
            sql`${events.payload}->>'pid' IS NULL`,
            sql`${events.payload}->>'turnEpoch' IS NULL`,
          ),
        ),
      ),
    )
    .limit(1);
  return absence !== undefined;
}

/**
 * An idle-rested worker that no longer holds Result assessment: its exact
 * idle-rest stop has process-death evidence, and its memory review is spent
 * with no dream queued or in flight. Consuming a new input clears the review
 * stamp, so a stamped worker has done no work its review missed.
 */
export async function isReviewedRestedWorker(
  tx: AppDb | Tx,
  agent: IdleRestOwner &
    Pick<
      typeof agents.$inferSelect,
      "stopReason" | "lastDreamCompletedAt" | "dreamingRequestedAt" | "dreamingQueuedAt"
    >,
): Promise<boolean> {
  if (
    !isIdleRestedAgent(agent) ||
    agent.lastDreamCompletedAt === null ||
    agent.dreamingRequestedAt !== null ||
    agent.dreamingQueuedAt !== null
  ) {
    return false;
  }
  const stop = await exactIdleRestStop(tx, agent);
  return stop !== undefined && (await idleRestExitEvidence(tx, agent, stop));
}

const REVIEWED_WORKER_REST_REPAIR_PREFIX = "reviewed_worker_rest:";

/** The idle-rest stop id a reviewed-worker rest followup was reserved for. */
export function parseReviewedWorkerRestRepairKey(repairKey: string): string | null {
  if (!repairKey.startsWith(REVIEWED_WORKER_REST_REPAIR_PREFIX)) return null;
  const stopId = repairKey.slice(REVIEWED_WORKER_REST_REPAIR_PREFIX.length);
  return stopId.length > 0 ? stopId : null;
}

/**
 * A worker whose review is spent leaves Result assessment once its rest is
 * proven, and idle-rest settlement runs no quiescence of its own. The followup
 * that re-runs it commits with the proof, so a crash or a failed retry after
 * the commit cannot lose the goalie notice. One row per stop; the handler
 * rechecks the full predicate, so a worker woken since is a no-op.
 */
async function reserveReviewedWorkerRestFollowup(
  tx: AppDb | Tx,
  agentId: number,
  stop: typeof taskEffects.$inferSelect,
): Promise<void> {
  const [worker] = await tx
    .select({
      wireName: agents.wireName,
      isValidator: roles.isValidator,
      lastDreamCompletedAt: agents.lastDreamCompletedAt,
      dreamingRequestedAt: agents.dreamingRequestedAt,
      dreamingQueuedAt: agents.dreamingQueuedAt,
    })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(and(eq(agents.id, agentId), eq(agents.taskId, stop.taskId)))
    .limit(1);
  if (
    !worker ||
    worker.wireName === "coordinator" ||
    worker.isValidator ||
    worker.lastDreamCompletedAt === null ||
    worker.dreamingRequestedAt !== null ||
    worker.dreamingQueuedAt !== null
  ) {
    return;
  }
  const [state] = await tx
    .select({ cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, stop.taskId))
    .limit(1);
  if (!state) return;
  const repairKey = `${REVIEWED_WORKER_REST_REPAIR_PREFIX}${stop.id}`;
  const [reserved] = await tx
    .insert(taskEffects)
    .values({
      id: ulid(),
      originKey: repairKey,
      taskId: stop.taskId,
      effectKind: "db_repair",
      target: String(agentId),
      availableAt: dbNow(),
      originCycle: state.cycle,
      payload: { repairKey },
    })
    .onConflictDoNothing()
    .returning();
  if (reserved) {
    wakeDueWorkJobs(["socket-free-effects"]);
    await wakeEffectRecipients(tx, [reserved.id]);
  }
}

/** Exact exit or authoritative snapshot absence settles the stopped incarnation. */
export async function settleIdleRestStopFromExit(
  tx: AppDb | Tx,
  agent: Pick<
    typeof agents.$inferSelect,
    | "id"
    | "taskId"
    | "runtimeId"
    | "executionGeneration"
    | "turnIncarnationId"
    | "stopReason"
    | "state"
    | "pid"
  >,
): Promise<boolean> {
  if (!isReversibleIdleRest(agent)) return true;
  const stop = await exactIdleRestStop(tx, agent);
  if (!stop) return false;
  if (!(await idleRestExitEvidence(tx, agent, stop))) return false;
  await reserveReviewedWorkerRestFollowup(tx, agent.id, stop);
  // Process death proves that unconsumed claims for this incarnation can be retried.
  const unclaimed = await unclaimPendingInputsForIncarnation(
    tx,
    agent.id,
    stop.spawnIncarnationId ?? "",
  );
  const settled = await tx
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
    .where(and(eq(taskEffects.id, stop.id), ne(taskEffects.state, "succeeded")))
    .returning({ id: taskEffects.id });
  // An already settled stop with no claim to return owes the runtime nothing:
  // repeating the dispatch would re-arm every pass that rechecks this agent.
  if (unclaimed > 0 || settled.length > 0) await requestDispatch(tx, agent.runtimeId);
  return true;
}

/** Runtime activity after a dispatched TTL stop identifies an interrupted turn. */
export async function idleRestStopInterrupted(
  tx: AppDb | Tx,
  stop: typeof taskEffects.$inferSelect,
): Promise<boolean> {
  if (!stop.dispatchedAt) return false;
  const [activity] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.lifecycleTaskId, stop.taskId),
        eq(events.lifecycleAgentId, Number(stop.agentId)),
        eq(events.eventType, "AgentLifecycleStateChanged"),
        sql`${events.payload}->>'runtimeId' = ${stop.runtimeId}`,
        sql`(${events.payload}->>'executionGeneration')::integer = ${stop.executionGeneration}`,
        sql`${events.payload}->>'spawnIncarnationId' = ${stop.spawnIncarnationId}`,
        sql`${events.payload}->>'state' <> 'idle'`,
        sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
        gte(events.createdAt, stop.dispatchedAt),
      ),
    )
    .limit(1);
  return activity !== undefined;
}

/** The caller settles absence under task/agent locks before reserving recovery. */
export async function recoverIdleRestInterruptedTurn(
  tx: Tx,
  agent: Pick<
    typeof agents.$inferSelect,
    "id" | "taskId" | "runtimeId" | "executionGeneration" | "turnIncarnationId" | "stopReason"
  >,
) {
  if (
    !isReversibleIdleRest(agent) ||
    (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId: agent.id }))
  )
    return null;
  const stop = await exactIdleRestStop(tx, agent);
  if (stop?.state !== "succeeded" || !(await idleRestStopInterrupted(tx, stop))) return null;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, agent.taskId)).limit(1);
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, agent.taskId))
    .limit(1);
  if (!task || !state || state.phase === "closed") return null;
  const inserted = await insertPendingAgentInput(
    tx,
    {
      id: ulid(),
      taskId: agent.taskId,
      targetAgentId: agent.id,
      payload: RESUME_CONTINUE_NUDGE,
      kind: "resume_continue_nudge",
      notificationId: `idle-rest-resume:${stop.id}`,
    },
    { emit: { kind: "resume_continue_nudge", text: RESUME_CONTINUE_NUDGE } },
    { ignoreConflict: true },
  );
  // The reserved row owns continuation; reconnect must not add its generic nudge.
  const [current] = await tx.select().from(agents).where(eq(agents.id, agent.id)).limit(1);
  if (current?.resumeNudgePending) {
    await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: agent.taskId,
        commandId: `idle-rest-resume-reserved:${stop.id}`,
        kind: "recompute_projections",
        ingress: "effect_callback",
        payloadHash: hashTaskStatePayload({ stopId: stop.id }),
      },
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "agent",
            ownerId: agent.id,
            expected: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              resumeNudgePending: true,
            },
            changes: {
              runtimeId: agent.runtimeId,
              executionGeneration: agent.executionGeneration,
              turnIncarnationId: agent.turnIncarnationId,
              resumeNudgePending: false,
            },
          },
        ],
      }),
    );
  }
  if (hasConversationRetention(task)) {
    await armConversationReviveRepair(tx, { taskId: agent.taskId, agent });
  } else {
    const armed = await armAgentSpawnRepairInTransaction(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      restartBudget: "none",
    });
    if (!armed) throw new Error("interrupted idle rest recovery owner unavailable");
  }
  return inserted;
}

/** Transfer an input whose final socket fence proved it never left the control plane. */
export async function requeueIdleRestInputAfterNoSend(
  db: AppDb,
  effect: typeof taskEffects.$inferSelect,
  input: string,
  triggeringEventId?: string,
): Promise<boolean> {
  const emitted = new EmittedSystemInputs();
  const transferred = await db.transaction(async (tx) => {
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
    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, Number(effect.agentId)))
      .for("update")
      .limit(1);
    if (!agent || agent.executionGeneration !== effect.executionGeneration) return false;
    const stop = await exactIdleRestStop(tx, {
      ...agent,
      runtimeId: effect.runtimeId,
      turnIncarnationId: effect.spawnIncarnationId,
    });
    if (!stop) return false;
    const [owned] = await tx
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
    if (!owned) return false;
    const inserted = await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: effect.taskId,
        targetAgentId: agent.id,
        payload: input,
        kind: "resume_continue_nudge",
        triggeringEventId: triggeringEventId ?? null,
        notificationId: `idle-rest-input:${effect.id}`,
      },
      continueInputTranscript(input, triggeringEventId),
      { ignoreConflict: true, idleRestRelocation: true },
    );
    emitted.add(inserted.event);
    await tx
      .update(taskEffects)
      .set({
        state: "dead",
        leaseToken: null,
        leaseExpiresAt: null,
        lastError: "proven-unsent input transferred to pending delivery",
        updatedAt: dbNow(),
      })
      .where(eq(taskEffects.id, effect.id));
    return true;
  });
  await emitted.publish(db);
  if (transferred) {
    await requestPendingInputDrain(db, Number(effect.agentId), { kind: "ensure" });
  }
  return transferred;
}

/** Deadline from runtime-confirmed idle evidence, before the TTL admission is due. */
export async function idleAgentProcessDeadline(
  db: AppDb,
  runtimeId: string,
  now?: Date,
): Promise<Date | null> {
  const rows = await db.execute<{ due: string | null }>(
    idleAgentProcessDeadlineSql(runtimeId, now),
  );
  const due = rows.rows[0]?.due;
  return due ? new Date(due) : null;
}

/** Recompute this runtime's idle deadlines on the next normal scheduler pass. */
export async function requestIdleParkRescheduleInTx(tx: Tx, runtimeId: string): Promise<void> {
  await requestDispatch(tx, runtimeId);
}

/** The statement behind `idleAgentProcessDeadline`, one `due` text column. */
export function idleAgentProcessDeadlineSql(
  runtimeId: string | SQL,
  now?: Date | SQL,
  interval = runtimeAgentIdleIntervalSql(sql`${runtimeId}`),
): SQL {
  const clock = now !== undefined ? timestamptzArg(now) : sql`now()`;
  // Per agent: a holding review coordinator rests on the capped interval.
  const idleDue = sql`(agents.runtime_idle_since + ${reviewPreviewIdleIntervalSql(interval)})`;
  const scope = sql`FROM agents
    WHERE agents.runtime_id = ${runtimeId} AND agents.state = 'idle' AND agents.pid IS NOT NULL
      AND agents.runtime_observed_state = 'idle'
      AND agents.runtime_observed_spawn_incarnation_id = agents.turn_incarnation_id
      AND (agents.runtime_observed_turn_epoch IS NULL OR agents.runtime_observed_turn_epoch = agents.turn_epoch)
      AND agents.intentional_stop_at IS NULL AND agents.dreaming_requested_at IS NULL
      AND agents.shutdown_requested_at IS NULL
      AND (SELECT phase <> 'closed' FROM task_states WHERE task_id = agents.task_id) IS TRUE`;
  return sql`SELECT least(
    (SELECT min(${idleDue}) ${scope}
       AND ${idleDue} > ${clock}
       AND (agents.idle_rest_input_grace_until IS NULL OR agents.idle_rest_input_grace_until <= ${idleDue})),
    (SELECT agents.idle_rest_input_grace_until ${scope}
       AND agents.idle_rest_input_grace_until > ${clock}
       AND (${idleDue} IS NULL OR agents.idle_rest_input_grace_until > ${idleDue})
       ORDER BY agents.idle_rest_input_grace_until LIMIT 1)
  )::text AS due`;
}

export async function runIdleAgentParkStage(
  db: AppDb,
  runtimeId: string,
  now: Date,
  admission?: SchedulerAdmissionHooks,
  connectedRuntimeIds?: ReadonlySet<string>,
): Promise<RuntimeStageResult> {
  await sweepIdleAgentProcesses(now, {
    db,
    runtimeId,
    admission,
    ...(connectedRuntimeIds
      ? { isRuntimeConnected: (id: string) => connectedRuntimeIds.has(id) }
      : {}),
  });
  return { more: false, nextDueAt: await idleAgentProcessDeadline(db, runtimeId, now) };
}
