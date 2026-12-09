export class SessionSupersededError extends Error {
  constructor(message = "Runtime session was superseded") {
    super(message);
    this.name = "SessionSupersededError";
  }
}
