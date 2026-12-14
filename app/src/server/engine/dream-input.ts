import { terminallyRemovePendingInput } from "./pending-input-outbox";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { agents, pendingAgentInputs, tasks } from "@/server/db/schema";
import { ulid } from "ulid";
import type { PendingInputDispatchGuard } from "@/server/db/schema";
import { insertTaskEventRow } from "@/server/engine/events";
import { EmittedSystemInputs, insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import type { Tx } from "@/server/task-state/tx";

/** Stable outbox identity of the review prompt for one exact dream request. */
function dreamInputNotificationId(
  agent: Pick<typeof agents.$inferSelect, "id" | "executionGeneration">,
  dreamingRequestedAt: Date,
): string {
  return `dream:${String(agent.id)}:${String(agent.executionGeneration)}:${dreamingRequestedAt.toISOString()}`;
}

/**
 * Whether the review prompt of the agent's current dream request is still in
 * the outbox, unsent or sent without correlated consumption. Consumption
 * deletes the row, so while it is present no turn has started from the prompt
 * and an Idle cannot be the dream's completion.
 */
export async function dreamInputOutstanding(
  db: AppDbOrTx,
  agent: Pick<typeof agents.$inferSelect, "id" | "executionGeneration" | "dreamingRequestedAt">,
): Promise<boolean> {
  if (!agent.dreamingRequestedAt) return false;
  const [row] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agent.id),
        eq(
          pendingAgentInputs.notificationId,
          dreamInputNotificationId(agent, agent.dreamingRequestedAt),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** Persist the prompt, transcript and target wakeup with the dream admission. */
export async function reserveDreamInput(
  tx: Tx,
  agent: typeof agents.$inferSelect,
  prompt: string,
  emitted: EmittedSystemInputs,
  witness: { dormancyStartedAt?: string; phaseChangedAt?: string } = {},
): Promise<void> {
  if (!agent.turnIncarnationId || !agent.dreamingRequestedAt) {
    throw new Error("Dream input requires an exact incarnation and dream marker");
  }
  const dispatchGuard: PendingInputDispatchGuard = {
    kind: "dream",
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: agent.turnIncarnationId,
    dreamingRequestedAt: agent.dreamingRequestedAt.toISOString(),
    ...witness,
  };
  emitted.add(
    await insertTaskEventRow(tx, {
      taskId: agent.taskId,
      agentId: agent.id,
      eventType: "AgentDreamingStarted",
      source: "system",
      publication: "caller",
      payload: { type: "AgentDreamingStarted", agentId: agent.wireName, prompt },
    }),
  );
  const inserted = await insertPendingAgentInput(
    tx,
    {
      id: ulid(),
      taskId: agent.taskId,
      targetAgentId: agent.id,
      payload: prompt,
      kind: "memory_review",
      dispatchGuard,
      notificationId: dreamInputNotificationId(agent, agent.dreamingRequestedAt),
    },
    { emit: { kind: "memory_review", publication: "caller" } },
    { ignoreConflict: true },
  );
  emitted.add(inserted.event);
}

/** Retract only reviews with no runtime delivery claim; executing reviews finish normally. */
export async function retractUndeliveredGoalieDreams(db: AppDb, taskId: string): Promise<void> {
  const rows = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.kind, "goal"),
        eq(agents.wireName, "coordinator"),
        eq(pendingAgentInputs.kind, "memory_review"),
        isNull(pendingAgentInputs.deliveryAttemptId),
      ),
    );
  for (const row of rows) {
    await terminallyRemovePendingInput(db, {
      identity: { id: row.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
      reason: "dropped",
    });
  }
}
