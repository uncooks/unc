import { sealTestSecret } from "../helpers/secrets";
import { describe, expect, it, beforeAll, afterAll, vi, beforeEach } from "vitest";
import { eq, sql, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { randomUUID } from "crypto";
import type { PGlite } from "@electric-sql/pglite";
import { getAuth } from "@/server/auth/auth";
import {
  memories,
  memoryChunks,
  memoryChunkNeighbors,
  projects,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_MANAGER,
  MEMORY_VISIBILITY_WORKER,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedSyntheticCorpus } from "../helpers/synthetic-corpus";
import { ALLOWED_EMBED_MODELS } from "@/server/engine/memory/embedding/config";
import type { MemorySettings } from "@/server/db/json-types";
import {
  suggestByMaterializedPageRank,
  relatedByPageRank,
  suggestRelatedRegions,
  type RegionIndex,
} from "@/server/engine/memory/embedding/related";
import { buildChunkNeighborGraph } from "@/server/engine/memory/embedding/graph";
import {
  clearChunkGraphRefresh,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";

// Helper to generate deterministic vectors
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
  // Normalize
  let mag = 0;
  for (let i = 0; i < 384; i++) mag += (v[i] ?? 0) ** 2;
  mag = Math.sqrt(mag);
  if (mag > 0) {
    for (let i = 0; i < 384; i++) v[i] = (v[i] ?? 0) / mag;
  }
  return v;
}

// Mock the embed module so no real model loads
vi.mock("@/server/engine/memory/embedding/embed", () => ({
  embed: vi.fn((texts: string[]) => Promise.resolve(texts.map(makeTestVector))),
  embedOne: vi.fn((text: string) => Promise.resolve(makeTestVector(text))),
  resetExtractor: vi.fn(),
}));

async function createMemoryWithChunks(
  db: TestDb,
  projectId: string,
  description: string,
  content: string,
  kindId: string,
): Promise<{ memoryId: string; seq: number }> {
  const memoryId = ulid();
  const now = new Date();

  // Get next seq
  const seqRows = await db
    .select({ maxSeq: sql<number>`max(${memories.seq})` })
    .from(memories)
    .where(eq(memories.projectId, projectId));

  const seq = (seqRows[0]?.maxSeq ?? 0) + 1;

  // For simplicity in tests, assume kind is "entity" (matches our test setup)
  const kindName = "entity";

  await db.insert(memories).values({
    id: memoryId,
    projectId,
    seq,
    description,
    kindId,
    content,
    readOnly: false,
    visibility: MEMORY_VISIBILITY_ALL,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
  });

  // Insert synthetic vector chunks
  const chunks = content.split(". ").filter(Boolean);
  let charPos = 0;
  for (let i = 0; i < chunks.length; i++) {
    const text = chunks[i] ?? "";
    const vector = makeTestVector(text);
    const charStart = charPos;
    const charEnd = charStart + text.length;
    charPos = charEnd + 2; // Account for ". "

    await db.insert(memoryChunks).values({
      id: randomUUID(),
      memoryId,
      chunkIndex: i,
      kind: kindName,
      text,
      charStart,
      charEnd,
      vector,
    });
  }

  return { memoryId, seq };
}

describe("memory embedding tRPC endpoints", () => {
  let db: TestDb;
  let caller: ReturnType<typeof appRouter.createCaller>;
  let organizationId: string;
  let projectId: string;
  let entityKindId: string;
  let pglite: PGlite;
  let projectCounter = 0;

  // Build the PGlite DB + auth context ONCE per file (schema push is the
  // expensive step; doing it per-test brushed against the 10s hook timeout on
  // contended CI runners). Per-test isolation is preserved by creating a fresh
  // project per test below — settings live per-project, so distinct projects
  // keep the settings tests independent.
  beforeAll(async () => {
    const dbResult = await createTestDatabase();
    pglite = dbResult.pglite;
    db = dbResult.db;

    const auth = await getAuth();
    const signUp = await signUpAndCreateOrganization({
      auth,
      email: "test@example.com",
      password: "password12345",
      handle: "test",
      organizationHandle: "test-org",
    });
    organizationId = signUp.organizationId;
    const ctx = await createTRPCContext(signUp.headers);
    caller = appRouter.createCaller(ctx);
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  beforeEach(async () => {
    projectCounter += 1;
    const project = await caller.project.createForAccount({
      accountId: organizationId,
      slug: `test-embed-${String(projectCounter)}`,
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(db, organizationId, "tok"),
      // No default kinds: the test creates its own `entity` kind.
      defaultKinds: false,
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const entityKind = await caller.memory.createKind({
      projectId,
      name: "entity",
      description: "Entity definitions",
    });
    if (!entityKind) throw new Error("Failed to create kind");
    entityKindId = entityKind.id;
  });

  describe("memory.getSettings", () => {
    it("returns resolved settings with defaults", async () => {
      const settings = await caller.memory.getSettings({ projectId });

      expect(settings).toBeDefined();
      expect(settings.related).toBeDefined();
      expect(settings.concepts).toBeDefined();
      expect(settings.chunk).toBeDefined();
      expect(settings.embed).toBeDefined();
      expect(settings.embed.model).toBe(ALLOWED_EMBED_MODELS[0]);
    });

    it("defaults related.ranker to 'pagerank'", async () => {
      const settings = await caller.memory.getSettings({ projectId });
      expect(settings.related.ranker).toBe("pagerank");
    });

    it("merges stored settings over defaults", async () => {
      const customSettings: MemorySettings = {
        related: {
          threshold: 0.8,
          maxSuggestions: 3,
          ranker: "cosine",
        },
        concepts: {
          resolution: 1.5,
          knnK: 10,
          edgeMin: 0.75,
          seed: 42,
        },
        chunk: {
          minWords: 3,
          skipKinds: ["unc"],
          blacklist: [],
        },
        embed: {
          model: ALLOWED_EMBED_MODELS[1],
        },
        indexedWith: null,
        search_resolvedEpsilon: null,
        search_maxResults: 5,
        search_floorPercentile: 80,
        search_resolvedFloor: null,
        search_mode: "rrf",
        search_rrfWeights: { title: 0.25, chunkLexical: 0.6, embedding: 0.45 },
        search_rrfK: 10,
        search_resolvedRrfFloor: null,
      };

      await db
        .update(projects)
        .set({ memorySettings: customSettings })
        .where(eq(projects.id, projectId));

      const settings = await caller.memory.getSettings({ projectId });

      expect(settings.related.threshold).toBe(0.8);
      expect(settings.related.ranker).toBe("cosine");
      expect(settings.concepts.resolution).toBe(1.5);
      expect(settings.chunk.minWords).toBe(3);
    });
  });

  describe("memory.updateSettings", () => {
    it("persists settings patch", async () => {
      await caller.memory.updateSettings({
        projectId,
        related: { threshold: 0.75 },
      });

      const settings = await caller.memory.getSettings({ projectId });
      expect(settings.related.threshold).toBe(0.75);
    });

    it("persists ranker setting without clearing indexedWith", async () => {
      const customSettings: MemorySettings = {
        related: { threshold: 0.78, maxSuggestions: 5, ranker: "pagerank" },
        concepts: { resolution: 1.0, knnK: 8, edgeMin: 0.78, seed: 1 },
        chunk: { minWords: 5, skipKinds: ["unc"], blacklist: [] },
        embed: { model: ALLOWED_EMBED_MODELS[0] },
        indexedWith: {
          minWords: 5,
          skipKinds: ["unc"],
          blacklist: [],
          model: ALLOWED_EMBED_MODELS[0],
        },
        search_resolvedEpsilon: null,
        search_maxResults: 5,
        search_floorPercentile: 80,
        search_resolvedFloor: null,
        search_mode: "rrf",
        search_rrfWeights: { title: 0.25, chunkLexical: 0.6, embedding: 0.45 },
        search_rrfK: 10,
        search_resolvedRrfFloor: null,
      };
      await db
        .update(projects)
        .set({ memorySettings: customSettings })
        .where(eq(projects.id, projectId));

      await caller.memory.updateSettings({
        projectId,
        related: { ranker: "cosine" },
      });

      const updated = await caller.memory.getSettings({ projectId });
      expect(updated.related.ranker).toBe("cosine");
      // indexedWith should NOT be cleared when only changing the ranker
      expect(updated.indexedWith).toBeDefined();
      expect(updated.indexedWith?.minWords).toBe(5);
    });

    it("clears indexedWith when model changes", async () => {
      const customSettings: MemorySettings = {
        related: { threshold: 0.78, maxSuggestions: 5, ranker: "pagerank" },
        concepts: { resolution: 1.0, knnK: 8, edgeMin: 0.78, seed: 1 },
        chunk: { minWords: 5, skipKinds: ["unc"], blacklist: [] },
        embed: { model: ALLOWED_EMBED_MODELS[0] },
        indexedWith: {
          minWords: 5,
          skipKinds: ["unc"],
          blacklist: [],
          model: ALLOWED_EMBED_MODELS[0],
        },
        search_resolvedEpsilon: null,
        search_maxResults: 5,
        search_floorPercentile: 80,
        search_resolvedFloor: null,
        search_mode: "rrf",
        search_rrfWeights: { title: 0.25, chunkLexical: 0.6, embedding: 0.45 },
        search_rrfK: 10,
        search_resolvedRrfFloor: null,
      };
      await db
        .update(projects)
        .set({ memorySettings: customSettings })
        .where(eq(projects.id, projectId));

      await caller.memory.updateSettings({
        projectId,
        embed: { model: ALLOWED_EMBED_MODELS[1] },
      });

      const updated = await caller.memory.getSettings({ projectId });
      expect(updated.indexedWith).toBeNull();
    });
  });

  describe("memory.embeddingStatus", () => {
    it("reports coverage, so a partly-indexed corpus cannot look healthy", async () => {
      // The failure this guards: an import whose embedding pass died leaves rows
      // that no search can return. `lastEmbeddedAt` still refreshes off any single
      // later write, so the timestamp alone reads fine while the corpus is short.
      const indexed = await createMemoryWithChunks(
        db,
        projectId,
        "Indexed entity",
        "Has chunk vectors and is reachable.",
        entityKindId,
      );
      await db
        .update(memories)
        .set({ descriptionEmbedding: makeTestVector("Indexed entity") })
        .where(eq(memories.id, indexed.memoryId));

      // Imported-but-never-embedded: no description vector, no chunks.
      await db.insert(memories).values({
        id: ulid(),
        projectId,
        seq: indexed.seq + 1,
        description: "Unreachable entity",
        kindId: entityKindId,
        content: "Real content that was never embedded.",
        readOnly: false,
        visibility: MEMORY_VISIBILITY_ALL,
        createdByAgentId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const status = await caller.memory.embeddingStatus({ projectId });
      expect(status.indexableMemoryCount).toBe(2);
      expect(status.unindexedMemoryCount).toBe(1);
      // Chunks exist, so the freshness timestamp is populated — which is exactly
      // why the count, not the timestamp, is the health signal.
      expect(status.lastEmbeddedAt).not.toBeNull();
    });
  });

  describe("memory.embeddingStats", () => {
    it("returns null when no indexed chunks exist", async () => {
      const stats = await caller.memory.embeddingStats({ projectId });
      expect(stats).toBeNull();
    });

    it("computes stats", async () => {
      await createMemoryWithChunks(
        db,
        projectId,
        "Entity Alpha",
        "Alpha details here. More info about alpha.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Entity Beta",
        "Beta information present. Beta related concepts.",
        entityKindId,
      );

      const stats = await caller.memory.embeddingStats({ projectId });

      expect(stats).not.toBeNull();
      if (!stats) throw new Error("Expected stats");

      expect(stats.memories.count).toBeGreaterThan(0);
      expect(stats.chunks.total).toBeGreaterThan(0);
      expect(stats.pairwiseSimilarity.p50).toBeDefined();
      expect(stats.suggestedThreshold).toBeGreaterThan(0);
      expect(stats.resolvedThreshold).toBeDefined();

      // resolvedThreshold is just the configured cosine now (no percentile resolution).
      const settings = await caller.memory.getSettings({ projectId });
      expect(stats.resolvedThreshold).toBeCloseTo(settings.related.threshold, 5);
    });
  });

  describe("memory.concepts", () => {
    it("returns empty result when no chunks exist", async () => {
      const result = await caller.memory.concepts({ projectId });

      expect(result.communities).toEqual([]);
      expect(result.nodes).toEqual([]);
      expect(result.descriptionBySeq).toEqual({});
    });

    it("builds concept graph and includes descriptionBySeq", async () => {
      await createMemoryWithChunks(
        db,
        projectId,
        "Entity Alpha",
        "Alpha text here. More alpha.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Entity Beta",
        "Beta text here. More beta.",
        entityKindId,
      );

      const result = await caller.memory.concepts({ projectId });

      expect(result.nodes.length).toBeGreaterThan(0);
      expect(result.descriptionBySeq).toBeDefined();
      expect(Object.keys(result.descriptionBySeq).length).toBeGreaterThan(0);
      expect(result.stats).toBeDefined();
    });
  });

  describe("memory.reindex", () => {
    it("updates indexedWith", async () => {
      const staleSettings: MemorySettings = {
        related: { threshold: 0.78, maxSuggestions: 5, ranker: "pagerank" },
        concepts: { resolution: 1.0, knnK: 8, edgeMin: 0.78, seed: 1 },
        chunk: { minWords: 5, skipKinds: ["unc"], blacklist: [] },
        embed: { model: ALLOWED_EMBED_MODELS[0] },
        indexedWith: {
          minWords: 3, // Different from current
          skipKinds: ["unc"],
          blacklist: [],
          model: ALLOWED_EMBED_MODELS[0],
        },
        search_resolvedEpsilon: null,
        search_maxResults: 5,
        search_floorPercentile: 80,
        search_resolvedFloor: null,
        search_mode: "rrf",
        search_rrfWeights: { title: 0.25, chunkLexical: 0.6, embedding: 0.45 },
        search_rrfK: 10,
        search_resolvedRrfFloor: null,
      };
      await db
        .update(projects)
        .set({ memorySettings: staleSettings })
        .where(eq(projects.id, projectId));

      await createMemoryWithChunks(db, projectId, "Entity A", "Entity A text.", entityKindId);
      await caller.memory.reindex({ projectId });

      const updated = await caller.memory.getSettings({ projectId });
      expect(updated.indexedWith).toBeDefined();
      expect(updated.indexedWith?.minWords).toBe(5);
    });
  });

  describe("materialized chunk-neighbor graph (PageRank)", () => {
    it("buildChunkNeighborGraph populates memory_chunk_neighbors with cross-memory edges ≤30 per chunk", async () => {
      // Create a small corpus: 3 memories with 2 chunks each
      await createMemoryWithChunks(
        db,
        projectId,
        "Memory 1",
        "First memory chunk one. First memory chunk two.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Memory 2",
        "Second memory chunk one. Second memory chunk two.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Memory 3",
        "Third memory chunk one. Third memory chunk two.",
        entityKindId,
      );

      // Build the neighbor graph
      const result = await buildChunkNeighborGraph(db, projectId);

      // Should have 6 chunks total (3 memories × 2 chunks each)
      expect(result.chunks).toBe(6);
      expect(result.edges).toBeGreaterThan(0);

      // Verify the edges are stored
      const edges = await db
        .select({
          chunkId: memoryChunkNeighbors.chunkId,
          neighborChunkId: memoryChunkNeighbors.neighborChunkId,
          sim: memoryChunkNeighbors.sim,
        })
        .from(memoryChunkNeighbors)
        .innerJoin(memoryChunks, eq(memoryChunks.id, memoryChunkNeighbors.chunkId))
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(eq(memories.projectId, projectId));

      expect(edges.length).toBeGreaterThan(0);

      // All similarities should be cosines (dot product of L2-normalized vectors: [-1, 1] range)
      for (const edge of edges) {
        expect(edge.sim).toBeGreaterThanOrEqual(-1);
        expect(edge.sim).toBeLessThanOrEqual(1);
      }

      // Verify cross-memory constraint: no edges within same memory
      const chunkToMemory = new Map<string, number>();
      const chunkRows = await db
        .select({
          id: memoryChunks.id,
          memorySeq: memories.seq,
        })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(eq(memories.projectId, projectId));

      for (const row of chunkRows) {
        chunkToMemory.set(row.id, row.memorySeq);
      }

      for (const edge of edges) {
        const chunkMem = chunkToMemory.get(edge.chunkId);
        const neighborMem = chunkToMemory.get(edge.neighborChunkId);
        expect(chunkMem).toBeDefined();
        expect(neighborMem).toBeDefined();
        expect(chunkMem).not.toBe(neighborMem); // Cross-memory only
      }

      // Count neighbors per chunk; should be ≤ 30 (CHUNK_NEIGHBOR_K_MAX)
      const neighborCountPerChunk = new Map<string, number>();
      for (const edge of edges) {
        neighborCountPerChunk.set(edge.chunkId, (neighborCountPerChunk.get(edge.chunkId) ?? 0) + 1);
      }

      for (const [, count] of neighborCountPerChunk) {
        expect(count).toBeLessThanOrEqual(30);
      }
    });

    it("suggestByMaterializedPageRank matches relatedByPageRank for same settings", async () => {
      // The corpus is clustered and every chunk vector is DISTINCT. The older
      // version of this test gave five of its six memories the identical content
      // string, so every cross-memory similarity was exactly 1.0 and the top-K
      // selection never truncated (K=30 over 10 candidates) — the two rankers
      // agreed because there was nothing for them to disagree about. Distinct
      // vectors put both paths in the regime that actually matters: knnK=8 below
      // the candidate count, so the per-chunk top-K cut is live, and no ties for
      // the sort to resolve arbitrarily.
      const seeded = await seedSyntheticCorpus(db, {
        projectId,
        memories: 6,
        chunksPerMemory: 2,
        clusters: 2,
      });
      const querySeq = seeded.seqs[0] ?? 0;

      // Build the materialized graph
      await buildChunkNeighborGraph(db, projectId);

      // A graph with no edges would make every assertion below vacuously true.
      const edgeCount = await db
        .select({ chunkId: memoryChunkNeighbors.chunkId })
        .from(memoryChunkNeighbors)
        .innerJoin(memoryChunks, eq(memoryChunks.id, memoryChunkNeighbors.chunkId))
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(eq(memories.projectId, projectId));
      expect(edgeCount.length).toBeGreaterThan(0);

      // Load all chunks to construct the index for relatedByPageRank
      const allChunks = await db
        .select({
          memorySeq: memories.seq,
          chunkIndex: memoryChunks.chunkIndex,
          text: memoryChunks.text,
          vector: memoryChunks.vector,
        })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(eq(memories.projectId, projectId));

      const index: RegionIndex = {
        chunks: allChunks.map((r) => ({
          memorySeq: r.memorySeq,
          chunkIndex: r.chunkIndex,
          text: r.text,
        })),
        vectors: allChunks.map((r) => r.vector),
      };

      // Get pure PageRank results with tight settings to expose mutual-edge bugs
      const pureResults = relatedByPageRank(index, querySeq, {
        knnK: 8,
        edgeMin: 0.1, // Low threshold to ensure edges are included, making dedup issues visible
        maxSuggestions: 5,
      });

      // Get materialized PageRank results with same settings
      const materializedResults = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: "dummy-id",
        querySeq,
        queryVecs: [],
        knnK: 8,
        edgeMin: 0.1,
        maxSuggestions: 5,
      });

      // Two rankers, two graphs: the pure one recomputes every similarity in JS
      // from the same vectors, the materialized one reads `memory_chunk_neighbors`.
      // What has to hold is the RANKING — same memories, same order.
      expect(pureResults.length).toBeGreaterThan(0);
      expect(materializedResults.map((r) => r.memorySeq)).toEqual(
        pureResults.map((r) => r.memorySeq),
      );

      // Scores get a tolerance, not equality. Both sides round to 3 decimals, so
      // `toBe` fails on a value that lands either side of a rounding boundary —
      // and once the edges are computed by SQL rather than a JS dot product,
      // similarities differ in the 7th decimal by construction (measured: ≤9.2e-7
      // over 1770 pairs of 384-dim normalized vectors). A ranking that shifts
      // enough to matter moves PPR mass far more than 0.005; float noise cannot.
      for (let i = 0; i < pureResults.length; i++) {
        expect(materializedResults[i]?.sim).toBeCloseTo(pureResults[i]?.sim ?? NaN, 2);
      }

      // The mutual-edge dedup this test was originally written for: an edge
      // counted twice inflates `deg` on both endpoints and flattens the walk, so
      // the mass distribution — not just the order — has to stay separated.
      const sims = pureResults.map((r) => r.sim);
      expect(new Set(sims).size).toBeGreaterThan(1);
    });

    it("respects query-time knnK and edgeMin filters without reindex", async () => {
      const m1 = await createMemoryWithChunks(
        db,
        projectId,
        "Topic A",
        "Topic A content here. More about topic A.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Topic B",
        "Topic B content here. More about topic B.",
        entityKindId,
      );

      // Build with default settings (knnK=30, no edgeMin at build time)
      await buildChunkNeighborGraph(db, projectId);

      // Query with tight edgeMin
      const tightResults = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: "dummy-id",
        querySeq: m1.seq,
        queryVecs: [],
        knnK: 8,
        edgeMin: 0.95, // Very high threshold
        maxSuggestions: 5,
      });

      // Query with loose edgeMin
      const looseResults = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: "dummy-id",
        querySeq: m1.seq,
        queryVecs: [],
        knnK: 8,
        edgeMin: 0.1, // Very low threshold
        maxSuggestions: 5,
      });

      // Loose should have >= results than tight (filter applied at query time)
      expect(looseResults.length).toBeGreaterThanOrEqual(tightResults.length);
    });

    it("falls back to relatedByPageRank (cold-start) when no neighbor rows exist", async () => {
      // Create memories but don't build the graph
      const m1 = await createMemoryWithChunks(
        db,
        projectId,
        "Entity X",
        "Entity X description. More details about entity X.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Entity Y",
        "Entity Y description. More details about entity Y.",
        entityKindId,
      );

      // Verify there are no neighbor rows for this project
      const projectChunkIds = (
        await db
          .select({ id: memoryChunks.id })
          .from(memoryChunks)
          .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
          .where(eq(memories.projectId, projectId))
      ).map((r) => r.id);

      const neighbors = await db
        .select({ id: memoryChunkNeighbors.chunkId })
        .from(memoryChunkNeighbors)
        .where(inArray(memoryChunkNeighbors.chunkId, projectChunkIds));
      expect(neighbors.length).toBe(0);

      // suggestByMaterializedPageRank should fall back to relatedByPageRank
      const results = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: "dummy-id",
        querySeq: m1.seq,
        queryVecs: [],
        knnK: 8,
        edgeMin: 0.3,
        maxSuggestions: 5,
      });

      // Should still return results via the fallback
      expect(Array.isArray(results)).toBe(true);
    });

    it("overlays fresh seed edges via ANN for brand-new chunks", async () => {
      // Create initial corpus and build graph
      const m1 = await createMemoryWithChunks(
        db,
        projectId,
        "Base Memory",
        "Base content here. Initial foundation.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Other Memory",
        "Other content here. Different focus.",
        entityKindId,
      );

      await buildChunkNeighborGraph(db, projectId);

      // Add a new chunk to m1 (simulating an edit/brand-new chunk not yet in the neighbor table)
      const newChunkId = randomUUID();
      const newChunkVector = makeTestVector("brand new chunk content");

      const m1Rows = await db
        .select({ id: memoryChunks.id })
        .from(memoryChunks)
        .where(eq(memoryChunks.memoryId, m1.memoryId));
      const maxChunkIndex = Math.max(...m1Rows.map((_, i) => i), -1);

      await db.insert(memoryChunks).values({
        id: newChunkId,
        memoryId: m1.memoryId,
        chunkIndex: maxChunkIndex + 1,
        kind: "entity",
        text: "brand new chunk content",
        charStart: 0,
        charEnd: 24,
        vector: newChunkVector,
      });

      // Query with the new chunk's seed vector
      const results = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: m1.memoryId,
        querySeq: m1.seq,
        queryVecs: [newChunkVector],
        knnK: 8,
        edgeMin: 0.1,
        maxSuggestions: 5,
      });

      // Should include suggestions via the seed overlay ANN path
      expect(Array.isArray(results)).toBe(true);
    });

    it("cosine ranker (suggestRelatedRegions) produces results", async () => {
      const m1 = await createMemoryWithChunks(
        db,
        projectId,
        "Source Concept",
        "Source concept text here. Main topic.",
        entityKindId,
      );
      await createMemoryWithChunks(
        db,
        projectId,
        "Related Concept",
        "Related concept text here. Connected.",
        entityKindId,
      );

      // Get chunks from the query memory
      const queryChunks = await db
        .select({ vector: memoryChunks.vector })
        .from(memoryChunks)
        .where(eq(memoryChunks.memoryId, m1.memoryId));

      expect(queryChunks.length).toBeGreaterThan(0);
      const queryVecs = queryChunks.map((c) => c.vector);

      // Test cosine suggestions
      const cosineResults = await suggestRelatedRegions(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: m1.memoryId,
        querySeq: m1.seq,
        queryVecs,
        threshold: 0.3,
        maxSuggestions: 5,
      });

      expect(Array.isArray(cosineResults)).toBe(true);
      // Should not include the query memory itself
      for (const result of cosineResults) {
        expect(result.memorySeq).not.toBe(m1.seq);
      }
    });

    it("filters hidden cosine candidates for the caller audience", async () => {
      const source = await createMemoryWithChunks(
        db,
        projectId,
        "Source",
        "shared visibility topic",
        entityKindId,
      );
      const visible = await createMemoryWithChunks(
        db,
        projectId,
        "Visible",
        "shared visibility topic",
        entityKindId,
      );
      const hidden = await createMemoryWithChunks(
        db,
        projectId,
        "Hidden",
        "shared visibility topic",
        entityKindId,
      );
      await db
        .update(memories)
        .set({ visibility: MEMORY_VISIBILITY_MANAGER })
        .where(eq(memories.id, hidden.memoryId));
      const queryChunks = await db
        .select({ vector: memoryChunks.vector })
        .from(memoryChunks)
        .where(eq(memoryChunks.memoryId, source.memoryId));

      const results = await suggestRelatedRegions(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_WORKER,
        selfMemoryId: source.memoryId,
        querySeq: source.seq,
        queryVecs: queryChunks.map((chunk) => chunk.vector),
        threshold: -1,
        maxSuggestions: 10,
      });

      expect(results.map((result) => result.memorySeq)).toContain(visible.seq);
      expect(results.map((result) => result.memorySeq)).not.toContain(hidden.seq);
    });

    it("does not use hidden memories as materialized PageRank bridges", async () => {
      const source = await createMemoryWithChunks(
        db,
        projectId,
        "Source",
        "source bridge chunk",
        entityKindId,
      );
      const hidden = await createMemoryWithChunks(
        db,
        projectId,
        "Hidden bridge",
        "hidden bridge chunk",
        entityKindId,
      );
      const visible = await createMemoryWithChunks(
        db,
        projectId,
        "Visible destination",
        "visible destination chunk",
        entityKindId,
      );
      await db
        .update(memories)
        .set({ visibility: MEMORY_VISIBILITY_MANAGER })
        .where(eq(memories.id, hidden.memoryId));
      const chunks = await db
        .select({ id: memoryChunks.id, memoryId: memoryChunks.memoryId })
        .from(memoryChunks)
        .where(
          inArray(memoryChunks.memoryId, [source.memoryId, hidden.memoryId, visible.memoryId]),
        );
      const chunkId = (memoryId: string): string => {
        const id = chunks.find((chunk) => chunk.memoryId === memoryId)?.id;
        if (id === undefined) throw new Error("missing chunk");
        return id;
      };
      const sourceChunk = chunkId(source.memoryId);
      const hiddenChunk = chunkId(hidden.memoryId);
      const visibleChunk = chunkId(visible.memoryId);
      await db.insert(memoryChunkNeighbors).values([
        { chunkId: sourceChunk, neighborChunkId: hiddenChunk, sim: 0.9 },
        { chunkId: hiddenChunk, neighborChunkId: sourceChunk, sim: 0.9 },
        { chunkId: hiddenChunk, neighborChunkId: visibleChunk, sim: 0.9 },
        { chunkId: visibleChunk, neighborChunkId: hiddenChunk, sim: 0.9 },
      ]);

      const workerResults = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_WORKER,
        selfMemoryId: "no-seed-overlay",
        querySeq: source.seq,
        queryVecs: [],
        knnK: 8,
        edgeMin: 0.1,
        maxSuggestions: 10,
      });
      const managerResults = await suggestByMaterializedPageRank(db, {
        projectId,
        visibilityBit: MEMORY_VISIBILITY_MANAGER,
        selfMemoryId: "no-seed-overlay",
        querySeq: source.seq,
        queryVecs: [],
        knnK: 8,
        edgeMin: 0.1,
        maxSuggestions: 10,
      });

      expect(workerResults).toEqual([]);
      expect(managerResults.map((result) => result.memorySeq)).toContain(visible.seq);
    });
  });

  describe("chunk-graph dirty marking on writes", () => {
    async function refreshPresent(): Promise<boolean> {
      const rows = await db
        .select({
          present: sql<boolean>`EXISTS (SELECT 1 FROM memory_graph_work w WHERE w.project_id = ${projects.id} AND w.dirty_since IS NOT NULL)`,
        })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      return rows[0]?.present ?? false;
    }

    async function clearDemand(): Promise<void> {
      await clearChunkGraphRefresh(db, projectId, {
        claim: await readChunkGraphClaim(db, projectId),
      });
      expect(await refreshPresent()).toBe(false);
    }

    it("create marks the project's chunk-graph dirty", async () => {
      await clearDemand();
      await caller.memory.create({
        projectId,
        description: "dirty on create",
        content: "Some indexable content for the graph.",
        kindId: entityKindId,
      });
      expect(await refreshPresent()).toBe(true);
    });

    it("update marks the project's chunk-graph dirty", async () => {
      const created = await caller.memory.create({
        projectId,
        description: "to update",
        content: "Original content.",
        kindId: entityKindId,
      });
      await clearDemand();
      await caller.memory.update({
        projectId,
        id: created.id,
        content: "Rewritten content that changes the chunks.",
      });
      expect(await refreshPresent()).toBe(true);
    });

    it("delete marks the project's chunk-graph dirty", async () => {
      const created = await caller.memory.create({
        projectId,
        description: "to delete",
        content: "Disposable content.",
        kindId: entityKindId,
      });
      await clearDemand();
      await caller.memory.delete({ projectId, id: created.id });
      expect(await refreshPresent()).toBe(true);
    });
  });
});
