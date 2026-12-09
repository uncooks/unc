import type { BeforeRuntimeDispatch } from "./dispatch-policy";
/**
 * Evidence that a runtime command's `beforeDispatch` hook actually ran.
 *
 * `sendCommandWithAck` awaits the hook strictly before the ACK promise can
 * resolve, so in production an accepted ACK already proves the hook ran and the
 * assertion here is unreachable. It exists for test fakes: a hand-rolled
 * `sendRuntimeCommand` that resolves an accepted ACK without awaiting argument 6
 * skips the caller's whole durable transaction. The explicit assertion fails
 * with an error that names the missing hook instead of letting an accepted ACK
 * bypass the durable transaction.
 *
 * One attempt per `sendRuntimeCommand` call. A caller that reuses the same hook
 * across several sends must take a fresh attempt for each, otherwise a later
 * skip rides on an earlier run.
 */
export class DispatchEvidenceMissingError extends Error {
  constructor(label: string) {
    super(
      `${label}: the runtime command was accepted without running beforeDispatch ` +
        `(sendRuntimeCommand argument 6). The real transport always awaits it before the ACK, ` +
        `so this is a test fake resolving an ACK without awaiting args[5] — delegate to ` +
        `acceptRuntimeCommand / acceptCommandWithAck from tests/helpers/runtime-command-mocks.ts.`,
    );
    this.name = "DispatchEvidenceMissingError";
  }
}

export interface DispatchAttempt {
  /** Pass as `sendRuntimeCommand` argument 6. Undefined when the caller has no hook. */
  beforeDispatch: BeforeRuntimeDispatch | undefined;
  /** Call once the ACK resolved. Throws when the hook never ran. */
  assertObserved: () => void;
}

export function dispatchAttempt(
  label: string,
  beforeDispatch?: BeforeRuntimeDispatch,
): DispatchAttempt {
  if (!beforeDispatch) {
    return { beforeDispatch: undefined, assertObserved: () => undefined };
  }
  let entered = false;
  return {
    beforeDispatch: Object.assign(
      async () => {
        // Set on ENTRY, not after the await: a hook that legitimately throws
        // (a superseded session, a revoked UI socket) must not read as never-ran.
        entered = true;
        await beforeDispatch();
      },
      {
        policy: beforeDispatch.policy,
        onRemoteResult: beforeDispatch.onRemoteResult,
        onRemoteEntered: () => {
          entered = true;
          beforeDispatch.onRemoteEntered?.();
        },
      },
    ),
    assertObserved: () => {
      if (!entered) throw new DispatchEvidenceMissingError(label);
    },
  };
}
