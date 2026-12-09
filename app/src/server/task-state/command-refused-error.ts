export class CommandRefusedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CommandRefusedError";
  }
}

/** A transient owner recovery refuses this fresh command without claiming its review identity. */
export class CommandRecoveringError extends CommandRefusedError {
  readonly refusalCode = "document_application_recovering";
  readonly retryable = true;
  constructor(message = "Document application is recovering. Retry after it settles.") {
    super(message);
    this.name = "CommandRecoveringError";
  }
}

/**
 * A refusal the member retries once its cause is fixed, already explained by
 * its message. The browser displays it as a warning.
 */
export class CommandWarningRefusedError extends CommandRefusedError {
  readonly severity = "warning";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CommandWarningRefusedError";
  }
}
