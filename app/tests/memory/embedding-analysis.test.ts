import { describe, expect, it } from "vitest";
import Graph from "graphology";
import {
  modularityOf,
  refineCommunity,
  buildConcepts,
} from "@/server/engine/memory/embedding/concepts";
import {
  computeStats,
  thresholdYield,
  conceptStats,
  resolveSearchCalibration,
  resolveTieBreakEpsilon,
} from "@/server/engine/memory/embedding/stats";
import { embeddingConfig } from "@/server/engine/memory/embedding/config";
import {
  relatedByPageRank,
  relatedRegions,
  pprCore,
  type RegionIndex,
  type PprCoreInput,
} from "@/server/engine/memory/embedding/related";
import {
  changedRegionVectors,
  priorChunkTextSet,
  type ComputedIndex,
} from "@/server/engine/memory/embedding/incremental";

describe("embedding-concepts-split", () => {
  // ─────────────────────────────────────────────────────────────────────────────
  // modularityOf — Newman weighted modularity over an explicit internal edge set
  // ─────────────────────────────────────────────────────────────────────────────
  describe("modularityOf", () => {
    it("returns 0 with no edges", () => {
      expect(modularityOf([], () => 0)).toBe(0);
    });

    it("is 0 when every node is in one community (no separation)", () => {
      const edges = [
        { a: 0, b: 1, w: 1 },
        { a: 2, b: 3, w: 1 },
      ];
      // single community → in == total, Q collapses to 0
      expect(modularityOf(edges, () => 0)).toBeCloseTo(0, 10);
    });

    it("scores two perfectly-separated pairs at Q=0.5", () => {
      // Two disjoint weight-1 edges, each its own community. By hand:
      // m=2, every deg=1; per community in=1, tot=2 → 1/2 - (2/4)^2 = 0.25; ×2 = 0.5
      const edges = [
        { a: 0, b: 1, w: 1 },
        { a: 2, b: 3, w: 1 },
      ];
      const comm = (i: number) => (i < 2 ? 0 : 1);
      expect(modularityOf(edges, comm)).toBeCloseTo(0.5, 10);
    });

    it("a wrong (merged) assignment scores lower than the correct split", () => {
      const edges = [
        { a: 0, b: 1, w: 1 },
        { a: 2, b: 3, w: 1 },
      ];
      const split = modularityOf(edges, (i) => (i < 2 ? 0 : 1));
      const merged = modularityOf(edges, () => 0);
      expect(split).toBeGreaterThan(merged);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // refineCommunity — split an induced subgraph only when it is genuinely modular
  // ─────────────────────────────────────────────────────────────────────────────

  /** Add an undirected clique over `nodes` with the given edge weight. */
  function addClique(g: Graph, nodes: number[], weight: number): void {
    for (const n of nodes) if (!g.hasNode(n)) g.addNode(n);
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        if (b === undefined) continue;
        if (!g.hasEdge(a, b)) g.addEdge(a, b, { weight });
      }
    }
  }

  describe("refineCommunity", () => {
    it("splits two dense cliques joined by a single weak bridge", () => {
      const g = new Graph({ type: "undirected" });
      const left = [0, 1, 2, 3];
      const right = [4, 5, 6, 7];
      addClique(g, left, 1);
      addClique(g, right, 1);
      g.addEdge(3, 4, { weight: 0.05 }); // weak bridge

      const out = refineCommunity([0, 1, 2, 3, 4, 5, 6, 7], g, 1.0, 1);
      expect(out.length).toBe(2);
      const sorted = out
        .map((m) => [...m].sort((a, b) => a - b))
        .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
      expect(sorted[0]).toEqual(left);
      expect(sorted[1]).toEqual(right);
    });

    it("keeps a single uniform clique whole (no modular sub-structure)", () => {
      const g = new Graph({ type: "undirected" });
      const all = [0, 1, 2, 3, 4, 5, 6, 7];
      addClique(g, all, 1);
      const out = refineCommunity(all, g, 1.0, 1);
      expect(out).toHaveLength(1);
      expect([...(out[0] ?? [])].sort((a, b) => a - b)).toEqual(all);
    });

    it("does not attempt to split communities below the size floor", () => {
      const g = new Graph({ type: "undirected" });
      // Two tiny cliques + bridge — would be modular, but size 6 < SPLIT_MIN_SIZE.
      addClique(g, [0, 1, 2], 1);
      addClique(g, [3, 4, 5], 1);
      g.addEdge(2, 3, { weight: 0.05 });
      const members = [0, 1, 2, 3, 4, 5];
      const out = refineCommunity(members, g, 1.0, 1);
      expect(out).toEqual([members]);
    });

    it("is deterministic across runs (seeded RNG)", () => {
      const g = new Graph({ type: "undirected" });
      addClique(g, [0, 1, 2, 3], 1);
      addClique(g, [4, 5, 6, 7], 1);
      g.addEdge(3, 4, { weight: 0.05 });
      const a = refineCommunity([0, 1, 2, 3, 4, 5, 6, 7], g, 1.0, 1);
      const b = refineCommunity([0, 1, 2, 3, 4, 5, 6, 7], g, 1.0, 1);
      expect(a).toEqual(b);
    });
  });
});

describe("embedding-concepts-stats", () => {
  // ─────────────────────────────────────────────────────────────────────────────
  // Helpers for synthetic vectors
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Create a normalized unit vector pointing in the given direction.
   * For a k-dimensional space, this creates a vector with the first component
   * set to a large value and fills the rest with small noise.
   */
  function unitVector(dim: number, direction: number, seed: number): number[] {
    const v: number[] = Array.from({ length: dim }, () => 0);
    v[direction % dim] = 0.95; // dominant component
    // Add noise to fill the rest
    let s = seed >>> 0;
    const rng = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 2 ** 32;
    };
    for (let i = 0; i < dim; i++) {
      if (i !== direction % dim) {
        v[i] = (rng() - 0.5) * 0.1; // small noise
      }
    }
    // Normalize
    let mag = 0;
    for (let i = 0; i < dim; i++) mag += (v[i] ?? 0) ** 2;
    mag = Math.sqrt(mag);
    if (mag > 0) {
      for (let i = 0; i < dim; i++) v[i] = (v[i] ?? 0) / mag;
    }
    return v;
  }

  /**
   * Create a cluster of vectors pointing in roughly the same direction.
   * Each vector is a slight perturbation of the base direction.
   */
  function makeCluster(
    dim: number,
    direction: number,
    count: number,
    baseSeed: number,
  ): number[][] {
    const cluster: number[][] = [];
    const base = unitVector(dim, direction, baseSeed);
    for (let i = 0; i < count; i++) {
      let s = (baseSeed + i) >>> 0;
      const rng = () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 2 ** 32;
      };
      const perturb = new Array(dim).fill(0).map(() => (rng() - 0.5) * 0.05);
      const v = base.map((x, j) => x + (perturb[j] ?? 0));
      // Normalize
      let mag = 0;
      for (let k = 0; k < dim; k++) mag += (v[k] ?? 0) ** 2;
      mag = Math.sqrt(mag);
      if (mag > 0) {
        for (let k = 0; k < dim; k++) v[k] = (v[k] ?? 0) / mag;
      }
      cluster.push(v);
    }
    return cluster;
  }

  describe("buildConcepts", () => {
    const dim = 384;
    const cfg = embeddingConfig.concepts;

    it("returns empty result for empty index", () => {
      const result = buildConcepts({ chunks: [], vectors: [] }, cfg);
      expect(result).toEqual({
        communities: [],
        nodes: [],
        edges: [],
        communityEdges: [],
        isolated: 0,
        total: 0,
      });
    });

    it("clusters well-separated synthetic vectors into distinct communities", () => {
      // Create 3 clusters of vectors pointing in different directions
      const cluster1 = makeCluster(dim, 0, 4, 1);
      const cluster2 = makeCluster(dim, 1, 4, 100);
      const cluster3 = makeCluster(dim, 2, 4, 200);
      const allVectors = [...cluster1, ...cluster2, ...cluster3];

      // Each chunk is its OWN memory so the within-cluster edges are cross-memory.
      // buildConcepts excludes same-memory neighbors (sequential chunks of one
      // memory shouldn't self-cluster), so a concept community can only form from
      // chunks of different memories that point the same direction.
      const chunks = allVectors.map((_, i) => ({
        memorySeq: i + 1,
        chunkIndex: 0,
        text: `Cluster chunk ${String(i)}`,
      }));

      const result = buildConcepts({ chunks, vectors: allVectors }, cfg);

      // Should detect ~3 communities (clusters may merge at resolution 1.0)
      expect(result.communities.length).toBeGreaterThanOrEqual(2);
      expect(result.communities.every((c) => c.members.length >= 2)).toBe(true);
      expect(result.nodes).toHaveLength(allVectors.length);
      expect(result.isolated).toBeLessThan(allVectors.length);
      expect(result.total).toBe(allVectors.length);
    });

    it("excludes blacklisted and path-like tokens from concept labels", () => {
      const clusterA = makeCluster(dim, 0, 3, 1);
      const clusterB = makeCluster(dim, 1, 3, 100);
      const allVectors = [...clusterA, ...clusterB];
      const chunks = allVectors.map((_, i) => ({
        memorySeq: i + 1,
        chunkIndex: 0,
        // Cluster A chunks carry a distinctive token plus noise we want filtered out.
        text: i < 3 ? "widgetalpha const detector/mod.rs" : "betagamma keyword phrase",
      }));

      const result = buildConcepts({ chunks, vectors: allVectors }, cfg, ["const"]);

      const labelA = result.communities.find((c) => c.label.includes("widgetalpha"))?.label;
      expect(labelA).toBeDefined();
      expect(labelA).not.toMatch(/const/);
      expect(labelA).not.toContain("/");
      expect(labelA).not.toContain("mod.rs");
    });

    it("assigns communities to nodes and isolates singletons", () => {
      const cluster = makeCluster(dim, 0, 3, 1);
      const isolated = [unitVector(dim, 50, 999)];
      const allVectors = [...cluster, ...isolated];

      const chunks = allVectors.map((_, i) => ({
        memorySeq: i + 1,
        chunkIndex: 0,
        text: `Text ${String(i)}`,
      }));

      const result = buildConcepts({ chunks, vectors: allVectors }, cfg);

      // The cluster should form a community
      expect(result.communities.length).toBeGreaterThanOrEqual(1);
      // Isolated chunk should have community = -1
      const isolatedNode = result.nodes.find((n) => n.id === 3);
      expect(isolatedNode?.community).toBe(-1);
      // Clustered nodes should have a community >= 0
      const clusteredNode = result.nodes.find((n) => n.id === 0);
      expect((clusteredNode?.community ?? -1) >= 0).toBe(true);
    });

    it("preserves chunk metadata in nodes", () => {
      const vectors = [unitVector(dim, 0, 1), unitVector(dim, 0, 2)];
      const chunks = [
        { memorySeq: 10, chunkIndex: 0, text: "First chunk text" },
        { memorySeq: 11, chunkIndex: 0, text: "Second chunk text" },
      ];

      const result = buildConcepts({ chunks, vectors }, cfg);

      const node0 = result.nodes[0];
      const node1 = result.nodes[1];
      expect(node0?.memorySeq).toBe(10);
      expect(node0?.chunkIndex).toBe(0);
      expect(node0?.text).toBe("First chunk text");
      expect(node1?.memorySeq).toBe(11);
      expect(node1?.chunkIndex).toBe(0);
      expect(node1?.text).toBe("Second chunk text");
    });

    it("edges carry similarity scores", () => {
      const vectors = [unitVector(dim, 0, 1), unitVector(dim, 0, 2)];
      const chunks = vectors.map((_, i) => ({
        memorySeq: i,
        chunkIndex: 0,
        text: `Text ${String(i)}`,
      }));

      const result = buildConcepts({ chunks, vectors }, cfg);

      // Same cluster should have edges with high similarity
      if (result.edges.length > 0) {
        for (const edge of result.edges) {
          expect(edge.sim).toBeGreaterThanOrEqual(cfg.edgeMin);
          expect(edge.sim).toBeLessThanOrEqual(1);
        }
      }
    });

    it("is deterministic with fixed seed", () => {
      const cluster = makeCluster(dim, 0, 5, 1);
      const chunks = cluster.map((_, i) => ({
        memorySeq: i + 1,
        chunkIndex: 0,
        text: `Text ${String(i)}`,
      }));

      const cfg1 = { ...cfg, seed: 42 };
      const cfg2 = { ...cfg, seed: 42 };

      const result1 = buildConcepts({ chunks, vectors: cluster }, cfg1);
      const result2 = buildConcepts({ chunks, vectors: cluster }, cfg2);

      // Same seed → identical communities
      expect(result1.communities).toEqual(result2.communities);
      expect(result1.nodes).toEqual(result2.nodes);
      expect(result1.edges).toEqual(result2.edges);
    });

    it("communities can have multi-memory spanning", () => {
      const cluster = makeCluster(dim, 0, 4, 1);
      const chunks = [
        { memorySeq: 1, chunkIndex: 0, text: "Memory 1 chunk 0" },
        { memorySeq: 1, chunkIndex: 1, text: "Memory 1 chunk 1" },
        { memorySeq: 2, chunkIndex: 0, text: "Memory 2 chunk 0" },
        { memorySeq: 2, chunkIndex: 1, text: "Memory 2 chunk 1" },
      ];

      const result = buildConcepts({ chunks, vectors: cluster }, cfg);

      // At least one community should span multiple memories
      const spanningCommunity = result.communities.find((c) => c.memories.length >= 2);
      expect(spanningCommunity).toBeDefined();
    });
  });

  describe("computeStats", () => {
    const dim = 384;

    it("returns correct percentile fields", () => {
      // Create a simple synthetic corpus
      const vectors = [
        unitVector(dim, 0, 1),
        unitVector(dim, 0, 2),
        unitVector(dim, 1, 3),
        unitVector(dim, 1, 4),
        unitVector(dim, 2, 5),
        unitVector(dim, 2, 6),
      ];
      const input = {
        memories: [
          { kindName: "entity" },
          { kindName: "entity" },
          { kindName: "flow" },
          { kindName: "flow" },
          { kindName: "arch" },
          { kindName: "arch" },
        ],
        chunks: vectors.map((_, i) => ({ memorySeq: i })),
        vectors,
      };

      const stats = computeStats(input, { sampleSize: 6 });

      // Check structure
      expect(stats.memories.count).toBe(6);
      expect(stats.memories.perKind).toEqual({ entity: 2, flow: 2, arch: 2 });
      expect(stats.chunks.total).toBe(6);
      expect(stats.chunks.perMemory.min).toBeGreaterThan(0);
      expect(stats.chunks.perMemory.median).toBeGreaterThan(0);
      expect(stats.chunks.perMemory.max).toBeGreaterThanOrEqual(stats.chunks.perMemory.min);
      expect(stats.pairwiseSimilarity.p5).toBeLessThanOrEqual(stats.pairwiseSimilarity.p25);
      expect(stats.pairwiseSimilarity.p25).toBeLessThanOrEqual(stats.pairwiseSimilarity.p50);
      expect(stats.nearestNeighbor.p5).toBeLessThanOrEqual(stats.nearestNeighbor.p95);
      expect(stats.suggestedThreshold).toBeGreaterThan(0);
    });

    it("derives suggestedThreshold from the nearest-neighbor median (not pairwise)", () => {
      const vectors = [unitVector(dim, 0, 1), unitVector(dim, 0, 2)];
      const input = {
        memories: [{ kindName: "entity" }, { kindName: "entity" }],
        chunks: [{ memorySeq: 1 }, { memorySeq: 2 }],
        vectors,
      };

      const stats = computeStats(input, { sampleSize: 2 });

      expect(stats.suggestedThreshold).toBeGreaterThanOrEqual(0);
      expect(stats.suggestedThreshold).toBeLessThanOrEqual(1);
      // suggestedThreshold is the NN-distribution median.
      expect(stats.suggestedThreshold).toBeCloseTo(stats.nearestNeighbor.p50, 5);
    });
  });

  describe("thresholdYield", () => {
    const dim = 384;

    it("returns threshold and yield metrics", () => {
      const vectors = makeCluster(dim, 0, 5, 1);
      const input = {
        chunks: vectors.map((_, i) => ({ memorySeq: Math.floor(i / 2) })),
        vectors,
      };

      const threshold = 0.8;
      const yield_ = thresholdYield(input, threshold, { sampleSize: 5 });

      expect(yield_.threshold).toBe(threshold);
      expect(yield_.sampled).toBeGreaterThan(0);
      expect(yield_.candidatePairs).toBeGreaterThanOrEqual(0);
      expect(yield_.memoriesWithSuggestion).toBeGreaterThanOrEqual(0);
    });

    it("shows monotonic yield (higher threshold → fewer pairs)", () => {
      const vectors = makeCluster(dim, 0, 10, 1);
      const input = {
        chunks: vectors.map((_, i) => ({ memorySeq: i })),
        vectors,
      };

      const yield1 = thresholdYield(input, 0.6, { sampleSize: 10 });
      const yield2 = thresholdYield(input, 0.8, { sampleSize: 10 });

      expect(yield1.candidatePairs).toBeGreaterThanOrEqual(yield2.candidatePairs);
    });
  });

  describe("conceptStats", () => {
    const dim = 384;

    it("returns community statistics", () => {
      const cluster = makeCluster(dim, 0, 6, 1);
      const chunks = cluster.map((_, i) => ({
        memorySeq: Math.floor(i / 2) + 1,
        chunkIndex: 0,
        text: `Text ${String(i)}`,
      }));

      const result = buildConcepts({ chunks, vectors: cluster }, embeddingConfig.concepts);
      const stats = conceptStats(result);

      expect(stats.communityCount).toBeGreaterThanOrEqual(0);
      expect(stats.size.min).toBeGreaterThanOrEqual(0);
      expect(stats.size.median).toBeGreaterThanOrEqual(stats.size.min);
      expect(stats.size.max).toBeGreaterThanOrEqual(stats.size.median);
      expect(stats.size.mean).toBeGreaterThanOrEqual(0);
      expect(stats.isolatedPct).toBeGreaterThanOrEqual(0);
      expect(stats.isolatedPct).toBeLessThanOrEqual(1);
      expect(stats.spanning2Pct).toBeGreaterThanOrEqual(0);
      expect(stats.spanning2Pct).toBeLessThanOrEqual(1);
    });

    it("handles empty result", () => {
      const stats = conceptStats({
        communities: [],
        nodes: [],
        edges: [],
        communityEdges: [],
        isolated: 0,
        total: 0,
      });

      expect(stats.communityCount).toBe(0);
      expect(stats.size.min).toBe(0);
      expect(stats.size.median).toBe(0);
      expect(stats.size.max).toBe(0);
      expect(stats.isolatedPct).toBe(0);
    });
  });
});

describe("embedding-related-pagerank", () => {
  // Four unit vectors, each its own memory (seq = index). A is the query memory.
  //   A·B = 0.9   B·C = 0.436   A·C = 0   D ⟂ everything
  // So the kNN graph (edgeMin 0.3) is a chain A–B–C with D isolated.
  const A = [1, 0, 0, 0];
  const B = [0.9, 0.4359, 0, 0];
  const C = [0, 1, 0, 0];
  const D = [0, 0, 1, 0];
  const index: RegionIndex = {
    chunks: [
      { memorySeq: 0, chunkIndex: 0, text: "A — query" },
      { memorySeq: 1, chunkIndex: 0, text: "B — directly similar" },
      { memorySeq: 2, chunkIndex: 0, text: "C — sibling via B" },
      { memorySeq: 3, chunkIndex: 0, text: "D — unrelated" },
    ],
    vectors: [A, B, C, D],
  };
  const opts = { knnK: 3, edgeMin: 0.3, maxSuggestions: 5 };

  describe("relatedByPageRank", () => {
    it("surfaces a 2-hop concept-sibling that threshold cosine misses", () => {
      // Threshold cosine from A only clears the bar for B (A·C = 0).
      const cosine = relatedRegions(index, [A], 0, { threshold: 0.3, maxSuggestions: 5 });
      expect(cosine.map((s) => s.memorySeq)).toEqual([1]);

      // PageRank from A reaches C through B (A–B–C); the isolated D never appears.
      const seqs = relatedByPageRank(index, 0, opts).map((s) => s.memorySeq);
      expect(seqs).toContain(1);
      expect(seqs).toContain(2);
      expect(seqs).not.toContain(3);
      // the direct neighbor still outranks the 2-hop sibling
      expect(seqs.indexOf(1)).toBeLessThan(seqs.indexOf(2));
    });

    it("never suggests the query memory itself", () => {
      expect(relatedByPageRank(index, 0, opts).some((s) => s.memorySeq === 0)).toBe(false);
    });

    it("omits excluded seqs from results while keeping them as bridge nodes", () => {
      // Exclude B (seq 1) — the direct neighbor and the only bridge from A to C.
      // B must NOT be suggested, yet C (seq 2) must still surface: B stays in the
      // graph so mass keeps flowing A–B–C, only B's own output row is dropped.
      const seqs = relatedByPageRank(index, 0, opts, new Set([1])).map((s) => s.memorySeq);
      expect(seqs).not.toContain(1);
      expect(seqs).toContain(2);
      expect(seqs).not.toContain(3);
    });

    it("returns [] when the seed memory has no chunks, or the index is empty", () => {
      expect(relatedByPageRank(index, 99, opts)).toEqual([]);
      expect(relatedByPageRank({ chunks: [], vectors: [] }, 0, opts)).toEqual([]);
    });

    it("is deterministic", () => {
      expect(relatedByPageRank(index, 0, opts)).toEqual(relatedByPageRank(index, 0, opts));
    });
  });

  describe("pprCore", () => {
    it("returns [] when the seed chunks have no incident edges (silence floor)", () => {
      // Create a scenario where memory 0 (query) has a chunk but no edges to other memories.
      // Memory 1 has a chunk but is not connected to memory 0.
      // The power iteration walk cannot leave the seed memory, so pprCore returns [].

      const isolated: PprCoreInput = {
        adj: [[], []], // Both chunks have empty adjacency lists
        deg: [0, 0], // No edges means degree 0
        memSeq: [0, 1], // Two memories
        texts: ["seed chunk", "unconnected chunk"],
        querySeq: 0, // Query memory 0
        opts: { maxSuggestions: 5 },
      };

      const result = pprCore(isolated);
      expect(result).toEqual([]); // No edges → walk cannot leave seed
    });

    it("is deterministic and consistent across multiple calls", () => {
      const result1 = pprCore({
        adj: [
          [{ j: 1, w: 0.9 }],
          [
            { j: 0, w: 0.9 },
            { j: 2, w: 0.436 },
          ],
          [{ j: 1, w: 0.436 }],
        ],
        deg: [0.9, 1.336, 0.436],
        memSeq: [0, 1, 2],
        texts: ["A", "B", "C"],
        querySeq: 0,
        opts: { maxSuggestions: 5 },
      });

      const result2 = pprCore({
        adj: [
          [{ j: 1, w: 0.9 }],
          [
            { j: 0, w: 0.9 },
            { j: 2, w: 0.436 },
          ],
          [{ j: 1, w: 0.436 }],
        ],
        deg: [0.9, 1.336, 0.436],
        memSeq: [0, 1, 2],
        texts: ["A", "B", "C"],
        querySeq: 0,
        opts: { maxSuggestions: 5 },
      });

      expect(result1).toEqual(result2);
    });

    it("excludes seqs before the top-N slice (backfills the freed slot)", () => {
      // 4 memories, maxSuggestions=2. Without exclusion the top 2 are {1,2}.
      // Excluding seq 1 must NOT shrink the result to 1 — seq 3 backfills the slot.
      const connected: PprCoreInput = {
        adj: [
          [{ j: 1, w: 0.9 }],
          [
            { j: 0, w: 0.9 },
            { j: 2, w: 0.8 },
          ],
          [
            { j: 1, w: 0.8 },
            { j: 3, w: 0.7 },
          ],
          [{ j: 2, w: 0.7 }],
        ],
        deg: [0.9, 1.7, 1.5, 0.7],
        memSeq: [0, 1, 2, 3],
        texts: ["seed", "neighbor1", "neighbor2", "neighbor3"],
        querySeq: 0,
        excludeSeqs: new Set([1]),
        opts: { maxSuggestions: 2 },
      };

      const seqs = pprCore(connected).map((s) => s.memorySeq);
      expect(seqs).toHaveLength(2);
      expect(seqs).not.toContain(1);
      expect(seqs).toContain(2);
      expect(seqs).toContain(3);
    });

    it("respects maxSuggestions limit", () => {
      // Create a scenario with 4 connected memories.
      const connected: PprCoreInput = {
        adj: [
          [{ j: 1, w: 0.9 }],
          [
            { j: 0, w: 0.9 },
            { j: 2, w: 0.8 },
          ],
          [
            { j: 1, w: 0.8 },
            { j: 3, w: 0.7 },
          ],
          [{ j: 2, w: 0.7 }],
        ],
        deg: [0.9, 1.7, 1.5, 0.7],
        memSeq: [0, 1, 2, 3],
        texts: ["seed", "neighbor1", "neighbor2", "neighbor3"],
        querySeq: 0,
        opts: { maxSuggestions: 2 },
      };

      const result = pprCore(connected);
      expect(result).toHaveLength(2);
      // The two highest-mass memories should be returned.
      expect(result[0]?.memorySeq).toBe(1);
    });
  });
});

describe("related-regions", () => {
  // Pure logic — no DB, no embedding model. Vectors are hand-crafted so that the
  // dot product (== cosine for normalized inputs) equals a known similarity.

  function makeIndex(
    entries: { memorySeq: number; chunkIndex: number; text: string; vector: number[] }[],
  ): RegionIndex {
    return {
      chunks: entries.map((e) => ({
        memorySeq: e.memorySeq,
        chunkIndex: e.chunkIndex,
        text: e.text,
      })),
      vectors: entries.map((e) => e.vector),
    };
  }

  describe("relatedRegions", () => {
    // One query axis; each candidate's sim is its first component.
    const query = [1, 0, 0];

    it("keeps the single best region per OTHER memory, sorted by similarity desc", () => {
      const index = makeIndex([
        { memorySeq: 11, chunkIndex: 0, text: "mem11 weak", vector: [0.6, 0.8, 0] },
        { memorySeq: 11, chunkIndex: 1, text: "mem11 strong", vector: [0.8, 0.6, 0] },
        { memorySeq: 12, chunkIndex: 0, text: "mem12", vector: [0.95, 0.3, 0] },
      ]);
      const out = relatedRegions(index, [query], 10, { threshold: 0.5, maxSuggestions: 5 });
      expect(out.map((s) => s.memorySeq)).toEqual([12, 11]);
      // mem11 deduped to its strongest region (0.8), not the 0.6 one.
      expect(out.find((s) => s.memorySeq === 11)?.region).toBe("mem11 strong");
      expect(out[0]?.sim).toBeCloseTo(0.95);
      expect(out[1]?.sim).toBeCloseTo(0.8);
    });

    it("excludes the edited memory itself", () => {
      const index = makeIndex([
        { memorySeq: 10, chunkIndex: 0, text: "self", vector: [1, 0, 0] },
        { memorySeq: 11, chunkIndex: 0, text: "other", vector: [0.7, 0.7, 0] },
      ]);
      const out = relatedRegions(index, [query], 10, { threshold: 0.5, maxSuggestions: 5 });
      expect(out.map((s) => s.memorySeq)).toEqual([11]);
    });

    it("gates on the threshold", () => {
      const index = makeIndex([
        { memorySeq: 11, chunkIndex: 0, text: "above", vector: [0.9, 0.1, 0] },
        { memorySeq: 12, chunkIndex: 0, text: "below", vector: [0.3, 0.9, 0] },
      ]);
      const out = relatedRegions(index, [query], 10, { threshold: 0.5, maxSuggestions: 5 });
      expect(out.map((s) => s.memorySeq)).toEqual([11]);
    });

    it("omits excluded seqs, backfilling the freed slot before the top-N cap", () => {
      const index = makeIndex([
        { memorySeq: 11, chunkIndex: 0, text: "a", vector: [0.9, 0, 0] },
        { memorySeq: 12, chunkIndex: 0, text: "b", vector: [0.8, 0, 0] },
        { memorySeq: 13, chunkIndex: 0, text: "c", vector: [0.7, 0, 0] },
      ]);
      // Exclude 11 (the top hit). With maxSuggestions=2 the result must be [12, 13],
      // not [12] — exclusion happens before the slice.
      const out = relatedRegions(index, [query], 10, {
        threshold: 0.5,
        maxSuggestions: 2,
        excludeSeqs: new Set([11]),
      });
      expect(out.map((s) => s.memorySeq)).toEqual([12, 13]);
    });

    it("caps at maxSuggestions", () => {
      const index = makeIndex([
        { memorySeq: 11, chunkIndex: 0, text: "a", vector: [0.9, 0, 0] },
        { memorySeq: 12, chunkIndex: 0, text: "b", vector: [0.8, 0, 0] },
        { memorySeq: 13, chunkIndex: 0, text: "c", vector: [0.7, 0, 0] },
      ]);
      const out = relatedRegions(index, [query], 10, { threshold: 0.5, maxSuggestions: 2 });
      expect(out.map((s) => s.memorySeq)).toEqual([11, 12]);
    });

    it("merges across multiple query vectors, keeping the global best per memory", () => {
      const qA = [1, 0, 0];
      const qB = [0, 1, 0];
      const index = makeIndex([
        // mem 11 matches qA moderately and qB strongly → keep qB's region/sim.
        { memorySeq: 11, chunkIndex: 0, text: "viaA", vector: [0.6, 0, 0] },
        { memorySeq: 11, chunkIndex: 1, text: "viaB", vector: [0, 0.95, 0] },
        // mem 12 only matches qA.
        { memorySeq: 12, chunkIndex: 0, text: "onlyA", vector: [0.7, 0, 0] },
      ]);
      const out = relatedRegions(index, [qA, qB], 10, { threshold: 0.5, maxSuggestions: 5 });
      expect(out.map((s) => s.memorySeq)).toEqual([11, 12]);
      expect(out.find((s) => s.memorySeq === 11)?.region).toBe("viaB");
      expect(out.find((s) => s.memorySeq === 11)?.sim).toBeCloseTo(0.95);
    });

    it("returns empty when there are no query vectors", () => {
      const index = makeIndex([{ memorySeq: 11, chunkIndex: 0, text: "x", vector: [1, 0, 0] }]);
      expect(relatedRegions(index, [], 10, { threshold: 0.5, maxSuggestions: 5 })).toEqual([]);
    });
  });

  describe("changedRegionVectors / priorChunkTextSet (set-diff)", () => {
    const index: ComputedIndex = {
      descriptionVector: null,
      chunks: [
        {
          chunkIndex: 0,
          kind: "entity",
          text: "kept region",
          charStart: 0,
          charEnd: 11,
          vector: [1, 0],
        },
        {
          chunkIndex: 1,
          kind: "entity",
          text: "new region",
          charStart: 12,
          charEnd: 22,
          vector: [0, 1],
        },
      ],
    };

    it("returns only the vectors of chunks whose text is not in the prior set", () => {
      const prior = new Set(["kept region"]);
      expect(changedRegionVectors(index, prior)).toEqual([[0, 1]]);
    });

    it("treats every chunk as changed for a brand-new memory (empty prior set)", () => {
      expect(changedRegionVectors(index, new Set())).toEqual([
        [1, 0],
        [0, 1],
      ]);
    });

    it("priorChunkTextSet extracts the content's chunk texts", () => {
      const content =
        "The runtime table tracks ownerType and ownerId for each connected runtime.\n\n" +
        "Required fields include the adapter entry and usage accounting per adapter.";
      const set = priorChunkTextSet(content);
      expect(set.size).toBeGreaterThan(0);
      // Re-chunking the same content yields a subset already present in the set.
      expect([...set].every((t) => typeof t === "string" && t.length > 0)).toBe(true);
    });
  });
});

describe("search-floor", () => {
  // Pure resolver — no DB, no model. Deterministic synthetic vectors.
  function norm(v: number[]): number[] {
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  }

  function dot(a: number[], b: number[]): number {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
    return s;
  }

  function round3(x: number): number {
    return Math.round(x * 1000) / 1000;
  }

  // Six memories on a cone, matching the tie-break calibration fixture below.
  const angles = [0, 1, 2, 3, 4, 5].map((k) => (k * Math.PI) / 3);
  const descVectors = angles.map((a) => norm([Math.cos(a), Math.sin(a), 1]));
  const inflatingChunks = descVectors.map((d) => {
    const [x = 0, y = 0, z = 0] = d;
    return [norm([x, y, z + 1.2])];
  });

  /**
   * Mirror the background-pool accumulation from resolveSearchCalibration.
   * When the corpus is small enough that all memories are sampled (N ≤ sampleSize),
   * this is exact (no sampling variance).
   */
  function computeExpectedBackground(dv: (number[] | null)[], cv: number[][][]): number[] {
    const N = dv.length;
    const background: number[] = [];
    for (let p = 0; p < N; p++) {
      const q = dv[p];
      if (!q) continue;
      for (let i = 0; i < N; i++) {
        if (i === p) continue;
        const dvi = dv[i];
        const descCos = dvi ? dot(q, dvi) : -1;
        let chunkCos = -1;
        const chunks = cv[i];
        if (chunks) {
          for (const c of chunks) {
            const s = dot(q, c);
            if (s > chunkCos) chunkCos = s;
          }
        }
        if (descCos < 0 && chunkCos < 0) continue;
        background.push(Math.max(descCos, chunkCos));
      }
    }
    return background;
  }

  function computePctl(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
  }

  describe("resolveSearchCalibration — floor resolver", () => {
    it("returns floor = pctl(80) of the background max(descCos,chunkCos) pool", () => {
      const { floor } = resolveSearchCalibration({
        descVectors,
        chunkVectorsByMemory: inflatingChunks,
      });
      expect(floor).not.toBeNull();
      // Compute the expectation independently using the same accumulation logic.
      const bg = computeExpectedBackground(descVectors, inflatingChunks);
      const sorted = [...bg].sort((a, b) => a - b);
      const expectedFloor = round3(computePctl(sorted, 80));
      expect(floor).toBeCloseTo(expectedFloor, 5);
    });

    it("returns floor = null for an empty corpus (< 2 indexable memories)", () => {
      const { floor } = resolveSearchCalibration({ descVectors: [], chunkVectorsByMemory: [] });
      expect(floor).toBeNull();
    });

    it("returns floor = null for a single-memory corpus (< 2 indexable memories)", () => {
      const { floor } = resolveSearchCalibration({
        descVectors: descVectors.slice(0, 1),
        chunkVectorsByMemory: inflatingChunks.slice(0, 1),
      });
      expect(floor).toBeNull();
    });

    it("returns floor = null when all desc vectors are null (no indexable memories)", () => {
      const { floor } = resolveSearchCalibration({
        descVectors: [null, null, null],
        chunkVectorsByMemory: [[], [], []],
      });
      expect(floor).toBeNull();
    });

    it("epsilon matches resolveTieBreakEpsilon on the same input (delegation preserved)", () => {
      const input = { descVectors, chunkVectorsByMemory: inflatingChunks };
      const { epsilon } = resolveSearchCalibration(input);
      const epsilonDirect = resolveTieBreakEpsilon(input);
      expect(epsilon).toBe(epsilonDirect);
    });

    it("epsilon delegation preserved with custom epsilon0", () => {
      const input = { descVectors, chunkVectorsByMemory: inflatingChunks };
      const opts = { epsilon0: 0.07, topK: 4 };
      const { epsilon } = resolveSearchCalibration(input, opts);
      expect(epsilon).toBe(resolveTieBreakEpsilon(input, opts));
    });

    it("non-default percentile shifts the floor — p10 < p90", () => {
      const input = { descVectors, chunkVectorsByMemory: inflatingChunks };
      const { floor: floorP10 } = resolveSearchCalibration(input, { percentile: 10 });
      const { floor: floorP90 } = resolveSearchCalibration(input, { percentile: 90 });
      if (floorP10 === null || floorP90 === null) throw new Error("expected non-null floors");
      // Higher percentile → higher minimum cosine requirement.
      expect(floorP10).toBeLessThan(floorP90);
    });

    it("floor falls within [0, 1] for a valid corpus (cosine range)", () => {
      const { floor } = resolveSearchCalibration({
        descVectors,
        chunkVectorsByMemory: inflatingChunks,
      });
      if (floor === null) throw new Error("expected non-null floor");
      expect(floor).toBeGreaterThanOrEqual(0);
      expect(floor).toBeLessThanOrEqual(1);
    });
  });
});

describe("tie-break-epsilon", () => {
  // Pure resolver — no DB, no model. Deterministic synthetic vectors.
  function norm(v: number[]): number[] {
    const n = Math.hypot(...v);
    return v.map((x) => x / n);
  }

  // 6 memories on a cone tilted toward a hub direction (e2); descriptions sit at
  // 45°-ish toward the hub, each memory's single chunk leans FURTHER toward the
  // hub. So for a proxy query (another memory's description, also hub-leaning) the
  // chunk out-aligns that memory's own description → positive Δ.
  const angles = [0, 1, 2, 3, 4, 5].map((k) => (k * Math.PI) / 3);
  const descVectors = angles.map((a) => norm([Math.cos(a), Math.sin(a), 1]));
  const inflatingChunks = descVectors.map((d) => {
    const [x = 0, y = 0, z = 0] = d;
    return [norm([x, y, z + 1.2])];
  });

  describe("resolveTieBreakEpsilon", () => {
    it("resolves a positive ε when chunks structurally out-align queries", () => {
      const eps = resolveTieBreakEpsilon({ descVectors, chunkVectorsByMemory: inflatingChunks });
      // Median Δ over the top-K of every proxy query for this fixed corpus.
      expect(eps).toBeCloseTo(0.29, 3);
    });

    it("resolves ε = 0 when chunks equal their descriptions (no inflation)", () => {
      const eps = resolveTieBreakEpsilon({
        descVectors,
        chunkVectorsByMemory: descVectors.map((d) => [d]),
      });
      expect(eps).toBe(0);
    });

    it("clamps ε to 0 when descriptions dominate (negative Δ)", () => {
      const far = descVectors.map(() => [norm([1, 0, -1])]);
      const eps = resolveTieBreakEpsilon({ descVectors, chunkVectorsByMemory: far });
      expect(eps).toBe(0);
    });

    it("falls back to ε₀ on a corpus too small to sample (single memory)", () => {
      expect(
        resolveTieBreakEpsilon({
          descVectors: descVectors.slice(0, 1),
          chunkVectorsByMemory: inflatingChunks.slice(0, 1),
        }),
      ).toBe(0.05);
    });

    it("falls back to a custom ε₀ on an empty corpus", () => {
      expect(
        resolveTieBreakEpsilon({ descVectors: [], chunkVectorsByMemory: [] }, { epsilon0: 0.07 }),
      ).toBe(0.07);
    });
  });
});
