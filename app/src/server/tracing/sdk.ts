import "./otlp-env-defaults";
import {
  disableParentlessTransactionRoots,
  enableParentlessTransactionRoots,
  sqlAttributionRequestHook,
} from "./sql-attribution";
import { initSDK, shutdown as shutdownHyperdx } from "@hyperdx/node-opentelemetry";
// Explicit filename: the package is external and Node ESM rejects directory imports.
import { Logger as HyperdxOtelLogger } from "@hyperdx/node-opentelemetry/build/src/otel-logger/index.js";
import { NodeSDK, resources } from "@opentelemetry/sdk-node";
import { SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { logs } from "@opentelemetry/api-logs";
import { CompactSpanExporter } from "@/server/tracing/compact-exporter";
import { CompactLogExporter } from "@/server/tracing/compact-log-exporter";
import {
  EmbedTokenRedactingSpanProcessor,
  installEmbedTokenRedactionOnGlobalProvider,
} from "@/server/tracing/redact-embed-token";
import {
  ExpectedContentionSpanProcessor,
  installExpectedContentionOnGlobalProvider,
} from "@/server/tracing/expected-contention";
import { patchConsoleWithTimestamps } from "@/server/logging/timestamps";
import { registerTelemetryFlusher } from "@/server/tracing/flush";
import {
  installDeprecationWarningCapture,
  installProcessErrorHandlers,
  snapshotStdoutConsole,
  wrapConsoleErrorWithErrorCapture,
} from "@/server/logging/otel-errors";
import { patchConsoleErrorSerialization } from "@/server/logging/console-errors";

// One SDK per process. `server.ts` starts it at import time and `register()`
// in `instrumentation.ts` calls it again, which is the start on the `next start`
// path; a module copy in a route bundle must not start a second one.
const g = globalThis as {
  __unc_tracingSdkStarted?: boolean;
  __unc_hyperdxLoggers?: Set<HyperdxOtelLogger>;
};

/**
 * HyperDX's console capture builds its own log provider, unreachable through
 * the SDK's `shutdown`. Each such logger joins this set when it emits its first
 * record, so the exit flush can shut it down too.
 */
function trackHyperdxLoggers(): Set<HyperdxOtelLogger> {
  if (g.__unc_hyperdxLoggers) return g.__unc_hyperdxLoggers;
  const loggers = new Set<HyperdxOtelLogger>();
  g.__unc_hyperdxLoggers = loggers;
  // oxlint-disable-next-line typescript/unbound-method -- The original is re-invoked with the instance's own `this` below.
  const postMessage = HyperdxOtelLogger.prototype.postMessage;
  HyperdxOtelLogger.prototype.postMessage = function trackedPostMessage(
    this: HyperdxOtelLogger,
    ...args: Parameters<HyperdxOtelLogger["postMessage"]>
  ) {
    loggers.add(this);
    postMessage.apply(this, args);
  };
  return loggers;
}

export interface StartTracingSdkOptions {
  /**
   * The caller handles SIGTERM/SIGINT and flushes telemetry itself, so HyperDX
   * must not install its own termination handler. When false, HyperDX's
   * default (and `HDX_NODE_STOP_ON_TERMINATION_SIGNALS`) applies.
   */
  ownsTermination?: boolean;
}

/**
 * Start OpenTelemetry and the console capture around it.
 *
 * Must run before anything requires `pg`. Auto-instrumentation patches a
 * module when it is first required, so a `pg` loaded earlier stays unpatched
 * for the life of the process and no query reaches a trace.
 */
export function startTracingSdk({ ownsTermination = false }: StartTracingSdkOptions = {}): void {
  if (g.__unc_tracingSdkStarted) return;
  g.__unc_tracingSdkStarted = true;

  patchConsoleWithTimestamps();
  // Stdout sink for records that are already exported through OTel. Taken
  // before HyperDX `initSDK` wraps the console for capture, so writing their
  // stdout copy here does not export the same line a second time.
  snapshotStdoutConsole();
  // Both branches: a DeprecationWarning otherwise arrives as one stderr line
  // with no call site (pg's concurrent-query warning is the live example).
  installDeprecationWarningCapture();

  const hyperdxApiKey = process.env.HYPERDX_API_KEY;
  const hyperdxEnabled =
    (process.env.HYPERDX_ENABLED ?? "").toLowerCase() === "true" &&
    typeof hyperdxApiKey === "string" &&
    hyperdxApiKey.length > 0;
  const commitSha = process.env.UNC_COMMIT_SHA;
  const revisionAttributes = commitSha
    ? { "service.version": commitSha, "vcs.ref.head.revision": commitSha }
    : undefined;

  if (hyperdxEnabled) {
    enableParentlessTransactionRoots();
    const consoleLoggers = trackHyperdxLoggers();
    initSDK({
      ...(ownsTermination ? { stopOnTerminationSignals: false } : {}),
      apiKey: hyperdxApiKey,
      service: process.env.SERVICE_NAME ?? "unc-control-plane",
      consoleCapture: true,
      // Installs @hyperdx/instrumentation-exception, which hooks
      // uncaughtException / unhandledRejection AND owns process termination.
      // Default in @hyperdx/node-opentelemetry@0.10.3 is false, which is why
      // unhandled errors never showed up.
      experimentalExceptionCapture: true,
      instrumentations: {
        // Query and pool-acquire spans only inside a request or command span.
        // Background sweepers would otherwise emit a root trace per query.
        // Statements are recorded without their bound values.
        "@opentelemetry/instrumentation-pg": {
          requireParentSpan: true,
          enhancedDatabaseReporting: false,
          requestHook: sqlAttributionRequestHook,
        },
      },
      additionalResourceAttributes: {
        app: "unc-control-plane",
        deploy_env: process.env.DEPLOY_ENV ?? process.env.NODE_ENV,
        ...revisionAttributes,
      },
    });

    // Traces, the SDK log processor and metrics, then the console capture's
    // own providers.
    registerTelemetryFlusher(shutdownHyperdx);
    registerTelemetryFlusher(async () => {
      await Promise.allSettled([...consoleLoggers].map((logger) => logger.shutdown()));
    });

    // Render error arguments to text BEFORE HyperDX's console capture sees
    // them: the capture JSON-stringifies its args, and `Error.message` is
    // non-enumerable, so an unrendered Error arrives as `{"name":"..."}`. This
    // wrapper must be installed AFTER initSDK (so it sits outside the capture)
    // and BEFORE wrapConsoleErrorWithErrorCapture (so that one still receives
    // real Error objects for OTel exception recording).
    patchConsoleErrorSerialization();

    // Wrap console.error so Next.js's prod log of RSC render errors
    // (console.error(err) with err.digest set) lands on the active span as
    // an exception event + an OTel log record. We do NOT install our own
    // uncaughtException/unhandledRejection handlers in this branch: HyperDX's
    // `experimentalExceptionCapture` already owns those paths and would
    // suppress its own process-exit logic if it saw a "user listener" from
    // us (see @hyperdx/instrumentation-exception/onuncaughtexception.js).
    wrapConsoleErrorWithErrorCapture();

    // Retried admission lock contention exports without an ERROR status.
    try {
      installExpectedContentionOnGlobalProvider();
    } catch (error) {
      console.warn(
        `[tracing] expected-contention processor unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // The Slack review embed path carries a capability token. Redact it on
    // every span before HyperDX exports one; without redaction, no tracing.
    try {
      installEmbedTokenRedactionOnGlobalProvider();
    } catch (error) {
      console.error(
        `[tracing] embed token redaction unavailable, stopping HyperDX: ${error instanceof Error ? error.message : String(error)}`,
      );
      disableParentlessTransactionRoots();
      void shutdownHyperdx().catch((shutdownError: Error) => {
        console.error(`[tracing] HyperDX shutdown failed: ${shutdownError.message}`);
      });
    }
    return;
  }

  // Register a base OTel SDK so spans and context propagation work locally
  // even without HyperDX. Compact one-line exporters for dev visibility.
  const sdk = new NodeSDK({
    serviceName: process.env.SERVICE_NAME ?? "unc-control-plane",
    ...(revisionAttributes
      ? {
          resource: resources
            .defaultResource()
            .merge(resources.resourceFromAttributes(revisionAttributes)),
        }
      : {}),
    // Redaction first: the compact exporter prints span attributes to stdout.
    spanProcessors: [
      new EmbedTokenRedactingSpanProcessor(),
      new ExpectedContentionSpanProcessor(),
      new SimpleSpanProcessor(new CompactSpanExporter()),
    ],
  });
  sdk.start();

  // Register a global LoggerProvider so `recordErrorOnTelemetry` produces
  // visible output locally (matches the dev span behaviour).
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: new CompactLogExporter() })],
  });
  logs.setGlobalLoggerProvider(loggerProvider);
  registerTelemetryFlusher(() => sdk.shutdown());
  registerTelemetryFlusher(() => loggerProvider.shutdown());

  // Same ordering as the HyperDX branch: render errors to text inside the
  // OTel-capture wrapper, so stdout and the log exporter both keep the message.
  patchConsoleErrorSerialization();
  wrapConsoleErrorWithErrorCapture();
  // In dev we own process termination, so re-emulate Node's default exit on
  // uncaught (otherwise our recording handler suppresses it).
  installProcessErrorHandlers({ exitAfterRecording: true });
}
