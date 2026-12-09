/**
 * Fire-and-forget work that still needs to be waitable.
 *
 * Several request paths deliberately return before their follow-up finishes —
 * an approver notification must not add two queries to `submit_plan`'s latency,
 * for instance. Left as a bare `void (async () => …)()` that work becomes
 * untrackable, and anything that tears the database down underneath it races
 * queries it cannot see. Under PGlite that is not a caught rejection but a trap
 * inside its Postgres WASM, which spins the worker at full CPU instead of
 * failing, so the symptom surfaces as an unrelated test hanging much later.
 *
 * `runInBackground` keeps the same non-blocking semantics while registering the
 * promise, so teardown (and anything else that needs a quiescent point) can
 * await `flushBackgroundWork()` first.
 */
import { outsideDrainPass } from "./commit-collector-registry";

const inFlight = new Set<Promise<void>>();

/**
 * Run `fn` without awaiting it. Failures are logged and swallowed — a
 * background task must never reject into an unhandled rejection — and `label`
 * identifies the site in that log. Detached work runs outside any drain pass:
 * it neither belongs to nor waits on the pass that started it.
 */
export function runInBackground(label: string, fn: () => Promise<void>): void {
  const task = outsideDrainPass(fn)
    .catch((err) => {
      console.error(`[background] ${label}:`, err);
    })
    .finally(() => {
      inFlight.delete(task);
    });
  inFlight.add(task);
}

/**
 * Settle every background task registered so far, including ones spawned by
 * those tasks. Safe to call when nothing is in flight.
 */
export async function flushBackgroundWork(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.all([...inFlight]);
  }
}
