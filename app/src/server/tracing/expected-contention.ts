/**
 * Lock contention a caller retries by design is not a failure. Inside
 * `withExpectedLockContention`, a pg query span that ends with SQLSTATE 55P03
 * (`lock_not_available`: NOWAIT or `lock_timeout`) is exported with status
 * UNSET and `db.expected_contention=true`. Every other pg failure, and any
 * 55P03 outside the flag, keeps its ERROR status. The caller owns the outcome
 * when its retries run out.
 */
import {
  context,
  createContextKey,
  SpanStatusCode,
  type Context,
  type SpanStatus,
} from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { globalSdkTracerProvider, prependSpanProcessor } from "./span-processor-list";

const EXPECTED_LOCK_CONTENTION = createContextKey("unc.expected_lock_contention");
export const EXPECTED_CONTENTION_ATTRIBUTE = "db.expected_contention";
const PG_INSTRUMENTATION_SCOPE = "@opentelemetry/instrumentation-pg";
/** instrumentation-pg records `PostgreSQL error of type '<name>' occurred (code: <SQLSTATE>)`. */
const LOCK_NOT_AVAILABLE_SUFFIX = "(code: 55P03)";

/** Run `fn` where 55P03 on a pg query span is expected contention the caller retries. */
export function withExpectedLockContention<T>(fn: () => Promise<T>): Promise<T> {
  return context.with(context.active().setValue(EXPECTED_LOCK_CONTENTION, true), fn);
}

function isLockNotAvailablePgSpan(span: Span): boolean {
  return (
    span.instrumentationScope.name === PG_INSTRUMENTATION_SCOPE &&
    span.status.code === SpanStatusCode.ERROR &&
    span.events.some(
      (event) =>
        event.name === "exception" &&
        typeof event.attributes?.["exception.message"] === "string" &&
        event.attributes["exception.message"].endsWith(LOCK_NOT_AVAILABLE_SUFFIX),
    )
  );
}

export class ExpectedContentionSpanProcessor implements SpanProcessor {
  private readonly flagged = new WeakSet<Span>();

  onStart(span: Span, parentContext: Context): void {
    if (parentContext.getValue(EXPECTED_LOCK_CONTENTION) === true) this.flagged.add(span);
  }

  onEnding(span: Span): void {
    if (!this.flagged.has(span) || !isLockNotAvailablePgSpan(span)) return;
    // `setStatus` ignores UNSET once a span is ERROR; the SDK span's status is a plain field.
    const writable: { status: SpanStatus } = span;
    writable.status = { code: SpanStatusCode.UNSET };
    span.setAttribute(EXPECTED_CONTENTION_ATTRIBUTE, true);
  }

  onEnd(_span: ReadableSpan): void {
    // Spans are read-only here; the downgrade happened in onEnding.
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}

/** Install into the SDK provider behind the global OTel API proxy (the HyperDX path). */
export function installExpectedContentionOnGlobalProvider(): void {
  prependSpanProcessor(globalSdkTracerProvider(), new ExpectedContentionSpanProcessor());
}
