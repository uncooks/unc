import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import type { CommandOverlayEntry } from "@/lib/command-contract";

export type ChatRetryKind = "retryChatDelivery" | "retryChatRouting";
type UserChatEvent = Extract<ChatTranscriptEvent, { kind: "user" }>;

export function chatRetryKind(event: UserChatEvent): ChatRetryKind {
  return event.deliveryFailure ? "retryChatDelivery" : "retryChatRouting";
}

/** Retry changes the original row after the outbox persistence write succeeds. */
export function applyChatRetryOverlay(
  event: UserChatEvent,
  retry: CommandOverlayEntry | undefined,
): UserChatEvent {
  if (!retry || retry.payload.eventId !== event.id) return event;
  if (retry.kind !== "retryChatDelivery" && retry.kind !== "retryChatRouting") return event;
  const deliveryFailure = retry.kind === "retryChatDelivery" ? undefined : event.deliveryFailure;
  const recipientFailures = retry.kind === "retryChatRouting" ? [] : event.recipientFailures;
  return {
    ...event,
    pending: !deliveryFailure && !recipientFailures?.length,
    deliveryFailure,
    recipientFailures,
  };
}
