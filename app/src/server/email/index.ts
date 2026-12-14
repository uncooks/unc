export { assertEmailBackend, emailEnabled } from "./backends";
export { enqueueEmail } from "./outbox";
/** @public Downstream builds add a backend from server.ts through this. */
export { registerEmailBackend } from "./backends";
/** @public Downstream backends implement this. */
export type { EmailBackendFactory } from "./backends";
/** @public Downstream backends implement this. */
export type { EmailMessage, EmailSender } from "./sender";
/** @public Downstream backends mark permanent provider failures with this. */
export { EmailSendError } from "./sender";
