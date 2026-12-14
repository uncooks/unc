/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it, vi } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { events, memoryCalls, memoryKinds, memories, projects } from "@/server/db/schema";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { publishUiTaskEvent, publishUiTaskEventInTransaction } from "@/server/ui/hub";
import type { ControlEvent } from "@/server/db/json-types";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText, withMcpMeta } from "@/server/mcp/register-tools";
import { appendTaskEvent } from "@/server/engine/events";
import { McpToolError } from "@/server/engine/delivery";
import {
  UNC_KIND_DESCRIPTION,
  UNC_KIND_NAME,
  UNC_SEED_MEMORIES,
} from "@/server/engine/prompts/unc";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";

vi.mock("@/server/ui/hub", { spy: true });

type ToolInput = Record<string, JsonValue>;
interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type ToolHandler = (input: ToolInput) => Promise<ToolResult>;

function makeMockServer(): { handlers: Map<string, ToolHandler>; server: McpServer } {
  const handlers = new Map<string, ToolHandler>();
  const fake = {
    registerTool(name: string, _config: object, handler: ToolHandler) {
      handlers.set(name, handler);
      return {
        enable() {
          /* noop */
        },
        disable() {
          /* noop */
        },
      };
    },
  };
  return { handlers, server: fake as unknown as McpServer };
}

function callHandler(
  handlers: Map<string, ToolHandler>,
  name: string,
  input: ToolInput,
): Promise<ToolResult> {
  const handler = must(handlers.get(name), `handler ${name}`);
  return handler(input);
}

function parseToolJson(result: ToolResult): JsonObject {
  const text = result.content[0]?.text ?? "{}";
  const parsed = JSON.parse(text) as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`expected JSON object in tool result, got ${typeof parsed}`);
  }
  return parsed;
}

function expectOk(result: ToolResult): JsonObject {
  expect(result.isError ?? false).toBe(false);
  return parseToolJson(result);
}

/**
 * Stand-in for the production runTool that ALSO persists the McpToolCall event
 * with `entityRef` and `resultSeqs` folded in from the `withMcpMeta` sentinel.
 * Mirrors the relevant slice of `register-tools.ts#runTool` so the assertions
 * exercise the same event-write path as production.
 */
function makeRunToolWithEvents(db: TestDb, taskId: string, agentId: number) {
  return async <T>(toolName: string, input: object, fn: () => Promise<T>) => {
    let payloadExtras: { resultSeqs?: number[] } = {};
    let wireData: JsonValue;
    try {
      const data = await fn();
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      if (brand === "__unc_with_meta__") {
        const wrapper = data as { data: JsonValue; meta: { resultSeqs?: number[] } };
        wireData = wrapper.data;
        if (wrapper.meta.resultSeqs !== undefined) {
          payloadExtras = { resultSeqs: wrapper.meta.resultSeqs };
        }
      } else {
        wireData = data as JsonValue;
      }
      await appendTaskEvent(db, {
        taskId,
        agentId,
        eventType: "McpToolCall",
        source: "agent",
        payload: {
          type: "McpToolCall",
          tool: toolName,
          args: JSON.stringify(input),
          ...payloadExtras,
        },
      });
      return okJson(wireData);
    } catch (e) {
      const msg = e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error";
      return errText(msg);
    }
  };
}

async function setupProject(db: TestDb, scaffold: ScaffoldResult): Promise<string> {
  // Unc kind + seed memories so memory_search's `ne(kindName, 'unc')` clause
  // matches at least one row in the schema (otherwise the FK + index check is
  // a no-op).
  const uncKindId = crypto.randomUUID();
  await db.insert(memoryKinds).values({
    id: uncKindId,
    projectId: scaffold.projectId,
    name: UNC_KIND_NAME,
    description: UNC_KIND_DESCRIPTION,
  });
  const now = new Date();
  const seedRows = UNC_SEED_MEMORIES.map((m, i) => ({
    id: ulid(),
    projectId: scaffold.projectId,
    seq: i + 1,
    description: m.description,
    kindId: uncKindId,
    content: m.content,
    readOnly: false,
    visibility: m.visibility,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
  }));
  await db.insert(memories).values(seedRows);

  const entityKindId = ulid();
  await db.insert(memoryKinds).values({
    id: entityKindId,
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity-type memories for tests.",
  });

  // Tests in this file assert on exact result counts and empty-result behaviour.
  // Pin to lexical mode so the RRF em leg (which returns all indexed memories
  // when embeddings are available) does not pollute those assertions.
  await db
    .update(projects)
    .set({ memorySettings: { search_mode: "lexical" } })
    .where(eq(projects.id, scaffold.projectId));

  return entityKindId;
}

async function loadMemorySearchEvents(
  db: TestDb,
  taskId: string,
): Promise<{ args: string; resultSeqs: number[] | undefined }[]> {
  const rows = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "McpToolCall")))
    .orderBy(asc(events.createdAt));
  return rows
    .map((r) => r.payload as ControlEvent)
    .filter((p): p is Extract<ControlEvent, { type: "McpToolCall" }> => p.type === "McpToolCall")
    .filter((p) => p.tool === "memory_search")
    .map((p) => ({ args: p.args, resultSeqs: p.resultSeqs }));
}

describe("memory_search resultSeqs on McpToolCall event", () => {
  it("writes rank-ordered resultSeqs for a query that matches memories", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      const session = buildMcpSession(scaffold, "coordinator");
      const mock = makeMockServer();
      const runTool = makeRunToolWithEvents(db, scaffold.taskId, scaffold.coordinator.id);
      registerMemoryTools(mock.server, db, session, runTool);

      // Save three memories — one matching, two not — so the search returns a
      // deterministic single hit.
      await callHandler(mock.handlers, "save_memory", {
        description: "alpha widget controller",
        kind: "entity",
        content: "Plain.",
      });
      await callHandler(mock.handlers, "save_memory", {
        description: "beta unrelated subject",
        kind: "entity",
        content: "Plain.",
      });
      await callHandler(mock.handlers, "save_memory", {
        description: "gamma another miss",
        kind: "entity",
        content: "Plain.",
      });

      // Pin to lexical mode: this test is purely about FTS description ranking.
      // RRF's em leg returns all indexed memories when the embedding model
      // is available, making the exact-count assertion non-deterministic.
      await db
        .update(projects)
        .set({ memorySettings: { search_mode: "lexical" } })
        .where(eq(projects.id, scaffold.projectId));

      const searchData = expectOk(
        await callHandler(mock.handlers, "memory_search", { query: "widget" }),
      );
      // Wire shape unchanged — handler returns `{ memories: [...] }` after the
      // runTool unwraps the meta wrapper.
      expect(Array.isArray(searchData.memories)).toBe(true);
      expect((searchData.memories as JsonValue[]).length).toBe(1);

      const searches = await loadMemorySearchEvents(db, scaffold.taskId);
      expect(searches).toHaveLength(1);
      const firstSearch = must(searches[0], "first memory_search event");
      expect(firstSearch.resultSeqs).toEqual([(searchData.memories as JsonObject[])[0]?.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes resultSeqs: [] when the query has no hits", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupProject(db, scaffold);

      const session = buildMcpSession(scaffold, "coordinator");
      const mock = makeMockServer();
      const runTool = makeRunToolWithEvents(db, scaffold.taskId, scaffold.coordinator.id);
      registerMemoryTools(mock.server, db, session, runTool);

      await callHandler(mock.handlers, "save_memory", {
        description: "alpha widget controller",
        kind: "entity",
        content: "Plain.",
      });

      expectOk(await callHandler(mock.handlers, "memory_search", { query: "zzznonexistentterm" }));

      const searches = await loadMemorySearchEvents(db, scaffold.taskId);
      const zeroResultSearch = must(
        searches.find((s) => {
          const parsed = JSON.parse(s.args) as JsonObject;
          return parsed.query === "zzznonexistentterm";
        }),
        "zero-result search event",
      );
      expect(zeroResultSearch.resultSeqs).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("withMcpMeta sentinel", () => {
  it("unwraps data on the wire and folds resultSeqs into the event payload", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const runTool = makeRunToolWithEvents(db, scaffold.taskId, scaffold.coordinator.id);

      const wrapped = withMcpMeta({ ok: true }, { resultSeqs: [1, 2, 3] });
      const result = await runTool("memory_search", { query: "x" }, () => Promise.resolve(wrapped));
      const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonObject;
      expect(parsed).toEqual({ ok: true });

      const rows = await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "McpToolCall")));
      const event = rows[0]?.payload as ControlEvent | undefined;
      if (event?.type !== "McpToolCall") throw new Error("expected McpToolCall event");
      expect(event.resultSeqs).toEqual([1, 2, 3]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("memory_calls capture through the MCP server", () => {
  it("commits a memory call with its event, or neither", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      const kindId = await setupProject(db, scaffold);
      await db.insert(memories).values({
        id: ulid(),
        projectId: scaffold.projectId,
        seq: 900,
        kindId,
        description: "capture target",
        content: "body",
      });
      const token = await signMcpJwt(
        {
          sub: scaffold.coordinator.wireName,
          task: formatTaskSessionClaimForTest(scaffold.taskNumber),
          projectId: scaffold.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const call = async (name: string, args: JsonObject) => {
        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${token}`,
              "mcp-protocol-version": "2024-11-05",
              "x-unc-client": "mem",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
        );
        const body = (await res.json()) as {
          result?: { isError?: boolean; content?: { text: string }[] };
        };
        return { isError: body.result?.isError ?? false, text: body.result?.content?.[0]?.text };
      };
      const toolEvents = () =>
        db
          .select({ id: events.id, payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "McpToolCall")));
      const published = () =>
        [
          ...vi.mocked(publishUiTaskEvent).mock.calls.map((args) => args[1]),
          ...vi.mocked(publishUiTaskEventInTransaction).mock.calls.map((args) => args[1]),
        ].filter((row) => row.eventType === "McpToolCall");
      vi.mocked(publishUiTaskEvent).mockClear();
      vi.mocked(publishUiTaskEventInTransaction).mockClear();

      expect((await call("get_memory", { id: 900 })).isError).toBe(false);
      const [read] = await toolEvents();
      const readId = must(read, "get_memory event").id;
      expect(await db.select().from(memoryCalls)).toEqual([
        expect.objectContaining({
          eventId: readId,
          projectId: scaffold.projectId,
          tool: "get_memory",
          memorySeq: 900,
        }),
      ]);
      expect(published().map((row) => row.id)).toEqual([readId]);

      // Writes are host-only: a project selector is an unknown key.
      const linkedUpdate = await call("update_memory", {
        id: 900,
        project: "other",
        content: "x",
        rationale: "linked",
      });
      expect(linkedUpdate.isError).toBe(true);
      expect(linkedUpdate.text).toContain("Unrecognized key");

      // A failed capture rolls the event back with it and publishes nothing.
      await db.execute(
        sql`ALTER TABLE memory_calls ADD CONSTRAINT memory_calls_capture_fails CHECK (false) NOT VALID`,
      );
      try {
        expect((await call("get_memory", { id: 900 })).isError).toBe(true);
      } finally {
        await db.execute(sql`ALTER TABLE memory_calls DROP CONSTRAINT memory_calls_capture_fails`);
      }
      expect((await toolEvents()).map((row) => row.id)).toEqual([readId]);
      expect(await db.select({ eventId: memoryCalls.eventId }).from(memoryCalls)).toEqual([
        { eventId: readId },
      ]);
      expect(published().map((row) => row.id)).toEqual([readId]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
