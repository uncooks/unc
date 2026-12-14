import { sanitizeBetterAuthLogInput } from "./log-sanitizer";
import { SeverityNumber } from "@opentelemetry/api-logs";
import {
  emitOtelInfoLog,
  recordErrorOnTelemetry,
  renderConsoleLine,
  writeStdout,
  type ErrorInput,
} from "@/server/logging/otel-errors";

export type BetterAuthLogLevel = "debug" | "info" | "warn" | "error";

/**
 * Pick the first error-like value out of better-auth log args, or synthesize
 * one from the message. better-auth's default logger writes
 * `console.error(formattedMessage, ...args)`, and its errors are not always
 * `Error` instances (driver errors, thrown strings, plain objects).
 * `recordErrorOnTelemetry` normalizes whatever is found.
 *
 * `args` is declared `ErrorInput[]` because better-auth's `log` signature
 * passes `any[]`; the union covers all the shapes we inspect.
 */
function pickErrorLike(message: string, args: ErrorInput[]): ErrorInput {
  for (const a of args) {
    if (a instanceof Error) return a;
    if (typeof a === "object" && a !== null) {
      if (typeof a.digest === "string") return a;
      if (
        typeof a.name === "string" &&
        typeof a.message === "string" &&
        typeof a.stack === "string"
      ) {
        return a;
      }
    }
  }
  // No error-like value in args: synthesize one carrying the message, with a
  // stack rooted in the better-auth call site.
  return new Error(`[better-auth] ${message}`);
}

const SEVERITY_BY_LEVEL = {
  warn: SeverityNumber.WARN,
  info: SeverityNumber.INFO,
  debug: SeverityNumber.DEBUG,
} as const;

/**
 * better-auth's `logger.log`. Each call is one OTel record plus a stdout copy
 * written below the console capture, so HyperDX exports one row per call.
 *
 * - `error`: an ERROR record with exception.* attributes. The body is the full
 *   rendered line, so a wrapped driver error keeps its cause chain.
 * - `warn`: a WARN record with the rendered line and no exception. better-auth
 *   warns on handled credential refusals ("Invalid password", "User not found").
 * - `info` / `debug`: a record at that severity.
 */
export function logBetterAuth(
  level: BetterAuthLogLevel,
  message: string,
  args: ErrorInput[],
): void {
  message = sanitizeBetterAuthLogInput(message);
  args = args.map(sanitizeBetterAuthLogInput);
  const line = `[better-auth:${level}] ${message}`;
  if (level === "error") {
    recordErrorOnTelemetry(pickErrorLike(message, args), `better-auth:${level}`, {
      body: renderConsoleLine([line, ...args]),
    });
    writeStdout("error", line, ...args);
    return;
  }
  emitOtelInfoLog(
    SEVERITY_BY_LEVEL[level],
    renderConsoleLine([line, ...args]),
    undefined,
    `better-auth:${level}`,
  );
  writeStdout(level === "warn" ? "warn" : "log", line, ...args);
}
