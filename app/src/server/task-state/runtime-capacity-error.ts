/** Policy registration reads this prototype without initializing live-transition dependencies. */
export class RuntimeCapacityExhaustedError extends Error {
  constructor(readonly runtimeId: string) {
    super(`Runtime ${runtimeId} has no unreserved agent capacity`);
    this.name = "RuntimeCapacityExhaustedError";
  }
}
