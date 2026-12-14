import { eq } from "drizzle-orm";
import { taskStates } from "@/server/db/schema";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { Tx } from "@/server/task-state/tx";
import type { RuntimeProcessingFailurePayload } from "./runtime-processing-failure-contract";

export type ArmRuntimeProcessingFailureResult =
  | { armed: true; effectId: string }
  | { armed: false };

/** Caller owns the task/state prefix; arm alongside the rejection/barrier commit. */
export async function armRuntimeProcessingFailure(
  tx: Tx,
  input: RuntimeProcessingFailurePayload & { taskId: string; originCycle: number },
): Promise<ArmRuntimeProcessingFailureResult> {
  const { taskId, originCycle, ...payload } = input;
  const [state] = await tx
    .select({ cycle: taskStates.cycle, phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .limit(1);
  if (!state || state.cycle !== originCycle || state.phase === "closed") return { armed: false };
  const [effect] = await armOriginKeyEffects(
    tx,
    {
      taskId,
      originCycle,
      originKey: stableTaskEffectOriginKey(
        "runtime_processing_failure",
        `${payload.signalId}:${taskId}`,
      ),
    },
    preallocateEffectIntents([
      {
        kind: "runtime_processing_failure",
        target: taskId,
        payload,
      },
    ]),
  );
  if (!effect) throw new Error("runtime processing failure effect missing after arm");
  return { armed: true, effectId: effect.id };
}
