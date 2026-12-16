// The socket host can supply a SessionAuthority to a separately bundled route.
const SUPERSEDED = Symbol.for("unc.runtime.session-superseded");

export class SessionSupersededError extends Error {
  readonly [SUPERSEDED] = true;

  constructor(message = "Runtime session was superseded") {
    super(message);
    this.name = "SessionSupersededError";
  }
}

/** Includes ACK loss. Check isCommandAckLostError first when classifying unsent work. */
export function isSessionSupersededError(error: Error): boolean {
  return (
    error instanceof SessionSupersededError || (SUPERSEDED in error && error[SUPERSEDED] === true)
  );
}
