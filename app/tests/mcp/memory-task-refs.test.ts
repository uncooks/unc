/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { memoryKinds } from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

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

function makeRunTool() {
  return async <T>(_toolName: string, _input: object, fn: () => Promise<T>) => {
    try {
      const data = await fn();
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      const wireData: JsonValue =
        brand === "__unc_with_meta__" ? (data as { data: JsonValue }).data : (data as JsonValue);
      return okJson(wireData);
    } catch (e) {
      const msg = e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error";
      return errText(msg);
    }
  };
}

async function setupEntityKind(db: TestDb, scaffold: ScaffoldResult): Promise<void> {
  await db.insert(memoryKinds).values({
    id: ulid(),
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity-type memories for tests.",
  });
}

function expectError(result: ToolResult): string {
  expect(result.isError ?? false).toBe(true);
  return result.content[0]?.text ?? "";
}

function asNumber(v: JsonValue | undefined, name: string): number {
  if (typeof v !== "number") throw new Error(`expected number for ${name}`);
  return v;
}

function expectOk(result: ToolResult): JsonObject {
  expect(result.isError ?? false).toBe(false);
  const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected JSON object");
  }
  return parsed;
}

const taskKinds = ["regular", "manager"] as const;
describe.each(taskKinds)("memory writes reject task-number references (%s)", (taskKind) => {
  it("save_memory rejects task refs in description and content", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupEntityKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { taskKind });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const inDescription = expectError(
        await callHandler(mock.handlers, "save_memory", {
          description: "Fix introduced by task #299",
          kind: "entity",
          content: "Timeless content.",
        }),
      );
      expect(inDescription).toMatch(/task number/i);
      expect(inDescription).toContain("task #299");

      const inContent = expectError(
        await callHandler(mock.handlers, "save_memory", {
          description: "A clean description",
          kind: "entity",
          content: "Details are in task_200.",
        }),
      );
      expect(inContent).toContain("task_200");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("save_memory still succeeds for clean fields", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupEntityKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { taskKind });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const saved = expectOk(
        await callHandler(mock.handlers, "save_memory", {
          description: "Timeless knowledge about rendering",
          kind: "entity",
          content: "The widget is rendered once per frame.",
        }),
      );
      expect(typeof saved.id).toBe("number");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("update_memory rejects a task ref in supplied content", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupEntityKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { taskKind });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const saved = expectOk(
        await callHandler(mock.handlers, "save_memory", {
          description: "Timeless knowledge",
          kind: "entity",
          content: "Clean content.",
        }),
      );
      const seq = asNumber(saved.id, "save_memory.id");

      const rejected = expectError(
        await callHandler(mock.handlers, "update_memory", {
          id: seq,
          content: "Now references task 261.",
          rationale: "edit",
        }),
      );
      expect(rejected).toContain("task 261");

      // A clean update still works.
      const ok = expectOk(
        await callHandler(mock.handlers, "update_memory", {
          id: seq,
          content: "Still clean content.",
          rationale: "edit",
        }),
      );
      expect(ok.ok).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("patch_memory rejects introducing a task ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupEntityKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { taskKind });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const saved = expectOk(
        await callHandler(mock.handlers, "save_memory", {
          description: "Timeless knowledge",
          kind: "entity",
          content: "The original sentence.",
        }),
      );
      const seq = asNumber(saved.id, "save_memory.id");

      const rejected = expectError(
        await callHandler(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "The original sentence.",
          new_string: "See task-300 instead.",
          rationale: "test rationale",
        }),
      );
      expect(rejected).toContain("task-300");

      const ok = expectOk(
        await callHandler(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "The original sentence.",
          new_string: "A revised clean sentence.",
          rationale: "test rationale",
        }),
      );
      expect(ok.ok).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows backticked task-ref examples but still rejects prose refs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await setupEntityKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { taskKind });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      // A memory documenting the guard quotes the ref spellings in backticks.
      const saved = expectOk(
        await callHandler(mock.handlers, "save_memory", {
          description: "The task-ref guard shape and behaviour",
          kind: "entity",
          content:
            "Rejects `task #299`, `task_200`, `task-300`, and `task299`; backticked spans are exempt.",
        }),
      );
      const seq = asNumber(saved.id, "save_memory.id");

      // Patching an unrelated region of that memory still works despite the
      // literal task-ref examples living elsewhere in the content.
      const patched = expectOk(
        await callHandler(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "backticked spans are exempt.",
          new_string: "backticked spans are exempt from the guard.",
          rationale: "clarify wording",
        }),
      );
      expect(patched.ok).toBe(true);

      // But an unquoted prose ref anywhere in the resulting content is rejected.
      const rejected = expectError(
        await callHandler(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "backticked spans are exempt from the guard.",
          new_string: "see task 261 for the follow-up.",
          rationale: "regress",
        }),
      );
      expect(rejected).toContain("task 261");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
