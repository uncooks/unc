/* eslint-disable @typescript-eslint/no-restricted-types -- JSON-RPC test harness */
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import {
  ARCHIVED_RULE_SOURCE_DELETE_ERROR,
  ARCHIVED_RULE_SOURCE_MODIFY_ERROR,
} from "@/lib/agent-rules";
import {
  memories,
  memoryConnections,
  memoryKinds,
  projects,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { errText, okJson } from "@/server/mcp/register-tools";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";

type ToolInput = Record<string, JsonValue>;
interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type ToolHandler = (input: ToolInput) => Promise<ToolResult>;

function makeMockServer(): { server: McpServer; handlers: Map<string, ToolHandler> } {
  const handlers = new Map<string, ToolHandler>();
  const server = {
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
  return { server: server as unknown as McpServer, handlers };
}

async function runTool<T>(_name: string, _input: object, fn: () => Promise<T>) {
  try {
    const value = await fn();
    const branded = value as { _brand?: string; data?: JsonValue } | null;
    return okJson(
      branded?._brand === "__unc_with_meta__" ? (branded.data ?? null) : (value as JsonValue),
    );
  } catch (error) {
    return errText(
      error instanceof McpToolError
        ? error.message
        : error instanceof Error
          ? error.message
          : "error",
    );
  }
}

function call(handlers: Map<string, ToolHandler>, name: string, input: ToolInput) {
  return must(handlers.get(name), `handler ${name}`)(input);
}

function json(result: ToolResult): JsonObject {
  const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected object tool response");
  }
  return parsed;
}

function errorText(result: ToolResult): string {
  expect(result.isError).toBe(true);
  const error = json(result).error;
  if (typeof error !== "string") throw new Error("expected MCP error text");
  return error;
}

describe("archived migrated memory lifecycle — MCP", () => {
  it("keeps exact get_memory and linked_by resolution but hides search and rejects writes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      await db
        .update(projects)
        .set({ memorySettings: { search_mode: "lexical" } })
        .where(eq(projects.id, scaffold.projectId));
      const kindId = crypto.randomUUID();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: scaffold.projectId,
        name: "entity",
        description: "Entity memories",
      });
      const archivedId = crypto.randomUUID();
      const referencerId = crypto.randomUUID();
      const now = new Date();
      await db.insert(memories).values([
        {
          id: archivedId,
          projectId: scaffold.projectId,
          seq: 1,
          description: "archived exact sentinel",
          kindId,
          content: "ARCHIVED_EXACT_BODY",
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          migratedToRuleAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: referencerId,
          projectId: scaffold.projectId,
          seq: 2,
          description: "live referencer",
          kindId,
          content: "See memory://1.",
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await db.insert(memoryConnections).values({
        id: crypto.randomUUID(),
        fromMemory: referencerId,
        toMemory: archivedId,
        label: null,
        position: 4,
      });

      const mock = makeMockServer();
      registerMemoryTools(
        mock.server,
        db,
        buildMcpSession(scaffold, "coordinator", { taskKind: "manager" }),
        runTool,
      );

      const exact = await call(mock.handlers, "get_memory", { id: 1 });
      expect(exact.isError ?? false).toBe(false);
      expect(exact.content[0]?.text).toContain("description: archived exact sentinel");
      expect(exact.content[0]?.text).toContain("linked_by: 2");
      expect(exact.content[0]?.text).toContain("ARCHIVED_EXACT_BODY");

      const search = await call(mock.handlers, "memory_search", {
        query: "archived exact sentinel",
        limit: 20,
        skip: 0,
      });
      expect(search.isError ?? false).toBe(false);
      expect(json(search).memories).toEqual([]);

      const update = await call(mock.handlers, "update_memory", {
        id: 1,
        visibility: ["worker"],
        rationale: "must remain immutable",
      });
      expect(errorText(update)).toBe(ARCHIVED_RULE_SOURCE_MODIFY_ERROR);

      const patch = await call(mock.handlers, "patch_memory", {
        id: 1,
        old_string: "DOES_NOT_EXIST",
        new_string: "replacement",
        rationale: "must remain immutable",
      });
      expect(errorText(patch)).toBe(ARCHIVED_RULE_SOURCE_MODIFY_ERROR);

      const remove = await call(mock.handlers, "delete_memory", { id: 1 });
      expect(errorText(remove)).toBe(ARCHIVED_RULE_SOURCE_DELETE_ERROR);

      const rows = await db.select().from(memories).where(eq(memories.id, archivedId));
      expect(rows[0]).toMatchObject({
        description: "archived exact sentinel",
        content: "ARCHIVED_EXACT_BODY",
        readOnly: false,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
