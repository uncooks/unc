/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server and the fake span narrow SDK internals at the registration boundary */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SpanStatusCode, type Attributes } from "@opentelemetry/api";
import { logs, type LogRecord } from "@opentelemetry/api-logs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import { McpToolError } from "@/server/engine/delivery";
import { mcpAddWorker } from "@/server/engine/plan";
import { registerMcpTools } from "@/server/mcp/register-tools";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";

const spanState = vi.hoisted(() => ({
  statuses: [] as { code: SpanStatusCode; message?: string }[],
  attributes: new Map<string, unknown>(),
  exceptions: [] as Error[],
  events: [] as string[],
  reset() {
    this.statuses.length = 0;
    this.exceptions.length = 0;
    this.events.length = 0;
    this.attributes.clear();
  },
}));

// `runTool` opens its span through the shared tracer; hand it one whose
// status, attributes and exceptions the test can read back.
vi.mock("@/server/tracing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/tracing")>();
  const span = {
    spanContext: () => ({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 1 }),
    setAttribute: () => span,
    setAttributes: (attributes: Attributes) => {
      for (const [key, value] of Object.entries(attributes)) spanState.attributes.set(key, value);
      return span;
    },
    addEvent: (name: string) => {
      spanState.events.push(name);
      return span;
    },
    addLink: () => span,
    addLinks: () => span,
    setStatus: (status: { code: SpanStatusCode; message?: string }) => {
      spanState.statuses.push(status);
      return span;
    },
    updateName: () => span,
    end: () => undefined,
    isRecording: () => true,
    recordException: (error: Error) => {
      spanState.exceptions.push(error);
    },
  };
  return {
    ...actual,
    tracer: {
      startActiveSpan: (_name: string, _options: object, fn: (span: object) => unknown) => fn(span),
    },
  };
});

// The tool body is not under test here; only how `runTool` treats the failure
// it carries back.
vi.mock("@/server/engine/plan", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/plan")>()),
  mcpAddWorker: vi.fn(),
}));

type Handler = (
  input: Record<string, JsonValue>,
  extra: { requestId: string },
) => Promise<{
  content: { type: "text"; text: string }[];
  isError?: true;
  _meta?: { "unc/refusal"?: boolean };
}>;

function captureServer(): { server: McpServer; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { server, handlers };
}

function deadlockError(): Error {
  const cause = Object.assign(new Error("deadlock detected"), {
    code: "40P01",
    severity: "ERROR",
    detail: "Process 11 waits for ShareLock on transaction 22; blocked by process 33.",
  });
  return new Error('Failed query: select "id" from "runtimes" where "id" = $1 for update', {
    cause,
  });
}

beforeEach(() => {
  process.env.VITEST = "true";
  spanState.reset();
});

afterEach(() => {
  vi.mocked(mcpAddWorker).mockReset();
});

describe("runTool span status for a tool result that carries a failure", () => {
  it("ends the span ERROR with the Postgres cause when add_worker reports a failed worker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      const { server, handlers } = captureServer();
      await registerMcpTools(server, db, session, undefined, { coordinationClient: "workers" });
      const addWorker = handlers.get("add_worker");
      if (!addWorker) throw new Error("add_worker was not registered");

      const error = deadlockError();
      vi.mocked(mcpAddWorker).mockResolvedValue({
        workers: [
          { agent_id: "dev_2", status: "spawned" },
          { agent_id: "dev_3", status: "failed", error: "Internal server error" },
        ],
        failure: { message: "1 worker(s) failed: dev_3", error },
      });

      const result = await addWorker(
        { agent_id: "worker", n: 2, assignments: ["a", "b"] },
        { requestId: "req-1" },
      );

      // The agent still reads an ordinary result, with the per-worker statuses
      // and nothing of the internal failure carrier.
      expect(result.isError).toBeUndefined();
      const wire = result.content[0]?.text ?? "";
      expect(wire).toMatch(/dev_2\s+spawned/u);
      expect(wire).toMatch(/dev_3\s+failed/u);
      expect(wire).toContain("Internal server error");
      expect(wire).not.toContain("failure");
      expect(wire).not.toContain("deadlock detected");

      expect(spanState.statuses).toEqual([
        { code: SpanStatusCode.ERROR, message: "1 worker(s) failed: dev_3" },
      ]);
      expect(spanState.exceptions).toEqual([error]);
      expect(spanState.attributes.get("db.error.code")).toBe("40P01");
      expect(spanState.attributes.get("db.error.message")).toBe("deadlock detected");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ends the span OK when every worker spawned", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      const { server, handlers } = captureServer();
      await registerMcpTools(server, db, session, undefined, { coordinationClient: "workers" });
      const addWorker = handlers.get("add_worker");
      if (!addWorker) throw new Error("add_worker was not registered");

      vi.mocked(mcpAddWorker).mockResolvedValue({
        workers: [{ agent_id: "dev_2", status: "spawned" }],
      });

      const result = await addWorker(
        { agent_id: "worker", n: 1, assignments: ["a"] },
        { requestId: "req-2" },
      );

      expect(result.isError).toBeUndefined();
      expect(spanState.statuses).toEqual([{ code: SpanStatusCode.OK }]);
      expect(spanState.exceptions).toEqual([]);
      expect(spanState.attributes.has("db.error.code")).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runTool logging for a thrown tool error", () => {
  async function callAddWorkerThrowing(error: Error) {
    const emitted: LogRecord[] = [];
    vi.spyOn(logs, "getLogger").mockReturnValue({
      emit: (rec) => {
        emitted.push(rec);
      },
      enabled: () => true,
    });
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(scaffold, "coordinator", { requirePlanApproval: false });
      const { server, handlers } = captureServer();
      await registerMcpTools(server, db, session, undefined, { coordinationClient: "workers" });
      const addWorker = handlers.get("add_worker");
      if (!addWorker) throw new Error("add_worker was not registered");
      vi.mocked(mcpAddWorker).mockRejectedValue(error);
      const result = await addWorker(
        { agent_id: "worker", n: 1, assignments: ["a"] },
        { requestId: "req-throw" },
      );
      return { result, emitted, stderrCalls: stderr.mock.calls.length };
    } finally {
      await destroyTestDatabase(pglite);
      vi.restoreAllMocks();
    }
  }

  it("records a refusal on the span and writes no log", async () => {
    const { result, emitted, stderrCalls } = await callAddWorkerThrowing(
      new McpToolError("task is not planning"),
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("task is not planning");
    expect(result._meta?.["unc/refusal"]).toBe(true);
    expect(emitted).toEqual([]);
    expect(stderrCalls).toBe(0);
    expect(spanState.statuses).toEqual([]);
    expect(spanState.events).toEqual(["rejection"]);
    expect(spanState.attributes.get("mcp.tool.error")).toBe("task is not planning");
  });

  it("keeps a refusal quiet when it carries a diagnostic cause", async () => {
    const { emitted } = await callAddWorkerThrowing(
      new McpToolError("runtime capacity exhausted", { cause: new Error("capacity") }),
    );
    expect(emitted).toEqual([]);
    expect(spanState.statuses).toEqual([]);
  });

  it("logs a wrapped failure once at ERROR with its cause", async () => {
    const { result, emitted } = await callAddWorkerThrowing(
      new McpToolError("Connection terminated unexpectedly", {
        cause: deadlockError(),
        failure: true,
      }),
    );
    expect(result.content[0]?.text).toContain("Internal server error");
    expect(result._meta?.["unc/refusal"]).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("Connection terminated unexpectedly");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.severityText).toBe("ERROR");
    expect(emitted[0]?.body).toContain("deadlock detected");
    expect(spanState.statuses[0]?.code).toBe(SpanStatusCode.ERROR);
  });

  it("logs any other error once at ERROR", async () => {
    const { result, emitted } = await callAddWorkerThrowing(deadlockError());
    expect(JSON.stringify(result)).not.toContain("Failed query");
    expect(JSON.stringify(result)).toContain("Internal server error");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.attributes?.["db.error.code"]).toBe("40P01");
  });
});
