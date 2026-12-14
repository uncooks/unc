import type { Tx } from "@/server/task-state/tx";
import type { InboxOccurrence } from "./registry";
import { classifySelfActivity } from "./self-activity";

/** Correlated outbound activity has precedence over adapter compatibility suppression. */
export async function readEarlyIgnoredDisposition(
  tx: Tx,
  inbox: InboxOccurrence,
): Promise<string | null> {
  if (await classifySelfActivity(tx, inbox)) return "self_activity";
  return inbox.envelope.ignoredReason ?? null;
}
