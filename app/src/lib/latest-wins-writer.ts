/** Run synchronously up to the first await, then ask for more serial work. */
export function createSerialDrain(next: () => Promise<void> | undefined): () => void {
  let running = false;
  async function drain(): Promise<void> {
    running = true;
    try {
      let work = next();
      while (work) {
        await work;
        work = next();
      }
    } finally {
      running = false;
    }
  }
  return () => {
    if (!running) void drain();
  };
}

/**
 * Persists one value at a time, newest last.
 *
 * At most one `persist` call is in flight. Values set while it runs replace each
 * other, and when it settles the writer sends the newest one, so the final
 * persisted value is always the last one set. Concurrent requests could land in
 * any order on the server and leave an older selection stored.
 *
 * A value equal to the one in flight is not resent. `onFailure` runs only when
 * the newest value failed. A failure that a newer
 * value already supersedes is dropped, and the newer value is sent instead.
 */
export function createLatestWinsWriter<V>(opts: {
  persist: (value: V) => Promise<void>;
  onFailure: (error: Error, value: V) => void;
}): (value: V) => void {
  let desired: { value: V } | null = null;
  // Read the latest desire after the await; it may have changed in flight.
  function isNewest(value: V): boolean {
    return desired !== null && Object.is(desired.value, value);
  }

  async function persist(sent: { value: V }): Promise<void> {
    try {
      await opts.persist(sent.value);
    } catch (error) {
      if (isNewest(sent.value)) {
        desired = null;
        opts.onFailure(error instanceof Error ? error : new Error(String(error)), sent.value);
      }
      return;
    }
    if (isNewest(sent.value)) desired = null;
  }

  const drain = createSerialDrain(() => (desired ? persist(desired) : undefined));
  return (value: V) => {
    desired = { value };
    drain();
  };
}
