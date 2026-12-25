import { agentDataResetValues, FOLLOWUP_REMOVAL_WAIT_CODE } from "./agent-data-removal-state";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agentDataRemovals,
  agents,
  forkSpawnAttempts,
  integrationInboxDeliveries,
  runtimes,
  taskEffects,
  taskHandoffs,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { runningTimeFor, stoppedAtFor } from "@/server/db/lifecycle";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { sessionStartedValues, type RuntimeSessionStart } from "@/server/runtime/session-start";
import { findTaskPauseStop, settleTaskPauseStopEvidence } from "@/server/runtime/task-pause";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import {
  killFailedRuntimeStartEffect,
  lockOpenRuntimeStartEffect,
} from "@/server/task-state/effects/runtime-spawn-settlement";
import { settleRuntimeStopsFromRemoval } from "@/server/task-state/effects/settle-runtime-stop-exit";
import { confirmValidatorRecycleStop } from "@/server/task-state/effects/validator-recycle-confirmation";
import { requestRuntimeSlotWake } from "@/server/task-state/runtime-slot-wake";
import type { Tx } from "@/server/task-state/tx";
import {
  AGENT_DATA_REMOVAL_FAILURE_CODE,
  DOCUMENT_REPAIR_REMOVAL_WAIT,
  requestAgentDataRemoval,
} from "./agent-data-removal";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { requestPendingInputDrain } from "./delivery";
import { armValidatorRestartLoss } from "./manual-agent-replacement";
import {
  settleExitedIncarnationInputs,
  unclaimPendingInputsUnderOwnerLock,
} from "./pending-input-outbox";
import { endActivePollGuardrailEpisodeInTransaction } from "./poll-guardrails";
import { endedSpawnReservationValues } from "./spawn-reservation";
import { productionTaskEntityMutationBoundary, publishCommittedTaskMutation } from "./user-signals";

type Removal = typeof agentDataRemovals.$inferSelect;
type Agent = typeof agents.$inferSelect;
type State = typeof taskStates.$inferSelect;

type EndedOwner = Pick<
  Agent,
  | "state"
  | "errorType"
  | "lastErrorProviderCode"
  | "turnIncarnationId"
  | "runtimeSpawnTerminalIncarnationId"
  | "shutdownRequestedAt"
  | "dreamingQueuedAt"
>;

function retainQueuedShutdownIntent(
  owner: Pick<Agent, "shutdownRequestedAt" | "dreamingQueuedAt">,
) {
  return {
    shutdownRequestedAt: owner.shutdownRequestedAt ?? owner.dreamingQueuedAt,
    dreamingQueuedAt: null,
  };
}

function removalFailureReset(owner: EndedOwner) {
  return owner.errorType === "spawn_failed" &&
    owner.lastErrorProviderCode === AGENT_DATA_REMOVAL_FAILURE_CODE
    ? { errorType: null, lastErrorProviderCode: null, lastErrorMessage: null }
    : undefined;
}

function removedRunValues(owner: EndedOwner) {
  const state = owner.state === "errored" && !removalFailureReset(owner) ? "errored" : "unknown";
  return {
    state,
    turnIncarnationId: null,
    ...endedSpawnReservationValues(
      owner.turnIncarnationId ?? owner.runtimeSpawnTerminalIncarnationId,
    ),
    processUnconfirmedAt: null,
    processUnconfirmedIncarnationId: null,
    dreamingRequestedAt: null,
    ...retainQueuedShutdownIntent(owner),
    ...stoppedAtFor(state),
    ...runningTimeFor(state),
  } as const;
}

/** All owners must already be locked, after the task row. A missing runtime cannot acknowledge cleanup. */
export async function requestTerminalAgentDataRemoval(
  tx: Tx,
  taskId: string,
  scope: Removal["scope"],
  owners: readonly (EndedOwner & Pick<Agent, "id" | "runtimeId" | "executionRepo">)[],
) {
  const requests = [];
  let changedOwner = false;
  for (const owner of owners) {
    if (owner.runtimeId !== null) {
      requests.push({ agentId: owner.id, runtimeId: owner.runtimeId, scope });
      if (owner.dreamingQueuedAt === null) continue;
    }
    changedOwner = true;
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller retains the task and agent owner locks.
    await tx
      .update(agents)
      .set(
        owner.runtimeId !== null
          ? retainQueuedShutdownIntent(owner)
          : {
              ...agentDataResetValues(scope, owner.executionRepo),
              ...removalFailureReset(owner),
              ...removedRunValues(owner),
            },
      )
      .where(and(eq(agents.taskId, taskId), eq(agents.id, owner.id)));
  }
  await requestAgentDataRemoval(tx, requests);
  if (changedOwner) await declareTaskEntitySources(tx, taskId, ["agents"]);
}

/** Recheck only unsent owners of this agent; preserve independent retry gates. */
async function wakeAgentDataRemovalWaiters(
  tx: Tx,
  owner: Pick<Agent, "id" | "taskId" | "executionGeneration" | "wireName">,
  runtimeId: string,
) {
  const agentId = String(owner.id);
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller retains the task and agent owner locks.
  await tx
    .update(taskEffects)
    .set({
      availableAt: sql`least(${taskEffects.availableAt}, ${dbNow()})`,
    })
    .where(
      and(
        eq(taskEffects.taskId, owner.taskId),
        eq(taskEffects.state, "pending"),
        isNull(taskEffects.dispatchedAt),
        or(
          and(
            eq(taskEffects.effectKind, "agent_spawn_request"),
            eq(taskEffects.target, `${agentId}:${String(owner.executionGeneration)}`),
            or(isNull(taskEffects.runtimeId), eq(taskEffects.runtimeId, runtimeId)),
          ),
          and(
            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
            eq(taskEffects.agentId, agentId),
            eq(taskEffects.runtimeId, runtimeId),
            eq(taskEffects.executionGeneration, owner.executionGeneration),
          ),
        ),
      ),
    );
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller retains the task and agent owner locks.
  await tx
    .update(forkSpawnAttempts)
    .set({
      dueAt: dbNow(),
    })
    .where(
      and(
        eq(forkSpawnAttempts.taskId, owner.taskId),
        eq(forkSpawnAttempts.agentId, owner.id),
        eq(forkSpawnAttempts.runtimeId, runtimeId),
        eq(forkSpawnAttempts.generation, owner.executionGeneration),
        inArray(forkSpawnAttempts.state, ["waiting_slot", "reissue_pending"]),
      ),
    );
  // The recorded repair publishes its dependency under this same agent lock.
  if (owner.wireName === "coordinator") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Task and agent locks retain the pending repair's owner.
    const repairs = await tx
      .update(taskEffects)
      .set({ availableAt: sql`least(${taskEffects.availableAt}, ${dbNow()})` })
      .where(
        and(
          eq(taskEffects.taskId, owner.taskId),
          eq(taskEffects.effectKind, "result_document_apply"),
          eq(taskEffects.state, "pending"),
          sql`starts_with(${taskEffects.lastError}, ${DOCUMENT_REPAIR_REMOVAL_WAIT})`,
        ),
      )
      .returning({ id: taskEffects.id });
    if (repairs.length) wakeDueWorkJobs(["socket-free-effects"]);
    const inboxWaiters = await tx
      .update(integrationInboxDeliveries)
      .set({ dueAt: sql`least(${integrationInboxDeliveries.dueAt}, ${dbNow()})` })
      .where(
        and(
          eq(integrationInboxDeliveries.failureOwnerTaskId, owner.taskId),
          inArray(integrationInboxDeliveries.status, ["pending", "held"]),
          isNull(integrationInboxDeliveries.retryGaveUpAt),
          or(
            isNotNull(integrationInboxDeliveries.dueAt),
            isNotNull(integrationInboxDeliveries.claimToken),
          ),
          sql`${integrationInboxDeliveries.routingTrace}->-1->>'reason' = ${FOLLOWUP_REMOVAL_WAIT_CODE}`,
        ),
      )
      .returning({ id: integrationInboxDeliveries.id });
    if (inboxWaiters.length)
      wakeDueWorkJobs(["integration-inbox-delivery", "staged-forge-inbox-delivery"]);
    const handoffWaiters = await tx
      .update(taskHandoffs)
      .set({
        coordinatorNextAttemptAt: sql`least(${taskHandoffs.coordinatorNextAttemptAt}, ${dbNow()})`,
      })
      .where(
        and(
          eq(taskHandoffs.sourceTaskId, owner.taskId),
          eq(taskHandoffs.returnState, "admitted"),
          eq(taskHandoffs.coordinatorLastError, FOLLOWUP_REMOVAL_WAIT_CODE),
        ),
      )
      .returning({ id: taskHandoffs.id });
    if (handoffWaiters.length) wakeDueWorkJobs(["task-handoff-return"]);
  }
  await requestDispatch(tx, runtimeId);
  await armTaskDueWork(tx, owner.taskId);
}

async function settleRemovedProcess(tx: Tx, row: Removal, agent: Agent, state: State) {
  const incarnation = agent.turnIncarnationId;
  if (incarnation === null)
    return {
      unsent: false,
      startDemand: (await settleExitedIncarnationInputs(tx, agent.id, null)).startDemand,
    };
  const exact = {
    taskId: agent.taskId,
    agentId: agent.id,
    runtimeId: row.runtimeId,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: incarnation,
  };
  const start = await lockOpenRuntimeStartEffect(tx, exact);
  const [fork] = await tx
    .select({ state: forkSpawnAttempts.state })
    .from(forkSpawnAttempts)
    .where(
      and(
        eq(forkSpawnAttempts.agentId, agent.id),
        eq(forkSpawnAttempts.runtimeId, row.runtimeId),
        eq(forkSpawnAttempts.generation, agent.executionGeneration),
        eq(forkSpawnAttempts.incarnation, incarnation),
      ),
    )
    .for("update");
  const noStartSent =
    start?.dispatchedAt === null &&
    start.state !== "ambiguous" &&
    start.attemptState !== "dispatched" &&
    start.attemptState !== "acked";
  if (
    agent.pid === null &&
    agent.processUnconfirmedAt === null &&
    agent.runtimeSpawnAcceptedIncarnationId !== incarnation &&
    (noStartSent || fork?.state === "waiting_slot" || fork?.state === "reissue_pending")
  )
    return { unsent: true, startDemand: false };

  if (start)
    await killFailedRuntimeStartEffect(tx, start, "Runtime removed the predecessor process");
  await settleRuntimeStopsFromRemoval(tx, exact);
  const pause = await findTaskPauseStop(tx, exact);
  if (pause) await settleTaskPauseStopEvidence(tx, pause, { kind: "absent", id: row.id });
  else await unclaimPendingInputsUnderOwnerLock(tx, agent.id, incarnation);
  await endActivePollGuardrailEpisodeInTransaction(tx, agent.id, "agent_stopped");
  await armValidatorRestartLoss(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    originCycle: state.cycle,
    ownerId: row.id,
    executionGeneration: agent.executionGeneration,
    reason: "the runtime removed the validator checkout",
  });
  if (agent.validatorRecycleToken) {
    const [recycle] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, agent.taskId),
          eq(taskEffects.agentId, String(agent.id)),
          eq(taskEffects.effectKind, "runtime_stop"),
          eq(taskEffects.runtimeId, row.runtimeId),
          eq(taskEffects.executionGeneration, agent.executionGeneration),
          eq(taskEffects.spawnIncarnationId, incarnation),
          sql`${taskEffects.payload}->>'validatorRecycleToken' = ${agent.validatorRecycleToken}`,
          inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
        ),
      )
      .limit(1);
    if (recycle) await confirmValidatorRecycleStop(tx, recycle);
  }
  return {
    unsent: false,
    startDemand: (await settleExitedIncarnationInputs(tx, agent.id, incarnation)).startDemand,
  };
}

/** Only an exact completion may release a removal, even after the service lease ends. */
export async function settleAgentDataRemoval(
  db: AppDb,
  row: Removal,
  result: { done: boolean; session?: RuntimeSessionStart },
): Promise<void> {
  if (!result.done) return;
  const boundary = productionTaskEntityMutationBoundary(db);
  const done = await withNotificationPublicationTransaction(db, async (tx) => {
    const [runtime] = await tx
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(eq(runtimes.id, row.runtimeId))
      .for("no key update");
    if (!runtime) return;
    const exactRow = and(
      eq(agentDataRemovals.id, row.id),
      eq(agentDataRemovals.runtimeId, row.runtimeId),
      eq(agentDataRemovals.agentId, row.agentId),
      eq(agentDataRemovals.scope, row.scope),
    );
    const [task] = await tx
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .innerJoin(agents, and(eq(agents.taskId, tasks.id), eq(agents.id, row.agentId)))
      // oxlint-disable-next-line unc/parent-first-task-locks -- The unique agent ID identifies at most one task.
      .for(TASK_ROW_LOCK, { of: tasks })
      .limit(1);
    if (!task) {
      await tx.delete(agentDataRemovals).where(exactRow);
      return;
    }
    const commit = await boundary.mutateInTransaction(tx, task.id, async (ownerTx) => {
      const [state] = await ownerTx.select().from(taskStates).where(eq(taskStates.taskId, task.id));
      const [agent] = await ownerTx
        .select()
        .from(agents)
        .where(and(eq(agents.id, row.agentId), eq(agents.taskId, task.id)))
        .for("update");
      const [removed] = await ownerTx.delete(agentDataRemovals).where(exactRow).returning();
      if (!removed || !state || agent?.runtimeId !== row.runtimeId)
        return { value: null, sources: [] };
      const { unsent, startDemand } = await settleRemovedProcess(ownerTx, row, agent, state);
      await ownerTx
        .update(agents)
        .set({
          ...agentDataResetValues(row.scope, agent.executionRepo),
          ...removalFailureReset(agent),
          ...(unsent
            ? {}
            : {
                ...removedRunValues(agent),
                ...(row.scope === "checkout" && result.session
                  ? sessionStartedValues(agent, result.session)
                  : {}),
              }),
        })
        .where(eq(agents.id, agent.id));
      await wakeAgentDataRemovalWaiters(ownerTx, agent, row.runtimeId);
      await requestRuntimeSlotWake(ownerTx, row.runtimeId);
      await declareTaskEntitySources(ownerTx, task.id, [
        "agents",
        "task_effects.start_owner",
        "fork_spawn_attempts",
      ]);
      return { value: { startDemand, agentId: agent.id }, sources: ["agents"] };
    });
    if (!commit.value) return;
    const published = boundary.publishAfterCommit(
      tx,
      commit,
      [task.id],
      `agent-data-removal:${row.id}`,
      (root, settlement) =>
        publishCommittedTaskMutation(root, {
          taskId: task.id,
          projectId: task.projectId,
          signals: [{ tag: "agentChanged" }],
          settlement,
        }),
    );
    return { commit, task, published, ...commit.value };
  });
  if (!done) return;
  if (!done.published) {
    const settlement = await boundary.settleForPublication(Promise.resolve(done.commit), [
      done.task.id,
    ]);
    await publishCommittedTaskMutation(db, {
      taskId: done.task.id,
      projectId: done.task.projectId,
      signals: [{ tag: "agentChanged" }],
      settlement,
    });
  }
  if (done.startDemand) await requestPendingInputDrain(db, done.agentId, { kind: "ensure" });
}

/** A failed removal may move its deadline back without delaying the blocked start's refusal. */
export async function wakeFailedAgentDataRemoval(db: AppDb, row: Removal): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const [owner] = await db
    .select({ taskId: agents.taskId })
    .from(agents)
    .where(and(eq(agents.id, row.agentId), eq(agents.runtimeId, row.runtimeId)));
  if (!owner) return;
  await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, owner.taskId, async (ownerTx) => {
        const [agent] = await ownerTx
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.id, row.agentId),
              eq(agents.taskId, owner.taskId),
              eq(agents.runtimeId, row.runtimeId),
            ),
          )
          .for("update");
        if (!agent) return { value: undefined, sources: [] };
        const [failed] = await ownerTx
          .select({ id: agentDataRemovals.id })
          .from(agentDataRemovals)
          .where(and(eq(agentDataRemovals.id, row.id), isNotNull(agentDataRemovals.lastError)))
          .for("update");
        if (!failed) return { value: undefined, sources: [] };
        await wakeAgentDataRemovalWaiters(ownerTx, agent, row.runtimeId);
        await requestRuntimeSlotWake(ownerTx, row.runtimeId);
        return { value: undefined, sources: ["task_effects.start_owner", "fork_spawn_attempts"] };
      }),
    ),
    [owner.taskId],
  );
}
