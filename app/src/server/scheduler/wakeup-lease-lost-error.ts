export class WakeupLeaseLostError extends Error {
  constructor(runtimeId: string) {
    super(`Scheduler wakeup lease lost for runtime ${runtimeId}`);
    this.name = "WakeupLeaseLostError";
  }
}
