/** A nonwaiting publication fence lost; retry only after rolling back the whole owner. */
export class LifecyclePolicyBusyError extends Error {
  constructor() {
    super("busy, try again");
    this.name = "LifecyclePolicyBusyError";
  }
}
