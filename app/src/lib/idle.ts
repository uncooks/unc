/**
 * Runs `fn` once the browser is idle, or after `timeout` ms at the latest.
 * Falls back to `setTimeout` where `requestIdleCallback` is missing (Safari).
 * Returns a cancel function; cancelling after `fn` ran is a no-op.
 */
export function runWhenIdle(fn: () => void, { timeout }: { timeout: number }): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(
      () => {
        fn();
      },
      { timeout },
    );
    return () => {
      window.cancelIdleCallback(handle);
    };
  }
  const handle = window.setTimeout(fn, Math.min(timeout, 200));
  return () => {
    window.clearTimeout(handle);
  };
}
