import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { SessionSupersededError } from "./session-superseded-error";

// The websocket host and Next route bundles load separate class constructors.
const ACK_LOST_BRAND = Symbol.for("unc.runtime.command-ack-lost");

/** Match the shared in-process brand across host/route module copies. */
export function isCommandAckLostError(error: Error): error is CommandAckLostError {
  return (
    error instanceof CommandAckLostError ||
    (ACK_LOST_BRAND in error && error[ACK_LOST_BRAND] === true)
  );
}

/** The bytes were sent, but no admissible ACK arrived. Execution is unknown. */
export class CommandAckLostError extends SessionSupersededError {
  readonly [ACK_LOST_BRAND] = true;
  readonly runtimeId: string;
  readonly commandId: string;
  readonly commandType: string;
  readonly dispatchedAt: Date;

  constructor(input: {
    runtimeId: string;
    commandId: string;
    commandType: string;
    dispatchedAt: Date;
    message: string;
  }) {
    super(input.message);
    this.name = "CommandAckLostError";
    this.runtimeId = input.runtimeId;
    this.commandId = input.commandId;
    this.commandType = input.commandType;
    this.dispatchedAt = input.dispatchedAt;
  }
}

/** The command was rejected before `ws.send`; retrying the same identity is safe. */
export class CommandNotDispatchedError extends Error {
  readonly missingCapabilities?: readonly string[];
  /** A vanished socket or relay route, before any possible write. */
  readonly sessionUnavailable?: true;

  constructor(
    message: string,
    options?: ErrorOptions & { missingCapabilities?: readonly string[]; sessionUnavailable?: true },
  ) {
    super(message, options);
    this.name = "CommandNotDispatchedError";
    if (options?.sessionUnavailable) this.sessionUnavailable = true;
    if (options?.missingCapabilities) this.missingCapabilities = options.missingCapabilities;
  }
}

/** A fresh owner check refused execution before the socket write. */
export class TaskExecutionPausedBeforeDispatchError extends CommandNotDispatchedError {
  constructor() {
    super("Task paused by user.");
    this.name = "TaskExecutionPausedBeforeDispatchError";
  }
}

registerRuntimePolicyError(
  "TaskExecutionPausedBeforeDispatchError",
  TaskExecutionPausedBeforeDispatchError.prototype,
);

/** Relayed command errors can cross module/class-constructor boundaries. */
export function isTaskExecutionPausedError(error: object): boolean {
  return (
    error instanceof TaskExecutionPausedBeforeDispatchError ||
    ("name" in error &&
      (error.name === "TaskExecutionPausedError" ||
        error.name === "TaskExecutionPausedBeforeDispatchError"))
  );
}

/**
 * The selected runtime socket announced it is draining for shutdown. Nothing
 * was written; the work waits, uncharged, for the next instance's ready session.
 */
export class RuntimeDrainingError extends CommandNotDispatchedError {
  constructor(readonly runtimeId: string) {
    super(`Runtime is draining: ${runtimeId}`, { sessionUnavailable: true });
    this.name = "RuntimeDrainingError";
  }
}

/** By name too: relayed errors cross native/webpack module copies. */
export function isRuntimeDrainingError(error: object): boolean {
  return (
    error instanceof RuntimeDrainingError ||
    ("name" in error && error.name === "RuntimeDrainingError")
  );
}

/**
 * A pending-input `SendInput` whose runtime socket another replica owns. It is
 * never relayed: the owner replica's own drain pass sends the row.
 */
export class RuntimeSocketOnAnotherReplicaError extends CommandNotDispatchedError {
  constructor(readonly runtimeId: string) {
    super(`Runtime ${runtimeId} is connected to another replica`);
    this.name = "RuntimeSocketOnAnotherReplicaError";
  }
}

export class CommandPayloadTooLargeError extends CommandNotDispatchedError {
  public readonly sizeBytes: number;
  public readonly maxBytes: number;

  constructor(sizeBytes: number, maxBytes: number) {
    super(
      `Runtime command payload is ${String(sizeBytes)} bytes; maximum is ${String(maxBytes)} bytes`,
    );
    this.name = "CommandPayloadTooLargeError";
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

/** Typed ACK timeout carrying the durable dispatch identity. */
export class CommandAckTimeoutError extends CommandAckLostError {
  readonly timeoutMs: number;

  constructor(input: {
    runtimeId: string;
    commandId: string;
    commandType: string;
    dispatchedAt: Date;
    timeoutMs: number;
  }) {
    super({
      ...input,
      message: `Command ${input.commandType} timeout on runtime ${input.runtimeId} after ${String(input.timeoutMs)}ms: ${input.commandId}`,
    });
    this.name = "CommandAckTimeoutError";
    this.timeoutMs = input.timeoutMs;
  }
}

export class RetiredParkSiblingError extends Error {
  override name = "RetiredParkSiblingError";
  constructor() {
    super("Parked checkout inventory changed");
  }
}
registerRuntimePolicyError("RetiredParkSiblingError", RetiredParkSiblingError.prototype);
