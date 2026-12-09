const successfulFetches = new Map<string, number>();
const inFlightFetches = new Map<string, Promise<void>>();

/** Coalesce repository refreshes and retain successful completion for a short interval. */
export function withRepoFetchThrottle(
  key: string,
  intervalMs: number,
  fetch: () => Promise<void>,
): Promise<void> {
  const pending = inFlightFetches.get(key);
  if (pending) return pending;
  const now = Date.now();
  for (const [oldKey, expiresAt] of successfulFetches)
    if (now >= expiresAt) successfulFetches.delete(oldKey);
  if (successfulFetches.has(key)) return Promise.resolve();
  const run = Promise.resolve()
    .then(fetch)
    .then(() => {
      if (intervalMs > 0) successfulFetches.set(key, Date.now() + intervalMs);
    })
    .finally(() => {
      inFlightFetches.delete(key);
    });
  inFlightFetches.set(key, run);
  return run;
}
