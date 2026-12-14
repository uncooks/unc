import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { randomUUID } from "node:crypto";
import {
  memories,
  memoryChunks,
  memoryKinds,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_MANAGER,
  projects,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { memoryRouter } from "@/server/trpc/routers/memory";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

function makeTestVector(text: string): number[] {
  const v: number[] = Array.from({ length: 384 }, () => 0);
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(31, hash) + text.charCodeAt(i);
    hash = hash & hash;
  }
  let s = Math.abs(hash) >>> 0;
  for (let i = 0; i < 384; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    v[i] = (s / 2 ** 32 - 0.5) * 2;
  }
  let mag = 0;
  for (let i = 0; i < 384; i++) mag += (v[i] ?? 0) ** 2;
  mag = Math.sqrt(mag);
  if (mag > 0) for (let i = 0; i < 384; i++) v[i] = (v[i] ?? 0) / mag;
  return v;
}
vi.mock("@/server/engine/memory/embedding/embed", () => ({
  embed: vi.fn((texts: string[]) => Promise.resolve(texts.map(makeTestVector))),
  embedOne: vi.fn((text: string) => Promise.resolve(makeTestVector(text))),
  resetExtractor: vi.fn(),
}));

describe("memory-list-rrf", () => {
  // Deterministic 384-dim unit vectors keyed by text — identical text ⇒ cosine 1.

  // No real model: the RRF embedding leg resolves its query vector through this.

  function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  interface SeedRow {
    seq: number;
    description: string;
    content: string;
    visibility?: number;
    readOnly?: boolean;
    unc?: boolean;
    /** Chunk bodies to index for this memory (drives the chunk-lexical leg). */
    chunks?: string[];
  }

  async function seed(db: TestDb, rows: SeedRow[]) {
    const scaffold = await scaffoldTask(db);
    const entityKindId = ulid();
    const uncKindId = ulid();
    await db.insert(memoryKinds).values([
      {
        id: entityKindId,
        projectId: scaffold.projectId,
        name: "entity",
        description: "Entity memories.",
      },
      {
        id: uncKindId,
        projectId: scaffold.projectId,
        name: UNC_KIND_NAME,
        description: "System guidance.",
      },
    ]);

    for (const r of rows) {
      const memoryId = ulid();
      await db.insert(memories).values({
        id: memoryId,
        projectId: scaffold.projectId,
        seq: r.seq,
        kindId: r.unc ? uncKindId : entityKindId,
        description: r.description,
        content: r.content,
        readOnly: r.readOnly ?? false,
        visibility: r.visibility ?? MEMORY_VISIBILITY_ALL,
        descriptionEmbedding: makeTestVector(r.description),
      });
      let charStart = 0;
      for (const [i, text] of (r.chunks ?? []).entries()) {
        await db.insert(memoryChunks).values({
          id: randomUUID(),
          memoryId,
          chunkIndex: i,
          kind: "entity",
          text,
          charStart,
          charEnd: Math.min(charStart + text.length, r.content.length),
          vector: makeTestVector(text),
        });
        charStart += text.length;
      }
    }

    return { scaffold, entityKindId };
  }

  describe("memory.list — RRF search (task 405)", () => {
    it("finds a memory whose only match is in the body", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold } = await seed(db, [
          {
            seq: 1,
            description: "Deployment runbook",
            content: "The rollback procedure drains the canary before promoting.",
            chunks: ["The rollback procedure drains the canary before promoting."],
          },
          {
            seq: 2,
            description: "Unrelated title",
            content: "Nothing to see here.",
            chunks: ["Nothing to see here."],
          },
        ]);

        const caller = memoryRouter.createCaller(makeCtx(scaffold, db));
        const res = await caller.list({
          projectId: scaffold.projectId,
          query: "rollback canary",
        });

        // The title-lexical leg cannot see "rollback" at all — only the chunk leg can.
        expect(res.items[0]?.seq).toBe(1);
        expect(res.total).toBeGreaterThanOrEqual(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps showing read-only, manager-only and task-scoped memories to a human", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold } = await seed(db, [
          {
            seq: 1,
            description: "quota policy overview",
            content: "Quota policy for agents.",
            readOnly: true,
          },
          {
            seq: 2,
            description: "quota policy internals",
            content: "Manager-only quota notes.",
            visibility: MEMORY_VISIBILITY_MANAGER,
          },
          {
            seq: 3,
            description: "quota policy draft",
            content: "Goal-scoped quota draft.",
          },
          {
            seq: 4,
            description: "quota policy in unc kind",
            content: "System guidance, never listed.",
            unc: true,
          },
        ]);

        const caller = memoryRouter.createCaller(makeCtx(scaffold, db));
        const res = await caller.list({
          projectId: scaffold.projectId,
          query: "quota policy",
        });

        const seqs = res.items.map((m) => m.seq).sort((a, b) => a - b);
        expect(seqs).toEqual([1, 2, 3]);
        expect(res.total).toBe(3);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("pages the fused result set", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold } = await seed(
          db,
          Array.from({ length: 5 }, (_, i) => ({
            seq: i + 1,
            description: `retention sweeper note ${String(i + 1)}`,
            content: "Retention sweeper behaviour.",
          })),
        );

        const caller = memoryRouter.createCaller(makeCtx(scaffold, db));
        const first = await caller.list({
          projectId: scaffold.projectId,
          query: "retention sweeper",
          limit: 2,
          offset: 0,
        });
        const second = await caller.list({
          projectId: scaffold.projectId,
          query: "retention sweeper",
          limit: 2,
          offset: 2,
        });

        expect(first.total).toBe(5);
        expect(second.total).toBe(5);
        expect(first.items).toHaveLength(2);
        expect(second.items).toHaveLength(2);
        // Disjoint pages of one stable ranking.
        const firstSeqs = first.items.map((m) => m.seq);
        const secondSeqs = second.items.map((m) => m.seq);
        expect(firstSeqs.some((s) => secondSeqs.includes(s))).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("still lists everything, seq-ordered, with no query", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { scaffold } = await seed(db, [
          { seq: 2, description: "second", content: "Second body." },
          { seq: 1, description: "first", content: "First body." },
          { seq: 3, description: "unc row", content: "Hidden.", unc: true },
        ]);

        const caller = memoryRouter.createCaller(makeCtx(scaffold, db));
        const res = await caller.list({ projectId: scaffold.projectId });
        expect(res.items.map((m) => m.seq)).toEqual([1, 2]);
        expect(res.total).toBe(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("memory-search-chunk", () => {
  // Deterministic 384-dim unit vectors keyed by text — identical text ⇒ cosine 1.

  // No real model: embedding mode resolves the query vector via this mock.

  function makeCtx(scaffold: { userId: string; accountId: string }, db: TestDb) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  describe("memory.searchAsAgent — matchedChunk", () => {
    it("returns the original-span snippet for a chunk-driven embedding hit", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        // Embedding-mode search is gated on the project flag.
        await db
          .update(projects)
          .set({ memoryEmbeddingSearch: true })
          .where(eq(projects.id, scaffold.projectId));

        const entityKindId = ulid();
        await db.insert(memoryKinds).values({
          id: entityKindId,
          projectId: scaffold.projectId,
          name: "entity",
          description: "Entity memories.",
        });

        // Description deliberately unrelated to the query; the match lives in a
        // content chunk. description_embedding left null ⇒ descCos coalesces to -1,
        // so the chunk drives the hit and carries a snippet.
        const content = "Intro sentence here. connection pool tuning notes follow.";
        const chunkText = "connection pool";
        const charStart = content.indexOf(chunkText);
        const charEnd = charStart + chunkText.length;
        const memoryId = ulid();
        await db.insert(memories).values({
          id: memoryId,
          projectId: scaffold.projectId,
          seq: 1,
          description: "Widget rendering pipeline internals",
          kindId: entityKindId,
          content,
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await db.insert(memoryChunks).values({
          id: randomUUID(),
          memoryId,
          chunkIndex: 0,
          kind: "entity",
          text: chunkText,
          charStart,
          charEnd,
          vector: makeTestVector(chunkText),
        });

        const caller = memoryRouter.createCaller(makeCtx(scaffold, db));
        const res = await caller.searchAsAgent({
          projectId: scaffold.projectId,
          agentId: scaffold.coordinator.id,
          query: chunkText,
        });

        const hit = res.memories.find((m) => m.id === 1);
        expect(hit).toBeDefined();
        expect(hit?.matchedChunk).toBe(chunkText);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("memory.searchAsAgent — 4-state search-mode switch", () => {
    // Shared fixture: one memory whose DESCRIPTION is unrelated to the query, with
    // the only relevant text living in a content chunk. The chunk is BOTH a textual
    // and (mock) embedding match for the query, so it surfaces in chunk-scoped modes
    // and stays hidden in description-only modes.
    async function withChunkOnlyMemory(
      run: (
        caller: ReturnType<typeof memoryRouter.createCaller>,
        ctx: { projectId: string; agentId: number; query: string },
      ) => Promise<void>,
    ) {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        const entityKindId = ulid();
        await db.insert(memoryKinds).values({
          id: entityKindId,
          projectId: scaffold.projectId,
          name: "entity",
          description: "Entity memories.",
        });

        const content = "Intro sentence here. connection pool tuning notes follow.";
        const chunkText = "connection pool";
        const charStart = content.indexOf(chunkText);
        const charEnd = charStart + chunkText.length;
        const memoryId = ulid();
        await db.insert(memories).values({
          id: memoryId,
          projectId: scaffold.projectId,
          seq: 1,
          description: "Widget rendering pipeline internals",
          kindId: entityKindId,
          content,
          readOnly: false,
          visibility: MEMORY_VISIBILITY_ALL,
          createdByAgentId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await db.insert(memoryChunks).values({
          id: randomUUID(),
          memoryId,
          chunkIndex: 0,
          kind: "entity",
          text: chunkText,
          charStart,
          charEnd,
          vector: makeTestVector(chunkText),
        });

        const caller = memoryRouter.createCaller(makeCtx(scaffold, db));
        await run(caller, {
          projectId: scaffold.projectId,
          agentId: scaffold.coordinator.id,
          query: chunkText,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    }

    it("embedding · description-only never surfaces a chunk snippet", async () => {
      await withChunkOnlyMemory(async (caller, { projectId, agentId, query }) => {
        const res = await caller.searchAsAgent({
          projectId,
          agentId,
          query,
          embeddingSearch: true,
          searchChunks: false,
        });
        // Embedding mode applies no WHERE filter without a floor, so the row still
        // returns — but description-only scope ignores chunks, so the chunk match
        // does NOT drive it and no snippet is attached (contrast the desc+chunks
        // test above, which yields matchedChunk).
        const hit = res.memories.find((m) => m.id === 1);
        expect(hit).toBeDefined();
        expect(hit?.matchedChunk).toBeNull();
      });
    });

    it("tsquery · description+chunks surfaces a chunk-only match with a snippet", async () => {
      await withChunkOnlyMemory(async (caller, { projectId, agentId, query }) => {
        const res = await caller.searchAsAgent({
          projectId,
          agentId,
          query,
          embeddingSearch: false,
          searchChunks: true,
        });
        const hit = res.memories.find((m) => m.id === 1);
        expect(hit).toBeDefined();
        expect(hit?.matchedChunk).toBe(query);
      });
    });

    it("tsquery · description-only hides a chunk-only match", async () => {
      await withChunkOnlyMemory(async (caller, { projectId, agentId, query }) => {
        const res = await caller.searchAsAgent({
          projectId,
          agentId,
          query,
          embeddingSearch: false,
          searchChunks: false,
        });
        expect(res.memories.find((m) => m.id === 1)).toBeUndefined();
      });
    });
  });
});
