import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import type { sendRuntimeCommand } from "@/server/runtime/commands";
import { acceptRuntimeCommand } from "./runtime-command-mocks";

/** A fake peer supplies process evidence after the real command send fence commits. */
export async function acceptRuntimeCommandWithProcessEvidence(
  db: AppDb,
  ...args: Parameters<typeof sendRuntimeCommand>
) {
  const ack = await acceptRuntimeCommand(...args);
  const command = args[1];
  if (command.type !== "SpawnAgent" && command.type !== "StopAgent") return ack;
  const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
  const { settleRuntimeSpawnEffectsFromEvidence } =
    await import("@/server/task-state/effects/runtime-spawn-settlement");
  await db.transaction(async (tx) => {
    const [agent] = await tx
      .select()
      .from(agents)
      .where(eq(agents.id, Number(command.agentId)));
    if (!agent) throw new Error("missing command process owner");
    await appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: `runtime-command:${ulid()}`,
      source: "runtime",
      payload:
        command.type === "SpawnAgent"
          ? {
              type: "AgentLifecycleSpawned",
              agentId: agent.id,
              runtimeId: args[0],
              executionGeneration: command.executionGeneration,
              spawnIncarnationId: command.spawnIncarnationId,
              pid: 42,
              turnEpoch: 0,
            }
          : {
              type: "AgentLifecycleExited",
              agentId: agent.id,
              runtimeId: args[0],
              executionGeneration: command.expectedExecutionGeneration,
              spawnIncarnationId: command.expectedSpawnIncarnationId,
              exitCode: 0,
              signal: null,
              reason: "stopped",
            },
    });
    if (command.type === "SpawnAgent") {
      await settleRuntimeSpawnEffectsFromEvidence(tx, {
        runtimeId: args[0],
        agentId: agent.id,
        executionGeneration: command.executionGeneration,
        spawnIncarnationId: command.spawnIncarnationId,
      });
    }
  });
  return ack;
}
