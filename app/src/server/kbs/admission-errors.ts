/** A valid admission snapshot no longer describes current runtime authority. */
export class StaleAdmissionError extends Error {
  constructor() {
    super("stale_admission");
    this.name = "StaleAdmissionError";
  }
}

/** Another runtime process holds the durable connection lease. */
export class RuntimeAlreadyConnectedError extends Error {
  constructor() {
    super("runtime already connected");
    this.name = "RuntimeAlreadyConnectedError";
  }
}
