import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { TaskExecutionPausedBeforeDispatchError } from "@/server/runtime/command-errors";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  effectDispatchWitnessSchema,
  effectDispatchWitness,
  loadDispatchEffect,
} from "./dispatch-policy";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { reportRuntimeDispatchFailure } from "@/server/public-error";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { wireCommandId } from "@/server/runtime/command-id";
import { inputInterruptPayloadSchema } from "./intents";
import { nudgePhaseAllows, readNudgePhaseFacts } from "@/server/engine/planning-nudges";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events, pendingAgentInputs, taskStates, tasks } from "@/server/db/schema";
import { interruptAgentCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime } from "@/server/runtime/connection";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { armOriginKeyEffects, preallocateEffectIntents, stableTaskEffectOriginKey } from "./arm";
import type { TaskEffectRow } from "./claim";
import { lockActiveEffectLeaseForCommit, stampRuntimeDispatch } from "./lease";
import { recheckEffectExecution } from "./pre-execution";
import type { EffectHandlerResult } from "./routing";

/** Input acceptance arms independent work so input consumption cannot erase its interrupt. */
export async function armPendingInputInterruptAfterInput(
  db: AppDb,
  row: typeof pendingAgentInputs.$inferSelect,
  runtimeId: string,
  turn: {
    executionGeneration: number;
    spawnIncarnationId: string;
    turnEpoch: number;
  } | null,
): Promise<string | null> {
  // `triggeringEventId` links the row to the rendered `UserRejectPlan`. The
  // stable notification id names the non-rendering request event, while the
  // dispatcher supplies the exact working turn that accepted the input.
  const eventId = row.notificationId?.match(/^replanning:([^:]+)$/)?.[1];
  if ((!eventId && !row.interruptAfterInput) || turn === null) return null;
  return db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [state] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, row.taskId))
      .for("update")
      .limit(1);
    if (!state) throw new Error("Pending input interrupt task state missing");
    const [origin] = eventId
      ? await tx
          .select()
          .from(events)
          .where(and(eq(events.id, eventId), eq(events.taskId, row.taskId)))
          .limit(1)
      : [];
    if (
      eventId &&
      origin?.payload.type !== "TaskReplanningRequested" &&
      origin?.payload.type !== "TaskFollowupPlanningRequested"
    ) {
      throw new Error("Replanning interrupt origin missing");
    }
    const kind = eventId ? ("replanning_interrupt" as const) : ("input_interrupt" as const);
    const armed = await armOriginKeyEffects(
      tx,
      {
        taskId: row.taskId,
        originKey: stableTaskEffectOriginKey(kind, eventId ?? row.id),
        originCycle:
          origin?.payload.type === "TaskReplanningRequested" ||
          origin?.payload.type === "TaskFollowupPlanningRequested"
            ? origin.payload.cycle
            : state.cycle,
      },
      preallocateEffectIntents([
        eventId
          ? {
              kind: "replanning_interrupt",
              target: String(row.targetAgentId),
              payload: { requestEventId: eventId },
              runtimeOwner: {
                runtimeId,
                agentId: String(row.targetAgentId),
                executionGeneration: turn.executionGeneration,
                spawnIncarnationId: turn.spawnIncarnationId,
                turnEpoch: turn.turnEpoch,
              },
            }
          : {
              kind: "input_interrupt",
              target: String(row.targetAgentId),
              payload: {
                pendingInputId: row.id,
                ...(row.dispatchGuard?.kind === "nudge"
                  ? {
                      nudgeKind: row.dispatchGuard.nudgeKind,
                      ...(row.dispatchGuard.consultationOnly !== undefined
                        ? { consultationOnly: row.dispatchGuard.consultationOnly }
                        : {}),
                    }
                  : {}),
              },
              runtimeOwner: {
                runtimeId,
                agentId: String(row.targetAgentId),
                executionGeneration: turn.executionGeneration,
                spawnIncarnationId: turn.spawnIncarnationId,
                turnEpoch: turn.turnEpoch,
              },
            },
      ]),
    );
    const effect = armed[0];
    if (!effect) throw new Error("Pending input interrupt arming returned no effect");
    return effect.id;
  });
}

class InputInterruptStaleError extends Error {}
registerRuntimePolicyError("InputInterruptStaleError", InputInterruptStaleError.prototype);
async function runInputInterruptFence(
  db: AppDb,
  effect: TaskEffectRow,
  authority: SessionAuthority | null,
  leaseToken: string,
  dispatch: () => void,
): Promise<void> {
  const payload =
    effect.effectKind === "input_interrupt"
      ? inputInterruptPayloadSchema.parse(effect.payload)
      : null;

  const send = (outerTx: AppDbOrTx) =>
    outerTx.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, effect.taskId))
        .for(TASK_ROW_LOCK)
        .limit(1);
      if (
        await readTaskExecutionPaused(tx, {
          taskId: effect.taskId,
          agentId: Number(effect.agentId),
        })
      )
        throw new TaskExecutionPausedBeforeDispatchError();
      if (payload?.nudgeKind) {
        const facts = await readNudgePhaseFacts(tx, effect.taskId);
        if (
          !facts ||
          !nudgePhaseAllows(payload.nudgeKind, facts.phase, {
            ...facts,
            consultationOnly: payload.consultationOnly,
          })
        ) {
          throw new InputInterruptStaleError("Input interrupt nudge eligibility changed");
        }
      }
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, Number(effect.agentId)))
        .for("update")
        .limit(1);
      const lease = await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken });
      if (lease.outcome !== "applied") throw new Error("Input interrupt lease lost");
      if ((await recheckEffectExecution(tx, effect)).outcome !== "approved") {
        throw new InputInterruptStaleError("Input interrupt turn superseded");
      }
      if (authority) {
        await stampRuntimeDispatch(tx, effect.id, {
          runtimeId: authority.runtimeId,
          connectionSeq: authority.activeConnectionSeq,
        });
      }
      dispatch();
      return true;
    });
  const sent = authority ? await authority.runFenced(db, send) : await db.transaction(send);
  if (sent !== true) throw new Error("Input interrupt runtime authority lost");
}
const inputInterruptPolicy = defineDispatchPolicy(
  "input-interrupt",
  effectDispatchWitnessSchema,
  async ({ db, authority }, args, dispatch) => {
    if (dispatch)
      await runInputInterruptFence(
        db,
        await loadDispatchEffect(db, args),
        authority,
        args.leaseToken,
        dispatch,
      );
  },
);

export async function handleInputInterrupt(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<EffectHandlerResult> {
  if (
    !effect.runtimeId ||
    !effect.agentId ||
    effect.executionGeneration === null ||
    !effect.spawnIncarnationId ||
    effect.turnEpoch === null ||
    !effect.leaseToken
  ) {
    return { outcome: "failed", error: "Input interrupt requires an exact turn and lease" };
  }
  const authority = authorityForRuntime(effect.runtimeId);
  const leaseToken = effect.leaseToken;
  try {
    await sendRuntimeCommand(
      effect.runtimeId,
      interruptAgentCommand(effect.agentId, effect.executionGeneration, {
        spawnIncarnationId: effect.spawnIncarnationId,
        turnEpoch: effect.turnEpoch,
      }),
      undefined,
      authority ?? undefined,
      wireCommandId(effect.id, "input_interrupt"),
      undefined,
      Object.assign(
        (dispatch: () => void) =>
          runInputInterruptFence(db, effect, authority, leaseToken, dispatch),
        { policy: inputInterruptPolicy.descriptor(effectDispatchWitness(effect)) },
      ),
    );
    return { outcome: "succeeded" };
  } catch (error) {
    if (error instanceof TaskExecutionPausedBeforeDispatchError)
      return { outcome: "waiting", reason: "Task paused by user" };
    return error instanceof InputInterruptStaleError
      ? { outcome: "compensated", error: "Input interrupt turn superseded" }
      : {
          outcome: "retryable",
          error: reportRuntimeDispatchFailure(error, "replanning-interrupt"),
        };
  }
}
