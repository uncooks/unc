/**
 * The caller of a runtime session close aborted it (its run watchdog fired).
 * Thrown at a mutation boundary, so the enclosing transaction rolls back and no
 * further durable work starts.
 */
export class RuntimeCloseAbortedError extends Error {
  constructor(message = "runtime session close aborted") {
    super(message);
    this.name = "RuntimeCloseAbortedError";
  }
}

/** Throws {@link RuntimeCloseAbortedError} once `signal` has aborted. */
export function throwIfCloseAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new RuntimeCloseAbortedError();
}
