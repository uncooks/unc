import { constants } from "node:os";

/**
 * Telemetry flush before process exit. No SDK imports: the SDK registers its
 * flushers here, and every exit path flushes through {@link exitAfterFlush}.
 */

/** Upper bound of the flush slice taken from the shutdown grace period. */
export const TELEMETRY_FLUSH_MAX_MS = 5_000;
/** Share of the shutdown grace period reserved for the flush. */
const TELEMETRY_FLUSH_GRACE_FRACTION = 0.25;
/** Flush budget of an exit with no configured grace period (startup, pre-ready signals). */
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

type TelemetryFlusher = () => Promise<void>;

interface TelemetryFlushState {
  flushers: TelemetryFlusher[];
  exiting?: Promise<void>;
  earlyListeners?: { signal: NodeJS.Signals; listener: () => void }[];
}

// One registry per process: the SDK and the shutdown path may load separate
// module copies (custom server versus Next bundle).
const STATE_KEY = Symbol.for("unc.telemetry-flush");
function state(): TelemetryFlushState {
  const g = globalThis as { [STATE_KEY]?: TelemetryFlushState };
  return (g[STATE_KEY] ??= { flushers: [] });
}

/** Adds a flusher (exporter shutdown or forceFlush) that runs before exit. */
export function registerTelemetryFlusher(flusher: TelemetryFlusher): void {
  state().flushers.push(flusher);
}

/** The flush slice of a shutdown grace period: a quarter of it, at most 5 s. */
export function telemetryFlushBudgetMs(graceMs: number): number {
  return Math.max(
    0,
    Math.min(TELEMETRY_FLUSH_MAX_MS, Math.floor(graceMs * TELEMETRY_FLUSH_GRACE_FRACTION)),
  );
}

/** The flush slice of the configured `SHUTDOWN_GRACE_MS`. */
export function configuredTelemetryFlushBudgetMs(): number {
  const grace = Number(process.env.SHUTDOWN_GRACE_MS ?? DEFAULT_SHUTDOWN_GRACE_MS);
  return telemetryFlushBudgetMs(Number.isFinite(grace) ? grace : DEFAULT_SHUTDOWN_GRACE_MS);
}

/**
 * Runs every registered flusher, bounded by `budgetMs`. Never rejects: a
 * failing or hanging flusher cannot hold the exit.
 */
export async function flushTelemetry(budgetMs: number): Promise<void> {
  const flushers = state().flushers;
  if (flushers.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
    timer.unref();
  });
  try {
    await Promise.race([
      Promise.allSettled(flushers.map((flush) => Promise.resolve().then(flush))),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Flushes telemetry, then exits with `code`. Shared by every exit path: the
 * first call owns the exit code, later calls join the same flush.
 */
export function exitAfterFlush(code: number, budgetMs: number): Promise<void> {
  const s = state();
  s.exiting ??= (async () => {
    console.log(`[shutdown] flushing telemetry before exit ${String(code)}`);
    await flushTelemetry(budgetMs);
    process.exit(code);
  })();
  return s.exiting;
}

/**
 * Until the shutdown handlers take over, SIGTERM and SIGINT flush telemetry
 * and exit with the conventional `128 + signo`.
 */
export function installEarlyTerminationFlush(): void {
  const s = state();
  if (s.earlyListeners) return;
  s.earlyListeners = (["SIGTERM", "SIGINT"] as const).map((signal) => {
    const listener = () => {
      console.log(`[shutdown] received ${signal} before ready`);
      void exitAfterFlush(128 + constants.signals[signal], configuredTelemetryFlushBudgetMs());
    };
    process.on(signal, listener);
    return { signal, listener };
  });
}

/** Removes the early listeners; the shutdown handlers own termination from here. */
export function releaseEarlyTerminationFlush(): void {
  const s = state();
  for (const { signal, listener } of s.earlyListeners ?? []) process.off(signal, listener);
  s.earlyListeners = undefined;
}

/** Clears the registry and exit state. Test isolation only. */
export function resetTelemetryFlushForTests(): void {
  releaseEarlyTerminationFlush();
  const s = state();
  s.flushers = [];
  s.exiting = undefined;
}
