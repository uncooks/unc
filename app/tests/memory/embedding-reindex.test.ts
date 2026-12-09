import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { ulid } from "ulid";
import { type PGlite } from "@electric-sql/pglite";
import {
  memories,
  memoryChunks,
  memoryKinds,
  memoryStages,
  memoryStageChunks,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { reindexProject } from "@/server/engine/memory/embedding/reindex";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, buildMcpSession, type ScaffoldResult } from "../helpers/fixtures";
import { embed, embedOne, embedPrewarmEnabled } from "@/server/engine/memory/embedding/embed";
import { embeddingConfig } from "@/server/engine/memory/embedding/config";
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type JsonObject, type JsonValue } from "@/lib/json-value";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { okJson, errText } from "@/server/mcp/register-tools";
import { McpToolError } from "@/server/engine/delivery";
import { computeMemoryIndex } from "@/server/engine/memory/embedding/incremental";
import { must } from "../helpers/assert";

describe("embedding-reindex", () => {
  const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

  interface SeededIds {
    projectId: string;
    entityKindId: string;
    uncKindId: string;
    normalId: string;
    readOnlyId: string;
    uncMemoryId: string;
    archivedRuleSourceId: string;
  }

  async function seed(db: TestDb): Promise<SeededIds> {
    const { projectId } = await scaffoldTask(db);
    const entityKindId = ulid();
    const uncKindId = ulid();
    await db.insert(memoryKinds).values([
      { id: entityKindId, projectId, name: "entity", description: "Entity memories." },
      { id: uncKindId, projectId, name: UNC_KIND_NAME, description: "System guidance." },
    ]);

    const now = new Date();
    const base = {
      projectId,
      visibility: 7,
      createdByAgentId: null,
      createdAt: now,
      updatedAt: now,
    };
    const normalId = ulid();
    const readOnlyId = ulid();
    const uncMemoryId = ulid();
    const archivedRuleSourceId = ulid();
    await db.insert(memories).values([
      {
        ...base,
        id: normalId,
        seq: 1,
        kindId: entityKindId,
        readOnly: false,
        description: "Runtime ownership and required fields for the runtime table.",
        content:
          "The runtime table tracks ownerType and ownerId for each connected runtime.\n\nRequired fields include the adapter entry and usage accounting per adapter.",
      },
      {
        ...base,
        id: readOnlyId,
        seq: 2,
        kindId: entityKindId,
        readOnly: true,
        description: "A read-only memory injected into every agent prompt.",
        content: "This read-only memory has plenty of indexable words but must be skipped.",
      },
      {
        ...base,
        id: uncMemoryId,
        seq: 3,
        kindId: uncKindId,
        readOnly: false,
        description: "System guidance that should never be embedded into the index.",
        content: "This unc guidance memory has enough words yet must be skipped entirely.",
      },
      {
        ...base,
        id: archivedRuleSourceId,
        seq: 4,
        kindId: entityKindId,
        // Exercise a malformed legacy row: archive status, not readOnly, is the
        // authoritative exclusion from every derived memory index.
        readOnly: false,
        migratedToRuleAt: now,
        description: "Archived migrated rule source that must never be indexed.",
        content: "This archived source has plenty of indexable words but belongs only to Rules.",
      },
    ]);

    return {
      projectId,
      entityKindId,
      uncKindId,
      normalId,
      readOnlyId,
      uncMemoryId,
      archivedRuleSourceId,
    };
  }

  run("reindexProject", () => {
    let db: TestDb;
    let pglite: PGlite | undefined;

    // Generous hook timeout: the first PGlite build in a file runs the slow
    // drizzle-kit pushSchema template dump, which can exceed vitest's default
    // 10s hookTimeout on a cold/contended CI runner.
    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    }, 60_000);
    afterEach(async () => {
      if (pglite) await destroyTestDatabase(pglite);
      pglite = undefined;
    }, 60_000);

    it("indexes only kind != unc AND readOnly = false", async () => {
      const ids = await seed(db);
      const result = await reindexProject(db, ids.projectId);

      expect(result.memoriesIndexed).toBe(1);
      expect(result.chunksWritten).toBeGreaterThan(0);

      const chunks = await db
        .select({
          memoryId: memoryChunks.memoryId,
          kind: memoryChunks.kind,
          text: memoryChunks.text,
          charStart: memoryChunks.charStart,
          charEnd: memoryChunks.charEnd,
        })
        .from(memoryChunks)
        .where(eq(memoryChunks.memoryId, ids.normalId));
      expect(chunks.length).toBe(result.chunksWritten);
      expect(chunks.every((c) => c.kind === "entity")).toBe(true);

      // Each chunk carries a usable source span into the memory's content.
      const normalContent = (
        await db
          .select({ content: memories.content })
          .from(memories)
          .where(eq(memories.id, ids.normalId))
      )[0]?.content;
      expect(normalContent).toBeDefined();
      for (const c of chunks) {
        expect(c.charStart).toBeGreaterThanOrEqual(0);
        expect(c.charEnd).toBeGreaterThan(c.charStart);
        expect(c.charEnd).toBeLessThanOrEqual(normalContent?.length ?? 0);
      }

      // No chunks for the read-only or unc memories.
      for (const skipped of [ids.readOnlyId, ids.uncMemoryId, ids.archivedRuleSourceId]) {
        const rows = await db
          .select({ id: memoryChunks.id })
          .from(memoryChunks)
          .where(eq(memoryChunks.memoryId, skipped));
        expect(rows.length).toBe(0);
      }

      // description_embedding set for the indexable memory, NULL for the rest.
      const embeddedIds = await db
        .select({ id: memories.id })
        .from(memories)
        .where(
          and(eq(memories.projectId, ids.projectId), isNotNull(memories.descriptionEmbedding)),
        );
      expect(embeddedIds.map((r) => r.id)).toEqual([ids.normalId]);

      const normal = await db
        .select({ vec: memories.descriptionEmbedding })
        .from(memories)
        .where(eq(memories.id, ids.normalId));
      expect(normal[0]?.vec).toHaveLength(384);
    });

    it("is idempotent across repeated runs", async () => {
      const ids = await seed(db);
      const first = await reindexProject(db, ids.projectId);
      const second = await reindexProject(db, ids.projectId);
      expect(second).toEqual(first);

      const total = await db.select({ id: memoryChunks.id }).from(memoryChunks);
      expect(total.length).toBe(first.chunksWritten);
    });

    it("clears stale vectors when a memory becomes read-only", async () => {
      const ids = await seed(db);
      await reindexProject(db, ids.projectId);

      await db.update(memories).set({ readOnly: true }).where(eq(memories.id, ids.normalId));
      const result = await reindexProject(db, ids.projectId);

      expect(result.memoriesIndexed).toBe(0);
      expect(result.chunksWritten).toBe(0);
      const remaining = await db.select({ id: memoryChunks.id }).from(memoryChunks);
      expect(remaining.length).toBe(0);
      const stillEmbedded = await db
        .select({ id: memories.id })
        .from(memories)
        .where(isNotNull(memories.descriptionEmbedding));
      expect(stillEmbedded.length).toBe(0);
    });

    it("clears stale derived index rows for an archived source even when readOnly is malformed false", async () => {
      const ids = await seed(db);
      const staleVector = Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
      await db
        .update(memories)
        .set({ descriptionEmbedding: staleVector })
        .where(eq(memories.id, ids.archivedRuleSourceId));
      await db.insert(memoryChunks).values({
        id: ulid(),
        memoryId: ids.archivedRuleSourceId,
        chunkIndex: 0,
        kind: "entity",
        text: "stale archived chunk",
        charStart: 0,
        charEnd: 20,
        vector: staleVector,
      });

      await reindexProject(db, ids.projectId);

      const chunks = await db
        .select({ id: memoryChunks.id })
        .from(memoryChunks)
        .where(eq(memoryChunks.memoryId, ids.archivedRuleSourceId));
      expect(chunks).toEqual([]);
      const archived = await db
        .select({ embedding: memories.descriptionEmbedding })
        .from(memories)
        .where(eq(memories.id, ids.archivedRuleSourceId));
      expect(archived[0]?.embedding).toBeNull();
    });
  });
});

describe("embedding-embed", () => {
  // Embedding parity test. Loads the real bge-small model (downloads ~30 MB on
  // first run to env.cacheDir), so it's heavier than the pure unit tests. Set
  // SKIP_EMBED_TESTS=1 to skip in fully-offline environments.

  const run = process.env.SKIP_EMBED_TESTS ? describe.skip : describe;

  function dot(a: number[], b: number[]): number {
    return a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
  }

  // Captured from the parity-proven prototype (bge-small, CLS pooling, fp32,
  // normalized). These two sentences embed to cosine ~0.9379; v0's leading dims
  // pin the exact pooling/normalization path.
  const SENT_A = "The coordinator approves the plan.";
  const SENT_B = "Plan approval by the coordinator role.";
  const EXPECTED_COS = 0.937878;
  const EXPECTED_V0_HEAD = [-0.017029, -0.002358, -0.01096, -0.026138, -0.032001];

  run("embed (bge-small)", () => {
    it("produces 384-dim L2-normalized vectors", async () => {
      const [v] = await embed([SENT_A]);
      expect(v).toBeDefined();
      expect(v).toHaveLength(embeddingConfig.embed.dimensions);
      expect(Math.sqrt(dot(v ?? [], v ?? []))).toBeCloseTo(1, 5);
    }, 120_000);

    it("matches the prototype (CLS pooling parity)", async () => {
      const [v0, v1] = await embed([SENT_A, SENT_B]);
      expect(dot(v0 ?? [], v1 ?? [])).toBeCloseTo(EXPECTED_COS, 3);
      EXPECTED_V0_HEAD.forEach((expected, i) => {
        expect(v0?.[i] ?? 0).toBeCloseTo(expected, 3);
      });
    }, 120_000);

    it("is deterministic and batch-invariant", async () => {
      const single = await embedOne(SENT_A);
      const [batched] = await embed([SENT_A, SENT_B]);
      single.forEach((x, i) => {
        expect(x).toBeCloseTo(batched?.[i] ?? 0, 5);
      });
    }, 120_000);

    it("returns [] for empty input", async () => {
      expect(await embed([])).toEqual([]);
    });
  });

  // Model-free: the boot pre-warm's gate. It must stay off in test runs (a 380ms
  // process freeze buys nothing where embedOne is mocked) and killable in prod.
  describe("embedPrewarmEnabled", () => {
    it("is off under Vitest and the PGlite bootstrap, on otherwise", () => {
      expect(embedPrewarmEnabled({ NODE_ENV: "test" })).toBe(false);
      expect(embedPrewarmEnabled({ E2E_DB: "pglite" })).toBe(false);
      expect(embedPrewarmEnabled({ MEMORY_EMBED_PREWARM_DISABLED: "true" })).toBe(false);
      expect(embedPrewarmEnabled({ NODE_ENV: "production" })).toBe(true);
    });
  });
});

describe("incremental-reindex", () => {
  /* eslint-disable @typescript-eslint/no-restricted-types -- tests parse JSON-RPC responses and assert on loose shapes */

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
  function expectOk(result: ToolResult): JsonObject {
    expect(result.isError ?? false).toBe(false);
    const parsed = JSON.parse(result.content[0]?.text ?? "{}") as JsonValue;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("obj");
    return parsed;
  }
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

  async function seedKinds(db: TestDb, scaffold: ScaffoldResult): Promise<void> {
    await db.insert(memoryKinds).values([
      {
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        name: "entity",
        description: "Entity.",
      },
      {
        id: crypto.randomUUID(),
        projectId: scaffold.projectId,
        name: UNC_KIND_NAME,
        description: "Guidance.",
      },
    ]);
  }
  async function memId(
    db: TestDb,
    projectId: string,
    seq: number,
    staged = false,
  ): Promise<string> {
    if (staged) {
      const [row] = await db
        .select({ id: memoryStages.id })
        .from(memoryStages)
        .where(and(eq(memoryStages.projectId, projectId), eq(memoryStages.seq, seq)))
        .limit(1);
      return must(row, `stage seq ${String(seq)}`).id;
    }
    const rows = await db
      .select({ id: memories.id })
      .from(memories)
      .where(and(eq(memories.projectId, projectId), eq(memories.seq, seq)))
      .limit(1);
    return must(rows[0], `memory seq ${String(seq)}`).id;
  }
  async function chunkTexts(db: TestDb, id: string, staged = false): Promise<string[]> {
    if (staged) {
      const rows = await db
        .select({ text: memoryStageChunks.text })
        .from(memoryStageChunks)
        .where(eq(memoryStageChunks.stageId, id));
      return rows.map((r) => r.text);
    }
    const rows = await db
      .select({ text: memoryChunks.text })
      .from(memoryChunks)
      .where(eq(memoryChunks.memoryId, id));
    return rows.map((r) => r.text);
  }
  async function descEmbedding(db: TestDb, id: string, staged = false): Promise<number[] | null> {
    if (staged) {
      const [row] = await db
        .select({ v: memoryStages.descriptionEmbedding })
        .from(memoryStages)
        .where(eq(memoryStages.id, id))
        .limit(1);
      return must(row, "stage row").v;
    }
    const rows = await db
      .select({ v: memories.descriptionEmbedding })
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    return must(rows[0], "memory row").v;
  }

  // Pure (no model): non-indexable memories yield an empty index without embedding.
  describe("computeMemoryIndex non-indexable short-circuit", () => {
    it("returns an empty index for a read-only memory", async () => {
      const idx = await computeMemoryIndex({
        content: "Plenty of indexable words here about runtime ownership and adapters.",
        description: "A read-only memory",
        kindName: "entity",
        readOnly: true,
      });
      expect(idx.chunks).toEqual([]);
      expect(idx.descriptionVector).toBeNull();
    });
    it("returns an empty index for an unc-kind memory", async () => {
      const idx = await computeMemoryIndex({
        content: "Plenty of indexable words here about runtime ownership and adapters.",
        description: "Unc guidance",
        kindName: UNC_KIND_NAME,
        readOnly: false,
      });
      expect(idx.chunks).toEqual([]);
      expect(idx.descriptionVector).toBeNull();
    });
  });

  const taskKinds = ["regular", "manager"] as const;
  run.each(taskKinds)("incremental re-index on MCP writes (%s)", (taskKind) => {
    const staged = taskKind === "regular";
    it("save_memory builds chunks + a description embedding", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        await seedKinds(db, scaffold);
        const mock = makeMockServer();
        registerMemoryTools(
          mock.server,
          db,
          buildMcpSession(scaffold, "coordinator", { taskKind }),
          makeRunTool(),
        );

        const created = expectOk(
          await call(mock.handlers, "save_memory", {
            description: "runtime ownership",
            kind: "entity",
            content: "The runtime table tracks ownerType and ownerId for each connected runtime.",
          }),
        );
        const id = await memId(db, scaffold.projectId, created.id as number, staged);
        expect((await chunkTexts(db, id, staged)).length).toBeGreaterThan(0);
        expect(await descEmbedding(db, id, staged)).toHaveLength(384);
        if (staged) {
          expect(await db.select().from(memories)).toEqual([]);
          expect(await db.select().from(memoryChunks)).toEqual([]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("update_memory content change rebuilds the chunks", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        await seedKinds(db, scaffold);
        const session = buildMcpSession(scaffold, "coordinator", { taskKind });
        const mock = makeMockServer();
        registerMemoryTools(mock.server, db, session, makeRunTool());

        const created = expectOk(
          await call(mock.handlers, "save_memory", {
            description: "before",
            kind: "entity",
            content: "Original sentence about pelican migration across the wetlands each spring.",
          }),
        );
        const seq = created.id as number;
        const id = await memId(db, scaffold.projectId, seq, staged);

        expectOk(
          await call(mock.handlers, "update_memory", {
            id: seq,
            content: "Replaced sentence about volcanic basalt columns cooling along the coastline.",
            rationale: "rewrite",
          }),
        );
        const texts = await chunkTexts(db, id, staged);
        expect(texts.some((t) => t.includes("basalt columns"))).toBe(true);
        expect(texts.some((t) => t.includes("pelican migration"))).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("delete_memory clears the memory's chunks", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        await seedKinds(db, scaffold);
        const session = buildMcpSession(scaffold, "coordinator", { taskKind });
        const mock = makeMockServer();
        registerMemoryTools(mock.server, db, session, makeRunTool());

        const created = expectOk(
          await call(mock.handlers, "save_memory", {
            description: "to delete",
            kind: "entity",
            content: "A disposable memory with enough indexable words to produce a chunk row.",
          }),
        );
        const seq = created.id as number;
        const id = await memId(db, scaffold.projectId, seq, staged);
        expect((await chunkTexts(db, id, staged)).length).toBeGreaterThan(0);

        expectOk(await call(mock.handlers, "delete_memory", { id: seq }));
        expect(await chunkTexts(db, id, staged)).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  run("non-indexable MCP writes", () => {
    it("unc-kind save produces no chunks and a null description embedding", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        await seedKinds(db, scaffold);
        // Manager session — only managers may create unc memories.
        const session = buildMcpSession(scaffold, "coordinator", { taskKind: "manager" });
        const mock = makeMockServer();
        registerMemoryTools(mock.server, db, session, makeRunTool());

        const created = expectOk(
          await call(mock.handlers, "save_memory", {
            description: "system guidance",
            kind: UNC_KIND_NAME,
            content:
              "This unc guidance has plenty of words yet must never be embedded into the index.",
          }),
        );
        const id = await memId(db, scaffold.projectId, created.id as number);
        expect(await chunkTexts(db, id)).toEqual([]);
        expect(await descEmbedding(db, id)).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
