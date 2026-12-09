import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, pendingAgentInputs, taskStates, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { withTerminalLeaseNotificationTransaction } from "@/server/notifications/notifications";
import { EmittedSystemInputs } from "./pending-input-insert";
import {
  terminallyRemovePendingInput,
  type PendingInputTerminalRemovalIdentity,
} from "./pending-input-outbox";
import { lockReplacementStartFailureParentRows } from "./goal-child-replacement-start-failure";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { ReplacementStartFailureRepairPayload } from "@/server/task-state/effects/intents";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import type { Tx } from "@/server/task-state/tx";

export const REPLACEMENT_FAILURE_REPAIR_PREFIX = "replacement_start_failure:";

/** Persist proven failure before compensation can retire the runtime start owner. */
export async function armReplacementStartFailureRepair(
  db: AppDb,
  input: {
    taskId: string;
    agentId: number;
    identity: PendingInputTerminalRemovalIdentity;
    executionGeneration: number;
    spawnIncarnationId: string;
    error: string;
    commandId: string;
  },
): Promise<string | null> {
  const payload: ReplacementStartFailureRepairPayload = {
    agentId: input.agentId,
    identity: input.identity,
    executionGeneration: input.executionGeneration,
    spawnIncarnationId: input.spawnIncarnationId,
    error: input.error.slice(0, 4096),
    commandId: input.commandId,
  };
  return db.transaction(async (tx) => {
    const owner = await lockFailureOwner(tx, input.taskId, payload);
    if (!owner) return null;
    const [effect] = await armOriginKeyEffects(
      tx,
      {
        taskId: input.taskId,
        originKey: stableTaskEffectOriginKey("replacement_failure", hashTaskStatePayload(payload)),
        originCycle: owner.state.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "db_repair",
          target: input.taskId,
          delaySeconds: 1,
          payload: {
            repairKey: `${REPLACEMENT_FAILURE_REPAIR_PREFIX}${payload.identity.id}`,
            replacementStartFailure: payload,
          },
        },
      ]),
    );
    return effect?.id ?? null;
  });
}

async function lockFailureOwner(
  tx: Tx,
  taskId: string,
  payload: ReplacementStartFailureRepairPayload,
) {
  const parentLocks = await lockReplacementStartFailureParentRows(tx, taskId);
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update")
    .limit(1);
  if (
    !task ||
    !state ||
    state.phase === "closed" ||
    task.replacementSourceAttemptId === null ||
    task.initialAssignmentHandedOffAt !== null
  )
    return null;
  const [agent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, payload.agentId), eq(agents.taskId, taskId)))
    .for("update")
    .limit(1);
  if (
    agent?.executionGeneration !== payload.executionGeneration ||
    agent.turnIncarnationId !== payload.spawnIncarnationId
  )
    return null;
  const [assignment] = await tx
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.id, payload.identity.id))
    .for("update")
    .limit(1);
  if (
    !assignment ||
    assignment.taskId !== taskId ||
    assignment.targetAgentId !== agent.id ||
    !assignment.notificationId?.startsWith("first-start-assignment:") ||
    assignment.deliveryAttemptId !== payload.identity.deliveryAttemptId ||
    assignment.sentSpawnIncarnationId !== payload.identity.sentSpawnIncarnationId
  )
    return null;
  return { parentLocks, state };
}

/** Socket-free outbox continuation; a moved or consumed assignment has no remaining authority. */
export async function runReplacementStartFailureRepair(
  db: AppDb,
  effect: TaskEffectRow,
  payload: ReplacementStartFailureRepairPayload,
): Promise<{ outcome: "succeeded" } | { outcome: "retryable"; error: string }> {
  let emitted = new EmittedSystemInputs();
  try {
    await withTerminalLeaseNotificationTransaction(db, async (tx) => {
      emitted = new EmittedSystemInputs();
      const owner = await lockFailureOwner(tx, effect.taskId, payload);
      if (!owner || owner.state.cycle !== effect.originCycle) return;
      await terminallyRemovePendingInput(tx, {
        identity: payload.identity,
        reason: "dropped",
        cause: "refused",
        replacementFailure: {
          executionGeneration: payload.executionGeneration,
          spawnIncarnationId: payload.spawnIncarnationId,
          error: payload.error,
          commandId: payload.commandId,
          parentLocks: owner.parentLocks,
          emitted,
        },
      });
    });
  } catch (error) {
    if (error instanceof TaskTerminalLeaseBusyError)
      return { outcome: "retryable", error: "replacement terminal send lease busy" };
    throw error;
  }
  await emitted.publish(db);
  return { outcome: "succeeded" };
}
