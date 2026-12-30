import { expect, vi } from "vitest";
import { contentionRetryClock, SHARED_CONTENTION_RETRY } from "@/server/db/retry";

import { awaitGateBeforeSettle, makeGate } from "./db-gate";
import { type SqlStatementCounter } from "./sql-budget";

/** Park numbered backoffs before advancing their monotonic clock. */
export function gateContentionBackoffs(count: number) {
  let now = 0;
  let index = 0;
  const gates = Array.from({ length: count }, makeGate);
  const clock = vi.spyOn(contentionRetryClock, "now").mockImplementation(() => now);
  const sleep = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(async (ms) => {
    const gate = gates[index++];
    if (gate) {
      gate.arrive();
      await gate.released;
    }
    now += ms;
  });
  const gateAt = (step: number) => {
    const gate = gates[step - 1];
    if (!gate) throw new Error(`No backoff gate ${step}`);
    return gate;
  };
  return {
    sleep,
    advance: (ms: number) => {
      now += ms;
    },
    wait: <T>(step: number, run: Promise<T>) =>
      awaitGateBeforeSettle(gateAt(step), run, `Forge backoff ${step}`),
    finishBefore: <T>(step: number, run: Promise<T>) =>
      Promise.race([
        run,
        gateAt(step).reached.then(() => {
          throw new Error(`Forge run reached unexpected backoff ${step}`);
        }),
      ]),
    release: (step: number) => {
      gateAt(step).release();
    },
    releaseAll: () => {
      for (const gate of gates) gate.release();
    },
    [Symbol.dispose]() {
      clock.mockRestore();
      sleep.mockRestore();
    },
  };
}

export const FORGE_MEASURED_BACKOFFS = 6;

/** Compare the whole measured window and the transaction shape at each backoff. */
export function expectForgeProbeBudget(counter: SqlStatementCounter, steps: number) {
  expect(counter.counts()).toMatchObject({
    statements: 4 * steps,
    reads: steps,
    rollbacks: 0,
    commits: steps,
    writes: 0,
  });
  for (let step = 0; step < steps; step++) {
    const statements = counter.queries
      .slice(4 * step, 4 * step + 4)
      .map(({ sql }) => sql.trim().replace(/\s+/g, " ").toLowerCase());
    expect(statements, `gated step ${step + 1}`).toEqual([
      "begin",
      "set local lock_timeout = '1ms'",
      expect.stringMatching(/\bselect\b[\s\S]*\bskip locked\b/),
      "commit",
    ]);
  }
}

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
