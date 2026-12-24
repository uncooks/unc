import { vi } from "vitest";
import { contentionRetryClock, SHARED_CONTENTION_RETRY } from "@/server/db/retry";

/**
 * Drive `retryWhileBusy` defaults from a fake clock that only sleeps advance,
 * so an exhausted shared-policy retry is instant and makes exactly
 * {@link SHARED_POLICY_ATTEMPTS} attempts whatever the jitter.
 */
export function useFakeContentionClock() {
  let now = 0;
  const nowSpy = vi.spyOn(contentionRetryClock, "now").mockImplementation(() => now);
  const sleepSpy = vi.spyOn(contentionRetryClock, "sleep").mockImplementation((ms) => {
    now += ms;
    return Promise.resolve();
  });
  return {
    elapsed: () => now,
    sleep: sleepSpy,
    restore: () => {
      nowSpy.mockRestore();
      sleepSpy.mockRestore();
    },
  };
}

/**
 * Run with every clock read on the previous read's deadline: a shared-policy retry
 * gives up after one attempt, and only a retry without a deadline ever sleeps.
 */
export async function withSpentContentionBudget<T>(run: () => Promise<T>): Promise<T> {
  let now = 0;
  const clock = vi
    .spyOn(contentionRetryClock, "now")
    .mockImplementation(() => (now += SHARED_CONTENTION_RETRY.budgetMs));
  try {
    return await run();
  } finally {
    clock.mockRestore();
  }
}

/**
 * Attempts an always-busy run makes under `SHARED_CONTENTION_RETRY` on an
 * instant clock: waits double from 25 ms (jitter < 25 ms) to the 250 ms cap, so
 * ten retries fit the 2 s budget for any jitter.
 */
export const SHARED_POLICY_ATTEMPTS = 11;

/**
 * Attempts under `LOCK_TIMEOUT_CONTENTION_RETRY` (8.5 s, same waits): four
 * doubling waits, then 32 capped ones fit for any jitter.
 */
export const LOCK_TIMEOUT_POLICY_ATTEMPTS = 37;
