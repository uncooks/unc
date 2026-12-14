import type { RunTool } from "@/server/mcp/register-tools";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { memories, memoryKinds } from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

// Writes re-chunk + re-embed, same as the patch_memory suite.
const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

type ToolInput = Record<string, JsonValue>;
type ToolResult = Awaited<ReturnType<RunTool>>;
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
  const text = result.content[0]?.text ?? "{}";
  const parsed = JSON.parse(text.replace(/^version: [^\n]+\n\n?/, "")) as JsonValue;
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
  return async (
    _name: string,
    _input: unknown,
    fn: () => Promise<unknown>,
  ): Promise<ToolResult> => {
    try {
      const result = await fn();
      // Event metadata wraps the wire payload, plain text included.
      const data =
        typeof result === "object" &&
        result !== null &&
        (result as { _brand?: string })._brand === "__unc_with_meta__"
          ? (result as { data: unknown }).data
          : result;
      const isObj = typeof data === "object" && data !== null;
      const brand = isObj ? (data as { _brand?: string })._brand : undefined;
      if (brand === "__unc_plain_text__") {
        return { content: [{ type: "text", text: (data as { text: string }).text }] };
      }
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

async function rowOf(db: TestDb, projectId: string, seq: number) {
  const rows = await db
    .select({ content: memories.content, version: memories.version })
    .from(memories)
    .where(and(eq(memories.projectId, projectId), eq(memories.seq, seq)))
    .limit(1);
  return must(rows[0], `memory seq ${String(seq)}`);
}

function asNumber(data: JsonObject, key: string): number {
  const v = data[key];
  if (typeof v !== "number") throw new Error(`expected number for ${key}`);
  return v;
}

/** Registers the memory tools twice: once as the `mem` CLI, once as anyone else. */
async function setup(db: TestDb) {
  const scaffold = await scaffoldTask(db);
  await seedKind(db, scaffold);
  const session = buildMcpSession(scaffold, "coordinator", { source: "client_mcp" });
  const loaded = new Set<string>();

  const asMem = makeMockServer();
  registerMemoryTools(asMem.server, db, session, makeRunTool(), loaded, undefined, true);
  const asAgent = makeMockServer();
  registerMemoryTools(asAgent.server, db, session, makeRunTool(), loaded, undefined, false);

  const created = expectOk(
    await call(asMem.handlers, "save_memory", {
      description: "version target",
      kind: "entity",
      content: "The staging ledger reconciles drift against the runtime cache every cycle.",
    }),
  );
  return { scaffold, mem: asMem.handlers, agent: asAgent.handlers, seq: asNumber(created, "id") };
}

run("memory versioning", () => {
  it("renders the version for the mem client and hides it from everyone else", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { mem, agent, seq } = await setup(db);

      const forMem = (await call(mem, "get_memory", { id: seq })).content[0]?.text ?? "";
      expect(forMem).toContain("version: 1");

      // The line is plumbing for `mem`, which strips it before printing. An
      // agent calling get_memory directly must never see a version at all.
      const forAgent = (await call(agent, "get_memory", { id: seq })).content[0]?.text ?? "";
      expect(forAgent).not.toContain("version:");
      expect(forAgent).toContain("chars: ");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("bumps the version on update and on patch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, mem, seq } = await setup(db);
      expect((await rowOf(db, scaffold.projectId, seq)).version).toBe(1);

      expectOk(
        await call(mem, "update_memory", { id: seq, content: "rewritten body", rationale: "r" }),
      );
      expect((await rowOf(db, scaffold.projectId, seq)).version).toBe(2);

      expectOk(
        await call(mem, "patch_memory", {
          id: seq,
          old_string: "rewritten",
          new_string: "patched",
          rationale: "r",
        }),
      );
      const after = await rowOf(db, scaffold.projectId, seq);
      expect(after.version).toBe(3);
      expect(after.content).toBe("patched body");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an update composed against a version that has moved on, and writes nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, mem, seq } = await setup(db);
      expectOk(
        await call(mem, "update_memory", {
          id: seq,
          content: "second writer wins",
          rationale: "r",
        }),
      );

      const err = expectErr(
        await call(mem, "update_memory", {
          id: seq,
          content: "stale body",
          rationale: "r",
          version: 1,
        }),
      );
      expect(err).toContain("changed since you read it");
      // It names the memory (which the agent already knows) and nothing else:
      // no version vocabulary, so there is no number to quote back.
      expect(err.toLowerCase()).not.toContain("version");

      const after = await rowOf(db, scaffold.projectId, seq);
      expect(after.content).toBe("second writer wins");
      expect(after.version).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a stale patch the same way", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, mem, seq } = await setup(db);
      expectOk(
        await call(mem, "update_memory", { id: seq, content: "alpha beta", rationale: "r" }),
      );

      const err = expectErr(
        await call(mem, "patch_memory", {
          id: seq,
          old_string: "alpha",
          new_string: "gamma",
          rationale: "r",
          version: 1,
        }),
      );
      expect(err).toContain("changed since you read it");
      expect((await rowOf(db, scaffold.projectId, seq)).content).toBe("alpha beta");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The reason the guard is a CAS and not a comparison: both handlers resolve
   * their row BEFORE opening a transaction, so a check against that snapshot
   * would let both pass and the later write would erase the earlier one.
   */
  it("lets exactly one of two concurrent writers at the same version through", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, mem, seq } = await setup(db);

      const results = await Promise.all([
        call(mem, "update_memory", { id: seq, content: "writer one", rationale: "r", version: 1 }),
        call(mem, "update_memory", { id: seq, content: "writer two", rationale: "r", version: 1 }),
      ]);
      const ok = results.filter((r) => !(r.isError ?? false));
      const failed = results.filter((r) => r.isError ?? false);
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(expectErr(must(failed[0], "loser"))).toContain("changed since you read it");

      const after = await rowOf(db, scaffold.projectId, seq);
      expect(["writer one", "writer two"]).toContain(after.content);
      expect(after.version).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still writes, and still increments, when no version is quoted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, mem, seq } = await setup(db);
      expectOk(
        await call(mem, "update_memory", { id: seq, content: "unconditional", rationale: "r" }),
      );
      const after = await rowOf(db, scaffold.projectId, seq);
      expect(after.content).toBe("unconditional");
      expect(after.version).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
