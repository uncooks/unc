/**
 * What to do about each provider error kind.
 *
 * Before this module the answer was spread across three guards that each
 * classified an error correctly and each assumed another layer owned recovery:
 * the scheduler resume scan only saw `quota_exceeded` (it keyed on the quota
 * column), `tryAutoRespawn` refused any agent whose process was still alive,
 * and the Slack allowlist dropped `overloaded` as a blip. A codex
 * `serverOverloaded` therefore stalled a coordinator for twelve minutes until a
 * human pressed Start. Attaching the decision to the kind, once, is what closes
 * that gap.
 */

import type { AgentErrorKind } from "@/lib/agent-error-kind";

/**
 * - `retry` — the control plane arms `agents.retry_not_before` and the
 *   scheduler re-prompts the live process when it comes due. Consumes the
 *   restart budget.
 * - `wait_for_reset` — the provider told us when it will let us back in. Wait
 *   for that instant; no budget is consumed, because a quota wall is a wait
 *   rather than a failure.
 * - `user_action` — no automatic retry is armed. The row stays `errored` and the task
 *   derives degraded health so a human sees it.
 *   Whether a coordinator's occurrence also closes its task is decided by
 *   `coordinatorNoRecoverySettleSeconds` (`server/engine/coordinator-exhaustion.ts`).
 */
export type AgentErrorPolicy = "retry" | "wait_for_reset" | "user_action";

/**
 * Exhaustive by construction. `satisfies Record<AgentErrorKind, …>` fails the
 * build when a kind is added to the vocabulary and not given a policy, which a
 * `switch` with a `default` arm would silently absorb.
 */
export const AGENT_ERROR_POLICY = {
  overloaded: "retry",
  network: "retry",
  rate_limited: "retry",
  quota_exceeded: "wait_for_reset",
  auth_failure: "user_action",
  // Compaction or a fresh thread would be the real recovery here, and neither
  // is in this task. Until one exists, a human moves it along.
  context_exhausted: "user_action",
  // The account balance cannot pay for the request (HTTP 402). A balance has
  // no reset, and a retry fails the same way until someone adds credits.
  insufficient_credits: "user_action",
  // The provider refused the content under its usage policy. A retry sends the
  // same content and gets the same refusal, so a human reviews the task.
  policy_refusal: "user_action",
  // A permission prompt the runtime will not answer for the user. Only a
  // human answering it in the terminal moves the turn along.
  permission_prompt: "user_action",
  // An unclassified failure, including every legacy free-form token. Retrying
  // something we cannot name would loop against an unknown cause.
  unknown: "user_action",
} as const satisfies Record<AgentErrorKind, AgentErrorPolicy>;

/** Backoff schedule for `policy: "retry"`, indexed by attempt number. */
const RETRY_BACKOFF_MS = [30_000, 120_000, 300_000, 600_000, 900_000] as const;

/**
 * How many provider-error retries one error streak may arm before the row is
 * fenced for a human: one per backoff slot, independently of the automatic-start cap.
 */
export const PROVIDER_RETRY_MAX_ATTEMPTS = RETRY_BACKOFF_MS.length;

/**
 * How long to wait before the `attempt`-th retry of `kind`, or null when this
 * kind does not schedule its own delay.
 *
 * `attempt` is 1-based and is the value the arming CAS just wrote to
 * `agents.restart_attempts`. An attempt past the end of the schedule clamps to
 * its last entry rather than returning null, so a caller that arms outside the
 * budget still gets a sane delay instead of an accidental "never".
 *
 * `quota_exceeded` returns null: its delay is the provider's own reset time,
 * carried on the wire as `quotaResetTime`, not a backoff we invent. Every
 * `user_action` kind returns null because no automatic retry is armed.
 *
 * No provider-supplied delay parameter: the runtime sweep found no adapter
 * carrying a retry-after value under any spelling, and a parameter nothing
 * populates is worse than none.
 */
export function retryDelayMs(kind: AgentErrorKind, attempt: number): number | null {
  if (AGENT_ERROR_POLICY[kind] !== "retry") return null;
  const index = Math.min(Math.max(Math.trunc(attempt), 1), RETRY_BACKOFF_MS.length) - 1;
  return RETRY_BACKOFF_MS[index] ?? null;
}
