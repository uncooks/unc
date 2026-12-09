import type { UiEventWire } from "@/lib/ui-event-wire";

export type CodexAuthState =
  | {
      type: "required";
      url: string | null;
      code: string | null;
    }
  | { type: "complete" }
  | { type: "failed"; error: string }
  | null;

/** Latest Codex authentication event for one task agent. */
export function latestCodexAuthState(
  events: readonly UiEventWire[],
  agentId: number,
): CodexAuthState {
  const sorted = [...events].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (let i = sorted.length - 1; i >= 0; i--) {
    const event = sorted[i];
    if (event?.agentId !== agentId || event.source !== "runtime") continue;
    const payload = event.payload;
    if (payload.type === "AuthRequired" && payload.adapterType === "codex") {
      return {
        type: "required",
        url: payload.url,
        code: payload.code ?? null,
      };
    }
    if (payload.type === "AuthComplete" && payload.adapterType === "codex") {
      return { type: "complete" };
    }
    if (payload.type === "AuthFailed" && payload.adapterType === "codex") {
      return { type: "failed", error: payload.error };
    }
    if (
      payload.type === "AgentStateChanged" &&
      payload.newState === "errored" &&
      payload.errorType === "auth_failure"
    ) {
      return null;
    }
  }
  return null;
}
