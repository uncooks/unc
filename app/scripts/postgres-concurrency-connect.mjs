/**
 * Server readiness wait for `scripts/postgres-concurrency.mjs`.
 *
 * A CI service container gets no readiness check before the job script runs,
 * and the postgres image accepts no TCP connections while initdb runs. The
 * preflight therefore retries errors a starting server produces until a
 * deadline. Every other error (bad password, missing database) fails at once.
 *
 * Kept free of process side effects so the retry rules have a unit test
 * (`tests/scripts/postgres-concurrency-connect.test.ts`).
 */

/** Socket and DNS codes a server that is still coming up produces. */
const STARTUP_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENOTFOUND",
  // SQLSTATE cannot_connect_now: "the database system is starting up".
  "57P03",
]);

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function isStartupError(err) {
  if (typeof err !== "object" || err === null) return false;
  const code = /** @type {{ code?: unknown }} */ (err).code;
  if (typeof code === "string" && STARTUP_ERROR_CODES.has(code)) return true;
  // A server that closes the socket during startup surfaces as a plain Error.
  const message = err instanceof Error ? err.message : "";
  return message.includes("Connection terminated unexpectedly");
}

/**
 * Connects a fresh client per attempt until one succeeds, a non-startup error
 * occurs, or `deadlineMs` passes. Throws the last error on failure.
 *
 * @template {{ connect(): Promise<unknown>; end(): Promise<unknown> }} C
 * @param {() => C} makeClient
 * @param {{
 *   deadlineMs: number;
 *   intervalMs: number;
 *   now?: () => number;
 *   sleep?: (ms: number) => Promise<void>;
 *   onRetry?: (err: unknown, elapsedMs: number) => void;
 * }} options
 * @returns {Promise<C>}
 */
export async function connectWhenReady(makeClient, options) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const start = now();
  for (;;) {
    const client = makeClient();
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      const elapsed = now() - start;
      if (!isStartupError(err) || elapsed + options.intervalMs > options.deadlineMs) throw err;
      options.onRetry?.(err, elapsed);
      await sleep(options.intervalMs);
    }
  }
}
