/* oxlint-disable unc/no-owner-write-outside-task-boundary -- This DB-only kernel is called inside the task-pause locked batch mutation boundary. */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  agents,
  events,
  forkSpawnAttempts,
  pendingAgentInputs,
  taskPauseForkCancellations,
  taskEffects,
  todos,
} from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import type { Tx } from "@/server/task-state/tx";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { cancelForkBatchForPauseInTransaction } from "./fork-batch";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "./pending-input-outbox";
import type { LockedPauseOwners } from "./task-pause-locks";

export const PAUSED_FORK_CANCELLATION = "cancelled: task paused";

/** Actual Spawned facts, not allocated provider session IDs, establish first start. */
export async function agentIncarnationStarted(
  tx: Tx,
  agent: typeof agents.$inferSelect,
): Promise<boolean> {
  const [fact] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.lifecycleAgentId, agent.id),
        eq(events.eventType, "AgentLifecycleSpawned"),
        sql`${events.payload}->>'executionGeneration'=${String(agent.executionGeneration)}`,
        sql`${events.payload}->>'spawnIncarnationId' IS NOT DISTINCT FROM ${agent.turnIncarnationId}`,
      ),
    )
    .limit(1);
  return fact !== undefined;
}

/** Caller holds the complete runtime/task/state/agent/attempt prefix. No nested transaction or I/O. */
export async function cancelUnstartedForksForPauseInTransaction(
  tx: Tx,
  input: { owners: LockedPauseOwners; pauseEvents: ReadonlyMap<string, string> },
) {
  const cancelled = [];
  const batches = [];
  for (const task of input.owners.selected) {
    const pauseEventId = input.pauseEvents.get(task.id);
    if (!pauseEventId) continue;
    const attempts = [];
    for (const attempt of input.owners.forks.filter((f) => f.taskId === task.id)) {
      const agent = input.owners.lockedAgents.find((a) => a.id === attempt.agentId);
      if (
        agent &&
        agent.executionGeneration === attempt.generation &&
        agent.turnIncarnationId === attempt.incarnation &&
        !(await agentIncarnationStarted(tx, agent))
      )
        attempts.push(attempt);
    }
    if (attempts.length === 0) continue;
    const batch = await cancelForkBatchForPauseInTransaction(tx, {
      taskId: task.id,
      attempts,
      heldSources: input.owners.lockedAgents,
    });
    batches.push(batch);
    for (const attempt of attempts) {
      const agent = input.owners.lockedAgents.find((a) => a.id === attempt.agentId);
      if (!agent) throw new Error("Fork cancellation lacks exact pause owner.");
      await tx
        .update(forkSpawnAttempts)
        .set({
          state: "cancelled",
          captureError: PAUSED_FORK_CANCELLATION,
          retryLastError: PAUSED_FORK_CANCELLATION,
          dueAt: null,
          claimToken: null,
          claimUntil: null,
          retryNotBefore: null,
        })
        .where(
          and(
            eq(forkSpawnAttempts.attemptId, attempt.attemptId),
            inArray(forkSpawnAttempts.state, [
              "waiting_slot",
              "dispatching",
              "reissue_pending",
              "captured",
            ]),
          ),
        );
      const exactEffects = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.agentId, String(agent.id)),
            eq(taskEffects.executionGeneration, agent.executionGeneration),
            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
            inArray(taskEffects.state, ["pending", "leased", "ambiguous"]),
          ),
        )
        .for("update");
      const absenceProved =
        attempt.state !== "dispatching" &&
        attempt.state !== "captured" &&
        agent.pid === null &&
        agent.processUnconfirmedAt === null &&
        exactEffects.every((e) => e.dispatchedAt === null && e.state !== "ambiguous");
      // Retirement is intent; ambiguous physical evidence is never erased here.
      if (agent.runtimeId && agent.turnIncarnationId)
        await appendAndProjectAgentLifecycle(tx, {
          taskId: agent.taskId,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: `pause-fork:${pauseEventId}:${attempt.rootAttemptId}`,
          source: "user",
          subjectAlreadyLocked: true,
          payload: {
            type: "AgentLifecycleStopRequested",
            agentId: agent.id,
            runtimeId: agent.runtimeId,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: agent.turnIncarnationId,
            reason: PAUSED_FORK_CANCELLATION,
            ...(absenceProved ? { state: "unknown" as const } : {}),
          },
        });
      await tx
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "retired", forkCleanupAttemptId: null })
        .where(eq(agents.id, agent.id));
      const inputs = await tx
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, agent.id))
        .for("update");
      // Fork acceptance creates the destination's first assignment atomically
      // with its first claim. Reissues retain that todo and pending-input link;
      // later ordinary assignments to the same destination remain independent.
      const [assignment] = inputs.some((row) => row.kind === "assignment" && row.refId !== null)
        ? await tx
            .select({ id: todos.id, completed: todos.completed })
            .from(todos)
            .where(
              and(
                eq(todos.taskId, task.id),
                eq(todos.targetAgentId, agent.id),
                eq(todos.targetType, "agent"),
                eq(todos.kind, "assignment"),
              ),
            )
            .orderBy(asc(todos.seq))
            .limit(1)
            .for("update")
        : [];
      if (
        assignment &&
        !assignment.completed &&
        inputs.some(
          (row) =>
            row.kind === "assignment" &&
            row.refId === assignment.id &&
            row.notificationId === `assignment:${assignment.id}`,
        )
      ) {
        await tx
          .update(todos)
          .set({
            completed: true,
            completedAt: new Date(),
            resolution: PAUSED_FORK_CANCELLATION,
          })
          .where(and(eq(todos.id, assignment.id), eq(todos.completed, false)));
        await declareTaskEntitySources(tx, task.id, ["todos"]);
      }
      for (const row of inputs)
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(row),
          reason: "deliberate_stop",
        });
      await tx
        .insert(taskPauseForkCancellations)
        .values({
          pauseEventId,
          rootAttemptId: attempt.rootAttemptId,
          attemptId: attempt.attemptId,
          taskId: task.id,
          agentId: agent.id,
          wireName: agent.wireName,
          reason: PAUSED_FORK_CANCELLATION,
        })
        .onConflictDoNothing();
      cancelled.push({ attempt, agent, pauseEventId, absenceProved });
    }
  }
  return { cancelled, batches };
}
