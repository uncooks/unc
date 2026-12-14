import { format } from "node:util";
import { SpanStatusCode, trace, type Context } from "@opentelemetry/api";
import { SeverityNumber, logs } from "@opentelemetry/api-logs";
import { describeDbError, dbErrorAttributes } from "@/server/db/error";
import type { ConsoleArgs } from "@/server/logging/console-args";
import { describeErrorForLog } from "@/server/logging/console-errors";

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";
type ConsoleWrite = (...args: ConsoleArgs) => void;
const CONSOLE_METHODS: readonly ConsoleMethod[] = ["log", "info", "warn", "error", "debug"];

/**
 * Process-wide logging state. `server.ts` loads `server/tracing/sdk.ts`
 * through tsx while Next routes load bundled copies of this module, so a
 * module-local `let` would give each copy its own sink and install flags. The
 * slot lives on `globalThis` under a registry symbol, which every copy resolves
 * to the same object (the `db/client.ts` singleton uses the same boundary).
 */
interface OtelErrorsState {
  /**
   * Console methods as they were before the HyperDX console capture wrapped
   * them. First snapshot wins and is never overwritten.
   */
  stdoutSinks: Record<ConsoleMethod, ConsoleWrite> | null;
  consoleErrorWrapped: boolean;
  processHandlersInstalled: boolean;
  deprecationCaptureInstalled: boolean;
}

const STATE_KEY = Symbol.for("unc.otel-errors");

function sharedState(): OtelErrorsState {
  const holder = globalThis as typeof globalThis & { [STATE_KEY]?: OtelErrorsState };
  holder[STATE_KEY] ??= {
    stdoutSinks: null,
    consoleErrorWrapped: false,
    processHandlersInstalled: false,
    deprecationCaptureInstalled: false,
  };
  return holder[STATE_KEY];
}

interface ErrorLikeObject {
  readonly message?: string;
  readonly name?: string;
  readonly stack?: string;
  readonly digest?: string;
}

/**
 * Anything a Node error path can hand us:
 * - a real `Error` (most common; from `uncaughtException` or `throw new Error(...)`)
 * - a string (legacy `throw "..."`)
 * - an object that quacks like an error (Next.js attaches `digest` etc.)
 * - a primitive or null/undefined (rare, but `unhandledRejection`'s reason is `{} | null | undefined`)
 */
export type ErrorInput = Error | string | number | boolean | ErrorLikeObject | null | undefined;

function normalizeError(err: ErrorInput): Error {
  if (err instanceof Error) return err;
  if (typeof err === "string") return new Error(err);
  if (err == null) return new Error(`non-Error thrown: ${String(err)}`);
  if (typeof err === "number" || typeof err === "boolean") {
    return new Error(`non-Error thrown: ${String(err)}`);
  }
  // Object with possible `message`/`name`/`stack`.
  const msg = typeof err.message === "string" ? err.message : "non-Error thrown";
  const e = new Error(msg);
  if (typeof err.name === "string") e.name = err.name;
  if (typeof err.stack === "string") e.stack = err.stack;
  if (typeof err.digest === "string") {
    (e as Error & { digest: string }).digest = err.digest;
  }
  return e;
}

interface ErrorLogRecordOptions {
  readonly eventName?: string;
  /** Record body. Defaults to the error's stack (or message). */
  readonly body?: string;
  /** Trace context to correlate the record with. Defaults to the active one. */
  readonly context?: Context;
}

/**
 * Emit exactly one ERROR log record for `err` through the global
 * LoggerProvider, without touching any span. Swallows internal errors.
 */
export function emitErrorLogRecord(err: ErrorInput, options: ErrorLogRecordOptions = {}): Error {
  const errObj = normalizeError(err);
  const msg = errObj.message;
  const meta = errObj as Error & { readonly digest?: string };
  const digest = typeof meta.digest === "string" ? meta.digest : undefined;
  // `normalizeError` drops `cause`, so walk the ORIGINAL `err` for the pg cause.
  const dbAttrs = dbErrorAttributes(describeDbError(err));
  try {
    const logger = logs.getLogger("unc-errors");
    logger.emit({
      eventName: options.eventName ?? "error",
      severityNumber: SeverityNumber.ERROR,
      severityText: "ERROR",
      body: options.body ?? errObj.stack ?? msg,
      ...(options.context !== undefined ? { context: options.context } : {}),
      attributes: {
        "exception.type": errObj.name,
        "exception.message": msg,
        "exception.stacktrace": errObj.stack ?? "",
        ...(digest !== undefined ? { "error.digest": digest } : {}),
        ...dbAttrs,
      },
    });
  } catch {
    /* never throw from a logger */
  }
  return errObj;
}

/**
 * Attach an error to the currently active OTel span (as an exception event
 * plus ERROR status) AND emit one OTel log record via the global LoggerProvider.
 *
 * Does NOT write to stdout. Callers that need a stdout copy use
 * {@link recordErrorEverywhere} or {@link writeStdout}. Swallows all internal
 * errors so a broken telemetry pipeline can never crash the calling code path.
 */
export function recordErrorOnTelemetry(
  err: ErrorInput,
  eventName?: string,
  options: Omit<ErrorLogRecordOptions, "eventName" | "context"> = {},
): Error {
  const errObj = normalizeError(err);
  try {
    const span = trace.getActiveSpan();
    if (span) {
      span.recordException(errObj);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errObj.message });
      span.setAttributes(dbErrorAttributes(describeDbError(err)));
    }
  } catch {
    /* never throw from a logger */
  }
  emitErrorLogRecord(err, {
    ...(eventName !== undefined ? { eventName } : {}),
    ...(options.body !== undefined ? { body: options.body } : {}),
  });
  return errObj;
}

/**
 * "Error-like" predicate covering all shapes we want to route to OTel:
 * - real `Error` instances,
 * - Next.js prod RSC errors (have `digest: string`),
 * - pg / driver-style error objects with `name + message + stack` strings,
 * - better-auth `APIError` (extends Error, but covered defensively).
 *
 * Anything matching is normalized into an `Error` by {@link normalizeError}
 * and recorded on telemetry.
 */
function isErrorLike(arg: ErrorInput): boolean {
  if (arg instanceof Error) return true;
  if (typeof arg !== "object" || arg === null) return false;
  if (typeof arg.digest === "string") return true;
  if (
    typeof arg.name === "string" &&
    typeof arg.message === "string" &&
    typeof arg.stack === "string"
  ) {
    return true;
  }
  return false;
}

/**
 * Emit a non-error OTel log record via the global LoggerProvider. Use for
 * informational / debug log lines that should NOT decorate the active span
 * as an exception. Swallows all internal errors.
 */
export function emitOtelInfoLog(
  severityNumber: SeverityNumber,
  message: string,
  attributes?: Record<string, string | number | boolean>,
  eventName?: string,
): void {
  try {
    const logger = logs.getLogger("unc-errors");
    logger.emit({
      eventName: eventName ?? "info",
      severityNumber,
      severityText: SeverityNumber[severityNumber],
      body: message,
      ...(attributes !== undefined ? { attributes } : {}),
    });
  } catch {
    /* never throw from a logger */
  }
}

/**
 * Snapshot the console methods as the stdout sink. Call it AFTER the timestamp
 * patch and BEFORE HyperDX `initSDK` wraps the console for capture: anything
 * written through {@link writeStdout} then reaches stdout without becoming a
 * second exported log row next to the OTel record its caller already emitted.
 * First call wins; later calls (another module copy, a reload) are no-ops.
 */
export function snapshotStdoutConsole(): void {
  const state = sharedState();
  if (state.stdoutSinks !== null) return;
  const sinks = {} as Record<ConsoleMethod, ConsoleWrite>;
  for (const method of CONSOLE_METHODS) sinks[method] = console[method].bind(console);
  state.stdoutSinks = sinks;
}

/**
 * Write a line to stdout below the console capture and below our own
 * `console.error` wrapper. Use it for the stdout copy of a record that was
 * already emitted to OTel. Falls back to the current console method when no
 * snapshot exists (unit tests, very early boot).
 */
export function writeStdout(method: ConsoleMethod, ...args: ConsoleArgs): void {
  const sink = sharedState().stdoutSinks?.[method];
  if (sink) sink(...args);
  else console[method](...args);
}

/** One-line text of a console call, error args rendered with stack and cause. */
export function renderConsoleLine(args: ConsoleArgs): string {
  try {
    return format(...args.map((arg) => describeErrorForLog(arg)));
  } catch {
    return "[unrenderable console line]";
  }
}

/**
 * Record on OTel via {@link recordErrorOnTelemetry} AND write the stdout copy
 * through {@link writeStdout}. Use for process-level error paths where stdout
 * is the only visible surface if telemetry is broken.
 */
export function recordErrorEverywhere(err: ErrorInput, eventName?: string): void {
  const prefix = eventName ? `[${eventName}]` : "[error]";
  const errObj = recordErrorOnTelemetry(err, eventName, {
    body: renderConsoleLine([prefix, err]),
  });
  writeStdout("error", prefix, errObj);
}

/**
 * Idempotently attach `uncaughtException` + `unhandledRejection` listeners
 * that route the error into OTel + stderr.
 *
 * `exitAfterRecording` (default `true`) re-emulates Node's default behaviour:
 * after logging, the process is terminated. This matters because adding any
 * `uncaughtException` listener suppresses Node's built-in exit, leaving the
 * process in a corrupted state. Set to `false` ONLY when another handler
 * (e.g. HyperDX's `experimentalExceptionCapture`) owns process termination —
 * a listener here that lacks the `_hdxErrorHandler: true` marker is counted
 * by HyperDX as a "user listener" and defeats its own exit logic. The safe
 * pairing is: with HyperDX enabled, DON'T install ours; without HyperDX,
 * install with `exitAfterRecording: true`.
 */
export function installProcessErrorHandlers(opts?: { exitAfterRecording?: boolean }): void {
  const state = sharedState();
  if (state.processHandlersInstalled) return;
  state.processHandlersInstalled = true;
  const shouldExit = opts?.exitAfterRecording ?? true;
  process.on("uncaughtException", (err: Error) => {
    recordErrorEverywhere(err, "uncaughtException");
    if (shouldExit) {
      // Defer one tick so the log/span exporters' SimpleSpanProcessor has a
      // chance to flush (it's synchronous for the in-memory compact exporter
      // we use in dev; this is defensive).
      setImmediate(() => {
        process.exit(1);
      });
    }
  });
  process.on("unhandledRejection", (reason) => {
    // `reason` is typed `unknown` by @types/node; normalizeError handles all
    // shapes (Error, string, primitive, error-like object, null/undefined).
    recordErrorEverywhere(reason as ErrorInput, "unhandledRejection");
    if (shouldExit) {
      setImmediate(() => {
        process.exit(1);
      });
    }
  });
}

/**
 * Idempotently route Node `DeprecationWarning`s to OTel.
 *
 * The one that matters here is pg's "Calling client.query() when the client is
 * already executing a query": it means something scheduled concurrent queries
 * on ONE connection, which pg@9 removes. `util.deprecate` captures the stack at
 * the deprecated call, so `warning.stack` names the offending path, which the
 * bare stderr line does not. Node prints the warning itself and keeps doing so
 * when a listener is attached, so this records to telemetry only rather than
 * writing a second stderr copy.
 *
 * Unlike `installProcessErrorHandlers`, this is safe in the HyperDX branch: the
 * `warning` event has no part in HyperDX's exit logic.
 */
export function installDeprecationWarningCapture(): void {
  const state = sharedState();
  if (state.deprecationCaptureInstalled) return;
  state.deprecationCaptureInstalled = true;
  process.on("warning", (warning: Error) => {
    if (warning.name !== "DeprecationWarning") return;
    recordErrorOnTelemetry(warning, "process.deprecation");
  });
}

/**
 * Idempotently wrap `console.error` so a call carrying an error-like argument
 * becomes exactly ONE OTel log record (active-span exception event + record
 * whose body is the whole rendered line), plus a stdout copy written below the
 * HyperDX console capture. A call without an error argument is forwarded to
 * the previous chain unchanged, where the capture exports it once.
 *
 * This catches Next.js's prod log of Server-Components render errors: Next
 * calls `console.error(error)` with `error.digest` set, and the helper picks
 * that up into the active RSC render span.
 */
export function wrapConsoleErrorWithErrorCapture(): void {
  const state = sharedState();
  if (state.consoleErrorWrapped) return;
  state.consoleErrorWrapped = true;
  // Without an earlier snapshot (local dev, tests) the pre-wrap chain is the
  // stdout sink: there is no capture below it to bypass.
  snapshotStdoutConsole();
  const previous = console.error.bind(console);
  console.error = (...args: ConsoleArgs): void => {
    // `arg` is `any` from console.error's lib type; isErrorLike accepts the
    // ErrorInput union (Error, error-like object with digest, or with
    // name+message+stack — covers Next.js RSC errors and pg-style errors).
    const errorArg = args.find((arg) => isErrorLike(arg as ErrorInput)) as ErrorInput | undefined;
    if (errorArg === undefined) {
      previous(...args);
      return;
    }
    recordErrorOnTelemetry(errorArg, undefined, { body: renderConsoleLine(args) });
    writeStdout("error", ...args);
  };
}

/** Test-only: reset the process-wide sink snapshot and idempotency flags. */
export function __resetOtelErrorsStateForTests(): void {
  const state = sharedState();
  state.stdoutSinks = null;
  state.consoleErrorWrapped = false;
  state.processHandlersInstalled = false;
  state.deprecationCaptureInstalled = false;
}
