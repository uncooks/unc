import { deferPendingInputDrain } from "@/server/task-state/effects/deferred-dispatch";
import { isReversibleIdleRest } from "@/server/engine/idle-agent-rest";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";
import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { getDb, type AppDb } from "@/server/db/client";
import { validatorRecycleStopArmed } from "@/server/db/lifecycle";
import {
  agents,
  pendingAgentInputs,
  roles,
  tasks,
  workflows,
  type AgentState,
  type PendingAgentInputKind,
} from "@/server/db/schema";
import {
  deliverOrQueueToAgent,
  describeDroppedInput,
  dispatchPendingInputsForAgent,
} from "@/server/engine/delivery";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import {
  formatWorkerExitedLine,
  formatWorkerErroredLine,
  formatWorkerSpawnFailedLine,
} from "@/server/engine/messages";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { wireAgentStateSchema } from "@/server/runtime/protocol";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { describeAgentErrorState } from "@/lib/agent-error-copy";
import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";
import type { Tx } from "@/server/task-state/tx";

export type WireAgentState = z.infer<typeof wireAgentStateSchema>;

/** Maps runtime-reported states to DB `agents.state`. */
export function mapWireStateToDbAgentState(wire: WireAgentState): AgentState {
  switch (wire) {
    case "starting":
      return "working";
    case "idle":
      return "idle";
    case "working":
      return "working";
    case "errored":
      return "errored";
    case "memory_update":
      return "dreaming";
    case "unknown":
      return "unknown";
    default: {
      const _x: never = wire;
      return _x;
    }
  }
}

/**
 * Whether a runtime `AgentStateChanged` restates a working agent's current
 * state, turn and incarnation. The runtime reports one per tool-call entry
 * and exit, because its activity changed; the activity lives only on the UI
 * row, so the agent projection has nothing to apply.
 *
 * True only when the working-branch owner mutation and the lifecycle reducer
 * would move nothing but `runtimeObservedAt`: every condition below mirrors a
 * column that mutation or reducer writes, or a side effect it triggers. The
 * observation timestamp may stay put because every reader of it requires an
 * observed `idle`, and it must stay put because the agent row has to equal the
 * replay of its lifecycle chain, which gains no fact here.
 */
export function isRedundantWorkingReport(
  agent: typeof agents.$inferSelect,
  signal: Extract<RuntimeSignal, { type: "AgentStateChanged" }>,
): boolean {
  return (
    mapWireStateToDbAgentState(signal.state.newState) === "working" &&
    signal.startedDeliveryId === undefined &&
    signal.spawnIncarnationId !== undefined &&
    signal.turnEpoch !== undefined &&
    agent.state === "working" &&
    agent.turnIncarnationId === signal.spawnIncarnationId &&
    agent.turnEpoch === signal.turnEpoch &&
    agent.runtimeObservedState === "working" &&
    agent.runtimeObservedSpawnIncarnationId === signal.spawnIncarnationId &&
    agent.runtimeObservedTurnEpoch === signal.turnEpoch &&
    agent.runningSince !== null &&
    agent.stoppedAt === null &&
    agent.runtimeIdleSince === null &&
    agent.errorCoordinatorNotifiedAt === null &&
    agent.retryNotBefore === null &&
    agent.retryReason === null &&
    agent.lastErrorKind === null &&
    agent.lastErrorProviderCode === null &&
    agent.lastErrorMessage === null &&
    agent.lastErrorAt === null &&
    !validatorRecycleStopArmed(agent)
  );
}

async function workerContextForAgent(
  db: ReturnType<typeof getDb>,
  agentId: number,
): Promise<{ taskId: string; wireName: string } | null> {
  const rows = await db
    .select({ taskId: agents.taskId, wireName: agents.wireName })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return { taskId: row.taskId, wireName: row.wireName };
}

async function erroredWorkerContextForAgent(
  db: ReturnType<typeof getDb>,
  agentId: number,
): Promise<{
  taskId: string;
  wireName: string;
  errorCoordinatorNotifiedAt: Date | null;
  isValidator: boolean;
  error: Parameters<typeof describeAgentErrorState>[0];
} | null> {
  const [row] = await db
    .select({
      taskId: agents.taskId,
      wireName: agents.wireName,
      state: agents.state,
      errorCoordinatorNotifiedAt: agents.errorCoordinatorNotifiedAt,
      lastErrorKind: agents.lastErrorKind,
      errorType: agents.errorType,
      lastErrorMessage: agents.lastErrorMessage,
      retryNotBefore: agents.retryNotBefore,
      isValidator: roles.isValidator,
    })
    .from(agents)
    .leftJoin(roles, eq(roles.id, agents.roleId))
    .where(eq(agents.id, agentId))
    .limit(1);
  if (row?.state !== "errored") return null;
  return {
    taskId: row.taskId,
    wireName: row.wireName,
    errorCoordinatorNotifiedAt: row.errorCoordinatorNotifiedAt,
    isValidator: row.isValidator === true,
    error: row,
  };
}

async function notifyCoordinator(opts: {
  db?: AppDbOrTx;
  workerAgentId: number;
  taskId: string;
  line: string;
  kind: PendingAgentInputKind;
  refId?: string | null;
  notificationId?: string;
  throwOnFailure?: boolean;
  authority?: SessionAuthority;
  reservePendingInputProduction?: (db: Tx) => Promise<boolean>;
}): Promise<boolean> {
  const db = opts.db ?? getDb();
  const taskRow = await db.select().from(tasks).where(eq(tasks.id, opts.taskId)).limit(1);
  const task = taskRow[0];
  if (!task?.workflowId) return false;

  const wfRows = await db
    .select()
    .from(workflows)
    .where(eq(workflows.id, task.workflowId))
    .limit(1);
  const wf = wfRows[0];
  if (!wf) return false;

  const workerRows = await db
    .select()
    .from(agents)
    .where(eq(agents.id, opts.workerAgentId))
    .limit(1);
  const worker = workerRows[0];
  if (!worker || worker.roleId === wf.coordinatorRoleId) return false;

  // Teardown noise from the dormancy park is not incoming work. A worker the
  // sweep just stopped can still emit a late `Errored`/`AgentExited(error)` as
  // its process dies; notifying on it would un-park the task and respawn the
  // coordinator to read a notice about an agent that was deliberately stopped —
  // a park/wake thrash on every rest cycle. `stopReason` survives the state
  // overwrite the signal handler performs, so this holds whichever order they
  // land in. (The same `wasAlreadyUnknown` idea `AgentExited` uses to skip the
  // coordinator→failed cascade.)
  if (worker.stopReason === DORMANCY_PARK_STOP_REASON || isReversibleIdleRest(worker)) return false;

  const coordRows = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, opts.taskId), eq(agents.roleId, wf.coordinatorRoleId)))
    .limit(1);
  const coordinator = coordRows[0];
  if (!coordinator) return false;
  const targetAuthority = coordinator.runtimeId
    ? opts.authority?.runtimeId === coordinator.runtimeId
      ? opts.authority
      : (authorityForRuntime(coordinator.runtimeId) ?? undefined)
    : undefined;
  if (coordinator.runtimeId && isRuntimeConnected(coordinator.runtimeId) && !targetAuthority) {
    throw new Error(`Coordinator runtime ${coordinator.runtimeId} has no durable authority`);
  }

  const deliver = async (writer: AppDbOrTx): Promise<boolean> => {
    const delivery = await deliverOrQueueToAgent(
      writer as AppDb,
      {
        taskId: opts.taskId,
        targetAgentId: coordinator.id,
        payload: opts.line,
        interruptAfterInput: false,
        kind: opts.kind,
        refId: opts.refId ?? null,
        notificationId: opts.notificationId,
        expectedExecutionGeneration: coordinator.executionGeneration,
        throwOnDirectFailure: true,
        ...(opts.reservePendingInputProduction
          ? { reservePendingInputProduction: opts.reservePendingInputProduction }
          : {}),
      },
      targetAuthority,
    );
    if (delivery.outcome === "dropped") {
      const reason = describeDroppedInput(coordinator.wireName, delivery.cause);
      if (opts.throwOnFailure) throw new Error(`Coordinator notification not delivered: ${reason}`);
      console.warn(`[runtime-ws] Coordinator notification not delivered: ${reason}`);
      return false;
    }
    if (
      opts.throwOnFailure &&
      opts.notificationId &&
      delivery.outcome === "queued" &&
      "$client" in writer &&
      !deferPendingInputDrain(coordinator.id)
    ) {
      const dispatched =
        (await dispatchPendingInputsForAgent(writer, coordinator.id, {
          authority: targetAuthority,
          throwOnDirectFailure: true,
        })) === "sent";
      const [pending] = await writer
        .select({ dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, opts.notificationId))
        .limit(1);
      if (!dispatched && pending?.dispatchClaimedAt == null) {
        throw new Error(`Coordinator notification ${opts.notificationId} is still pending`);
      }
    }
    return true;
  };

  if (!("$client" in db)) {
    const result = await bestEffortInSavepoint(db, "agent-state.notify-coordinator", deliver, {
      isExpected: () => !opts.throwOnFailure,
    });
    return result.ok && result.value;
  }
  try {
    return await deliver(db);
  } catch (err) {
    console.error(`[runtime-ws] Failed to notify coordinator ${String(coordinator.id)}:`, err);
    if (opts.throwOnFailure) throw err;
    return false;
  }
}

/**
 * Notify the coordinator when a worker agent changes to idle/errored or exits.
 * Returns `true` if the coordinator was actually notified (i.e. this was a
 * worker signal and a coordinator exists), `false` otherwise.
 */
export async function maybeNotifyCoordinatorForWorkerSignal(
  signal: RuntimeSignal,
  authority?: SessionAuthority,
  dbOverride?: AppDb,
  delivery?: { notificationId?: string; throwOnFailure?: boolean },
): Promise<boolean> {
  if (signal.type === "AgentExited") {
    // Only surface genuinely-faulty exits to the coordinator. Clean exits and
    // user-initiated stops are routine lifecycle noise, not something the
    // coordinator needs to react to.
    if (signal.exitReason !== "error") return false;
    const id = Number.parseInt(signal.agentId, 10);
    if (Number.isNaN(id)) return false;
    const db = dbOverride ?? getDb();
    const ctx = await workerContextForAgent(db, id);
    if (!ctx) return false;
    return notifyCoordinator({
      db,
      workerAgentId: id,
      taskId: ctx.taskId,
      line: formatWorkerExitedLine(ctx.wireName, signal.exitCode, signal.signal),
      kind: "worker_exited",
      authority,
      notificationId: delivery?.notificationId,
      throwOnFailure: delivery?.throwOnFailure,
    });
  }

  if (signal.type === "SpawnFailed") {
    // A worker that never started (e.g. a git/worktree error) can't complete
    // its assignment. Without this the coordinator — which suppresses its own
    // idle nudge/quiescence while holding an open outbound assignment — waits
    // for an outcome that will never arrive. Surface it like an errored worker.
    // The benign "agent already exists" duplicate is filtered by the caller
    // (see the SpawnFailed handler in signals.ts), so it never reaches here.
    const id = Number.parseInt(signal.agentId, 10);
    if (Number.isNaN(id)) return false;
    const db = dbOverride ?? getDb();
    const ctx = await erroredWorkerContextForAgent(db, id);
    if (!ctx) return false;
    if (ctx.errorCoordinatorNotifiedAt !== null) return false;
    const enqueuedAt = new Date();
    return notifyCoordinator({
      db,
      workerAgentId: id,
      taskId: ctx.taskId,
      line: formatWorkerSpawnFailedLine(ctx.wireName, signal.error),
      kind: "worker_spawn_failed",
      authority,
      notificationId: `worker-error:${String(id)}:${enqueuedAt.toISOString()}`,
      reservePendingInputProduction: (tx) => reserveWorkerErrorNotice(tx, id, enqueuedAt),
    });
  }

  if (signal.type === "AgentStateChanged") {
    const mapped = mapWireStateToDbAgentState(signal.state.newState);
    // idle: a worker going idle — whether or not it just completed a todo — is
    // pure noise for the coordinator, so no notification is emitted. Only the
    // errored transition surfaces to the coordinator; everything else falls
    // through to task quiescence.
    if (mapped !== "errored") return false;
    const id = Number.parseInt(signal.agentId, 10);
    if (Number.isNaN(id)) return false;
    const db = dbOverride ?? getDb();
    const ctx = await erroredWorkerContextForAgent(db, id);
    if (!ctx) return false;
    if (ctx.errorCoordinatorNotifiedAt !== null) return false;
    const enqueuedAt = new Date();

    // Built from the committed row's normalized kind, never the raw wire
    // token: this line is interpolated into another agent's PTY, so untrusted
    // wire text must never become part of it.
    return notifyCoordinator({
      db,
      workerAgentId: id,
      taskId: ctx.taskId,
      line: formatWorkerErroredLine(ctx.wireName, describeAgentErrorState(ctx.error), {
        validator: ctx.isValidator,
      }),
      kind: "worker_errored",
      authority,
      notificationId: `worker-error:${String(id)}:${enqueuedAt.toISOString()}`,
      reservePendingInputProduction: (tx) => reserveWorkerErrorNotice(tx, id, enqueuedAt),
    });
  }

  return false;
}

async function reserveWorkerErrorNotice(tx: Tx, agentId: number, enqueuedAt: Date) {
  // This timestamp has no task-card dependencies. It is the producer's durable
  // dedupe marker and must share the pending-input transaction.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary
  const reserved = await tx
    .update(agents)
    .set({ errorCoordinatorNotifiedAt: enqueuedAt })
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.state, "errored"),
        isNull(agents.errorCoordinatorNotifiedAt),
      ),
    )
    .returning({ id: agents.id });
  return reserved.length === 1;
}
