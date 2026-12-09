export const RETRY_GIVE_UP_MS = 24 * 60 * 60 * 1000;
/** Longest delay between two retries of one failure episode. */
export const RETRY_CAP_MS = 300_000;

export interface RetryState {
  attempts: number;
  firstFailedAt: Date | null;
}
export interface RetryDecision extends RetryState {
  notBefore: Date | null;
  gaveUpAt: Date | null;
}

/** One failure episode continues until success or its 24-hour deadline. */
export function retryAfterFailure(
  state: RetryState,
  now: Date,
  {
    giveUp = true,
    retryBaseMs = 1000,
    retryCapMs = RETRY_CAP_MS,
  }: { giveUp?: boolean; retryBaseMs?: number; retryCapMs?: number } = {},
): RetryDecision {
  if (
    !Number.isFinite(retryBaseMs) ||
    retryBaseMs <= 0 ||
    !Number.isFinite(retryCapMs) ||
    retryCapMs < retryBaseMs
  )
    throw new RangeError("invalid retry backoff bounds");
  const attempts = state.attempts + 1;
  const firstFailedAt = state.firstFailedAt ?? now;
  const deadline = firstFailedAt.getTime() + RETRY_GIVE_UP_MS;
  if (giveUp && now.getTime() >= deadline)
    return { attempts, firstFailedAt, notBefore: null, gaveUpAt: now };
  const delay = Math.min(retryBaseMs * 2 ** Math.min(attempts - 1, 30), retryCapMs);
  return {
    attempts,
    firstFailedAt,
    notBefore: new Date(Math.min(now.getTime() + delay, giveUp ? deadline : Infinity)),
    gaveUpAt: null,
  };
}
