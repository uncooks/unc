import type { UiEventWire } from "@/lib/ui-event-wire";

/**
 * Drops `AgentResponseDelta` events when an `AgentMessage` with the same `responseId`
 * exists in the batch (final text supersedes streaming chunks).
 */
export function stripSupersededDeltasFromWireEvents(events: UiEventWire[]): UiEventWire[] {
  const finalized = new Set<string>();
  for (const ev of events) {
    if (ev.eventType === "AgentMessage" && ev.source === "runtime") {
      if (ev.payload.type === "AgentMessage") {
        finalized.add(ev.payload.responseId);
      }
    }
  }
  return events.filter((ev) => {
    if (ev.eventType !== "AgentResponseDelta" || ev.source !== "runtime") return true;
    if (ev.payload.type === "AgentResponseDelta") {
      if (finalized.has(ev.payload.responseId)) return false;
    }
    return true;
  });
}
