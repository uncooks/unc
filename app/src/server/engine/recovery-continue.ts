import { events, runtimes, type agents, type tasks } from "@/server/db/schema";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { GOALIE_RESUME_CONTINUE_NUDGE, RESUME_CONTINUE_NUDGE } from "@/server/engine/messages";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { SPAWN_CONTINUE_INPUT_CAPABILITY } from "@/server/runtime/protocol";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, sql } from "drizzle-orm";

/** A continue a spawn sends as its first input, already in the transcript. */
export interface RecoveryContinueInput {
  text: string;
  triggeringEventId: string;
}

/**
 * A continue as a transcript row, once per dedupe key. Its id rides on the
 * command that delivers it as the triggering event.
 */
export async function recordRetryContinueTranscript(
  tx: Tx,
  input: { taskId: string; agentId: number; dedupeKey: string; text: string },
): Promise<string> {
  const recorded = await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: input.agentId,
    eventType: "SystemInput",
    source: "system",
    dedupeKey: input.dedupeKey,
    payload: buildSystemInputPayload({ kind: "resume_continue_nudge", text: input.text }),
  });
  if (recorded.inserted) return recorded.row.id;
  const [existing] = await tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, input.taskId), eq(events.dedupeKey, input.dedupeKey)))
    .limit(1);
  if (!existing) throw new Error("continue transcript missing after dedupe");
  return existing.id;
}

/**
 * The continue a recovery spawn resumes its failed turn with. Null, with
 * nothing written, when the runtime cannot deliver a spawn's first input.
 */
export async function recordRecoveryContinue(
  tx: Tx,
  input: {
    task: Pick<typeof tasks.$inferSelect, "id" | "kind">;
    agent: Pick<typeof agents.$inferSelect, "id" | "wireName">;
    runtimeId: string;
    dedupeKey: string;
  },
): Promise<RecoveryContinueInput | null> {
  const [runtime] = await tx
    .select({ id: runtimes.id })
    .from(runtimes)
    .where(
      and(
        eq(runtimes.id, input.runtimeId),
        sql`${SPAWN_CONTINUE_INPUT_CAPABILITY} = ANY(${runtimes.capabilities})`,
      ),
    )
    .limit(1);
  if (!runtime) return null;
  const text =
    input.task.kind === "goal" && input.agent.wireName === "coordinator"
      ? GOALIE_RESUME_CONTINUE_NUDGE
      : RESUME_CONTINUE_NUDGE;
  const triggeringEventId = await recordRetryContinueTranscript(tx, {
    taskId: input.task.id,
    agentId: input.agent.id,
    dedupeKey: input.dedupeKey,
    text,
  });
  return { text, triggeringEventId };
}
