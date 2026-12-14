import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";

/**
 * Only fresh DB roots or proven-unsent provider operations opt in.
 * Collectors and dispatch fences must be local to each attempt.
 * Exhaustion raises `LockContentionBusyError`, which tRPC maps to CONFLICT.
 */
export async function withRuntimeMutationRetry<T>(run: () => Promise<T>): Promise<T> {
  return withDbRetry(run, {
    retryUnsentContention: true,
    extraRetryableCodes: new Set(["55P03"]),
    ...LOCK_TIMEOUT_CONTENTION_RETRY,
  });
}
