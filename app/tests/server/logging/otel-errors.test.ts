import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";
import { SeverityNumber, logs, type Logger, type LogRecord } from "@opentelemetry/api-logs";
import type { ConsoleArgs } from "@/server/logging/console-args";
import {
  __resetOtelErrorsStateForTests,
  emitOtelInfoLog,
  installDeprecationWarningCapture,
  installProcessErrorHandlers,
  recordErrorEverywhere,
  recordErrorOnTelemetry,
  snapshotStdoutConsole,
  wrapConsoleErrorWithErrorCapture,
  writeStdout,
} from "@/server/logging/otel-errors";

// ---------------------------------------------------------------------------
// Minimal mock active-span. We stub `trace.getActiveSpan()` to return one so
// the helper's recordException/setStatus calls land on something observable.
// ---------------------------------------------------------------------------

interface MockSpan extends Span {
  __recordedExceptions: Error[];
  __statuses: { code: SpanStatusCode; message?: string }[];
  __attributes: Attributes;
}

function makeMockSpan(): MockSpan {
  const recordedExceptions: Error[] = [];
  const statuses: { code: SpanStatusCode; message?: string }[] = [];
  const attributes: Attributes = {};
  const span = {
    __recordedExceptions: recordedExceptions,
    __statuses: statuses,
    __attributes: attributes,
    spanContext: () => ({
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      traceFlags: 1,
    }),
    setAttribute: () => span,
    setAttributes: (a: Attributes) => {
      Object.assign(attributes, a);
      return span;
    },
    addEvent: () => span,
    addLink: () => span,
    addLinks: () => span,
    setStatus: (s: { code: SpanStatusCode; message?: string }) => {
      statuses.push(s);
      return span;
    },
    updateName: () => span,
    end: () => undefined,
    isRecording: () => true,
    recordException: (e: Error) => {
      recordedExceptions.push(e);
    },
  };
  // Span is a structural interface; the ad-hoc literal above implements the
  // surface our helper actually calls. Cast through the runtime-typed Span.
  return span;
}

let activeSpan: MockSpan | null = null;

beforeEach(() => {
  __resetOtelErrorsStateForTests();
  activeSpan = makeMockSpan();
  vi.spyOn(trace, "getActiveSpan").mockImplementation(() => activeSpan ?? undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("recordErrorOnTelemetry", () => {
  it("records the error on the active span as an exception event + ERROR status", () => {
    const err = new Error("boom");
    recordErrorOnTelemetry(err);
    expect(activeSpan?.__recordedExceptions).toEqual([err]);
    expect(activeSpan?.__statuses).toEqual([{ code: SpanStatusCode.ERROR, message: "boom" }]);
  });

  it("does not throw when there is no active span", () => {
    activeSpan = null;
    expect(() => recordErrorOnTelemetry(new Error("orphan"))).not.toThrow();
  });

  it("normalizes non-Error throws into Errors", () => {
    recordErrorOnTelemetry("string-thrown");
    const e = activeSpan?.__recordedExceptions[0];
    expect(e).toBeInstanceOf(Error);
    expect(e?.message).toBe("string-thrown");
  });

  it("emits an OTel log record carrying exception.message, type, stack, and error.digest", () => {
    const emitted: LogRecord[] = [];
    const mockLogger: Logger = {
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    };
    vi.spyOn(logs, "getLogger").mockReturnValue(mockLogger);

    const err = new Error("rsc-render-failed") as Error & { digest?: string };
    err.digest = "abc123";
    recordErrorOnTelemetry(err, "AppRender.renderToReadableStream");

    expect(emitted).toHaveLength(1);
    const rec = emitted[0];
    expect(rec).toBeDefined();
    expect(rec?.severityNumber).toBe(SeverityNumber.ERROR);
    expect(rec?.eventName).toBe("AppRender.renderToReadableStream");
    expect(rec?.attributes).toMatchObject({
      "exception.type": "Error",
      "exception.message": "rsc-render-failed",
      "error.digest": "abc123",
    });
    expect(rec?.attributes?.["exception.stacktrace"]).toBeTypeOf("string");
  });

  it("surfaces the underlying pg cause (drizzle `Failed query:` wrapper) on the span + log record", () => {
    const emitted: LogRecord[] = [];
    const mockLogger: Logger = {
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    };
    vi.spyOn(logs, "getLogger").mockReturnValue(mockLogger);

    // Drizzle wraps the SQL in `Failed query:` and hangs the real pg error off
    // `.cause` — the helper must dig the diagnostic fields out of the cause.
    const wrapped = new Error('Failed query: insert into "memory_chunk_neighbors" ...') as Error & {
      cause?: object;
    };
    wrapped.cause = {
      name: "error",
      severity: "ERROR",
      message: "deadlock detected",
      code: "40P01",
      detail: "Process 1 waits for ShareLock on transaction 2.",
      constraint: "memory_chunk_neighbors_chunk_id_fkey",
      table: "memory_chunk_neighbors",
    };

    recordErrorOnTelemetry(wrapped, "memory.graph.rebuild");

    expect(activeSpan?.__attributes).toMatchObject({
      "db.error.code": "40P01",
      "db.error.message": "deadlock detected",
      "db.error.constraint": "memory_chunk_neighbors_chunk_id_fkey",
      "db.error.table": "memory_chunk_neighbors",
    });
    expect(emitted[0]?.attributes).toMatchObject({
      "db.error.code": "40P01",
      "db.error.detail": "Process 1 waits for ShareLock on transaction 2.",
    });
  });
});

describe("recordErrorEverywhere", () => {
  it("forwards through to recordErrorOnTelemetry so the active span sees the error", () => {
    // The stderr side-effect is intentionally not asserted here: the helper
    // snapshots `console.error` at module load, before Vitest's test-runner
    // can intercept it, so a `process.stderr.write` spy cannot observe the
    // final write reliably. The telemetry path is the part we depend on for
    // diagnosing prod issues — verify that.
    recordErrorEverywhere(new Error("everywhere-path"), "uncaughtException");
    const recorded = activeSpan?.__recordedExceptions[0];
    expect(recorded).toBeInstanceOf(Error);
    expect(recorded?.message).toBe("everywhere-path");
  });

  it("does not throw when there is no active span and no logger provider", () => {
    activeSpan = null;
    expect(() => {
      recordErrorEverywhere("string-reason", "unhandledRejection");
    }).not.toThrow();
  });
});

describe("wrapConsoleErrorWithErrorCapture", () => {
  it("forwards Error args to recordErrorOnTelemetry and still calls the previous console.error", () => {
    const previousCalls: ConsoleArgs[] = [];
    const previous = console.error.bind(console);
    console.error = (...args: ConsoleArgs) => {
      previousCalls.push(args);
      // Don't actually write to stderr during the test.
    };

    try {
      wrapConsoleErrorWithErrorCapture();
      const err = new Error("from-console");
      console.error(err);
      // Active span should have received the exception.
      expect(activeSpan?.__recordedExceptions).toEqual([err]);
      // Previous chain should still have received the call.
      expect(previousCalls).toHaveLength(1);
      expect(previousCalls[0]).toEqual([err]);
    } finally {
      // Best-effort restore: tests are isolated per file (vitest forks), but
      // be a good citizen.
      console.error = previous;
    }
  });

  it("an Error arg becomes one OTel record with the whole line as body, written below the capture", () => {
    const emitted: LogRecord[] = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    });
    const below = vi.fn();
    const previous = console.error.bind(console);
    console.error = below;
    try {
      snapshotStdoutConsole();
      // HyperDX capture sits between the snapshot and our wrapper.
      const capture = vi.fn();
      console.error = (...args: ConsoleArgs) => {
        capture(...args);
        below(...args);
      };
      wrapConsoleErrorWithErrorCapture();

      const err = new Error("sweep exploded");
      console.error("[worktree-sweep] sweep failed", err);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.body).toContain("[worktree-sweep] sweep failed");
      expect(emitted[0]?.body).toContain("sweep exploded");
      expect(capture).not.toHaveBeenCalled();
      expect(below).toHaveBeenCalledWith("[worktree-sweep] sweep failed", err);

      console.error("plain line");
      expect(capture).toHaveBeenCalledWith("plain line");
      expect(emitted).toHaveLength(1);
    } finally {
      console.error = previous;
    }
  });

  it("does NOT forward when no Error arg is present", () => {
    const previous = console.error.bind(console);
    console.error = () => {
      /* no-op */
    };

    try {
      wrapConsoleErrorWithErrorCapture();
      console.error("just a string", 42);
      expect(activeSpan?.__recordedExceptions).toEqual([]);
    } finally {
      console.error = previous;
    }
  });

  it("is idempotent — calling twice does not double-wrap", () => {
    const previous = console.error.bind(console);
    const inner = vi.fn();
    console.error = inner;

    try {
      wrapConsoleErrorWithErrorCapture();
      wrapConsoleErrorWithErrorCapture();
      console.error("once");
      // If double-wrapped, inner would be called twice; once means single wrap.
      expect(inner).toHaveBeenCalledTimes(1);
    } finally {
      console.error = previous;
    }
  });

  it("detects Next.js-style error objects with digest (non-Error instances)", () => {
    const previous = console.error.bind(console);
    console.error = () => {
      /* no-op */
    };
    try {
      wrapConsoleErrorWithErrorCapture();
      // A plain object with `digest` — what Next.js attaches to RSC errors;
      // the runtime Error class isn't always reachable across realms.
      const nextLike = {
        digest: "abc123",
        message: "rsc-render-failed",
        name: "Error",
        stack: "Error: rsc-render-failed\n    at foo (bar.js:1)",
      };
      console.error("[error]", nextLike);
      const recorded = activeSpan?.__recordedExceptions[0];
      expect(recorded).toBeDefined();
      expect(recorded?.message).toBe("rsc-render-failed");
      // The digest should propagate onto the normalized Error.
      expect((recorded as Error & { digest?: string }).digest).toBe("abc123");
    } finally {
      console.error = previous;
    }
  });

  it("detects pg-style error objects (name + message + stack, no Error instance)", () => {
    const previous = console.error.bind(console);
    console.error = () => {
      /* no-op */
    };
    try {
      wrapConsoleErrorWithErrorCapture();
      const pgLike = {
        name: "DatabaseError",
        message: "connection terminated unexpectedly",
        stack: "DatabaseError: connection terminated unexpectedly\n    at pg.js:42",
        code: "57P01",
      };
      console.error("INTERNAL_SERVER_ERROR", pgLike);
      const recorded = activeSpan?.__recordedExceptions[0];
      expect(recorded).toBeDefined();
      expect(recorded?.message).toBe("connection terminated unexpectedly");
      expect(recorded?.name).toBe("DatabaseError");
    } finally {
      console.error = previous;
    }
  });
});

describe("writeStdout", () => {
  it("bypasses the installed console.error wrapper so a follow-up Error arg does NOT double-record", () => {
    const stderrCalls: ConsoleArgs[] = [];
    const previous = console.error.bind(console);
    console.error = (...args: ConsoleArgs) => {
      stderrCalls.push(args);
    };

    try {
      // Install the wrapper — snapshots the spy above as the stdout sink.
      wrapConsoleErrorWithErrorCapture();

      // The better-auth-logger pattern: explicit telemetry first, then the
      // stdout copy without re-entering the wrapper.
      const err = new Error("auth-failure");
      recordErrorOnTelemetry(err, "better-auth:error");
      writeStdout("error", "[better-auth:error] something bad", err);

      expect(activeSpan?.__recordedExceptions).toEqual([err]);
      expect(stderrCalls).toEqual([["[better-auth:error] something bad", err]]);
    } finally {
      console.error = previous;
    }
  });

  it("writes below a console capture installed after the snapshot", () => {
    const below = { warn: vi.fn(), error: vi.fn() };
    const previousWarn = console.warn.bind(console);
    const previousError = console.error.bind(console);
    console.warn = below.warn;
    console.error = below.error;
    const capture = vi.fn();
    try {
      snapshotStdoutConsole();
      // What HyperDX `initSDK` does: wrap every console method for export.
      console.warn = (...args: ConsoleArgs) => {
        capture("warn", ...args);
        below.warn(...args);
      };
      writeStdout("warn", "[state] line");
      expect(capture).not.toHaveBeenCalled();
      expect(below.warn).toHaveBeenCalledWith("[state] line");
    } finally {
      console.warn = previousWarn;
      console.error = previousError;
    }
  });
});

describe("process-wide state across module copies", () => {
  it("a second module instance reuses the first snapshot and install flags", async () => {
    const below = vi.fn();
    const previous = console.error.bind(console);
    console.error = below;
    const capture = vi.fn();
    try {
      snapshotStdoutConsole();
      wrapConsoleErrorWithErrorCapture();
      const wrapped = console.error;
      // Capture installed on top of everything, as HyperDX does.
      console.error = (...args: ConsoleArgs) => {
        capture(...args);
        wrapped(...args);
      };
      const withCapture = console.error;

      // A bundled copy of the module: fresh module scope, same process.
      vi.resetModules();
      const second = await import("@/server/logging/otel-errors");
      expect(second.writeStdout).not.toBe(writeStdout);

      second.snapshotStdoutConsole();
      second.wrapConsoleErrorWithErrorCapture();
      expect(console.error).toBe(withCapture);

      const err = new Error("from-bundle");
      second.recordErrorEverywhere(err, "uncaughtException");
      second.writeStdout("error", "[x] mirror", err);

      expect(capture).not.toHaveBeenCalled();
      expect(activeSpan?.__recordedExceptions).toEqual([err]);
      expect(below).toHaveBeenCalledWith("[uncaughtException]", err);
      expect(below).toHaveBeenCalledWith("[x] mirror", err);
    } finally {
      console.error = previous;
    }
  });
});

describe("emitOtelInfoLog", () => {
  it("emits a log record with the given severity and message; does NOT touch the active span", () => {
    const emitted: LogRecord[] = [];
    const mockLogger: Logger = {
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    };
    vi.spyOn(logs, "getLogger").mockReturnValue(mockLogger);

    emitOtelInfoLog(
      SeverityNumber.INFO,
      "starting session refresh",
      { user: "u1" },
      "better-auth:info",
    );

    expect(emitted).toHaveLength(1);
    const rec = emitted[0];
    expect(rec?.severityNumber).toBe(SeverityNumber.INFO);
    expect(rec?.eventName).toBe("better-auth:info");
    expect(rec?.body).toBe("starting session refresh");
    expect(rec?.attributes).toMatchObject({ user: "u1" });

    // Active span is untouched — this is an info log, not an error.
    expect(activeSpan?.__recordedExceptions).toEqual([]);
    expect(activeSpan?.__statuses).toEqual([]);
  });
});

describe("installProcessErrorHandlers", () => {
  it("is idempotent — does not register duplicate listeners on repeat calls", () => {
    const before = process.listenerCount("uncaughtException");
    installProcessErrorHandlers({ exitAfterRecording: false });
    const afterFirst = process.listenerCount("uncaughtException");
    installProcessErrorHandlers({ exitAfterRecording: false });
    const afterSecond = process.listenerCount("uncaughtException");
    expect(afterFirst - before).toBe(1);
    expect(afterSecond - afterFirst).toBe(0);

    // Clean up the listeners we just attached so we don't leak across files.
    const listeners = process.listeners("uncaughtException");
    const added = listeners[listeners.length - 1];
    if (added) process.removeListener("uncaughtException", added);
    const rejListeners = process.listeners("unhandledRejection");
    const addedRej = rejListeners[rejListeners.length - 1];
    if (addedRej) process.removeListener("unhandledRejection", addedRej);
  });

  it("calls process.exit(1) after recording when exitAfterRecording is true (default)", async () => {
    // Stub process.exit to record the call without terminating the test runner.
    // Returning `undefined as never` keeps the void semantics; we deliberately
    // do NOT throw because the call happens inside a setImmediate, where a
    // throw would surface as an unhandled exception and fail the file.
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      /* swallow */
    }) as never);

    try {
      installProcessErrorHandlers(); // default exitAfterRecording: true
      const listeners = process.listeners("uncaughtException");
      const ours = listeners[listeners.length - 1];
      expect(ours).toBeDefined();
      ours?.(new Error("from-uncaught"), "uncaughtException");
      // Wait two setImmediate ticks: our handler schedules one, we schedule
      // ours after to observe the spy AFTER the handler's exit call fired.
      await new Promise<void>((resolve) => {
        setImmediate(() => {
          resolve();
        });
      });

      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      // Clean up listeners so they don't leak.
      const listeners = process.listeners("uncaughtException");
      const ours = listeners[listeners.length - 1];
      if (ours) process.removeListener("uncaughtException", ours);
      const rej = process.listeners("unhandledRejection");
      const lastRej = rej[rej.length - 1];
      if (lastRej) process.removeListener("unhandledRejection", lastRej);
      exitSpy.mockRestore();
    }
  });
});

describe("installDeprecationWarningCapture", () => {
  const cleanup: ((warning: Error) => void)[] = [];
  afterEach(() => {
    for (const listener of cleanup.splice(0)) process.removeListener("warning", listener);
  });

  const attach = (): void => {
    const before = process.listeners("warning");
    installDeprecationWarningCapture();
    for (const listener of process.listeners("warning")) {
      if (!before.includes(listener)) cleanup.push(listener);
    }
  };

  it("records a DeprecationWarning with its stack, and leaves other warnings alone", () => {
    const emitted: LogRecord[] = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    });
    attach();

    // The shape pg emits through util.deprecate: the stack is the whole point,
    // because the printed line alone never says which code path queued the
    // second query.
    const deprecation = new Error(
      "Calling client.query() when the client is already executing a query is deprecated",
    );
    deprecation.name = "DeprecationWarning";
    process.emit("warning", deprecation);

    expect(activeSpan?.__recordedExceptions).toEqual([deprecation]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.attributes?.["exception.stacktrace"]).toBe(deprecation.stack);

    const other = new Error("ExperimentalWarning: something else");
    other.name = "ExperimentalWarning";
    process.emit("warning", other);
    expect(activeSpan?.__recordedExceptions).toEqual([deprecation]);
  });

  it("is idempotent, so an instrumentation reload cannot multiply listeners", () => {
    const before = process.listenerCount("warning");
    attach();
    const afterFirst = process.listenerCount("warning");
    attach();
    expect(afterFirst - before).toBe(1);
    expect(process.listenerCount("warning") - afterFirst).toBe(0);
  });
});

describe("interaction between wrapper and recordErrorEverywhere", () => {
  it("recordErrorEverywhere does NOT re-enter the console.error wrapper (no recursion / double-record)", () => {
    // Replace console.error with a baseline spy so we can observe stderr sink.
    const baselineCalls: ConsoleArgs[] = [];
    const previous = console.error.bind(console);
    console.error = (...args: ConsoleArgs) => {
      baselineCalls.push(args);
    };

    try {
      // Install the wrapper — it snapshots the baseline spy as the stdout sink.
      wrapConsoleErrorWithErrorCapture();

      // Now call recordErrorEverywhere. It should write to the snapshot
      // (the baseline spy) NOT to the wrapped console.error (which would
      // call recordErrorOnTelemetry AGAIN, doubling the span exception).
      const err = new Error("once-only");
      recordErrorEverywhere(err, "uncaughtException");

      // Active span saw the error exactly once (no recursion through wrapper).
      expect(activeSpan?.__recordedExceptions).toEqual([err]);
      // Baseline (snapshot) sink received the write.
      expect(baselineCalls.length).toBeGreaterThanOrEqual(1);
    } finally {
      console.error = previous;
    }
  });
});

describe("Better Auth OAuth log sanitization", () => {
  it("drops nested OAuth credentials before rendering, exception recording and stdout", async () => {
    const { logBetterAuth } = await import("@/server/auth/auth-logger");
    const emitted: LogRecord[] = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      enabled: () => true,
      emit: (record) => {
        emitted.push(record);
      },
    });
    const stdout = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const error = Object.assign(
      new Error("OAuth refused https://unc.test/?state=message-state&code=message-code"),
      {
        details: {
          state: "nested-state",
          code: "nested-code",
          nested: [
            { codeVerifier: "nested-verifier", code_verifier: "snake-verifier", allowed: "kept" },
          ],
        },
        cause: Object.assign(new Error("Cause https://unc.test/?code=cause-code"), {
          state: "cause-state",
        }),
      },
    );
    logBetterAuth("error", "Failed to parse state", [error]);
    const exported = JSON.stringify([
      emitted,
      stdout.mock.calls,
      activeSpan?.__recordedExceptions.map((item) => ({
        message: item.message,
        stack: item.stack,
        fields: item,
      })),
    ]);
    for (const secret of [
      "message-state",
      "message-code",
      "nested-state",
      "nested-code",
      "nested-verifier",
      "snake-verifier",
      "cause-code",
      "cause-state",
    ])
      expect(exported).not.toContain(secret);
    expect(exported).toContain("kept");
  });
});
