import { describeDbError, lockContentionSite } from "@/server/db/error";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { LOCK_TIMEOUT_CONTENTION_RETRY, retryWhileBusy } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";

/** A busy lock is tried again after 1 to 5 s, spread so that waiters do not return together. */
export function contentionDelayMs(random: () => number = Math.random): number {
  return 1000 + Math.floor(random() * 4000);
}

export interface SendWitness {
  sendStarted: boolean;
}
export function createSendWitness(): SendWitness {
  return { sendStarted: false };
}

function contentionKind(error: Error): UnsentDispatchContentionError["contentionKind"] | null {
  let current: Error | undefined = error;
  for (let depth = 0; current && depth < 8; depth++) {
    if (current instanceof UnsentDispatchContentionError) return current.contentionKind;
    if (current instanceof LifecyclePolicyBusyError) return "lifecycle_busy";
    if (current instanceof LockContentionBusyError) return "lock_busy";
    if (describeDbError(current)?.code === "55P03") return "55P03";
    current = current.cause instanceof Error ? current.cause : undefined;
  }
  return null;
}
export function isLockContention(error: Error): boolean {
  return contentionKind(error) !== null;
}

export function classifyUnsentContention(
  error: Error,
  input: { witness: SendWitness; claimedDispatchedAt: Date | null },
): boolean {
  // A relay proof certifies the socket owner's callback invocation.
  if (error instanceof UnsentDispatchContentionError) return true;
  return (
    input.claimedDispatchedAt === null && !input.witness.sendStarted && isLockContention(error)
  );
}

/** Run only pre-send DB work here; the supplied callback is the send boundary. */
export async function withUnsentDispatchContention<T>(
  site: string,
  run: (dispatch: (() => void) | undefined) => Promise<T>,
  dispatch?: () => void,
  witness: SendWitness = createSendWitness(),
): Promise<T> {
  try {
    return await run(
      dispatch === undefined
        ? undefined
        : () => {
            witness.sendStarted = true;
            dispatch();
          },
    );
  } catch (error) {
    const kind = error instanceof Error ? contentionKind(error) : null;
    if (!witness.sendStarted && kind && error instanceof Error) {
      if (error instanceof UnsentDispatchContentionError) throw error;
      throw new UnsentDispatchContentionError(lockContentionSite(error, site), kind, {
        cause: error,
      });
    }
    throw error;
  }
}

/** Re-enter the fenced transaction only for certified short claims, never the bridge or ACK wait. */
export function withUnsentDispatchContentionRetry<T>(
  site: string,
  run: (dispatch: (() => void) | undefined) => Promise<T>,
  dispatch: () => void,
  mode?: true | "nowait_read",
): Promise<T> {
  const witness = createSendWitness();
  const attempt = () => withUnsentDispatchContention(site, run, dispatch, witness);
  return mode === true
    ? attempt()
    : retryWhileBusy(attempt, {
        ...(mode === "nowait_read" ? {} : LOCK_TIMEOUT_CONTENTION_RETRY),
        isBusy: (error) =>
          !witness.sendStarted &&
          error instanceof UnsentDispatchContentionError &&
          (mode === "nowait_read"
            ? error.contentionKind === "55P03"
            : error.cause instanceof RowLockBusyError),
      });
}
