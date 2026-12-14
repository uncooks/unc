import type { ConsoleArgs } from "@/server/logging/console-args";
import { closeToolSchemas } from "@/server/mcp/register-tools";
import { normalizeMcpToolError, isTypedRuntimeCommandError } from "@/server/mcp/tool-errors";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
} from "@/server/runtime/command-errors";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import {
  DevServerStartFailedError,
  DevServerStartTimeoutError,
} from "@/server/runtime/dev-server-waiter";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  __resetOtelErrorsStateForTests,
  recordErrorEverywhere,
} from "@/server/logging/otel-errors";
import { logBetterAuth } from "@/server/auth/auth-logger";
import { logs, type LogRecord } from "@opentelemetry/api-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logTrpcError, publicProcedure, router } from "@/server/trpc/init";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { z } from "zod";
import { InputFieldsError } from "@/server/trpc/input-fields-error";
import { CommandRefusedError } from "@/server/task-state/command-outcome";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  publicErrorMessage,
  publicHttpResponse,
  reportRuntimeDispatchFailure,
} from "@/server/public-error";
import { TRPCError } from "@trpc/server";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { inspect } from "node:util";
import { createTestDatabase, destroyTestDatabase } from "../../helpers/db";
import { dbErrorLogText } from "@/server/db/error";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { recordError, recordRejection, recordSpanError, withSpan } from "@/server/tracing";
import { SpanStatusCode, trace, type Attributes, type Span } from "@opentelemetry/api";

describe("better-auth-logger", () => {
  let emitted: LogRecord[] = [];

  beforeEach(() => {
    __resetOtelErrorsStateForTests();
    emitted = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function connectionLost(): Error {
    return new Error('Failed query: select "id" from "session" where "token" = $1', {
      cause: new Error("Connection terminated unexpectedly"),
    });
  }

  describe("logBetterAuth", () => {
    it.each(["Invalid password", "User not found"])(
      "logs the credential refusal %s as one WARN record without an exception",
      (message) => {
        logBetterAuth("warn", message, []);
        expect(emitted).toHaveLength(1);
        expect(emitted[0]?.severityText).toBe("WARN");
        expect(emitted[0]?.body).toBe(`[better-auth:warn] ${message}`);
        expect(emitted[0]?.attributes?.["exception.stacktrace"]).toBeUndefined();
        expect(emitted[0]?.attributes?.["exception.type"]).toBeUndefined();
        expect(console.warn).toHaveBeenCalledTimes(1);
        expect(console.error).not.toHaveBeenCalled();
      },
    );

    it("logs an error as one ERROR record whose body keeps the prefix, message and cause", () => {
      logBetterAuth("error", "INTERNAL_SERVER_ERROR", [connectionLost()]);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.severityText).toBe("ERROR");
      expect(emitted[0]?.attributes?.["exception.type"]).toBe("Error");
      expect(emitted[0]?.body).toContain("[better-auth:error] INTERNAL_SERVER_ERROR");
      expect(emitted[0]?.body).toContain("Failed query");
      expect(emitted[0]?.body).toContain("Connection terminated unexpectedly");
      expect(console.error).toHaveBeenCalledTimes(1);
    });
  });

  describe("recordErrorEverywhere", () => {
    it("keeps the prefix and cause chain in the record body", () => {
      recordErrorEverywhere(connectionLost(), "unhandledRejection");
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.body).toContain("[unhandledRejection]");
      expect(emitted[0]?.body).toContain("Connection terminated unexpectedly");
    });
  });
});

describe("trpc-error-log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("logTrpcError", () => {
    it("logs a 4xx refusal as one WARN line without a stack", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      logTrpcError(
        "task.decideFinding",
        "CONFLICT",
        409,
        new TRPCError({ code: "CONFLICT", message: "finding decision is no longer pending" }),
      );
      expect(error).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toEqual([
        "[tRPC] task.decideFinding CONFLICT: finding decision is no longer pending",
      ]);
    });

    it("logs a 5xx as one ERROR line carrying the cause", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const cause = new Error("ambiguous winning Result authority");
      logTrpcError(
        "task.resultSlice",
        "INTERNAL_SERVER_ERROR",
        500,
        new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause }),
      );
      expect(warn).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0]).toEqual([
        "[tRPC] task.resultSlice INTERNAL_SERVER_ERROR:",
        cause,
      ]);
    });

    it("logs a failed statement's pg cause without its bind values", async () => {
      const secret = "session-token-4c1d7e";
      const { db, pglite } = await createTestDatabase();
      const failure = await db.execute(sql`select 1 / 0 as boom, ${secret}::text as token`).then(
        () => new Error("statement unexpectedly succeeded"),
        (caught: Error) => caught,
      );
      await destroyTestDatabase(pglite);
      expect(failure).toBeInstanceOf(DrizzleQueryError);
      expect(failure.message).toContain(secret);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      logTrpcError(
        "task.create",
        "INTERNAL_SERVER_ERROR",
        500,
        new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: failure }),
      );
      expect(error).toHaveBeenCalledTimes(1);
      const logged = error.mock.calls[0]?.map((arg) => inspect(arg, { depth: 8 })).join(" ") ?? "";
      expect(logged).not.toContain(secret);
      expect(logged).not.toContain("params:");
      expect(logged).toContain("code=22012");

      // A coded wrapper inherits the failed-query message; only the driver node is described.
      const wrapped = new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: failure });
      expect(wrapped.message).toContain(secret);
      expect(dbErrorLogText(wrapped)).toBe(
        "TRPCError — pg cause: code=22012; message=division by zero; routine=int4div",
      );
      logTrpcError(
        "task.create",
        "INTERNAL_SERVER_ERROR",
        500,
        new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: wrapped }),
      );
      const nested = error.mock.calls[1]?.map((arg) => inspect(arg, { depth: 8 })).join(" ") ?? "";
      expect(nested).not.toContain(secret);
      expect(nested).toContain("code=22012");
      const causeless = new DrizzleQueryError(`select ${secret}`, [secret]);
      expect(dbErrorLogText(causeless)).toBe("DrizzleQueryError");
    });

    it.each([
      [
        "a Node-coded cause",
        new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
            code: "ECONNREFUSED",
          }),
        }),
      ],
      ["no cause", new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "invariant broken" })],
    ])("keeps the raw error for a non-DB 5xx with %s", (_label, trpcError) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      logTrpcError("task.create", "INTERNAL_SERVER_ERROR", 500, trpcError);
      expect(error.mock.calls[0]).toEqual([
        "[tRPC] task.create INTERNAL_SERVER_ERROR:",
        trpcError.cause ?? trpcError,
      ]);
    });
  });
});

describe("public failure responses", () => {
  const internal =
    "Failed query: INSERT INTO agents (secret) VALUES ($1)\nparams: private-marker /srv/control-plane/schema.ts";
  const cause = new Error(internal);
  const testRouter = router({
    terminalBusy: publicProcedure.query(() => {
      throw new TaskTerminalLeaseBusyError("private-task-id");
    }),
    lockBusy: publicProcedure.query(() => {
      throw new LockContentionBusyError({ cause });
    }),
    failed: publicProcedure.query(() => {
      throw cause;
    }),
    wrapped: publicProcedure.query(() => {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: internal, cause });
    }),
    unavailable: publicProcedure.query(() => {
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: internal, cause });
    }),
    mcpRefusal: publicProcedure.query(() => {
      throw new McpToolError(
        "Task is pinned to a different runtime — cannot spawn on the requested one",
      );
    }),
    mcpRefusalOtherBundle: publicProcedure.query(() => {
      throw Object.assign(new Error("Task is already pinned to a different runtime"), {
        [Symbol.for("unc.McpToolError")]: true,
        failure: false,
      });
    }),
    mcpFailure: publicProcedure.query(() => {
      throw new McpToolError(internal, { cause, failure: true });
    }),
    refused: publicProcedure.query(() => {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The plan changed. Reload it.",
        cause: new CommandRefusedError("The plan changed. Reload it."),
      });
    }),
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns retryable terminal-lease conflict without refusing or leaking its task identity", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request("http://localhost/trpc/terminalBusy"),
      router: testRouter,
      createContext: () => ({ db: {} as never, session: null }),
    });
    expect(response.status).toBe(409);
    const text = await response.text();
    expect(text).toContain("task is closing, retry");
    expect(text).toContain('"commandOutcome":"unknown"');
    expect(text).not.toContain("private-task-id");
  });

  it("returns exhausted lock contention as a retryable 409 busy without its driver cause", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error");
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request("http://localhost/trpc/lockBusy"),
      router: testRouter,
      createContext: () => ({ db: {} as never, session: null }),
    });
    expect(response.status).toBe(409);
    const text = await response.text();
    expect(text).toContain("busy, try again");
    expect(text).toContain('"commandOutcome":"unknown"');
    expect(text).not.toContain("private-marker");
    expect(error).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[0]).toBe("[tRPC] lockBusy CONFLICT: busy, try again");
  });

  it("renders exhausted lock contention as busy at the public message and HTTP boundaries", async () => {
    const busy = new LockContentionBusyError({ cause });
    expect(publicErrorMessage(busy)).toBe("busy, try again");
    expect(publicErrorMessage(new TRPCError({ code: "INTERNAL_SERVER_ERROR", cause: busy }))).toBe(
      "busy, try again",
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error");
    const response = await publicHttpResponse(() => Promise.reject(busy), "test");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: { code: "busy", message: "busy, try again" },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each(["failed", "wrapped", "unavailable", "failed,wrapped,unavailable"])(
    "omits exception details and development stacks from %s",
    async (path) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const response = await fetchRequestHandler({
        endpoint: "/trpc",
        req: new Request(`http://localhost/trpc/${path}${path.includes(",") ? "?batch=1" : ""}`),
        router: testRouter,
        createContext: () => ({ db: {} as never, session: null }),
      });
      const text = await response.text();
      expect(text).toContain("Internal server error");
      for (const marker of ["Failed query", "private-marker", "/srv/", '"stack"', "params:"])
        expect(text).not.toContain(marker);
      expect(text).toContain('"commandOutcome":"unknown"');
      expect(log).toHaveBeenCalled();
      expect(log.mock.calls.some((args) => args.includes(cause))).toBe(true);
    },
  );

  it("masks context failures before a procedure runs", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request("http://localhost/trpc/failed"),
      router: testRouter,
      createContext: () => {
        throw cause;
      },
    });
    expect(await response.text()).not.toContain("private-marker");
    expect(response.status).toBe(500);
  });

  it.each([
    ["mcpRefusal", "Task is pinned to a different runtime — cannot spawn on the requested one"],
    ["mcpRefusalOtherBundle", "Task is already pinned to a different runtime"],
  ])("answers an McpToolError refusal from %s with 412 and one WARN line", async (path, copy) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error");
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request(`http://localhost/trpc/${path}`),
      router: testRouter,
      createContext: () => ({ db: {} as never, session: null }),
    });
    expect(response.status).toBe(412);
    const text = await response.text();
    expect(text).toContain(copy);
    expect(text).not.toContain('"stack"');
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe(`[tRPC] ${path} PRECONDITION_FAILED: ${copy}`);
  });

  it("keeps an McpToolError failure a 500 with an ERROR log and masked copy", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request("http://localhost/trpc/mcpFailure"),
      router: testRouter,
      createContext: () => ({ db: {} as never, session: null }),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("private-marker");
    expect(log).toHaveBeenCalled();
  });

  it("preserves a deliberate refusal and its outcome without a stack", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request("http://localhost/trpc/refused"),
      router: testRouter,
      createContext: () => ({ db: {} as never, session: null }),
    });
    const text = await response.text();
    expect(response.status).toBe(409);
    expect(text).toContain("The plan changed. Reload it.");
    expect(text).toContain('"commandOutcome":"refused"');
    expect(text).not.toContain('"stack"');
  });

  it("masks caught HTTP route failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const caught = await publicHttpResponse(() => Promise.reject(cause), "test");
    expect(caught.status).toBe(500);
    expect(await caught.text()).not.toContain("private-marker");
  });

  it("exposes only explicit public MCP refusals, including across bundles", () => {
    expect(publicErrorMessage(cause)).toBe("Internal server error");
    expect(publicErrorMessage(internal)).toBe("Internal server error");
    const failure = new McpToolError(internal, { cause, failure: true });
    expect(failure.message).toBe("Internal server error");
    expect(failure.cause).toBe(cause);
    expect(publicErrorMessage(failure)).toBe("Internal server error");
    expect(publicErrorMessage(new McpToolError("Runtime is offline"))).toBe("Runtime is offline");
    const otherBundle = Object.assign(new Error("Task is closed"), {
      [Symbol.for("unc.McpToolError")]: true,
      failure: false,
    });
    expect(publicErrorMessage(otherBundle)).toBe("Task is closed");
    const uploadIntentId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const recovery = { kind: "slack_upload" as const, uploadIntentId };
    const uploadFailure = new McpToolError(internal, { failure: true, cause, recovery });
    const safeUpload = `File upload failed (Internal server error). upload_intent_id: ${uploadIntentId}`;
    expect(uploadFailure.message).toBe(safeUpload);
    expect(uploadFailure.cause).toBe(cause);
    expect(publicErrorMessage(uploadFailure)).toBe(safeUpload);
    expect(
      publicErrorMessage(
        new McpToolError(internal, {
          failure: true,
          cause,
          recovery: { kind: "slack_upload", uploadIntentId: uploadIntentId.toLowerCase() },
        }),
      ),
    ).toBe(safeUpload.replace(uploadIntentId, uploadIntentId.toLowerCase()));

    expect(
      publicErrorMessage(
        Object.assign(new Error(internal), {
          [Symbol.for("unc.McpToolError")]: true,
          failure: true,
          recovery,
        }),
      ),
    ).toBe(safeUpload);
    expect(
      publicErrorMessage(
        new McpToolError(internal, {
          failure: true,
          cause,
          recovery: { kind: "slack_upload", uploadIntentId: internal },
        }),
      ),
    ).toBe("Internal server error");
  });
});

describe("tRPC input errors", () => {
  const inputRouter = router({
    parsed: publicProcedure
      .input(
        z.object({
          name: z.string().max(3, "Name too long"),
          draft: z.object({ slug: z.string().max(2, "Slug too long") }),
        }),
      )
      .query(() => "ok"),
    named: publicProcedure.query(() => {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Bad URL",
        cause: new InputFieldsError({ repoUrl: "Bad URL" }),
      });
    }),
    internal: publicProcedure.query(() => z.string().max(1, "Internal").parse("long")),
    plain: publicProcedure.query(() => {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Refused" });
    }),
  });
  async function inputErrorsOf(path: string, input?: object) {
    const query = input ? `?input=${encodeURIComponent(JSON.stringify({ json: input }))}` : "";
    const response = await fetchRequestHandler({
      endpoint: "/trpc",
      req: new Request(`http://localhost/trpc/${path}${query}`),
      router: inputRouter,
      createContext: () => ({ db: {} as never, session: null }),
    });
    const body = (await response.json()) as {
      error: { json: { data: { code: string; inputErrors: Record<string, string> | null } } };
    };
    const { code, inputErrors } = body.error.json.data;
    return { code, inputErrors };
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names refused inputs by path only for input BAD_REQUESTs", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await inputErrorsOf("parsed", { name: "long", draft: { slug: "long" } })).toEqual({
      code: "BAD_REQUEST",
      inputErrors: { name: "Name too long", "draft.slug": "Slug too long" },
    });
    expect(await inputErrorsOf("named")).toEqual({
      code: "BAD_REQUEST",
      inputErrors: { repoUrl: "Bad URL" },
    });
    expect(await inputErrorsOf("internal")).toEqual({
      code: "INTERNAL_SERVER_ERROR",
      inputErrors: null,
    });
    expect(await inputErrorsOf("plain")).toEqual({ code: "BAD_REQUEST", inputErrors: null });
  });
});

describe("tracing", () => {
  interface FakeSpan {
    span: Span;
    statuses: { code: SpanStatusCode; message?: string }[];
    exceptions: Error[];
    attributes: Attributes;
    events: { name: string; attributes?: Attributes }[];
  }

  function fakeSpan(): FakeSpan {
    const state: Omit<FakeSpan, "span"> = {
      statuses: [],
      exceptions: [],
      attributes: {},
      events: [],
    };
    const span = {
      spanContext: () => ({ traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }),
      setAttribute: (key: string, value: Attributes[string]) => {
        state.attributes[key] = value;
        return span;
      },
      setAttributes: (attributes: Attributes) => {
        Object.assign(state.attributes, attributes);
        return span;
      },
      addEvent: (name: string, attributes?: Attributes) => {
        state.events.push({ name, ...(attributes ? { attributes } : {}) });
        return span;
      },
      addLink: () => span,
      addLinks: () => span,
      setStatus: (status: { code: SpanStatusCode; message?: string }) => {
        state.statuses.push(status);
        return span;
      },
      updateName: () => span,
      end: () => undefined,
      isRecording: () => true,
      recordException: (error: Error) => {
        state.exceptions.push(error);
      },
    };
    return { span, ...state };
  }

  let emitted: LogRecord[] = [];
  let stdout: ReturnType<typeof vi.fn<(...args: ConsoleArgs) => void>>;
  const originalError = console.error.bind(console);

  beforeEach(() => {
    __resetOtelErrorsStateForTests();
    emitted = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    });
    stdout = vi.fn<(...args: ConsoleArgs) => void>();
    console.error = stdout;
  });

  afterEach(() => {
    console.error = originalError;
    vi.restoreAllMocks();
  });

  describe("recordSpanError", () => {
    it("marks the span failed and writes no log", () => {
      const s = fakeSpan();
      const err = new Error("ack lost");
      recordSpanError(s.span, err);
      expect(s.statuses).toEqual([{ code: SpanStatusCode.ERROR, message: "ack lost" }]);
      expect(s.exceptions).toEqual([err]);
      expect(emitted).toHaveLength(0);
      expect(stdout).not.toHaveBeenCalled();
    });
  });

  describe("recordError", () => {
    it("marks the span failed and emits exactly one ERROR record plus one stdout line", () => {
      const s = fakeSpan();
      const err = new Error("unexpected");
      recordError(s.span, err, "mcp tool x failed");
      expect(s.exceptions).toEqual([err]);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.severityText).toBe("ERROR");
      expect(emitted[0]?.body).toContain("mcp tool x failed");
      expect(emitted[0]?.attributes?.["exception.message"]).toBe("unexpected");
      const recordContext = emitted[0]?.context;
      expect(recordContext && trace.getSpan(recordContext)).toBe(s.span);
      expect(stdout).toHaveBeenCalledTimes(1);
    });
  });

  describe("recordRejection", () => {
    it("adds the reason without an ERROR status or a log", () => {
      const s = fakeSpan();
      recordRejection(s.span, "stale_execution_generation", { "http.status_code": 403 });
      expect(s.statuses).toEqual([]);
      expect(s.attributes).toMatchObject({
        "rejection.reason": "stale_execution_generation",
        "http.status_code": 403,
      });
      expect(s.events.map((e) => e.name)).toEqual(["rejection"]);
      expect(emitted).toHaveLength(0);
      expect(stdout).not.toHaveBeenCalled();
    });
  });

  describe("withSpan", () => {
    it("re-throws without logging; the handler decides", async () => {
      const err = new Error("Command rejected: unknown agent: 3067");
      await expect(withSpan("ws.runtime.command", {}, () => Promise.reject(err))).rejects.toBe(err);
      expect(emitted).toHaveLength(0);
      expect(stdout).not.toHaveBeenCalled();
    });
  });
});

describe("typed MCP runtime failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const dispatch = {
    runtimeId: "runtime",
    commandId: "command",
    commandType: "PresentWireframe",
    dispatchedAt: new Date(),
  };
  it("reports safe typed runtime dispatch categories without changing generic public masking", () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const detail = "private runtime transport detail";
    const cases = [
      [
        new CommandAckLostError({ ...dispatch, message: detail }),
        "Runtime command acknowledgement was lost; execution is uncertain",
      ],
      [new CommandNotDispatchedError(detail), "Runtime command was not dispatched"],
      [new SessionSupersededError(detail), "Runtime session was superseded"],
    ] as const;
    for (const [error, reason] of cases) {
      expect(reportRuntimeDispatchFailure(error, "test")).toBe(reason);
      expect(publicErrorMessage(error)).toBe("Internal server error");
      expect(warnings).toHaveBeenLastCalledWith("[test] runtime dispatch outcome", { reason });
    }
    expect(reportRuntimeDispatchFailure(new Error(detail), "test")).toBe("Internal server error");
    expect(warnings).toHaveBeenCalledTimes(3);
    expect(errors).toHaveBeenCalledOnce();
  });

  const failures = [
    [
      new CommandAckRejectedError("command", "ENOENT: /workspace/missing.png"),
      "Command rejected: ENOENT: /workspace/missing.png",
    ],
    [new CommandNotDispatchedError("runtime is offline"), "runtime is offline"],
    [
      new CommandPayloadTooLargeError(200, 100),
      "Runtime command payload is 200 bytes; maximum is 100 bytes",
    ],
    [
      new CommandAckLostError({ ...dispatch, message: "socket closed" }),
      "may have executed; retry the same call",
    ],
    [
      new CommandAckTimeoutError({ ...dispatch, timeoutMs: 10 }),
      "may have executed; retry the same call",
    ],
    [new SessionSupersededError("session changed"), "Runtime session changed"],
    [new DevServerStartFailedError("address in use"), "Dev server failed to start: address in use"],
    [new DevServerStartTimeoutError("dev"), "may still start"],
  ] as const;

  it.each(failures)(
    "preserves failure classification and public copy for %s",
    (error, publicText) => {
      const normalized = normalizeMcpToolError(error);
      expect(normalized).toBeInstanceOf(McpToolError);
      expect(normalized).toMatchObject({ failure: true, cause: error });
      expect(normalized.message).toContain(publicText);
      expect(publicErrorMessage(normalized)).toBe(normalized.message);
      expect(normalizeMcpToolError(normalized)).toBe(normalized);
    },
  );

  it.each(["text", "machine"] as const)(
    "recognizes a bundled ACK-loss error in %s mode and keeps ERROR logging",
    async (presentation) => {
      __resetOtelErrorsStateForTests();
      const emitted: LogRecord[] = [];
      vi.spyOn(logs, "getLogger").mockReturnValue({
        emit: (record) => {
          emitted.push(record);
        },
        enabled: () => true,
      });
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const error = new CommandAckLostError({
        runtimeId: "runtime",
        commandId: "command",
        commandType: "RunDevServer",
        dispatchedAt: new Date(),
        message: "Runtime socket invalidated: message handler failed",
      });
      // Preserve the error's own wire-independent fields, but not this bundle's prototype.
      Object.setPrototypeOf(error, Error.prototype);
      expect(error).not.toBeInstanceOf(CommandAckLostError);
      expect(isTypedRuntimeCommandError(error)).toBe(true);
      const normalized = normalizeMcpToolError(error);
      const warning =
        "Runtime command may have executed; retry the same call before starting another operation.";
      expect(normalized).toMatchObject({ failure: true, cause: error });
      expect(publicErrorMessage(normalized)).toBe(warning);
      let callback: (() => ReturnType<ToolCallback>) | undefined;
      const server = {
        registerTool: (_name: string, _config: object, cb: ToolCallback) => {
          callback = () => cb({} as never);
        },
      };
      closeToolSchemas(server as never as McpServer, new Map(), presentation).registerTool(
        "run_dev_server",
        {},
        () => {
          throw error;
        },
      );
      if (!callback) throw new Error("callback not registered");
      expect(await callback()).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text:
              presentation === "machine" ? JSON.stringify({ error: warning }) : `error: ${warning}`,
          },
        ],
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.severityText).toBe("ERROR");
      expect(consoleError).toHaveBeenCalledTimes(1);
      const counterfeit = new Error("private runtime detail");
      counterfeit.name = "CommandAckLostError";
      expect(normalizeMcpToolError(counterfeit)).toBe(counterfeit);
      expect(publicErrorMessage(counterfeit)).toBe("Internal server error");
    },
  );

  it.each(["text", "machine"] as const)(
    "answers an MCP tool's exhausted lock contention as busy in %s mode",
    async (presentation) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      let callback: (() => ReturnType<ToolCallback>) | undefined;
      const server = {
        registerTool: (_name: string, _config: object, cb: ToolCallback) => {
          callback = () => cb({} as never);
        },
      };
      const cause = new Error("Failed query: SELECT 1\nparams: private-marker");
      closeToolSchemas(server as never as McpServer, new Map(), presentation).registerTool(
        "assign",
        {},
        () => {
          throw new LockContentionBusyError({ cause });
        },
      );
      if (!callback) throw new Error("callback not registered");
      expect(await callback()).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text:
              presentation === "machine"
                ? JSON.stringify({ error: "busy, try again" })
                : "error: busy, try again",
          },
        ],
      });
    },
  );

  it("never infers public copy from an arbitrary exception or nested cause", () => {
    const runtime = new CommandAckRejectedError("command", "ENOENT");
    const unexpected = new Error("private query", { cause: runtime });
    const wrapped = new McpToolError("diagnostic", { failure: true, cause: runtime });
    expect(isTypedRuntimeCommandError(unexpected)).toBe(false);
    expect(normalizeMcpToolError(unexpected)).toBe(unexpected);
    expect(normalizeMcpToolError(wrapped)).toBe(wrapped);
    expect(publicErrorMessage(unexpected)).toBe("Internal server error");
    expect(wrapped.message).toBe("Internal server error");
    expect(publicErrorMessage(wrapped)).toBe("Internal server error");
    const safe = new McpToolError("private diagnostic", {
      failure: true,
      cause: unexpected,
      safePublicMessage: "Public operational copy",
    });
    expect(safe.message).toBe("Public operational copy");
    expect(publicErrorMessage(safe)).toBe(safe.message);
    expect(safe.cause).toBe(unexpected);
  });

  it.each(["text", "machine"] as const)(
    "normalizes a pre-runTool callback failure in %s mode and records one ERROR",
    async (presentation) => {
      __resetOtelErrorsStateForTests();
      const emitted: LogRecord[] = [];
      vi.spyOn(logs, "getLogger").mockReturnValue({
        emit: (record) => {
          emitted.push(record);
        },
        enabled: () => true,
      });
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let callback: (() => ReturnType<ToolCallback>) | undefined;
      const server = {
        registerTool: (_name: string, _config: object, cb: ToolCallback) => {
          callback = () => cb({} as never);
        },
      };
      closeToolSchemas(server as never as McpServer, new Map(), presentation).registerTool(
        "before_run",
        {},
        () => {
          throw new CommandAckRejectedError("command", "ENOENT: /tmp/input");
        },
      );
      if (!callback) throw new Error("callback not registered");
      const response = await callback();
      expect(response).toMatchObject({
        isError: true,
        content: [
          {
            type: "text",
            text:
              presentation === "machine"
                ? JSON.stringify({ error: "Command rejected: ENOENT: /tmp/input" })
                : "error: Command rejected: ENOENT: /tmp/input",
          },
        ],
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.severityText).toBe("ERROR");
      expect(consoleError).toHaveBeenCalledTimes(1);
    },
  );
});
