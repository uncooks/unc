/* eslint-disable @typescript-eslint/no-restricted-types --
   `asError` and `describeErrorForAgent` take caught values, whose shape is
   unknown until narrowed; the db/error helpers they lean on carry the same note. */
import { context, trace, SpanStatusCode, type Attributes, type Span } from "@opentelemetry/api";
import pkg from "../../package.json";
import { describeDbError, dbErrorAttributes, formatDbErrorCause } from "./db/error";
import { emitErrorLogRecord, renderConsoleLine, writeStdout } from "./logging/otel-errors";
import { publicErrorMessage } from "./public-error";

const tracer = trace.getTracer("unc-control-plane", pkg.version);

export { tracer };
export type { Span };

/**
 * Run `fn` inside a new span. A thrown error is recorded on the span and
 * re-thrown without being logged: whoever handles it decides whether it is an
 * expected refusal or a failure worth an ERROR record.
 * The span is passed to `fn` so callers can add attributes or events mid-flight.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      recordSpanError(span, err as Error);
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Normalize a caught value to an `Error` so span and log helpers can walk its `cause` chain. */
export function asError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === "string") return new Error(err);
  const message =
    typeof err === "object" &&
    err !== null &&
    typeof (err as { message?: unknown }).message === "string"
      ? (err as { message: string }).message
      : "error";
  return new Error(message, { cause: err });
}

/**
 * Public failure copy for partial tool results. Callers record the original
 * exception separately through the logging and tracing helpers.
 */
export function describeErrorForAgent(err: unknown): string {
  return publicErrorMessage(err);
}

type RecordableError = Error | { message?: string } | string;

function toError(err: RecordableError): Error {
  return err instanceof Error
    ? err
    : typeof err === "string"
      ? new Error(err)
      : new Error(err.message ?? "error");
}

/**
 * Mark a span failed: ERROR status, exception event and the Postgres cause
 * drizzle hides behind `Failed query:` as span attributes. Writes no log. Use
 * where the error keeps propagating (re-throw, promise reject) and the code
 * that finally handles it owns the log decision.
 */
export function recordSpanError(span: Span, err: RecordableError, message?: string): Error {
  const errObj = toError(err);
  span.setStatus({ code: SpanStatusCode.ERROR, message: message ?? errObj.message });
  span.recordException(errObj);
  const cause = describeDbError(err);
  if (cause) span.setAttributes(dbErrorAttributes(cause));
  return errObj;
}

/**
 * {@link recordSpanError} plus exactly one ERROR log record correlated with
 * `span`, and its stdout copy. Use where an unexpected failure ends: it is
 * handled here and nobody else will log it.
 */
export function recordError(span: Span, err: RecordableError, message?: string): void {
  const errObj = recordSpanError(span, err, message);
  const causeLine = formatDbErrorCause(describeDbError(err));
  const line = `[${span.spanContext().traceId}] ${message ?? errObj.message}${causeLine ? ` — ${causeLine}` : ""}`;
  emitErrorLogRecord(err instanceof Error ? err : errObj, {
    body: renderConsoleLine([line, errObj]),
    context: trace.setSpan(context.active(), span),
  });
  writeStdout("error", line, errObj);
}

/**
 * Record an expected refusal (4xx-style: auth rejected, agent-facing tool
 * refusal, inaccessible resource) on a span. Adds a `rejection` event and
 * `rejection.reason`; leaves the span status UNSET and writes no log.
 */
export function recordRejection(span: Span, reason: string, attributes: Attributes = {}): void {
  const attrs: Attributes = { "rejection.reason": reason, ...attributes };
  span.setAttributes(attrs);
  span.addEvent("rejection", attrs);
}
