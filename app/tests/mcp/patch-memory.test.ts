/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { memories, memoryChunks, memoryKinds } from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

// patch_memory re-chunks + re-embeds, so this whole suite needs the model.
const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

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

function call(
  handlers: Map<string, ToolHandler>,
  name: string,
  input: ToolInput,
): Promise<ToolResult> {
  return must(handlers.get(name), `handler ${name}`)(input);
}

function parseJson(result: ToolResult): JsonObject {
  const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected JSON object");
  }
  return parsed;
}
function expectOk(result: ToolResult): JsonObject {
  expect(result.isError ?? false).toBe(false);
  return parseJson(result);
}
function expectErr(result: ToolResult): string {
  expect(result.isError ?? false).toBe(true);
  const err = parseJson(result).error;
  if (typeof err !== "string") throw new Error("expected string error");
  return err;
}

/** Mirrors register-tools.ts runTool: unwraps withMcpMeta, swallows McpToolError. */
function makeRunTool() {
  return async <T>(_name: string, _input: object, fn: () => Promise<T>) => {
    try {
      const data = await fn();
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      const wire: JsonValue =
        brand === "__unc_with_meta__" ? (data as { data: JsonValue }).data : (data as JsonValue);
      return okJson(wire);
    } catch (e) {
      return errText(
        e instanceof McpToolError ? e.message : e instanceof Error ? e.message : "error",
      );
    }
  };
}

async function seedKind(db: TestDb, scaffold: ScaffoldResult): Promise<void> {
  await db.insert(memoryKinds).values({
    id: crypto.randomUUID(),
    projectId: scaffold.projectId,
    name: "entity",
    description: "Entity-type memories for tests.",
  });
}

async function contentOf(db: TestDb, projectId: string, seq: number): Promise<string> {
  const rows = await db
    .select({ content: memories.content })
    .from(memories)
    .where(and(eq(memories.projectId, projectId), eq(memories.seq, seq)))
    .limit(1);
  return must(rows[0], `memory seq ${String(seq)}`).content;
}

async function chunkTexts(db: TestDb, projectId: string, seq: number): Promise<string[]> {
  const idRows = await db
    .select({ id: memories.id })
    .from(memories)
    .where(and(eq(memories.projectId, projectId), eq(memories.seq, seq)))
    .limit(1);
  const memId = must(idRows[0], "memory id").id;
  const rows = await db
    .select({ text: memoryChunks.text })
    .from(memoryChunks)
    .where(eq(memoryChunks.memoryId, memId));
  return rows.map((r) => r.text);
}

function asNumber(data: JsonObject, key: string): number {
  const v = data[key];
  if (typeof v !== "number") throw new Error(`expected number for ${key}`);
  return v;
}

run("patch_memory", () => {
  it("replaces a single literal occurrence and rebuilds the index", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const created = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "patch target",
          kind: "entity",
          content: "The staging ledger reconciles drift against the runtime cache every cycle.",
        }),
      );
      const seq = asNumber(created, "id");

      const res = expectOk(
        await call(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "runtime cache",
          new_string: "distributed runtime cache",
          rationale: "test rationale",
        }),
      );
      expect(res.ok).toBe(true);

      const updated = await contentOf(db, scaffold.projectId, seq);
      expect(updated).toContain("distributed runtime cache");
      const texts = await chunkTexts(db, scaffold.projectId, seq);
      expect(texts.some((t) => t.includes("distributed runtime cache"))).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("errors when old_string is not found (no write)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const created = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "nm",
          kind: "entity",
          content: "Some original content body that stays intact.",
        }),
      );
      const seq = asNumber(created, "id");

      const err = expectErr(
        await call(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "absent substring",
          new_string: "whatever",
          rationale: "test rationale",
        }),
      );
      expect(err).toMatch(/not found/i);
      expect(await contentOf(db, scaffold.projectId, seq)).toBe(
        "Some original content body that stays intact.",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("errors when old_string is ambiguous (matches more than once)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const created = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "amb",
          kind: "entity",
          content: "alpha bridge alpha bridge crossing the canyon twice over.",
        }),
      );
      const seq = asNumber(created, "id");

      const err = expectErr(
        await call(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "alpha bridge",
          new_string: "beta bridge",
          rationale: "test rationale",
        }),
      );
      expect(err).toMatch(/ambiguous|2 times/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back the content change when new_string adds an unknown reference", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const original = "A clean body with a unique marker token here.";
      const created = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "rb",
          kind: "entity",
          content: original,
        }),
      );
      const seq = asNumber(created, "id");

      const err = expectErr(
        await call(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "unique marker token",
          new_string: "reference to memory://9999 here",
          rationale: "test rationale",
        }),
      );
      expect(err).toMatch(/Unknown memory references/i);
      // Transaction rolled back: content untouched.
      expect(await contentOf(db, scaffold.projectId, seq)).toBe(original);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns related-region suggestions for a region matching another memory", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const distinctive =
        "Quasar pipelines reconcile drift between the staging ledger and the runtime cache.";
      const a = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "memory A",
          kind: "entity",
          content: distinctive,
        }),
      );
      const aSeq = asNumber(a, "id");

      const b = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "memory B",
          kind: "entity",
          content: "Unrelated placeholder body about sidebar widget toggling layout.",
        }),
      );
      const bSeq = asNumber(b, "id");

      // Patch B so its new region is identical to A's chunk → cosine ≈ 1.0.
      const res = expectOk(
        await call(mock.handlers, "patch_memory", {
          id: bSeq,
          old_string: "Unrelated placeholder body about sidebar widget toggling layout.",
          new_string: distinctive,
          rationale: "test rationale",
        }),
      );
      const suggestions = res.suggestions;
      expect(Array.isArray(suggestions)).toBe(true);
      const ids = (suggestions as { id: number }[]).map((s) => s.id);
      expect(ids).toContain(aSeq);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/**
 * The 4096-char rejection used to say only "exceeds 4096 characters". Mined
 * sessions show what that cost: agents reworded and retried blind, one of them
 * five times against the same memory. The message now carries the arithmetic.
 */
run("content cap rejections", () => {
  it("names the resulting size, the overflow, and the headroom that was left", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      // A unique marker up front: a memory of pure "a" makes every old_string
      // ambiguous, which is a different rejection than the one under test.
      const stored = `MARKER${"a".repeat(3994)}`;
      const created = expectOk(
        await call(mock.handlers, "save_memory", {
          description: "cap subject",
          kind: "entity",
          content: stored,
        }),
      );
      const seq = asNumber(created, "id");

      // update: 4200 chars against a 4000-char row → 104 over, 96 of headroom.
      const updateErr = expectErr(
        await call(mock.handlers, "update_memory", {
          id: seq,
          content: "b".repeat(4200),
          rationale: "r",
        }),
      );
      expect(updateErr).toContain("would be 4200 chars");
      expect(updateErr).toContain("104 over the 4096 limit");
      expect(updateErr).toContain("stored: 4000 chars, 96 of headroom");
      expect(updateErr).toContain("split it into smaller atomic memories");

      // patch: the resulting size is what matters, not the replacement's.
      const patchErr = expectErr(
        await call(mock.handlers, "patch_memory", {
          id: seq,
          old_string: "MARKER",
          new_string: "c".repeat(206),
          rationale: "r",
        }),
      );
      expect(patchErr).toContain("would be 4200 chars");
      expect(patchErr).toContain("104 over the 4096 limit");
      expect(patchErr).toContain("stored: 4000 chars, 96 of headroom");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits headroom on save, where there is no prior row to have any", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db);
      await seedKind(db, scaffold);
      const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
      const mock = makeMockServer();
      registerMemoryTools(mock.server, db, session, makeRunTool());

      const err = expectErr(
        await call(mock.handlers, "save_memory", {
          description: "too big",
          kind: "entity",
          content: "d".repeat(5000),
        }),
      );
      expect(err).toContain("would be 5000 chars");
      expect(err).toContain("904 over the 4096 limit");
      expect(err).not.toContain("headroom");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
