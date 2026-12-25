import { FORK_FAILURE_REASONS } from "./messages/worker-state";
import { IDLE_TTL_STOP_REASON, isReversibleIdleRest } from "./idle-agent-rest";
import {
  isAgentDataRemovalPendingError,
  noAgentDataRemovalSql,
  removalPending,
} from "./agent-data-removal";
import {
  readTaskExecutionPaused,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { readForkBatch, reserveForkBatchSource, refreshForkBatchRestOwner } from "./fork-batch";
import { forkSourceOwnerValid } from "./fork-source-owner";
import { dispatchDreamWakeAfterCommit } from "./dream-wake";
import { markForkSetupFailed } from "./plan";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { effectiveRuntimeMaxAgentsSql } from "@/server/task-state/runtime-occupancy-sql";
import { runtimeForkSlotRequirementSql } from "@/server/task-state/runtime-start-demand";
import { isRetryableDbError } from "@/server/db/error";
import {
  claimForkAgentSpawn,
  dispatchForkAgentSpawn,
  settleForkAgentSpawn,
} from "@/server/engine/lifecycle";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq, or, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events, forkSpawnAttempts, tasks, taskStates } from "@/server/db/schema";
import { attributedCredentialExpired } from "@/server/engine/credential-expiry";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { authorityForRuntime } from "@/server/runtime/connection";
import { SessionSupersededError, type AppDbOrTx } from "@/server/runtime/session-authority";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { SpawnFailedStartOwnerChangedError } from "@/server/runtime/signals/spawn-failure";
import {
  claimDueRows,
  completeDueRow,
  releaseDueRow,
  defineDueClaim,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";
import type { Tx } from "@/server/task-state/tx";

function preserveForkDueAt(attemptId: string): DueWorkOutcome {
  return {
    next: null,
    fenceExternal: async (tx) => {
      const [current] = await tx
        .select({ dueAt: forkSpawnAttempts.dueAt })
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.attemptId, attemptId))
        .for("update");
      return { next: current?.dueAt ?? null, preserveRetry: true };
    },
  };
}

export async function expiredForkAttempt(
  db: AppDbOrTx,
  input: {
    agentId: number;
    runtimeId: string;
    generation: number;
    incarnation: string;
    failedRepoUrl?: string;
    now?: Date;
  },
): Promise<typeof forkSpawnAttempts.$inferSelect | undefined> {
  const [attempt] = await db
    .select()
    .from(forkSpawnAttempts)
    .where(
      and(
        eq(forkSpawnAttempts.agentId, input.agentId),
        eq(forkSpawnAttempts.runtimeId, input.runtimeId),
        eq(forkSpawnAttempts.generation, input.generation),
        eq(forkSpawnAttempts.incarnation, input.incarnation),
        eq(forkSpawnAttempts.reissued, false),
        sql`${forkSpawnAttempts.state} IN ('dispatching', 'captured')`,
      ),
    )
    .limit(1);
  return attempt?.captureId &&
    attributedCredentialExpired(attempt.repoExpiries, input.failedRepoUrl, input.now)
    ? attempt
    : undefined;
}

/** Consume the logical fork's single replacement budget in the failure receipt. */
export async function rearmForkAfterCredentialExpiry(
  tx: Tx,
  input: {
    attempt: typeof forkSpawnAttempts.$inferSelect;
    spawnFailed: typeof events.$inferSelect;
    signalId: string;
    now: Date;
  },
): Promise<void> {
  const { attempt } = input;
  if (await readTaskExecutionPaused(tx, { taskId: attempt.taskId, agentId: attempt.agentId }))
    return;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Canonical SpawnFailed receipt holds the task/agent prefix; this helper declares fork and agent sources in that same receipt transaction.
  const [root] = await tx
    .update(forkSpawnAttempts)
    .set({ reissued: true, state: "superseded" })
    .where(
      and(
        eq(forkSpawnAttempts.attemptId, attempt.rootAttemptId),
        eq(forkSpawnAttempts.reissued, false),
        sql`${forkSpawnAttempts.state} IN ('dispatching', 'captured')`,
      ),
    )
    .returning({ id: forkSpawnAttempts.attemptId });
  if (!root) throw new SpawnFailedStartOwnerChangedError();
  const attemptId = crypto.randomUUID();
  const incarnation = crypto.randomUUID();
  const requested = await appendAndProjectAgentLifecycle(tx, {
    taskId: attempt.taskId,
    agentId: attempt.agentId,
    dedupeKey: `runtime-signal:${input.signalId}:fork-credential-reissue`,
    previousLifecycleEventId: input.spawnFailed.id,
    source: "system",
    subjectAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleSpawnRequested",
      agentId: attempt.agentId,
      runtimeId: attempt.runtimeId,
      executionGeneration: attempt.generation,
      spawnIncarnationId: incarnation,
    },
  });
  if (!requested.applied) throw new SpawnFailedStartOwnerChangedError();
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Spawn failure lifecycle receipt already owns the task and agent; this clears the superseded fork cleanup marker.
  await tx
    .update(agents)
    .set({ forkCleanupAttemptId: null })
    .where(and(eq(agents.id, attempt.agentId), eq(agents.turnIncarnationId, incarnation)));
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Replacement demand shares the canonical SpawnFailed receipt and its declared fork/agent publication, never a standalone writer.
  await tx.insert(forkSpawnAttempts).values({
    attemptId,
    rootAttemptId: attempt.rootAttemptId,
    taskId: attempt.taskId,
    agentId: attempt.agentId,
    runtimeId: attempt.runtimeId,
    generation: attempt.generation,
    incarnation,
    sourceSessionId: attempt.sourceSessionId,
    sourceAgentId: attempt.sourceAgentId,
    captureId: attempt.captureId,
    runtimeCommandId: derivedWireCommandId(`fork-spawn:${attemptId}`),
    repoExpiries: [],
    state: "reissue_pending",
    reissued: true,
    dueAt: input.now,
    batchId: attempt.batchId,
    demandAt: sql`(SELECT demand_at FROM fork_spawn_attempts WHERE attempt_id=${attempt.rootAttemptId})`,
    demandOrderId: sql`(SELECT coalesce(demand_order_id,attempt_id) FROM fork_spawn_attempts WHERE attempt_id=${attempt.rootAttemptId})`,
  });
  await declareTaskEntitySources(tx, attempt.taskId, ["fork_spawn_attempts", "agents"]);
}

export const forkSpawnReissueColumns = {
  table: forkSpawnAttempts,
  idColumn: forkSpawnAttempts.attemptId,
  dueColumn: forkSpawnAttempts.dueAt,
  claimTokenColumn: forkSpawnAttempts.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: forkSpawnAttempts.claimUntil,
  retryAttemptsColumn: forkSpawnAttempts.retryAttempts,
  retryNotBeforeColumn: forkSpawnAttempts.retryNotBefore,
  retryLastErrorColumn: forkSpawnAttempts.retryLastError,
  retryFirstFailedAtColumn: forkSpawnAttempts.retryFirstFailedAt,
  retryGaveUpAtColumn: forkSpawnAttempts.retryGaveUpAt,
};

export function createForkSpawnReissueJob(
  db: AppDb,
): DueWorkJob<typeof forkSpawnAttempts.$inferSelect> {
  return createForkAdmissionJob(db, "reissue_pending", "fork-spawn-reissue");
}
export function createForkSlotAdmissionJob(
  db: AppDb,
): DueWorkJob<typeof forkSpawnAttempts.$inferSelect> {
  return createForkAdmissionJob(db, "waiting_slot", "fork-slot-admission");
}
/** Read-only mirror of source revalidation and the permitted idle-rest owner refresh. */
function obsoleteForkSourceSql(attempt: SQL): SQL {
  return sql`NOT ${attempt}.reissued AND (
    SELECT true FROM LATERAL (
      SELECT * FROM agents WHERE id=${attempt}.source_agent_id LIMIT 1
    ) source
    LEFT JOIN LATERAL (
      SELECT id, payload FROM task_effects WHERE effect_kind='db_repair'
        AND payload->>'repairKey'='fork_batch:' || ${attempt}.batch_id
      OFFSET 0
    ) batch ON true
    CROSS JOIN LATERAL (SELECT batch.payload->'forkBatch' AS value) owner
    CROSS JOIN LATERAL (
      WITH RECURSIVE lineage AS (
        SELECT event.id, event.previous_lifecycle_event_id AS previous,
          event.lifecycle_agent_id AS agent_id, event.event_type AS kind, event.payload,
          ARRAY[event.id] AS path
        FROM events event WHERE event.id=source.last_lifecycle_event_id
          AND event.id IS DISTINCT FROM owner.value->'sourceOwner'->>'lifecycleEventId'
        UNION ALL
        SELECT event.id, event.previous_lifecycle_event_id, event.lifecycle_agent_id,
          event.event_type, event.payload, lineage.path || event.id
        FROM lineage CROSS JOIN LATERAL (
          SELECT id, previous_lifecycle_event_id, lifecycle_agent_id, event_type, payload
          FROM events WHERE id=lineage.previous LIMIT 1
        ) event
        WHERE event.id IS DISTINCT FROM owner.value->'sourceOwner'->>'lifecycleEventId'
          AND NOT event.id=ANY(lineage.path)
      )
      SELECT
        (source.last_lifecycle_event_id IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'lifecycleEventId'
          OR EXISTS (SELECT 1 FROM lineage WHERE previous IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'lifecycleEventId'))
          AND NOT EXISTS (SELECT 1 FROM lineage WHERE agent_id IS DISTINCT FROM source.id) AS connected,
        NOT EXISTS (SELECT 1 FROM lineage WHERE kind IN ('AgentLifecycleStopRequested','AgentLifecycleExited')
          OR (kind='AgentLifecycleSpawnRequested' AND (owner.value->'sourceOwner'->>'wakeIncarnationId' IS NULL
            OR payload->>'spawnIncarnationId' IS DISTINCT FROM owner.value->'sourceOwner'->>'wakeIncarnationId'))) AS normal,
        NOT EXISTS (SELECT 1 FROM lineage
          WHERE (payload->>'type'='AgentLifecycleStopRequested' AND payload->>'reason' IS DISTINCT FROM 'idle_ttl')
            OR (payload->>'type'='AgentLifecycleSpawnRequested'
              AND payload->>'spawnIncarnationId' IS DISTINCT FROM owner.value->'sourceOwner'->>'wakeIncarnationId'))
          AND EXISTS (SELECT 1 FROM lineage WHERE payload->>'type'='AgentLifecycleStopRequested') AS rested
    ) ancestry
    WHERE source.runtime_id=${attempt}.runtime_id
      AND source.session_id=${attempt}.source_session_id AND NOT source.session_provisional
      AND (source.pid IS NULL OR (source.state='idle' AND source.shutdown_requested_at IS NULL
        AND source.dreaming_requested_at IS NULL))
      AND (batch.id IS NULL OR (
        source.execution_generation=(owner.value->>'sourceGeneration')::integer
        AND (source.turn_incarnation_id IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'incarnationId'
          OR (owner.value->'sourceOwner'->>'wakeIncarnationId' IS NOT NULL
            AND source.turn_incarnation_id=owner.value->'sourceOwner'->>'wakeIncarnationId'))
        AND ancestry.connected AND (
          (ancestry.normal
            AND (NOT (owner.value->'sourceOwner' ? 'sessionId')
              OR source.session_id IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'sessionId')
            AND source.shutdown_requested_at IS NULL AND source.dreaming_queued_at IS NULL
            AND source.dreaming_requested_at IS NULL
            AND ((source.intentional_stop_at IS NULL AND source.stop_reason IS NULL)
              OR (source.stop_reason='idle_ttl'
                AND source.last_lifecycle_event_id IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'lifecycleEventId'
                AND source.turn_incarnation_id IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'incarnationId'
                AND owner.value->'sourceOwner'->>'wakeIncarnationId' IS NOT NULL)))
          OR (ancestry.rested AND source.state='unknown' AND source.pid IS NULL AND source.stop_reason='idle_ttl'
            AND owner.value->'sourceOwner' ? 'sessionId'
            AND source.session_id IS NOT DISTINCT FROM owner.value->'sourceOwner'->>'sessionId')
        )
      ))
    LIMIT 1
  ) IS NOT TRUE`;
}

/** A retained capture needs no source wake. A blocked wake is cleanup work. */
function forkSourceLaunchBlockedSql(attempt: SQL) {
  // Probe this fork's source before checking debt; keep the older-fork scan
  // from turning the negative check into a join over unrelated agents.
  return sql`NOT ${attempt}.reissued AND (
    SELECT true FROM ${agents} source
    WHERE source.id = ${attempt}.source_agent_id AND source.runtime_id = ${attempt}.runtime_id
      AND (source.pid IS NULL OR source.stop_reason = ${IDLE_TTL_STOP_REASON})
      AND NOT ${noAgentDataRemovalSql(sql`source.runtime_id`, sql`source.id`)}
    LIMIT 1
  ) IS TRUE`;
}

/** A live lease still counts as demand after claim clears the due timestamp. */
function olderForkCanRunSql(attempt: SQL): SQL {
  return sql`SELECT true FROM fork_spawn_attempts older
    WHERE older.runtime_id=${attempt}.runtime_id AND older.state IN ('waiting_slot','reissue_pending')
      AND (older.due_at<=now() OR older.claim_until>now())
      AND (older.demand_at,coalesce(older.demand_order_id,older.attempt_id)) <
        (${attempt}.demand_at,coalesce(${attempt}.demand_order_id,${attempt}.attempt_id))
      AND (older.retry_not_before IS NULL OR older.retry_not_before<=now())
      AND ${noAgentDataRemovalSql(sql`older.runtime_id`, sql`older.agent_id`)}
      AND NOT (${forkSourceLaunchBlockedSql(sql`older`)})
      AND (SELECT true FROM task_states older_state
        WHERE older_state.task_id=older.task_id AND older_state.phase<>'closed'
          AND NOT (older_state.phase='assess' AND older_state.assess_mode='dormant')
        LIMIT 1) IS TRUE
      AND (SELECT true FROM agents older_agent
        WHERE older_agent.id=older.agent_id AND older_agent.execution_generation=older.generation
          AND older_agent.turn_incarnation_id=older.incarnation AND older_agent.pid IS NULL
          AND older_agent.runtime_id=older.runtime_id AND older_agent.intentional_stop_at IS NULL
        LIMIT 1) IS TRUE
      AND (SELECT ${runtimeForkSlotRequirementSql(sql`older`)}<=${effectiveRuntimeMaxAgentsSql(sql`runtime.max_agents`)}
        FROM runtimes runtime WHERE runtime.id=older.runtime_id LIMIT 1) IS TRUE`;
}

function createForkAdmissionJob(
  db: AppDb,
  state: "waiting_slot" | "reissue_pending",
  name: string,
): DueWorkJob<typeof forkSpawnAttempts.$inferSelect> {
  const claim = defineDueClaim({
    ...forkSpawnReissueColumns,
    name,
    extraPredicate: and(
      eq(forkSpawnAttempts.state, state),
      taskExecutionUnpausedSql({
        taskId: sql`${forkSpawnAttempts.taskId}`,
        agentId: sql`${forkSpawnAttempts.agentId}`,
      }),
      or(
        obsoleteForkSourceSql(sql`fork_spawn_attempts`),
        forkSourceLaunchBlockedSql(sql`fork_spawn_attempts`),
        // Cleanup must remain claimable when capacity cannot admit a new process.
        sql`(SELECT true FROM agents target
              WHERE target.id=${forkSpawnAttempts.agentId}
                AND target.execution_generation=${forkSpawnAttempts.generation}
                AND target.turn_incarnation_id=${forkSpawnAttempts.incarnation}
                AND target.pid IS NULL AND target.intentional_stop_at IS NULL
                AND target.runtime_id=${forkSpawnAttempts.runtimeId}
              LIMIT 1) IS NOT TRUE
              OR (SELECT true FROM task_states current_state
                WHERE current_state.task_id=${forkSpawnAttempts.taskId}
                  AND current_state.phase<>'closed'
                  AND NOT (current_state.phase='assess' AND current_state.assess_mode='dormant')
                LIMIT 1) IS NOT TRUE`,
        and(
          sql`(SELECT ${runtimeForkSlotRequirementSql(sql`fork_spawn_attempts`)}<=${effectiveRuntimeMaxAgentsSql(sql`runtime.max_agents`)}
            FROM runtimes runtime WHERE runtime.id=${forkSpawnAttempts.runtimeId} LIMIT 1) IS TRUE`,
          sql`(${olderForkCanRunSql(sql`fork_spawn_attempts`)} LIMIT 1) IS NOT TRUE`,
        ),
      ),
    ),
  });
  return {
    planCases: () =>
      claim.planCases().map((item) => ({
        ...item,
        // Older feasible demand is a range on the same runtime's order key.
        selectiveOn: [
          ...(item.selectiveOn ?? []),
          "fork_spawn_attempts.demand_at",
          "agent_data_removals.runtime_id",
          "agent_data_removals.agent_id",
        ],
      })),
    name,
    concurrency: 2,
    pollMs: 1000,
    drainBacklog: true,
    claim: (connection, options, signal) =>
      claimDueRows(connection, claim, { ...options, signal, leaseMs: 360_000 }),
    release: (row) => releaseDueRow(forkSpawnReissueColumns, row.attemptId, row.claimToken),
    run: async (row) => {
      const authority = authorityForRuntime(row.runtimeId);
      if (!authority) return { next: new Date(Date.now() + 30_000) };
      let claim: Awaited<ReturnType<typeof claimForkAgentSpawn>>;
      try {
        claim = await withNotificationPublicationTransaction(db, async (tx) => {
          if (!(await lockRuntimeCapacity(tx, row.runtimeId))) return "stale";
          await authority.assertHeld(tx);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, row.taskId))
            .for(TASK_ROW_LOCK);
          // A source precedes its fork in the deterministic agent owner order.
          await tx
            .select({ id: agents.id })
            .from(agents)
            .where(sql`${agents.id} IN (${row.sourceAgentId},${row.agentId})`)
            .orderBy(agents.id)
            .for("update");
          const [owned] = await tx
            .select()
            .from(forkSpawnAttempts)
            .where(
              and(
                eq(forkSpawnAttempts.attemptId, row.attemptId),
                eq(forkSpawnAttempts.state, state),
                eq(forkSpawnAttempts.claimToken, row.claimToken ?? ""),
                sql`${forkSpawnAttempts.claimUntil}>now()`,
              ),
            )
            .for("update");
          if (!owned) return "stale";
          if (
            (await readTaskExecutionPaused(tx, { taskId: row.taskId, agentId: row.agentId })) ||
            (await readTaskExecutionPaused(tx, { taskId: row.taskId, agentId: row.sourceAgentId }))
          )
            return "stale";
          const currentBatch = owned.batchId ? await readForkBatch(tx, owned.batchId) : undefined;
          if (currentBatch?.batch.sourceAssignmentCancelled) return "stale";
          const [target] = await tx.select().from(agents).where(eq(agents.id, owned.agentId));
          if (
            !target ||
            target.executionGeneration !== owned.generation ||
            target.turnIncarnationId !== owned.incarnation ||
            target.pid !== null ||
            target.intentionalStopAt !== null ||
            target.runtimeId !== owned.runtimeId
          )
            throw new Error("fork spawn was superseded");
          const [source] = owned.reissued
            ? []
            : await tx.select().from(agents).where(eq(agents.id, owned.sourceAgentId));
          if (
            source?.runtimeId === owned.runtimeId &&
            (source.pid === null || isReversibleIdleRest(source)) &&
            (await removalPending(tx, owned.runtimeId, source.id))
          )
            throw new Error(FORK_FAILURE_REASONS.sourceRemovalPending);
          const [taskState] = await tx
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, owned.taskId));
          if (!taskState || taskState.phase === "closed" || taskState.assessMode === "dormant")
            throw new Error("cannot fork on a closed or dormant task");
          const batch = owned.batchId ? await readForkBatch(tx, owned.batchId) : undefined;

          if (!owned.reissued) {
            if (
              !source ||
              source.runtimeId !== row.runtimeId ||
              source.sessionId !== owned.sourceSessionId ||
              source.sessionProvisional ||
              (source.pid !== null &&
                (source.state !== "idle" ||
                  source.shutdownRequestedAt !== null ||
                  source.dreamingRequestedAt !== null))
            )
              throw new Error("fork source changed before capture");
            if (
              batch &&
              !(await forkSourceOwnerValid(
                tx,
                source,
                batch.batch.sourceGeneration,
                batch.batch.sourceOwner,
              ))
            ) {
              const refreshed = await refreshForkBatchRestOwner(
                tx,
                batch.effect.id,
                batch.batch,
                source,
              );
              if (!refreshed) throw new Error("fork source changed before capture");
            }
          }
          const batchId = owned.batchId;
          return claimForkAgentSpawn(tx, {
            forkAgentId: row.agentId,
            attempt: owned,
            ...(owned.reissued ? { reissue: owned } : { source }),
            ...(batchId
              ? {
                  batchId,
                  reserveSource: (writer, attemptId) =>
                    reserveForkBatchSource(writer, batchId, attemptId),
                }
              : {}),
          });
        });
      } catch (error) {
        if (isRetryableDbError(error)) throw error;
        if (error instanceof SessionSupersededError) return { next: new Date(Date.now() + 30_000) };
        const boundary = productionTaskEntityMutationBoundary(db);
        await withNotificationPublicationTransaction(db, async (tx) => {
          await lockRuntimeCapacity(tx, row.runtimeId);
          const commit = await boundary.mutateInTransaction(tx, row.taskId, async (ownerTx) => {
            const tx = ownerTx;
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, row.taskId))
              .for(TASK_ROW_LOCK);
            if (await readTaskExecutionPaused(tx, { taskId: row.taskId, agentId: row.agentId }))
              return { value: undefined, sources: [] };
            const [target] = await tx
              .select({ id: agents.id })
              .from(agents)
              .where(
                and(
                  eq(agents.id, row.agentId),
                  eq(agents.taskId, row.taskId),
                  eq(agents.runtimeId, row.runtimeId),
                  eq(agents.executionGeneration, row.generation),
                  eq(agents.turnIncarnationId, row.incarnation),
                ),
              )
              .for("update");
            const failed = await tx
              .update(forkSpawnAttempts)
              .set({
                state: "failed",
                captureError: error instanceof Error ? error.message : String(error),
                dueAt: null,
                claimToken: null,
                claimUntil: null,
              })
              .where(
                and(
                  eq(forkSpawnAttempts.attemptId, row.attemptId),
                  eq(forkSpawnAttempts.state, state),
                  eq(forkSpawnAttempts.claimToken, row.claimToken ?? ""),
                ),
              )
              .returning();
            if (failed.length) {
              if (target) {
                await markForkSetupFailed(
                  // oxlint-disable-next-line typescript/no-restricted-types -- DB-only cleanup shares the admission task owner transaction.
                  tx as unknown as AppDb,
                  row.taskId,
                  row.agentId,
                  isAgentDataRemovalPendingError(error) ? error.message : undefined,
                );
              }
              await declareTaskEntitySources(tx, row.taskId, ["fork_spawn_attempts", "agents"]);
            }
            return {
              value: undefined,
              sources: failed.length ? ["fork_spawn_attempts", "agents"] : [],
            } as const;
          });
          boundary.publishAfterCommit(
            tx,
            commit,
            [row.taskId],
            "fork-admission-failure",
            async () => {
              /* The task entity frame owns publication. */
            },
          );
        });
        return { next: null };
      }
      if (claim === "stale") return { next: null };
      if (claim.waitingForSlot) return preserveForkDueAt(row.attemptId);
      const [source] = await db
        .select({ pid: agents.pid })
        .from(agents)
        .where(eq(agents.id, row.sourceAgentId));
      if (!claim.reuseCapture && source?.pid == null) {
        const owner = row.batchId ? await readForkBatch(db, row.batchId) : undefined;
        await completeDueRow(db, {
          ...forkSpawnReissueColumns,
          id: row.attemptId,
          token: row.claimToken ?? "",
          outcome: { next: null },
        });
        if (owner?.batch.wakeEffectId) dispatchDreamWakeAfterCommit(db, owner.batch.wakeEffectId);
        return { next: null };
      }
      const settled = await settleForkAgentSpawn(db, await dispatchForkAgentSpawn(db, claim));
      return settled === "queued" ? preserveForkDueAt(row.attemptId) : { next: null };
    },
    complete: async (row, outcome) => {
      await completeDueRow(db, {
        ...forkSpawnReissueColumns,
        id: row.attemptId,
        token: row.claimToken ?? "",
        outcome,
      });
    },
  };
}
