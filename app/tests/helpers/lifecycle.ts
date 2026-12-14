import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents } from "@/server/db/schema";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";

export async function seedAgentLifecycleProjection(db: AppDb, agentId: number): Promise<void> {
  const [original] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (original?.lastLifecycleEventId !== null) return;
  const baseline = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: original.taskId,
      agentId,
      dedupeKey: `test-agent-lifecycle:${String(agentId)}:created`,
      previousLifecycleEventId: null,
      source: "system",
      payload: {
        type: "AgentLifecycleCreated",
        agentId,
        executionGeneration: original.executionGeneration,
      },
    }),
  );
  const runtimeId = original.runtimeId;
  const spawnIncarnationId = original.turnIncarnationId;
  if (!runtimeId || !spawnIncarnationId) return;
  const requested = await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: original.taskId,
      agentId,
      dedupeKey: `test-agent-lifecycle:${String(agentId)}:spawn-requested`,
      previousLifecycleEventId: baseline.event.id,
      source: "system",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId,
        runtimeId,
        executionGeneration: original.executionGeneration,
        spawnIncarnationId,
      },
    }),
  );
  let predecessor = requested.event.id;
  const pid = original.pid;
  if (pid !== null) {
    const spawned = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: original.taskId,
        agentId,
        dedupeKey: `test-agent-lifecycle:${String(agentId)}:spawned`,
        previousLifecycleEventId: predecessor,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId,
          runtimeId,
          executionGeneration: original.executionGeneration,
          spawnIncarnationId,
          pid,
          turnEpoch: original.turnEpoch,
        },
      }),
    );
    predecessor = spawned.event.id;
  }
  await db.transaction((tx) =>
    appendAndProjectAgentLifecycle(tx, {
      taskId: original.taskId,
      agentId,
      dedupeKey: `test-agent-lifecycle:${String(agentId)}:state`,
      previousLifecycleEventId: predecessor,
      source: "system",
      payload: {
        type: "AgentLifecycleStateChanged",
        agentId,
        runtimeId,
        executionGeneration: original.executionGeneration,
        spawnIncarnationId,
        turnEpoch: original.turnEpoch,
        state: original.state,
      },
    }),
  );
}
