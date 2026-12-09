import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { armConversationRetention } from "@/server/scheduler/due-work-producers";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, pendingAgentInputs, taskEffects, taskStates, tasks } from "@/server/db/schema";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { markChannelStatusDirty } from "@/server/integrations/outbound/status-snapshot";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
  LifecycleDuplicateError,
} from "@/server/lifecycle/projector";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import type { TaskEffectIntent } from "@/server/task-state/effects/intents";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { reviewPreviewHolds } from "@/server/engine/review-preview-hold";
import { deferredResultRoundOwed } from "@/server/engine/results/deferred-round-state";
import {
  readDeliverableReviewOwnerId,
  readLifecycleOwnerIds,
} from "@/server/engine/task-owner-state";

/** The current/live agents a rest cycle evaluates and a park must stop. */
export function dormancyLiveAgentSql(): SQL {
  return sql`(${agents.pid} IS NOT NULL
    OR ${agents.state} NOT IN ('unknown', 'errored')
    OR ${agents.stopReason} = 'idle_ttl'
    OR EXISTS (SELECT 1 FROM ${taskEffects} w WHERE w.task_id = ${agents.taskId} AND w.effect_kind = 'db_repair' AND w.state IN ('pending', 'leased', 'ambiguous') AND w.payload->'dreamWake'->>'agentId' = ${agents.id}::text AND w.payload->'dreamWake'->>'executionGeneration' = ${agents.executionGeneration}::text))`;
}

/**
 * A process-less agent outside the live set has a start in flight that carries
 * its own demand: a manual Start or reconnect spawn request, a conversation
 * revive/wake, or a dispatched runtime spawn/wake awaiting its PID. Spawn
 * requests whose only demand is queued input are left to the pending-input
 * check; live-set agents (idle-rested, dream wake) belong to the sweep.
 */
export function taskHasPendingAgentStartSql(taskId: string): SQL<boolean> {
  // Raw `agents.` qualification: drizzle renders bare column names inside the
  // nested effect subquery, where they would bind to `task_effects`.
  return sql<boolean>`EXISTS (SELECT 1 FROM agents WHERE agents.task_id = ${taskId}
    AND agents.pid IS NULL AND ${dormancyLiveAgentSql()} IS NOT TRUE
    AND EXISTS (SELECT 1 FROM task_effects e WHERE e.task_id = agents.task_id
      AND e.state IN ('pending', 'leased', 'ambiguous') AND (
        (e.effect_kind = 'agent_spawn_request'
          AND e.target = agents.id::text || ':' || agents.execution_generation::text
          AND (e.payload->>'restartBudget' = 'manual_reset' OR e.payload->>'purpose' = 'runtime_reconnect'))
        OR (e.effect_kind = 'db_repair' AND e.target = agents.id::text AND (
          e.payload->>'repairKey' = 'conversation_revive:' || agents.id::text || ':' || agents.execution_generation::text
          OR e.payload->>'repairKey' LIKE 'conversation_wake:' || agents.id::text || ':' || agents.execution_generation::text || ':%'))
        OR (e.effect_kind IN ('runtime_spawn', 'runtime_wake')
          AND e.agent_id = agents.id::text AND e.execution_generation = agents.execution_generation
          AND e.runtime_id = agents.runtime_id AND e.spawn_incarnation_id = agents.turn_incarnation_id
          AND agents.runtime_spawn_terminal_incarnation_id IS DISTINCT FROM agents.turn_incarnation_id))))`;
}

/** A retained retry marker represents work owed by an agent of this task. */
export function taskHasRetryMarkerSql(taskId: string | SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${agents} AS retry_agent
    WHERE retry_agent.task_id = ${taskId} AND retry_agent.retry_not_before IS NOT NULL)`;
}

export interface DormancyParkInput {
  taskId: string;
  now: Date;
  anchor: Date;
  agents: (typeof agents.$inferSelect)[];
}

export interface DormancyParkResult {
  parked: boolean;
  lifecycleEventId: string | null;
}

function stopEffect(agent: typeof agents.$inferSelect): TaskEffectIntent | null {
  const live = agent.pid !== null || (agent.state !== "unknown" && agent.state !== "errored");
  if (!live) return null;
  if (agent.runtimeId === null || agent.turnIncarnationId === null) return null;
  return {
    kind: "runtime_stop",
    target: String(agent.id),
    payload: { reason: "dormancy park" },
    runtimeOwner: {
      runtimeId: agent.runtimeId,
      agentId: String(agent.id),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      // The turn this park was decided against. Generation and incarnation both
      // survive a new turn, so this is the only owner column that separates the
      // quiet agent the sweep parked from one that has since been handed work:
      // the stop is armed here and dispatched a sweep later, and anything
      // delivered in that gap opens a turn the stop would otherwise kill
      // mid-flight. `recheckEffectExecution` rejects on the mismatch.
      turnEpoch: agent.turnEpoch,
    },
  };
}

/** Claim one dormant episode and its exact process stop intents. */
export async function applyDormancyPark(
  db: AppDb,
  input: DormancyParkInput,
): Promise<DormancyParkResult> {
  try {
    return await commitOptionalTaskCardMutation<DormancyParkResult>(
      db,
      {
        taskId: input.taskId,
        writerKind: "task",
        // The park projects a lifecycle transition, claims the dormancy anchor,
        // and stamps and arms the live agents' stops.
        entitySources: ["reducer", "tasks", "agents", "task_effects"],
        signals: [{ tag: "taskChanged" }, { tag: "agentChanged" }],
      },
      async (tx) => {
        const [taskRef] = await tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .limit(1);
        if (!taskRef) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }
        const [task] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
        const [stateRow] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, input.taskId))
          .for("update")
          .limit(1);
        if (
          !task ||
          !stateRow ||
          task.executionPolicy.dormancy === "disabled" ||
          (await readTaskExecutionPaused(tx, { taskId: input.taskId }))
        )
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        const state = await readTaskLifecycleState(tx, input.taskId);
        if (state === null)
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        const reviewOwnerId = await readDeliverableReviewOwnerId(tx, input.taskId, state.cycle);
        const reviewPark =
          state.phase === "assess" && state.assessMode === "deliverable" && reviewOwnerId !== null;
        if (state.phase !== "execute" && !reviewPark) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }
        // Between the review dream and the deferred round it unblocks.
        if (
          reviewPark &&
          (await deferredResultRoundOwed(tx, { taskId: input.taskId, attemptId: reviewOwnerId }))
        ) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }
        if (
          task.dormantReleasedAt !== null ||
          task.dormancyStartedAt?.getTime() !== input.anchor.getTime()
        ) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }

        const agentIds = input.agents.map((agent) => agent.id).sort((left, right) => left - right);
        // Lock the task's current live set, not only the sweep's snapshot: a
        // manual Start or spawn serializes on the task lock held here, so a
        // teammate it brought up since the sweep's unlocked read is visible now
        // and must refuse the park rather than keep running past it.
        const lockedRows = await tx
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.taskId, input.taskId),
              agentIds.length === 0
                ? dormancyLiveAgentSql()
                : or(inArray(agents.id, agentIds), dormancyLiveAgentSql()),
            ),
          )
          .orderBy(agents.id)
          .for("update");
        const snapshotIds = new Set(agentIds);
        const lockedAgents = lockedRows.filter((agent) => snapshotIds.has(agent.id));
        if (lockedAgents.length !== agentIds.length || lockedRows.length !== agentIds.length) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }
        // A Start admitted before this lock whose process has not reported yet.
        const [demand] = await tx
          .select({
            starting: taskHasPendingAgentStartSql(input.taskId),
            retryPending: taskHasRetryMarkerSql(input.taskId),
          })
          .from(sql`(SELECT 1) AS start_owner_lookup`);
        if (demand?.starting || demand?.retryPending) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }
        for (const locked of lockedAgents) {
          if (await readTaskExecutionPaused(tx, { taskId: input.taskId, agentId: locked.id }))
            return { changed: false, value: { parked: false, lifecycleEventId: null } };
          const expected = input.agents.find((agent) => agent.id === locked.id);
          if (
            !expected ||
            locked.state !== expected.state ||
            locked.pid !== expected.pid ||
            locked.runtimeId !== expected.runtimeId ||
            locked.executionGeneration !== expected.executionGeneration ||
            locked.turnIncarnationId !== expected.turnIncarnationId ||
            locked.turnEpoch !== expected.turnEpoch ||
            locked.dreamingRequestedAt !== null
          ) {
            return { changed: false, value: { parked: false, lifecycleEventId: null } };
          }
          if (stopEffect(locked) === null && locked.pid !== null) {
            return { changed: false, value: { parked: false, lifecycleEventId: null } };
          }
        }
        // A preview the coordinator started after the sweep's unlocked read.
        if (lockedRows.some((agent) => reviewPreviewHolds(task, stateRow, agent))) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }

        // Nudge admission takes the same task, state, and agent locks before it
        // inserts its durable pending row. Holding the agent set here closes the
        // quiet-check phantom window: either that insert commits first and this
        // read observes it, or the nudge waits for the dormant projection and
        // binds its row to the retiring incarnation.
        const pending = await tx
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, input.taskId))
          .orderBy(pendingAgentInputs.id)
          .for("update");
        if (pending.length > 0) {
          return { changed: false, value: { parked: false, lifecycleEventId: null } };
        }

        const appended = await appendAndProjectTaskLifecycle(tx, {
          taskId: input.taskId,
          dedupeKey: `dormancy-park:${input.taskId}:${input.anchor.toISOString()}`,
          previousLifecycleEventId: stateRow.lastLifecycleEventId,
          source: "system",
          payload: {
            type: "TaskBecameDormant",
            cycle: state.cycle,
            phase: reviewPark ? "assess" : "execute",
          },
          lockOwners: (ownerTx) => readLifecycleOwnerIds(ownerTx, input.taskId, state.cycle),
          onApplied: async (ownerTx) => {
            const [claimed] = await ownerTx
              .update(tasks)
              .set({
                dormantReleasedAt: input.now,
                dormancyStartedAt: null,
                dormancyBlockedReason: null,
              })
              .where(and(eq(tasks.id, input.taskId), eq(tasks.dormancyStartedAt, input.anchor)))
              .returning({ id: tasks.id });
            if (!claimed) throw new Error("dormancy park lost its task anchor");
            await armConversationRetention(ownerTx, input.taskId);
            return { value: undefined, taskViewsChanged: true };
          },
        });
        if (!appended.applied)
          return { changed: false, value: { parked: false, lifecycleEventId: appended.event.id } };

        for (const agent of lockedAgents) {
          const effect = stopEffect(agent);
          const runtimeId = agent.runtimeId;
          const spawnIncarnationId = agent.turnIncarnationId;
          if (!effect || runtimeId === null || spawnIncarnationId === null) continue;
          await appendAndProjectAgentLifecycle(tx, {
            taskId: input.taskId,
            agentId: agent.id,
            dedupeKey: `dormancy-stop:${appended.event.id}:${String(agent.id)}`,
            previousLifecycleEventId: agent.lastLifecycleEventId,
            source: "system",
            subjectAlreadyLocked: true,
            lockOwners: () => Promise.resolve(),
            payload: {
              type: "AgentLifecycleStopRequested",
              agentId: agent.id,
              runtimeId,
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId,
              reason: DORMANCY_PARK_STOP_REASON,
            },
            onApplied: async (ownerTx) => {
              const stopped = await ownerTx
                .update(agents)
                .set({
                  intentionalStopAt: input.now,
                  stopReason: DORMANCY_PARK_STOP_REASON,
                })
                .where(
                  and(
                    eq(agents.id, agent.id),
                    eq(agents.runtimeId, runtimeId),
                    eq(agents.executionGeneration, agent.executionGeneration),
                    eq(agents.turnIncarnationId, spawnIncarnationId),
                  ),
                )
                .returning({ id: agents.id });
              if (stopped.length !== 1) throw new Error("dormancy stop owner changed");
              return { value: undefined, taskViewsChanged: true };
            },
          });
        }

        const effects = preallocateEffectIntents(
          lockedAgents
            .map(stopEffect)
            .filter((effect): effect is TaskEffectIntent => effect !== null),
        );
        await armLifecycleEffects(
          tx,
          {
            taskId: input.taskId,
            lifecycleEventId: appended.event.id,
            originCycle: state.cycle,
          },
          effects,
        );
        await markChannelStatusDirty(tx, input.taskId);
        await requestTaskDispatch(tx, input.taskId, { now: input.now });
        return { changed: true, value: { parked: true, lifecycleEventId: appended.event.id } };
      },
    ).then((settled) => settled.value);
  } catch (error) {
    if (error instanceof LifecycleDuplicateError) {
      return { parked: false, lifecycleEventId: null };
    }
    throw error;
  }
}
