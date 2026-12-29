import type { agents } from "@/server/db/schema";
import { isRuntimeConnected } from "@/server/runtime/connection";

/**
 * Why a message ended up in `pending_agent_inputs` instead of a live PTY.
 *
 * `{queued: true}` alone is not enough to talk to a human with: it covers both
 * an agent that is mid-turn and will drain this within the second, and a task
 * whose runtime is gone. Every branch that queues names its own case here.
 *
 *  * `busy` — the agent is alive and working; the flush/idle drain picks this
 *    up on its current or next turn;
 *  * `dreaming` — a memory-review prompt owns the PTY right now;
 *  * `shutting_down` — a stop has been requested (`shutdownRequestedAt`) and the
 *    process is on its way out, so nothing is going to read this before it dies;
 *  * `respawning` — no live process: the agent exited or errored and a respawn
 *    is being attempted, or a dormant/parked task is being woken for it;
 *  * `disconnected` — the runtime is not connected at all;
 *  * `forced` — the caller demanded a durable row and never wanted a live send;
 *  * `lock_lost` — the agent looked deliverable, then the row-locked recheck
 *    disagreed and the EXECUTION moved (a reset, or the runtime went away). A
 *    recheck that only caught the agent starting a turn is `busy` instead —
 *    same generation, same live runtime, drained within the second;
 *  * `send_failed` — the send itself threw after the target validated.
 *
 * The last two matter most and are the easiest to get wrong: the agent was
 * live a moment earlier, so nothing else on any surface tells the reader that
 * their message is now sitting in a queue.
 */
export type QueueReason =
  | "busy"
  | "dreaming"
  | "shutting_down"
  | "respawning"
  | "disconnected"
  | "forced"
  | "lock_lost"
  | "send_failed";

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
