import type { EventPayloadJson } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { collectTaskEventPublication, insertTaskEventRowIfAbsent } from "@/server/engine/events";

type ResultDecision = Extract<EventPayloadJson, { type: "UserResultDecision" }>;

/** The inserted decision event id, or null when the decision was already recorded. */
export async function appendUserResultDecision(
  tx: Tx,
  taskId: string,
  decision: Omit<ResultDecision, "type" | "decision"> &
    (
      | { decision: "merge_failed"; reason: string }
      | {
          decision: Exclude<ResultDecision["decision"], "merge_failed">;
        }
    ),
): Promise<string | null> {
  const inserted = await insertTaskEventRowIfAbsent(tx, {
    taskId,
    agentId: null,
    eventType: "UserResultDecision",
    source: "user",
    dedupeKey: `user-result-decision:${decision.commandId}:${decision.decision}`,
    payload: { type: "UserResultDecision", ...decision },
  });
  if (!inserted.inserted) return null;
  await collectTaskEventPublication(tx, inserted.row);
  return inserted.row.id;
}
