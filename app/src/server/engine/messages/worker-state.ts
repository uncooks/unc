// ---------------------------------------------------------------------------
// Worker state notification lines (runtime/signals/agent-state.ts)
// ---------------------------------------------------------------------------

/**
 * Shared tail for the two "your worker is dead" notifications. A coordinator
 * that only hears "it failed" tends to spawn a replacement, which strands
 * another assignment and multiplies the wedge — so the remedy is spelled out.
 */
const WORKER_DEAD_REMEDY =
  "If the cause is environmental (disk, quota, auth), `ask_user` to get it fixed; " +
  "if the worker is no longer needed, use `workers stop` — that retires a failed worker and voids its open assignment so the task can finish.";

export function formatWorkerExitedLine(
  agentWire: string,
  exitCode: number | null | undefined,
  signal: string | null | undefined,
): string {
  return `Worker ${agentWire} exited (code=${String(exitCode)}, signal=${signal ?? "none"}).`;
}

/**
 * A validator is restarted by the user's Start and a new validation runs on a
 * fresh instance, so the coordinator is not told to retire it: `stop_agent`
 * would void the re-verifications it owes.
 */
export function formatWorkerErroredLine(
  agentWire: string,
  description: string,
  opts: { validator?: boolean } = {},
): string {
  const remedy = opts.validator
    ? "A user Start restarts it; a new validation runs on a fresh instance."
    : WORKER_DEAD_REMEDY;
  return `Worker ${agentWire} state → errored: ${description.replace(/\.$/, "")}. ${remedy}`;
}

export function formatWorkerSpawnFailedLine(agentWire: string, error: string): string {
  return (
    `Worker ${agentWire} failed to start: ${error}. Its assignment cannot complete. ` +
    `${WORKER_DEAD_REMEDY} Spawning a replacement with \`workers add\` does NOT retry it and leaves this assignment stranded.`
  );
}

export function formatAssignmentCompactionCapError(
  agentWire: string,
  compactions: number,
  maxCompactions: number,
): string {
  return `${agentWire} has completed ${String(compactions)} compactions and reached this model's assignment limit of ${String(maxCompactions)}. Start a fresh worker for more work; use \`todos ask AGENT --content TEXT\` only for a short question.`;
}

/**
 * Line delivered to the counterpart of a todo cancelled by an agent retirement
 * (`engine/agent-retire.ts`) — normally the coordinator that assigned the work.
 */
export function formatTodoCancelledLine(opts: {
  kind: string;
  seq: number;
  agentWire: string;
  reason: string;
}): string {
  return (
    `[${opts.kind} #${String(opts.seq)} cancelled] ${opts.agentWire}: ${opts.reason}. ` +
    `No outcome is coming for it — re-delegate the work if it still matters.`
  );
}

// ---------------------------------------------------------------------------
// Fork failure notice (engine/plan.ts#failDeferredForkBatch)
// ---------------------------------------------------------------------------

/** Fixed error reasons a fork failure notice can carry. */
export const FORK_FAILURE_REASONS = {
  sourceRemovalPending: "cannot fork while the source agent's checkout is being removed",
  /** The source agent's fork request was replaced before it ran. */
  sourceSuperseded: "fork source request was superseded",
  /** The source process stopped while its fork capture was in flight. */
  captureInterrupted: "fork capture was interrupted before settlement",
  /** The rested source could not be woken to capture its context. */
  dreamSpawnFailed: "dream wake spawn failed without a retry",
  /** A fork member's capture failed without a recorded cause. */
  contextSetupFailed: "fork context setup failed",
} as const;

/** Error reason: the source's own assignment could not be delivered. */
export function formatForkSourceAssignmentError(detail: string): string {
  return `source assignment failed: ${detail}`;
}

/** Joined per-target error reasons, each prefixed with the target's wire name. */
export function formatForkTargetErrors(
  failures: readonly { wireName: string; error: string }[],
): string {
  return failures.map((failure) => `${failure.wireName}: ${failure.error}`).join("; ");
}

/** The assigner's notice that a fork request failed. */
export function formatForkFailureNotice(opts: {
  failedWireNames: readonly string[];
  error: string;
  sourceAssignmentUndelivered: boolean;
}): string {
  if (opts.failedWireNames.length === 0) return `${opts.error}.`;
  return `Fork request failed for ${opts.failedWireNames.join(", ")}: ${opts.error}.${opts.sourceAssignmentUndelivered ? " The source assignment was not delivered." : ""}`;
}
