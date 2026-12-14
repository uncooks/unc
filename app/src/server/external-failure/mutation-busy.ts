/** Retry only after rolling back the complete external-cause owner transaction. */
export class ExternalCauseBusyError extends Error {
  constructor() {
    super("External cause busy, try again");
    this.name = "ExternalCauseBusyError";
  }
}
