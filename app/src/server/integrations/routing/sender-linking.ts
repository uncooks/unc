import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { loopNeedsLinkedSender } from "../forge/sender-linking";
import { getIntegrationProvider, type InboxOccurrence } from "./registry";

export const senderLinkUnavailableReason = "sender_link_unavailable";

export async function readSenderLinkingUnavailable(
  db: AppDbOrTx,
  inbox: InboxOccurrence,
): Promise<boolean> {
  return (
    (await getIntegrationProvider(inbox.provider).senderLinkingUnavailable?.(db, inbox)) ?? false
  );
}

export function senderLinkingBlocksTrigger(
  unavailable: boolean,
  trigger: { provider: string; eventTypes: readonly string[] },
): boolean {
  return unavailable && loopNeedsLinkedSender(trigger.provider, trigger.eventTypes);
}
