import { logStateDecision } from "@/server/logging/state-decisions";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";

/** A waiting effect repeats its record at most this often while its wait is unchanged. */
export const EFFECT_WAITING_LOG_INTERVAL_MS = 10 * 60_000;
/** Bound on remembered waiting effects; the oldest entry is evicted first. */
export const EFFECT_WAITING_LOG_CAPACITY = 2048;

interface WaitingNote {
  outcome: "waiting" | "capacity_waiting";
  reason: string;
  loggedAt: number;
}

const lastNotes = new Map<string, WaitingNote>();
const SUMMARY_REASON_MAX_CHARS = 200;

function singleLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_REASON_MAX_CHARS
    ? `${flat.slice(0, SUMMARY_REASON_MAX_CHARS)}…`
    : flat;
}

/**
 * Record why an effect pass ended waiting, so a wait that never ends is
 * queryable by effect, task and agent. The first wait of an effect and every
 * change of its outcome or reason are recorded; an unchanged wait repeats once
 * per {@link EFFECT_WAITING_LOG_INTERVAL_MS}. Telemetry only: never throws and
 * never touches the effect.
 */
export function noteEffectWaiting(
  effect: TaskEffectRow,
  routed: {
    outcome: "waiting" | "capacity_waiting";
    reason: string;
    /** What a handler resolved for an effect that stores no agent or runtime owner. */
    diagnosticOwner?: { agentId: number; runtimeId?: string };
  },
  now: Date = new Date(),
): void {
  try {
    const at = now.getTime();
    const previous = lastNotes.get(effect.id);
    if (
      previous !== undefined &&
      previous.outcome === routed.outcome &&
      previous.reason === routed.reason &&
      at - previous.loggedAt < EFFECT_WAITING_LOG_INTERVAL_MS
    ) {
      return;
    }
    lastNotes.delete(effect.id);
    lastNotes.set(effect.id, { outcome: routed.outcome, reason: routed.reason, loggedAt: at });
    if (lastNotes.size > EFFECT_WAITING_LOG_CAPACITY) {
      const oldest = lastNotes.keys().next();
      if (!oldest.done) lastNotes.delete(oldest.value);
    }
    logStateDecision({
      subject: "task",
      subjectId: effect.taskId,
      decision: "observed",
      reason: "effect_waiting",
      site: "effects.waiting",
      taskId: effect.taskId,
      agentId: effect.agentId ?? routed.diagnosticOwner?.agentId,
      runtimeId: effect.runtimeId ?? routed.diagnosticOwner?.runtimeId,
      detail: {
        "effect.id": effect.id,
        "effect.kind": effect.effectKind,
        "effect.attempts": effect.attempts,
        outcome: routed.outcome,
        wait_reason: routed.reason,
      },
      summary: `effect=${effect.id} kind=${effect.effectKind} wait=${JSON.stringify(singleLine(routed.reason))}`,
    });
  } catch {
    // Diagnostics must not change effect settlement.
  }
}
