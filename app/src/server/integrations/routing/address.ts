import type { Tx } from "@/server/task-state/tx";
import { readWakeBot } from "./wake-bots";
import { getIntegrationProvider, type InboxOccurrence } from "./registry";

/** Shared attachment and identity-prompt policy over provider-authenticated effective input. */
export function isAddressed(
  inbox: InboxOccurrence,
  purpose: "identity" | "channel_attachment" = "identity",
): boolean {
  if (inbox.actor.isBot || inbox.envelope.ignoredReason) return false;
  if (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact") return false;
  return getIntegrationProvider(inbox.provider).isAddressedOccurrence?.(inbox, purpose) ?? false;
}

/** Bot addressing requires project-scoped approval and authenticated adapter evidence. */
export async function isAuthorizedAddress(
  tx: Tx,
  projectId: string,
  inbox: InboxOccurrence,
  purpose: "identity" | "channel_attachment" = "identity",
): Promise<boolean> {
  if (!inbox.actor.isBot) return isAddressed(inbox, purpose);
  if (
    inbox.actor.machine ||
    inbox.envelope.ignoredReason ||
    (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact") ||
    !(await readWakeBot(tx, projectId, inbox))
  )
    return false;
  return getIntegrationProvider(inbox.provider).isAddressedOccurrence?.(inbox, purpose) ?? false;
}
