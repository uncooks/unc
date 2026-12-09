import { eq } from "drizzle-orm";

import { describeAgentErrorState } from "@/lib/agent-error-copy";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { agents, roles, taskStates } from "@/server/db/schema";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  armCoordinatorExhaustionFailure,
  exhaustibleErrorKind,
} from "@/server/engine/coordinator-exhaustion";
import { insertTaskEventRow } from "@/server/engine/events";
import { armValidatorRestartLoss } from "@/server/engine/manual-agent-replacement";
import { formatWorkerErroredLine } from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { deferPendingInputDrain } from "@/server/task-state/effects/deferred-dispatch";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { Tx } from "@/server/task-state/tx";

type AgentRow = typeof agents.$inferSelect;

/** The caller holds the task, agent and (for a start) exact effect lease locks. */
export async function fenceRestartLoopInTransaction(
  tx: Tx,
  input: {
    agent: AgentRow;
    limit: "auto_start_cap" | "provider_retries";
    occurrenceId: string;
  },
) {
  const { agent, limit, occurrenceId } = input;
  const startCap = limit === "auto_start_cap";
  if (isSpawnFailureFence(agent.errorType)) return [];
  if (
    startCap
      ? agent.pid !== null ||
        agent.autoStartCount < AUTO_START_MAX ||
        (agent.turnIncarnationId !== null &&
          agent.runtimeSpawnAcceptedIncarnationId === agent.turnIncarnationId)
      : agent.state !== "errored"
  )
    return [];

  const [state] = await tx
    .select({ cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, agent.taskId))
    .limit(1);
  if (!state || state.phase === "closed") return [];

  const now = new Date();
  const lifecycle = await appendAndProjectAgentLifecycle<AgentRow | undefined>(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    previousLifecycleEventId: agent.lastLifecycleEventId,
    dedupeKey: `restart-loop:${agent.id}:${agent.executionGeneration}:${occurrenceId}`,
    source: "system",
    subjectAlreadyLocked: true,
    lockedSubject: agent,
    ownersAlreadyLocked: true,
    payload: {
      type: "AgentLifecycleStateChanged",
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      runtimeId: agent.runtimeId,
      spawnIncarnationId: agent.turnIncarnationId,
      turnEpoch: agent.turnEpoch,
      state: "errored",
      stateSource: "control_plane",
    },
    onApplied: async (ownerTx) => {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Lifecycle projector owns this exact row; retry and status sources are declared below.
      const [fenced] = await ownerTx
        .update(agents)
        .set({
          errorType: "restart_loop",
          errorCoordinatorNotifiedAt: now,
          retryNotBefore: null,
          retryReason: null,
          runtimeSpawnAcceptedIncarnationId: startCap ? null : undefined,
          runtimeSpawnAcceptedConnectionSeq: startCap ? null : undefined,
          runtimeSpawnTerminalIncarnationId: startCap ? agent.turnIncarnationId : undefined,
          lastErrorKind: startCap ? null : undefined,
          lastErrorProviderCode: startCap ? null : undefined,
          lastErrorMessage: startCap ? null : undefined,
          lastErrorAt: startCap ? null : undefined,
        })
        .where(eq(agents.id, agent.id))
        .returning();
      return { value: fenced, taskViewsChanged: true };
    },
  });
  const fenced = lifecycle.appliedResult;
  if (!fenced) return [];

  const stateEvent = await insertTaskEventRow(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    source: "system",
    eventType: "AgentStateChanged",
    payload: {
      type: "AgentStateChanged",
      agentId: String(agent.id),
      executionGeneration: agent.executionGeneration,
      state: { newState: "errored", errorType: "restart_loop" },
    },
  });
  const refusal = await insertTaskEventRow(tx, {
    taskId: agent.taskId,
    agentId: agent.id,
    source: "system",
    eventType: "AutoRespawnRefused",
    payload: {
      type: "AutoRespawnRefused",
      agentId: agent.wireName,
      attempts: startCap ? agent.autoStartCount : agent.restartAttempts,
      limit,
    },
  });

  const emitted = [stateEvent, refusal];
  const coordinator = await getCoordinatorAgentForTask(tx, agent.taskId);
  if (coordinator && coordinator.id !== agent.id) {
    const [role] = await tx
      .select({ validator: roles.isValidator })
      .from(roles)
      .where(eq(roles.id, agent.roleId))
      .limit(1);
    const key = `restart_loop:${agent.id}:${agent.executionGeneration}:${occurrenceId}`;
    const notice = await insertPendingAgentInput(
      tx,
      {
        id: key,
        taskId: agent.taskId,
        targetAgentId: coordinator.id,
        kind: "worker_errored",
        notificationId: key,
        payload: formatWorkerErroredLine(agent.wireName, describeAgentErrorState(fenced), {
          validator: role?.validator === true,
        }),
      },
      { emit: { kind: "worker_errored", sender: { agentId: agent.id, wire: agent.wireName } } },
      {
        ignoreConflict: true,
      },
    );
    emitted.push(notice.event);
    if (notice.row) deferPendingInputDrain(coordinator.id);
  }
  if (exhaustibleErrorKind(agent.lastErrorKind)) {
    await armCoordinatorExhaustionFailure(tx, {
      agent: fenced,
      reason: startCap ? "restart_cap" : "retries",
      occurrenceId,
    });
  }
  await armValidatorRestartLoss(tx, {
    taskId: agent.taskId,
    originCycle: state.cycle,
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
    ownerId: occurrenceId,
    reason: "automatic restart budget exhausted",
  });
  await declareTaskEntitySources(tx, agent.taskId, ["agents.live", "agents.status"]);
  return emitted.filter((row) => row !== undefined);
}
