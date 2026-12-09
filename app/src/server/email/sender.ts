/** One rendered message. `idempotencyKey` is stable across retries of the same outbox row. */
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Short category, e.g. `invitation`; backends may forward it as a provider tag. */
  tag: string;
  idempotencyKey: string;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<void>;
}

/**
 * A backend failure. `permanent` failures settle the outbox row as failed;
 * every other error is retried with the same idempotency key.
 */
export class EmailSendError extends Error {
  override readonly name = "EmailSendError";
  readonly permanent: boolean;
  constructor(message: string, options: { permanent: boolean; cause?: Error }) {
    super(message, { cause: options.cause });
    this.permanent = options.permanent;
  }
}

/** Raised when something tries to send while `EMAIL_BACKEND=none`. */
export class EmailDisabledError extends Error {
  override readonly name = "EmailDisabledError";
  constructor() {
    super("Email is disabled (EMAIL_BACKEND=none)");
  }
}
