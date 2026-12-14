import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";

/** The executing fence certifies whether its callback ran. */
export class UnsentDispatchContentionError extends Error {
  constructor(
    readonly site: string,
    readonly contentionKind: "55P03" | "lock_busy" | "lifecycle_busy",
    options?: { cause?: Error },
  ) {
    super("busy, try again", options);
    this.name = "UnsentDispatchContentionError";
  }
}
registerRuntimePolicyError(
  "UnsentDispatchContentionError",
  UnsentDispatchContentionError.prototype,
);
