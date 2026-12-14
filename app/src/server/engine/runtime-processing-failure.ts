import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { events, taskStates } from "@/server/db/schema";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runtimeProcessingFailurePayloadSchema } from "@/server/runtime/runtime-processing-failure-contract";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import {
  lifecycleCommandDedupeKey,
  TerminalPreconditionFailedError,
} from "@/server/task-state/terminal-writers";

export async function handleRuntimeProcessingFailure(
  effect: TaskEffectRow,
  context: { db: AppDb },
) {
  const parsed = runtimeProcessingFailurePayloadSchema.safeParse(effect.payload);
  if (!parsed.success || effect.leaseToken === null || effect.target !== effect.taskId) {
    return { outcome: "compensated" as const, error: "invalid_payload" };
  }
  const payload = parsed.data;
  const commandId = `runtime-processing-failure:${effect.id}`;
  const [state] = await context.db
    .select({ phase: taskStates.phase, cycle: taskStates.cycle })
    .from(taskStates)
    .where(eq(taskStates.taskId, effect.taskId))
    .limit(1);
  if (state?.phase === "setup" && state.cycle !== effect.originCycle) {
    return { outcome: "compensated" as const, error: "runtime processing failure is not current" };
  }
  if (state?.phase === "setup") {
    console.error(
      "[runtime-processing-failure] setup task cannot own a running agent",
      effect.taskId,
    );
    return {
      outcome: "compensated" as const,
      error: "setup task cannot be closed by runtime processing failure",
    };
  }
  try {
    const closed = await claimTaskCloseTransition(context.db, effect.taskId, {
      status: "failed",
      cause: "runtime",
      commandId,
      ingress: "effect_callback",
      actionOwner: { ownerKind: "task", ownerId: null },
      terminalEvidence: {
        kind: "effect_callback",
        effectId: effect.id,
        leaseToken: effect.leaseToken,
      },
      failureReason: `The runtime lifecycle reconciler refused this task's agent state (${payload.agentId === null ? "task" : `agent ${payload.agentId}`}, ${payload.stage}). Other runtime tasks were unaffected. Review the failure before restarting.`,
      additionalExactStops: payload.reportedProcesses,
      precondition: (_tx, locked) =>
        Promise.resolve(
          locked.state.cycle === effect.originCycle &&
            (locked.state.phase === "plan" ||
              locked.state.phase === "execute" ||
              locked.state.phase === "assess"),
        ),
    });
    if (closed) return { outcome: "succeeded" as const };
  } catch (error) {
    if (error instanceof TerminalPreconditionFailedError)
      return {
        outcome: "compensated" as const,
        error: "runtime processing failure is not current",
      };
    throw error;
  }
  const [recorded] = await context.db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, effect.taskId),
        eq(events.dedupeKey, lifecycleCommandDedupeKey(commandId)),
      ),
    )
    .limit(1);
  return recorded
    ? { outcome: "succeeded" as const }
    : { outcome: "compensated" as const, error: "task was closed by another command" };
}
