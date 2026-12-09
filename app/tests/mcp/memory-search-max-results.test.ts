/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { memoryKinds, projects } from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

type ToolInput = Record<string, JsonValue>;
interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type ToolHandler = (input: ToolInput) => Promise<ToolResult>;

function makeMockServer(): {
  handlers: Map<string, ToolHandler>;
  configs: Map<string, object>;
  server: McpServer;
} {
  const handlers = new Map<string, ToolHandler>();
  const configs = new Map<string, object>();
  const fake = {
    registerTool(name: string, config: object, handler: ToolHandler) {
      configs.set(name, config);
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
  return { handlers, configs, server: fake as unknown as McpServer };
}

function callHandler(handlers: Map<string, ToolHandler>, name: string, input: ToolInput) {
  const handler = must(handlers.get(name), `handler ${name}`);
  return handler(input);
}

// Minimal runTool: just runs the fn and JSON-encodes, unwrapping the meta sentinel.
function makeRunTool() {
  return async <T>(_tool: string, _input: object, fn: () => Promise<T>) => {
    try {
      const data = await fn();
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      const wire =
        brand === "__unc_with_meta__" ? (data as { data: JsonValue }).data : (data as JsonValue);
      return okJson(wire);
    } catch (e) {
      return errText(
        e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error",
      );
    }
  };
}

function parseToolJson(result: ToolResult): JsonObject {
  const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected JSON object");
  }
  return parsed;
}

async function setup(db: TestDb, scaffold: ScaffoldResult): Promise<string> {
  const entityKindId = ulid();
  await db.insert(memoryKinds).values({
    id: entityKindId,
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity memories for tests.",
  });
  return entityKindId;
}

describe("memory_search — search_maxResults default", () => {
  it("defaults the page size to search_maxResults and respects an explicit limit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setup(db, scaffold);
      await db
        .update(projects)
        .set({ memorySettings: { search_maxResults: 2 } })
        .where(eq(projects.id, scaffold.projectId));

      const session = buildMcpSession(scaffold, "coordinator");
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());
      const searchConfig = must(mock.configs.get("memory_search"), "memory_search config") as {
        description: string;
        inputSchema: {
          skip: { safeParse(value: unknown): { success: boolean } };
          limit: { safeParse(value: unknown): { success: boolean; data?: unknown } };
        };
      };
      expect(searchConfig.inputSchema.skip.safeParse(1_000).success).toBe(true);
      expect(searchConfig.inputSchema.skip.safeParse(1_001).success).toBe(false);
      // No schema default: an omitted limit must reach the handler as undefined.
      expect(searchConfig.inputSchema.limit.safeParse(undefined).data).toBeUndefined();
      expect(searchConfig.description).toContain("search_maxResults");

      // Eight memories all matching the query "widget".
      for (let i = 0; i < 8; i++) {
        await callHandler(mock.handlers, "save_memory", {
          description: `widget controller ${String(i)}`,
          kind: "entity",
          content: "Plain.",
        });
      }
      const ids = async (input: ToolInput) =>
        (
          parseToolJson(await callHandler(mock.handlers, "memory_search", input)).memories as {
            id: number;
          }[]
        ).map((memory) => memory.id);

      // Omitted limit → the project's search_maxResults.
      expect(await ids({ query: "widget", skip: 0 })).toHaveLength(2);
      // An explicit limit is respected beyond the setting.
      const all = await ids({ query: "widget", limit: 20, skip: 0 });
      expect(all).toHaveLength(8);
      // Paging with the default page size walks the same order through the DB offset.
      expect(await ids({ query: "widget", skip: 2 })).toEqual(all.slice(2, 4));
      expect(await ids({ query: "widget", limit: 10, skip: 5 })).toEqual(all.slice(5));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
