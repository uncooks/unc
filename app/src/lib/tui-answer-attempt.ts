import type { UiProvideAnswersAck } from "@/lib/ui-event-wire";

export const TUI_ANSWER_ACK_TIMEOUT_MS = 15_000;

export function tuiAnswerAttemptLost(
  requestId: string | null,
  ack: UiProvideAnswersAck | null,
  connectionState: "idle" | "open" | "reconnecting" | null,
): boolean {
  return requestId !== null && ack?.requestId !== requestId && connectionState !== "open";
}
