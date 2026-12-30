import { UnsentDispatchContentionError } from "./unsent-dispatch-contention";
import { LifecyclePolicyBusyError } from "./lifecycle-policy-busy";
import {
  PENDING_INPUT_SEND_LEASE_MS,
  TaskTerminalLeaseBusyError,
} from "@/server/task-state/terminal-lease";
import { withOutboxRetryBoundary } from "@/server/integrations/outbound/errors";
import { withBrowserCommandAttempt } from "@/server/task-state/browser-command-context";
// Retry an operation on transient Postgres conflicts (deadlock / serialization /
// FK-cascade race). The memory reindex pipeline runs two writers against the same
// `memory_chunks` / `memory_chunk_neighbors` rows concurrently: the incremental
// reindex (delete+reinsert a memory's chunks, cascading to its neighbor rows) and
// the background graph rebuild (delete+reinsert a project's neighbor rows).
//
// The rebuild never waits for a row lock — it prelocks exactly what it
// is about to write with `SKIP LOCKED` (`embedding/graph.ts`), so it cannot be part of
// a deadlock cycle, and its FK references are key-locked before the insert runs.
// What it does hit is `55P03`, "the writer got there first", and the unit it
// retries is one insert batch rather than a whole project. That code is NOT in
// the shared set; the rebuild opts into it per call.
//
// An aborted transaction cannot be reused, so callers pass a thunk that starts a
// FRESH `db.transaction(...)` on each attempt.
import { describeDbError, isRetryableDbError } from "./error";
import { LockContentionBusyError } from "./lock-contention-busy";

const LOCK_NOT_AVAILABLE = "55P03";

/**
 * In-request contention retry policy. `budgetMs` is an elapsed-time deadline on
 * the monotonic clock `now`, taken before the first attempt: slow attempts and
 * late timers consume it. Retry n waits
 * `min(baseDelayMs * 2^(n-1) + jitter(0..baseDelayMs), maxDelayMs)`, clamped to
 * the time left. No attempt starts at or after the deadline.
 */
export interface ContentionRetryOptions {
  /** Elapsed-time budget for retries, measured from the first attempt's start. */
  budgetMs?: number;
  /** First backoff in ms; doubles per retry. */
  baseDelayMs?: number;
  /** Upper bound of a single wait, jitter included. */
  maxDelayMs?: number;
  /** Optional cap on retries after the first attempt. */
  maxRetries?: number;
  /** Injectable sleep (tests advance a fake clock from it). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable jitter in [0,1). */
  random?: () => number;
  /** Injectable monotonic clock in ms. */
  now?: () => number;
}

/** Default budget for root DB conflicts and nonwaiting fences: about two seconds of waiting. */
export const SHARED_CONTENTION_RETRY = {
  budgetMs: 2_000,
  baseDelayMs: 25,
  maxDelayMs: 250,
} as const satisfies ContentionRetryOptions;

/** A terminal transaction's retry budget outlasts the pending-input send lease. */
export const TERMINAL_SEND_LEASE_CONTENTION_RETRY = {
  budgetMs: PENDING_INPUT_SEND_LEASE_MS + 2_000,
  baseDelayMs: 25,
  maxDelayMs: 250,
} as const satisfies ContentionRetryOptions;

/**
 * Budget for a background writer that must outlast a competing write
 * transaction (graph rebuild batches, project deletion, retention, handoff
 * history).
 */
export const LONG_CONTENTION_RETRY = {
  budgetMs: 5_000,
  baseDelayMs: 20,
  maxDelayMs: 1_000,
} as const satisfies ContentionRetryOptions;

/**
 * Budget for an attempt that can itself wait out the runtime authority gate's
 * 2 s `lock_timeout`: room for four timed-out attempts plus backoff.
 */
export const LOCK_TIMEOUT_CONTENTION_RETRY = {
  budgetMs: 8_500,
  baseDelayMs: 25,
  maxDelayMs: 250,
} as const satisfies ContentionRetryOptions;

/**
 * Budget for a background writer whose attempt can wait out the retention
 * aggregate final check's 2 s `lock_timeout` (retention, project deletion):
 * room for about eight timed-out attempts plus backoff.
 */
export const LONG_LOCK_TIMEOUT_CONTENTION_RETRY = {
  budgetMs: 20_000,
  baseDelayMs: 20,
  maxDelayMs: 1_000,
} as const satisfies ContentionRetryOptions;

/** Backoff only. Callers must recheck their database-owned admission condition. */
export const waitForDbRetryBackoff = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Default clock and sleep of {@link retryWhileBusy}. Tests that cannot pass
 * options through a helper's callers spy on these to drive a fake clock.
 */
export const contentionRetryClock = {
  now: (): number => performance.now(),
  sleep: (ms: number): Promise<void> => waitForDbRetryBackoff(ms),
};

/** The deadline of one contended operation, stepped by the caller after each busy failure. */
export interface ContentionRetrySchedule {
  /** Recheck the deadline after any work between backoff and the next attempt. */
  hasTimeLeft(): boolean;
  /**
   * Wait the next backoff after a busy failure. Resolves false, without
   * waiting further, when no attempt may start before the deadline.
   */
  next(): Promise<boolean>;
}

/**
 * Start a contention deadline now, before the first attempt. For callers whose
 * retry is a step of a larger loop; a thunk retry uses {@link retryWhileBusy}.
 */
export function startContentionRetry(
  options: ContentionRetryOptions = {},
): ContentionRetrySchedule {
  const budgetMs = options.budgetMs ?? SHARED_CONTENTION_RETRY.budgetMs;
  const baseDelayMs = options.baseDelayMs ?? SHARED_CONTENTION_RETRY.baseDelayMs;
  const maxDelayMs = options.maxDelayMs ?? SHARED_CONTENTION_RETRY.maxDelayMs;
  const sleep = options.sleep ?? ((ms: number) => contentionRetryClock.sleep(ms));
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => contentionRetryClock.now());
  const deadline = now() + budgetMs;
  let retries = 0;
  const hasTimeLeft = () => now() < deadline;
  return {
    hasTimeLeft,
    async next() {
      if (options.maxRetries !== undefined && retries >= options.maxRetries) return false;
      const remaining = deadline - now();
      if (remaining <= 0) return false;
      const delay = Math.min(
        baseDelayMs * 2 ** retries + Math.floor(random() * baseDelayMs),
        maxDelayMs,
      );
      retries += 1;
      await sleep(Math.min(delay, remaining));
      return hasTimeLeft();
    },
  };
}

/**
 * Run `run`, retrying while `isBusy(error)` until the elapsed-time deadline.
 * Any other error propagates at once; exhaustion rethrows the last busy error.
 */
export async function retryWhileBusy<T>(
  run: () => Promise<T>,
  options: ContentionRetryOptions & { isBusy: (error: Error | object) => boolean },
): Promise<T> {
  const schedule = startContentionRetry(options);
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (typeof error !== "object" || error === null || !options.isBusy(error)) throw error;
      if (!(await schedule.next())) throw error;
    }
  }
}

export interface DbRetryOptions extends ContentionRetryOptions {
  /** The fresh owner can replay a relay-certified operation that never dispatched. */
  retryUnsentContention?: boolean;
  /**
   * SQLSTATEs to retry IN ADDITION to {@link RETRYABLE_DB_ERROR_CODES}, for this
   * call only. Nonwaiting graph, deletion and handoff-history fences opt into `55P03`.
   */
  extraRetryableCodes?: ReadonlySet<string>;
}

/**
 * Run `fn`, retrying on transient DB conflicts (see {@link isRetryableDbError})
 * under {@link SHARED_CONTENTION_RETRY} unless the caller passes its own policy.
 * Non-transient errors (incl. application errors like `McpToolError`) propagate
 * on the first throw. Returns `fn`'s result on the first success. An opted-in
 * `55P03` that outlasts the budget becomes {@link LockContentionBusyError}.
 */
export async function withDbRetry<T>(fn: () => Promise<T>, opts: DbRetryOptions = {}): Promise<T> {
  return withOutboxRetryBoundary(async () => {
    try {
      return await retryWhileBusy(() => withBrowserCommandAttempt(fn), {
        ...opts,
        isBusy: (error) =>
          isRetryableDbError(error, opts.extraRetryableCodes) ||
          (opts.retryUnsentContention === true && error instanceof UnsentDispatchContentionError),
      });
    } catch (error) {
      if (
        error instanceof Error &&
        !(error instanceof LockContentionBusyError) &&
        ((opts.extraRetryableCodes?.has(LOCK_NOT_AVAILABLE) &&
          describeDbError(error)?.code === LOCK_NOT_AVAILABLE) ||
          (opts.retryUnsentContention === true && error instanceof UnsentDispatchContentionError))
      )
        throw new LockContentionBusyError({ cause: error });
      throw error;
    }
  });
}

/** Retry only the nonwaiting lifecycle fence, never inside an enclosing owner transaction. */
export async function withLifecyclePolicyRetry<T>(db: object, run: () => Promise<T>): Promise<T> {
  if (!("$client" in db)) return run();
  return withOutboxRetryBoundary(() =>
    retryWhileBusy(() => withBrowserCommandAttempt(run), {
      isBusy: (error) => error instanceof LifecyclePolicyBusyError,
    }),
  );
}

/** Retry a DB-only owner transaction after rollback, never a nested savepoint or external I/O. */
export async function withTaskTerminalLeaseRetry<T>(
  db: object,
  run: () => Promise<T>,
  options: ContentionRetryOptions & { retryLockContention?: true } = {},
): Promise<T> {
  if (!("$client" in db)) return run();
  const isBusy = (error: object) =>
    error instanceof TaskTerminalLeaseBusyError ||
    (options.retryLockContention === true &&
      (error instanceof LifecyclePolicyBusyError ||
        describeDbError(error)?.code === LOCK_NOT_AVAILABLE));
  return withOutboxRetryBoundary(async () => {
    try {
      return await retryWhileBusy(() => withBrowserCommandAttempt(run), {
        ...options,
        ...(options.retryLockContention ? TERMINAL_SEND_LEASE_CONTENTION_RETRY : {}),
        isBusy,
      });
    } catch (error) {
      if (options.retryLockContention && error instanceof Error && isBusy(error))
        throw new LockContentionBusyError({ cause: error });
      throw error;
    }
  });
}
