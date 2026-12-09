import type { agents } from "@/server/db/schema";
import { isRuntimeConnected } from "@/server/runtime/connection";

export type QueueReason =
  | "busy"
  | "dreaming"
  | "shutting_down"
  | "respawning"
  | "disconnected"
  | "forced"
  | "lock_lost"
  | "send_failed";

export function queueReasonNeedsNotice(reason: QueueReason): boolean {
  return reason !== "busy";
}

export function queuedReasonForAgent(
  row: Pick<
    typeof agents.$inferSelect,
    "state" | "pid" | "runtimeId" | "shutdownRequestedAt" | "dreamingRequestedAt"
  >,
  options: { sendFailed?: boolean } = {},
): QueueReason {
  if (row.shutdownRequestedAt !== null) return "shutting_down";
  if (row.dreamingRequestedAt !== null || row.state === "dreaming") return "dreaming";
  if (row.state === "unknown" || (row.state === "errored" && row.pid === null)) {
    return "respawning";
  }
  if (row.runtimeId === null || !isRuntimeConnected(row.runtimeId)) return "disconnected";
  if (options.sendFailed === true) return "send_failed";
  return "busy";
}
