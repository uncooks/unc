/**
 * `console.warn("...", err)` must reach the log store with the message intact.
 *
 * It did not: `Error.message` and `Error.stack` are own NON-ENUMERABLE
 * properties, so the `JSON.stringify` in the log pipeline rendered every
 * `McpToolError` as `{"name":"McpToolError"}`. Diagnosing this failure
 * reconstructing the cause from unrelated `[runtime-ws] connected` timestamps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import {
  __resetConsoleErrorSerializationForTests,
  describeErrorForLog,
  patchConsoleErrorSerialization,
} from "@/server/logging/console-errors";
import {
  __resetOtelErrorsStateForTests,
  wrapConsoleErrorWithErrorCapture,
} from "@/server/logging/otel-errors";
import { McpToolError } from "@/server/engine/delivery";

/* eslint-disable @typescript-eslint/no-restricted-types --
   These specs feed the formatter the shapes it exists to survive: circular
   objects, throwing getters, and a Proxy that refuses every read. `unknown` is
   what a console argument actually is. */
type Logged = unknown;

const original = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
  debug: console.debug,
};

let sink: Logged[][] = [];

/** Stand in for whatever wraps console downstream — HyperDX's capture in
 * production, a plain recorder here. Installed BEFORE the patch so the patch
 * wraps it, exactly as `server/tracing/sdk.ts` orders them. */
function installSink(): void {
  sink = [];
  const record = (...args: Logged[]): void => {
    sink.push(args);
  };
  console.log = record;
  console.info = record;
  console.warn = record;
  console.error = record;
  console.debug = record;
  __resetConsoleErrorSerializationForTests();
  patchConsoleErrorSerialization();
}

beforeEach(() => {
  __resetOtelErrorsStateForTests();
});

afterEach(() => {
  Object.assign(console, original);
  __resetConsoleErrorSerializationForTests();
  __resetOtelErrorsStateForTests();
  vi.restoreAllMocks();
});

describe("console error serialisation", () => {
  it("keeps an McpToolError's message through the wrapper and through JSON.stringify", () => {
    installSink();
    const message = "Task is pinned to runtime vm-1 which is currently disconnected";

    console.warn("[lifecycle] tryAutoRespawn agent 1726:", new McpToolError(message));

    expect(sink).toHaveLength(1);
    const [prefix, rendered] = sink[0] ?? [];
    expect(prefix).toBe("[lifecycle] tryAutoRespawn agent 1726:");
    expect(rendered).toBeTypeOf("string");
    expect(rendered).toContain("McpToolError");
    expect(rendered).toContain(message);
    // The regression itself: what the log store actually persisted.
    expect(JSON.stringify(rendered)).toContain(message);
  });

  it("names which failure occurred, so two McpToolErrors no longer look alike", () => {
    const pinned = describeErrorForLog(new McpToolError("Pinned runtime no longer exists"));
    const adapter = describeErrorForLog(new McpToolError('adapter "codex" is not available'));
    expect(pinned).not.toEqual(adapter);
    expect(JSON.stringify(pinned)).toContain("no longer exists");
    expect(JSON.stringify(adapter)).toContain("codex");
  });

  it("carries the cause chain", () => {
    const rendered = describeErrorForLog(
      new Error("spawn failed", { cause: new McpToolError("No connected runtime") }),
    );
    expect(rendered).toContain("spawn failed");
    expect(rendered).toContain("caused by: McpToolError: No connected runtime");
  });

  it("renders every AggregateError child with its own cause chain, once", () => {
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
    const first = new Error("Failed query", { cause: deadlock });
    const second = new Error("task 1 not found");
    const nested = new AggregateError([first, second], "phases failed", { cause: first });
    const rendered = describeErrorForLog(new AggregateError([nested], "sweep failed"));
    if (typeof rendered !== "string") throw new Error("Expected rendered text");
    expect(rendered).toContain("sweep failed");
    expect(rendered).toContain("aggregated error 1: AggregateError: phases failed");
    expect(rendered).toContain("caused by: Error: Failed query");
    expect(rendered).toContain("deadlock detected");
    expect(rendered).toContain("aggregated error 2: Error: task 1 not found");
    expect(rendered.split("Failed query")).toHaveLength(2);
  });

  it("survives a circular extra, a BigInt and a throwing getter", () => {
    const details: Record<string, Logged> = { attempt: 3, size: BigInt("9007199254740993") };
    details.self = details;
    const error = new Error("boom") as Error & { details: Logged };
    error.details = details;
    Object.defineProperty(error, "hostile", {
      enumerable: true,
      get() {
        throw new Error("do not read me");
      },
    });

    installSink();
    expect(() => {
      console.error("[signals] failed:", error);
    }).not.toThrow();

    const rendered = sink[0]?.[1];
    expect(rendered).toBeTypeOf("string");
    expect(rendered).toContain("boom");
    expect(rendered).toContain("[Circular]");
    expect(rendered).toContain("9007199254740993n");
    expect(rendered).toContain("[unreadable]");
    expect(() => JSON.stringify(rendered)).not.toThrow();
  });

  it("bounds a deeply nested extra instead of walking it forever", () => {
    const deep: Record<string, Logged> = {};
    let node = deep;
    for (let i = 0; i < 50; i += 1) {
      const next: Record<string, Logged> = {};
      node.next = next;
      node = next;
    }
    const error = new Error("deep") as Error & { details: Logged };
    error.details = deep;
    const rendered = describeErrorForLog(error);
    expect(rendered).toContain("[Truncated]");
    expect(String(rendered).length).toBeLessThan(16_400);
  });

  it("logs a hostile object rather than dropping the line", () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("no reads");
        },
        ownKeys() {
          throw new Error("no keys");
        },
      },
    );
    installSink();
    expect(() => {
      console.warn("[sweep] odd value:", hostile);
    }).not.toThrow();
    expect(sink).toHaveLength(1);
  });

  it("passes non-error arguments through untouched", () => {
    installSink();
    const plain = { taskId: "t1", attempts: 2 };
    console.log("[scheduler] tick", 7, plain, null, undefined);
    expect(sink[0]).toEqual(["[scheduler] tick", 7, plain, null, undefined]);
    expect(sink[0]?.[2]).toBe(plain);
  });

  it("still hands a real Error to the OTel capture wrapper installed above it", () => {
    const recorded: Error[] = [];
    const span = {
      spanContext: () => ({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 1 }),
      setAttribute: () => span,
      setAttributes: () => span,
      addEvent: () => span,
      addLink: () => span,
      addLinks: () => span,
      setStatus: () => span,
      updateName: () => span,
      end: () => undefined,
      isRecording: () => true,
      recordException: (error: Error) => {
        recorded.push(error);
      },
    } as unknown as Span;
    vi.spyOn(trace, "getActiveSpan").mockReturnValue(span);

    installSink();
    // Installed last, so it is the OUTERMOST wrapper and sees the raw Error —
    // the ordering `server/tracing/sdk.ts` depends on.
    wrapConsoleErrorWithErrorCapture();

    const error = new McpToolError("Selected runtime is not connected");
    console.error("[runtime-ws]", error);

    expect(recorded).toEqual([error]);
    expect(recorded[0]).toBeInstanceOf(Error);
    expect(sink[0]?.[1]).toContain("Selected runtime is not connected");
    expect(SpanStatusCode.ERROR).toBeDefined();
  });
});
