import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { agents } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { defineDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import {
  assertMcpPauseOwnerSetHeld,
  lockMcpPauseTaskOwners,
  withMcpPauseScopeRetry,
} from "@/server/mcp/pause-authority";
import {
  readTaskExecutionPaused,
  TaskExecutionPausedError,
} from "@/server/task-state/pause-policy";

const executionWitnessSchema = z.object({
  taskId: z.string(),
  agentId: z.number().int(),
  runtimeId: z.string(),
  executionGeneration: z.number().int(),
});
type ExecutionWitness = z.infer<typeof executionWitnessSchema>;

/** Caller holds the runtime authority prefix; task owners precede the exact agent. */
export async function assertBrowserAgentExecutionUnpaused(
  tx: AppDbOrTx,
  input: ExecutionWitness,
): Promise<void> {
  const held = await lockMcpPauseTaskOwners(tx, input);
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, input.taskId),
        eq(agents.runtimeId, input.runtimeId),
        eq(agents.executionGeneration, input.executionGeneration),
      ),
    )
    .for("update")
    .limit(1);
  if (!agent) throw new SessionSupersededError(input.runtimeId);
  await assertMcpPauseOwnerSetHeld(tx, input, held);
  if (await readTaskExecutionPaused(tx, input)) throw new TaskExecutionPausedError();
}

/** Serialized with Pause through the synchronous socket-send boundary, not the ACK wait. */
export const browserAgentExecutionPolicy = defineDispatchPolicy(
  "browser-agent-execution",
  executionWitnessSchema,
  async ({ db, authority }, input, dispatch) => {
    const admitted = await withMcpPauseScopeRetry(() =>
      authority.runFenced(db, async (tx) => {
        await assertBrowserAgentExecutionUnpaused(tx, input);
        dispatch?.();
        return true;
      }),
    );
    if (admitted !== true) throw new SessionSupersededError(input.runtimeId);
  },
);
registerRuntimePolicyError("TaskExecutionPausedError", TaskExecutionPausedError.prototype);
