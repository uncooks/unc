import { isReversibleIdleRest } from "./idle-agent-rest";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { agents, events } from "@/server/db/schema";

/** Admission anchor plus the one incarnation this fork is authorized to start. */
export const forkSourceOwnerSchema = z.object({
  lifecycleEventId: z.string().nullable(),
  incarnationId: z.string().nullable(),
  sessionId: z.string().nullable().optional(),
  wakeIncarnationId: z.string().optional(),
});
export type ForkSourceOwner = z.infer<typeof forkSourceOwnerSchema>;

/** Lifecycle ancestry detects intervening stops and incarnation replacement. */
export async function forkSourceOwnerValid(
  db: AppDb | Tx,
  agent: typeof agents.$inferSelect,
  generation: number,
  owner: ForkSourceOwner,
): Promise<boolean> {
  const admittedRest =
    isReversibleIdleRest(agent) &&
    agent.lastLifecycleEventId === owner.lifecycleEventId &&
    agent.turnIncarnationId === owner.incarnationId &&
    owner.wakeIncarnationId !== undefined;
  if (
    agent.executionGeneration !== generation ||
    (owner.sessionId !== undefined && agent.sessionId !== owner.sessionId) ||
    (!admittedRest && agent.intentionalStopAt !== null) ||
    agent.shutdownRequestedAt !== null ||
    agent.dreamingQueuedAt !== null ||
    agent.dreamingRequestedAt !== null ||
    (!admittedRest && agent.stopReason !== null) ||
    (agent.turnIncarnationId !== owner.incarnationId &&
      agent.turnIncarnationId !== owner.wakeIncarnationId)
  )
    return false;
  let head = agent.lastLifecycleEventId;
  while (head !== owner.lifecycleEventId) {
    if (head === null) return false;
    const [event] = await db
      .select({
        previous: events.previousLifecycleEventId,
        agentId: events.lifecycleAgentId,
        kind: events.eventType,
        incarnation: sql<string | null>`${events.payload}->>'spawnIncarnationId'`,
      })
      .from(events)
      .where(eq(events.id, head))
      .limit(1);
    if (!event || event.agentId !== agent.id) return false;
    if (event.kind === "AgentLifecycleStopRequested" || event.kind === "AgentLifecycleExited")
      return false;
    if (
      event.kind === "AgentLifecycleSpawnRequested" &&
      (!owner.wakeIncarnationId || event.incarnation !== owner.wakeIncarnationId)
    )
      return false;
    head = event.previous;
  }
  return true;
}
