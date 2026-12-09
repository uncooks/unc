/**
 * Contention held by another writer outlasted its in-request retry budget: an
 * opted-in `55P03` (`NOWAIT` or `lock_timeout`), or a live lease or claim the
 * request waited behind. Retryable by the caller; a driver error stays on
 * `cause` for telemetry.
 */
export class LockContentionBusyError extends Error {
  constructor(options?: { cause?: Error }) {
    super("busy, try again", options);
    this.name = "LockContentionBusyError";
  }
}
