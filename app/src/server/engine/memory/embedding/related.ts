import { effectiveMemoryReadDb } from "../stage-read";
// Related-region suggestions: given the vectors of an edited memory's changed
// regions, find the single best matching region in each OTHER memory that clears
// the similarity threshold, and return the top-N. Ported from the parity-proven
// prototype (memory_v2/src/related.mjs, removed in 1994d9653).
//
// These are topical "same-concept" matches — correct for a *suggestion* the agent
// reviews, not an authoritative link. Silence (empty result) is correct when
// nothing clears the threshold.
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memories, memoryChunkNeighbors, memoryChunks, memoryKinds } from "@/server/db/schema";

function visibilityFilterSql(visibilityBit: number) {
  return sql`(${memories.visibility} & ${visibilityBit}) <> 0`;
}

/** Dot product of two equal-length vectors. Inputs are L2-normalized (cosine == dot). */
function dot(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
}

/** A candidate region in the corpus: a chunk plus the memory it belongs to. */
export interface RegionEntry {
  memorySeq: number;
  chunkIndex: number;
  text: string;
}

/** In-memory index of candidate regions and their aligned vectors. */
export interface RegionIndex {
  chunks: RegionEntry[];
  vectors: number[][];
}

/** A single related-region suggestion returned to the caller. */
export interface RelatedSuggestion {
  memorySeq: number;
  sim: number;
  region: string;
}

export interface RelatedOptions {
  /** Minimum cosine similarity to qualify. */
  threshold: number;
  /** Max distinct related memories to surface. */
  maxSuggestions: number;
  /**
   * Memory seqs to omit from the results (e.g. memories the just-written content
   * already references). Filtered before the top-N slice so a dropped entry is
   * backfilled by the next-best candidate. Never affects `querySeq` handling.
   */
  excludeSeqs?: ReadonlySet<number>;
}

/**
 * Core suggestion logic. For each query vector (one per changed/added region),
 * score it against every candidate region, keep the best region per OTHER memory
 * above threshold, merge across all query vectors keeping the global best region
 * per memory, then return the top `maxSuggestions` by similarity.
 *
 * Pure and deterministic — the unit-tested core. `querySeq` is the edited memory,
 * which is never suggested back to itself.
 */
export function relatedRegions(
  index: RegionIndex,
  queryVecs: number[][],
  querySeq: number,
  { threshold, maxSuggestions, excludeSeqs }: RelatedOptions,
): RelatedSuggestion[] {
  const { chunks, vectors } = index;
  // memorySeq -> best { sim, region } seen across all query vectors.
  const best = new Map<number, { sim: number; region: string }>();

  for (const q of queryVecs) {
    for (let j = 0; j < vectors.length; j++) {
      const vec = vectors[j];
      const entry = chunks[j];
      if (!vec || !entry) continue;
      if (entry.memorySeq === querySeq) continue; // never suggest the edited memory
      if (excludeSeqs?.has(entry.memorySeq)) continue; // already-referenced memory
      const sim = dot(vec, q);
      if (sim < threshold) continue;
      const prev = best.get(entry.memorySeq);
      if (!prev || sim > prev.sim) {
        best.set(entry.memorySeq, { sim, region: entry.text });
      }
    }
  }

  return [...best.entries()]
    .map(([memorySeq, v]) => ({ memorySeq, sim: v.sim, region: v.region }))
    .sort((a, b) => b.sim - a.sim || a.memorySeq - b.memorySeq)
    .slice(0, maxSuggestions);
}

/** Round a cosine similarity for a tidy, stable wire value. */
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// PageRank-based related ranking
// ---------------------------------------------------------------------------
// Threshold cosine (relatedRegions) only surfaces memories with a chunk DIRECTLY
// similar to a changed region, so it misses concept-siblings that relate by role
// rather than wording (e.g. a mechanic and the enum it consumes). Personalized
// PageRank over the chunk kNN graph, seeded on the edited memory's chunks, lets
// rank mass flow to those multi-hop siblings — in an offline eval against authors'
// own memory references it beat threshold-cosine and every other ranker tried
// on precision/recall/hit-rate at the visible top-K. The graph is built exactly
// like concepts.ts (same-memory siblings excluded so edges go cross-memory).

export interface PageRankOptions {
  /** Top-K nearest cross-memory neighbors per chunk (graph density). */
  knnK: number;
  /** Minimum cosine to add an edge. */
  edgeMin: number;
  /** Max distinct related memories to surface. */
  maxSuggestions: number;
  /** Walk-vs-restart probability (higher = explore farther from the seed). Default 0.85. */
  damping?: number;
  /** Power-iteration count. Default 40. */
  iterations?: number;
}

// ---------------------------------------------------------------------------
// Shared PPR core (pure, unit-testable)
// ---------------------------------------------------------------------------

export interface AdjEntry {
  /** Array index of the neighbor chunk. */
  j: number;
  /** Cosine similarity weight. */
  w: number;
}

export interface PprCoreInput {
  /** Per-chunk adjacency lists (undirected). */
  adj: AdjEntry[][];
  /** Per-chunk out-degree (sum of incident edge weights). */
  deg: number[];
  /** Per-chunk memory sequence numbers. */
  memSeq: number[];
  /** Per-chunk text (for the result's "region" field). */
  texts: string[];
  /** The edited memory's seq — seeds the walk; excluded from results. */
  querySeq: number;
  /**
   * Memory seqs to omit from the results (e.g. already-referenced memories).
   * They still participate in the graph as bridge nodes — only their aggregated
   * output row is dropped, before the top-N slice.
   */
  excludeSeqs?: ReadonlySet<number>;
  opts: Pick<PageRankOptions, "maxSuggestions" | "damping" | "iterations">;
}

/**
 * Shared Personalized-PageRank power-iteration core. Takes a pre-assembled
 * adjacency + degree + seed and returns `RelatedSuggestion[]`.
 *
 * Includes the silence floor: if no seed chunk has an incident edge, returns `[]`
 * (the walk can never leave the seed memory so no mass reaches other memories).
 * Pure and deterministic — shared by both the in-memory and materialized paths.
 */
export function pprCore(input: PprCoreInput): RelatedSuggestion[] {
  const { adj, deg, memSeq, texts, querySeq, excludeSeqs, opts } = input;
  const n = adj.length;
  const damping = opts.damping ?? 0.85;
  const iterations = opts.iterations ?? 40;

  // ── seed: uniform over the query memory's chunks ──────────────────────────
  const seed = new Array<number>(n).fill(0);
  let seedCount = 0;
  for (let i = 0; i < n; i++) if (memSeq[i] === querySeq) seedCount++;
  if (seedCount === 0) return [];
  for (let i = 0; i < n; i++) if (memSeq[i] === querySeq) seed[i] = 1 / seedCount;

  // Silence floor: if NO seed chunk has an incident edge the walk never leaves
  // the seed memory — return [] rather than propagating zero mass everywhere.
  const seedHasEdge = memSeq.some((seq, i) => seq === querySeq && (deg[i] ?? 0) > 0);
  if (!seedHasEdge) return [];

  // ── personalized PageRank (random walk with restart) ──────────────────────
  let rank = seed.slice();
  for (let it = 0; it < iterations; it++) {
    const next = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) {
      const ri = rank[i] ?? 0;
      const di = deg[i] ?? 0;
      if (ri === 0 || di === 0) continue;
      for (const { j, w } of adj[i] ?? []) next[j] = (next[j] ?? 0) + damping * ri * (w / di);
    }
    for (let i = 0; i < n; i++) next[i] = (next[i] ?? 0) + (1 - damping) * (seed[i] ?? 0);
    rank = next;
  }

  // ── aggregate to memory level: summed mass, best chunk as the shown region ─
  const score = new Map<number, number>();
  const region = new Map<number, { mass: number; text: string }>();
  for (let i = 0; i < n; i++) {
    const seq = memSeq[i];
    if (seq === undefined || seq === querySeq) continue;
    if (excludeSeqs?.has(seq)) continue; // already-referenced memory (still bridged the walk)
    const ri = rank[i] ?? 0;
    if (ri <= 0) continue;
    score.set(seq, (score.get(seq) ?? 0) + ri);
    const cur = region.get(seq);
    if (!cur || ri > cur.mass) region.set(seq, { mass: ri, text: texts[i] ?? "" });
  }

  return [...score.entries()]
    .map(([memorySeq, mass]) => ({
      memorySeq,
      sim: mass,
      region: region.get(memorySeq)?.text ?? "",
    }))
    .sort((a, b) => b.sim - a.sim || a.memorySeq - b.memorySeq)
    .slice(0, opts.maxSuggestions);
}

/**
 * Rank OTHER memories by the personalized-PageRank mass their chunks receive from
 * a walk seeded on `querySeq`'s chunks over the chunk kNN graph. `index` MUST
 * include the query memory's own chunks (they are the seed); the query memory is
 * excluded from the results. Pure and deterministic.
 */
export function relatedByPageRank(
  index: RegionIndex,
  querySeq: number,
  opts: PageRankOptions,
  excludeSeqs?: ReadonlySet<number>,
): RelatedSuggestion[] {
  const { chunks, vectors } = index;
  const n = chunks.length;
  if (n === 0) return [];
  const memSeq = chunks.map((c) => c.memorySeq);

  // ── kNN graph (exclude self + same-memory siblings; dedup undirected edges) ──
  const edgeWeight = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const vi = vectors[i];
    if (!vi) continue;
    const sims = vectors.map((v) => dot(v, vi));
    const mi = memSeq[i];
    for (let j = 0; j < n; j++) if (memSeq[j] === mi) sims[j] = -1;
    const nbrs = ([...sims.keys()] as number[])
      .sort((a, b) => (sims[b] ?? -1) - (sims[a] ?? -1))
      .slice(0, opts.knnK);
    for (const j of nbrs) {
      const sim = sims[j] ?? -1;
      if (sim < opts.edgeMin) continue;
      const key = i < j ? `${String(i)},${String(j)}` : `${String(j)},${String(i)}`;
      const prev = edgeWeight.get(key);
      if (prev === undefined || sim > prev) edgeWeight.set(key, sim);
    }
  }

  const adj: AdjEntry[][] = Array.from({ length: n }, () => []);
  const deg = new Array<number>(n).fill(0);
  for (const [key, w] of edgeWeight) {
    const comma = key.indexOf(",");
    const a = Number(key.slice(0, comma));
    const b = Number(key.slice(comma + 1));
    adj[a]?.push({ j: b, w });
    adj[b]?.push({ j: a, w });
    deg[a] = (deg[a] ?? 0) + w;
    deg[b] = (deg[b] ?? 0) + w;
  }

  return pprCore({
    adj,
    deg,
    memSeq,
    texts: chunks.map((c) => c.text),
    querySeq,
    excludeSeqs,
    opts,
  });
}

export interface SuggestRelatedInput {
  projectId: string;
  /** The edited memory's DB id (excluded from the candidate set at the SQL level). */
  selfMemoryId: string;
  /** The edited memory's seq (excluded again in the pure pass, defensively). */
  querySeq: number;
  /** Vectors of the changed/added regions of the edited memory. */
  queryVecs: number[][];
  threshold: number;
  maxSuggestions: number;
  /** Audience bit the caller may read. */
  visibilityBit: number;
  /** Memory seqs to omit from results (e.g. the write's own outgoing references). */
  excludeSeqs?: ReadonlySet<number>;
}

export interface RelatedCandidateFact {
  id: string;
  projectId: string;
  seq: number;
  visibility: number;
  readOnly: boolean;
  migratedToRuleAt: Date | null;
  kindId: string;
  kindName: string;
  description: string;
  content: string;
  updatedAt: Date;
}

export interface RelatedChunkFact {
  id: string;
  memoryId: string;
  chunkIndex: number;
  kind: string;
  text: string;
  charStart: number;
  charEnd: number;
  vector: number[];
  createdAt: Date;
}

export interface RelatedEdgeFact {
  chunkId: string;
  neighborChunkId: string;
  sim: number;
}

export interface RelatedAnnFact extends RelatedEdgeFact {
  seedChunkId: string;
}

export interface RelatedReadSet {
  stages?: { id: string; revision: number }[];
  mode: "cosine" | "cold-pagerank" | "materialized-pagerank";
  eligibleChunks: RelatedChunkFact[];
  candidates: RelatedCandidateFact[];
  edges: RelatedEdgeFact[];
  ann: RelatedAnnFact[];
}

export interface RelatedRankingResult {
  suggestions: RelatedSuggestion[];
  readSet: RelatedReadSet;
}

interface LoadedRelatedCorpus {
  rows: {
    candidate: RelatedCandidateFact;
    chunk: RelatedChunkFact;
  }[];
  readSet: RelatedReadSet;
}

type RelatedCorpusInput = SuggestRelatedForWriteInput & {
  forceMode?: "cosine" | "cold-pagerank";
};

async function loadRelatedCorpus(
  db: AppDb,
  input: RelatedCorpusInput,
): Promise<LoadedRelatedCorpus> {
  const rows = await db
    .select({
      memoryId: memories.id,
      projectId: memories.projectId,
      memorySeq: memories.seq,
      visibility: memories.visibility,
      readOnly: memories.readOnly,
      migratedToRuleAt: memories.migratedToRuleAt,
      kindId: memories.kindId,
      kindName: memoryKinds.name,
      description: memories.description,
      content: memories.content,
      updatedAt: memories.updatedAt,
      chunkId: memoryChunks.id,
      chunkIndex: memoryChunks.chunkIndex,
      chunkKind: memoryChunks.kind,
      text: memoryChunks.text,
      charStart: memoryChunks.charStart,
      charEnd: memoryChunks.charEnd,
      vector: memoryChunks.vector,
      chunkCreatedAt: memoryChunks.createdAt,
    })
    .from(memoryChunks)
    .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(
      and(
        eq(memories.projectId, input.projectId),
        isNull(memories.migratedToRuleAt),
        visibilityFilterSql(input.visibilityBit),
      ),
    )
    .orderBy(asc(memories.seq), asc(memoryChunks.chunkIndex), asc(memoryChunks.id));

  const loadedRows = rows.map((row) => ({
    candidate: {
      id: row.memoryId,
      projectId: row.projectId,
      seq: row.memorySeq,
      visibility: row.visibility,
      readOnly: row.readOnly,
      migratedToRuleAt: row.migratedToRuleAt,
      kindId: row.kindId,
      kindName: row.kindName,
      description: row.description,
      content: row.content,
      updatedAt: row.updatedAt,
    },
    chunk: {
      id: row.chunkId,
      memoryId: row.memoryId,
      chunkIndex: row.chunkIndex,
      kind: row.chunkKind,
      text: row.text,
      charStart: row.charStart,
      charEnd: row.charEnd,
      vector: [...row.vector],
      createdAt: row.chunkCreatedAt,
    },
  }));
  const candidateById = new Map<string, RelatedCandidateFact>();
  for (const row of loadedRows) candidateById.set(row.candidate.id, row.candidate);
  const eligibleIds = new Set(loadedRows.map((row) => row.chunk.id));
  const forceMode = input.forceMode;
  if (forceMode === "cosine" || input.ranker === "cosine") {
    return {
      rows: loadedRows,
      readSet: {
        mode: "cosine",
        eligibleChunks: loadedRows.map((row) => row.chunk),
        candidates: [...candidateById.values()],
        edges: [],
        ann: [],
      },
    };
  }

  if (forceMode === "cold-pagerank") {
    return {
      rows: loadedRows,
      readSet: {
        mode: "cold-pagerank",
        eligibleChunks: loadedRows.map((row) => row.chunk),
        candidates: [...candidateById.values()],
        edges: [],
        ann: [],
      },
    };
  }

  const rawEdges = await db
    .select({
      chunkId: memoryChunkNeighbors.chunkId,
      neighborChunkId: memoryChunkNeighbors.neighborChunkId,
      sim: memoryChunkNeighbors.sim,
    })
    .from(memoryChunkNeighbors)
    .innerJoin(memoryChunks, eq(memoryChunks.id, memoryChunkNeighbors.chunkId))
    .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
    .where(
      and(
        eq(memories.projectId, input.projectId),
        isNull(memories.migratedToRuleAt),
        visibilityFilterSql(input.visibilityBit),
      ),
    )
    .orderBy(asc(memoryChunkNeighbors.chunkId), asc(memoryChunkNeighbors.neighborChunkId));
  const edges = rawEdges.filter(
    (edge) => eligibleIds.has(edge.chunkId) && eligibleIds.has(edge.neighborChunkId),
  );
  if (edges.length === 0) {
    return {
      rows: loadedRows,
      readSet: {
        mode: "cold-pagerank",
        eligibleChunks: loadedRows.map((row) => row.chunk),
        candidates: [...candidateById.values()],
        edges: [],
        ann: [],
      },
    };
  }

  const ann: RelatedAnnFact[] = [];
  const seedChunks = loadedRows
    .map((row) => row.chunk)
    .filter((chunk) => chunk.memoryId === input.selfMemoryId);
  for (const seedChunk of seedChunks) {
    const vectorLiteral = sql.raw(`'[${seedChunk.vector.join(",")}]'::vector`);
    const annRows = await db
      .select({
        id: memoryChunks.id,
        sim: sql<number>`1 - (${memoryChunks.vector} <=> ${vectorLiteral})`,
      })
      .from(memoryChunks)
      .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
      .where(
        and(
          eq(memories.projectId, input.projectId),
          ne(memoryChunks.memoryId, input.selfMemoryId),
          isNull(memories.migratedToRuleAt),
          visibilityFilterSql(input.visibilityBit),
        ),
      )
      .orderBy(asc(sql`${memoryChunks.vector} <=> ${vectorLiteral}`), asc(memoryChunks.id))
      .limit(input.knnK);
    for (const row of annRows) {
      if (!eligibleIds.has(row.id)) continue;
      ann.push({
        seedChunkId: seedChunk.id,
        chunkId: seedChunk.id,
        neighborChunkId: row.id,
        sim: row.sim,
      });
    }
  }
  return {
    rows: loadedRows,
    readSet: {
      mode: "materialized-pagerank",
      eligibleChunks: loadedRows.map((row) => row.chunk),
      candidates: [...candidateById.values()],
      edges,
      ann,
    },
  };
}

function rankLoadedRelatedCorpus(
  corpus: LoadedRelatedCorpus,
  input: SuggestRelatedForWriteInput,
): RelatedSuggestion[] {
  if (corpus.rows.length === 0) return [];
  const index: RegionIndex = {
    chunks: corpus.rows.map((row) => ({
      memorySeq: row.candidate.seq,
      chunkIndex: row.chunk.chunkIndex,
      text: row.chunk.text,
    })),
    vectors: corpus.rows.map((row) => row.chunk.vector),
  };
  if (corpus.readSet.mode === "cosine") {
    return relatedRegions(index, input.queryVecs, input.querySeq, {
      threshold: input.threshold,
      maxSuggestions: input.maxSuggestions,
      excludeSeqs: input.excludeSeqs,
    }).map((suggestion) => ({ ...suggestion, sim: round3(suggestion.sim) }));
  }
  if (corpus.readSet.mode === "cold-pagerank") {
    return relatedByPageRank(
      index,
      input.querySeq,
      {
        knnK: input.knnK,
        edgeMin: input.edgeMin,
        maxSuggestions: input.maxSuggestions,
        damping: input.damping,
        iterations: input.iterations,
      },
      input.excludeSeqs,
    ).map((suggestion) => ({
      ...suggestion,
      sim: round3(suggestion.sim),
    }));
  }

  const idxById = new Map<string, number>();
  for (let i = 0; i < corpus.rows.length; i++) {
    const row = corpus.rows[i];
    if (row) idxById.set(row.chunk.id, i);
  }
  const adj: AdjEntry[][] = Array.from({ length: corpus.rows.length }, () => []);
  const deg = new Array<number>(corpus.rows.length).fill(0);
  const perChunk = new Map<number, { j: number; w: number }[]>();
  for (const edge of corpus.readSet.edges) {
    const i = idxById.get(edge.chunkId);
    const j = idxById.get(edge.neighborChunkId);
    if (i === undefined || j === undefined || edge.sim < input.edgeMin) continue;
    const candidates = perChunk.get(i) ?? [];
    candidates.push({ j, w: edge.sim });
    perChunk.set(i, candidates);
  }
  const weights = new Map<string, number>();
  for (const [i, candidates] of perChunk) {
    candidates.sort((left, right) => right.w - left.w || left.j - right.j);
    for (const { j, w } of candidates.slice(0, input.knnK)) {
      const a = Math.min(i, j);
      const b = Math.max(i, j);
      const key = `${String(a)},${String(b)}`;
      weights.set(key, Math.max(weights.get(key) ?? -Infinity, w));
    }
  }
  for (const [key, w] of weights) {
    const [aText, bText] = key.split(",");
    const a = Number(aText);
    const b = Number(bText);
    adj[a]?.push({ j: b, w });
    adj[b]?.push({ j: a, w });
    deg[a] = (deg[a] ?? 0) + w;
    deg[b] = (deg[b] ?? 0) + w;
  }
  const annBySeed = new Map<string, RelatedAnnFact[]>();
  for (const edge of corpus.readSet.ann) {
    const rows = annBySeed.get(edge.seedChunkId) ?? [];
    rows.push(edge);
    annBySeed.set(edge.seedChunkId, rows);
  }
  const seedIds = corpus.rows
    .filter((row) => row.chunk.memoryId === input.selfMemoryId)
    .map((row) => row.chunk.id);
  for (const seedId of seedIds) {
    const annRows = annBySeed.get(seedId) ?? [];
    const seed = idxById.get(seedId);
    if (seed === undefined) continue;
    for (const { j, w } of adj[seed] ?? []) {
      const reverse = adj[j];
      const indexToRemove = reverse?.findIndex((edge) => edge.j === seed) ?? -1;
      if (indexToRemove >= 0) reverse?.splice(indexToRemove, 1);
      deg[j] = (deg[j] ?? 0) - w;
    }
    adj[seed] = [];
    const seedAdj = adj[seed];
    deg[seed] = 0;
    for (const edge of annRows) {
      if (edge.sim < input.edgeMin) continue;
      const neighbor = idxById.get(edge.neighborChunkId);
      if (neighbor === undefined) continue;
      seedAdj.push({ j: neighbor, w: edge.sim });
      adj[neighbor]?.push({ j: seed, w: edge.sim });
      deg[seed] = (deg[seed] ?? 0) + edge.sim;
      deg[neighbor] = (deg[neighbor] ?? 0) + edge.sim;
    }
  }
  return pprCore({
    adj,
    deg,
    memSeq: corpus.rows.map((row) => row.candidate.seq),
    texts: corpus.rows.map((row) => row.chunk.text),
    querySeq: input.querySeq,
    excludeSeqs: input.excludeSeqs,
    opts: {
      maxSuggestions: input.maxSuggestions,
      damping: input.damping,
      iterations: input.iterations,
    },
  }).map((suggestion) => ({ ...suggestion, sim: round3(suggestion.sim) }));
}

/**
 * DB-facing wrapper: loads the project's other-memory chunk vectors and runs
 * `relatedRegions`. Returns an empty list when there are no query regions (e.g. a
 * non-indexable memory or an unchanged edit) — the caller omits the field then.
 */
export async function suggestRelatedRegions(
  db: AppDb,
  input: SuggestRelatedInput,
): Promise<RelatedSuggestion[]> {
  if (input.queryVecs.length === 0) return [];
  const rankInput: SuggestRelatedForWriteInput = {
    ...input,
    ranker: "cosine",
    knnK: 0,
    edgeMin: 0,
  };
  const corpus = await loadRelatedCorpus(db, { ...rankInput, forceMode: "cosine" });
  return rankLoadedRelatedCorpus(corpus, rankInput);
}

// ---------------------------------------------------------------------------
// Materialized-graph PPR for non-write consumers (O(N·K) after reindex)
// ---------------------------------------------------------------------------

export interface SuggestByMaterializedPageRankInput {
  projectId: string;
  /** The edited memory's DB id — used for the seed overlay ANN query. */
  selfMemoryId: string;
  /** The edited memory's seq — seeds the walk; excluded from results. */
  querySeq: number;
  /** Compatibility input. Seed overlay reloads persisted source chunks instead. */
  queryVecs: number[][];
  knnK: number;
  edgeMin: number;
  maxSuggestions: number;
  /** Audience bit the caller may read. */
  visibilityBit: number;
  damping?: number;
  iterations?: number;
  /** Memory seqs to omit from results (e.g. the write's own outgoing references). */
  excludeSeqs?: ReadonlySet<number>;
}

/**
 * PPR over the materialized `memory_chunk_neighbors` graph.
 *
 * Per-write compute latency benchmarked on synthetic 384-dim corpus (K_stored=30,
 * K_query=8, 40 iterations, ~4 chunks/memory):
 *   n=500:   ~13ms   n=1000:  ~22ms   n=2000:  ~56ms
 *   n=5000: ~113ms   n=10000: ~155ms
 * DB load (edge rows) adds ~2–10ms depending on corpus; total well under 200ms at
 * realistic project sizes. O(N·K) — no O(N²) kNN build on the write path.
 *
 * Cold-start fallback: if the project has zero neighbor rows (never reindexed
 * since this feature shipped), falls back to the O(N²) `suggestRelatedByPageRank`
 * and logs once so the operator knows to run a reindex.
 *
 * Seed overlay: for the edited memory's chunks, fetches fresh top-knnK cross-
 * memory neighbors via pgvector ANN (vector <=> seedVec ORDER BY ASC LIMIT knnK)
 * and overlays them on the stored graph before the walk. This keeps brand-new
 * chunks (not yet in the neighbor table) correct immediately without a reindex.
 */
export async function suggestByMaterializedPageRank(
  db: AppDb,
  input: SuggestByMaterializedPageRankInput,
): Promise<RelatedSuggestion[]> {
  const rankInput: SuggestRelatedForWriteInput = {
    ...input,
    ranker: "pagerank",
    threshold: 0,
  };
  const corpus = await loadRelatedCorpus(db, rankInput);
  return rankLoadedRelatedCorpus(corpus, rankInput);
}

export interface SuggestRelatedForWriteInput {
  visibleStageOwnerIds?: readonly string[];
  ranker: "cosine" | "pagerank";
  projectId: string;
  selfMemoryId: string;
  querySeq: number;
  queryVecs: number[][];
  threshold: number;
  maxSuggestions: number;
  knnK: number;
  edgeMin: number;
  damping?: number;
  iterations?: number;
  /** Audience bit the caller may read. */
  visibilityBit: number;
  /**
   * Memory seqs to omit from the results — typically the seqs the just-written
   * content already references. Excluding them keeps the write's
   * own outgoing links out of its related suggestions (pure redundancy). Applied
   * before the top-N slice; excluded memories still act as pagerank bridge nodes.
   */
  excludeSeqs?: ReadonlySet<number>;
}

/** Maximum candidate chunks per changed-region/description vector. */
export const WRITE_ADVICE_NEIGHBORS = 30;

const relatedCandidateColumns = {
  id: memories.id,
  projectId: memories.projectId,
  seq: memories.seq,
  visibility: memories.visibility,
  readOnly: memories.readOnly,
  migratedToRuleAt: memories.migratedToRuleAt,
  kindId: memories.kindId,
  kindName: memoryKinds.name,
  description: memories.description,
  content: memories.content,
  updatedAt: memories.updatedAt,
};

const relatedChunkColumns = {
  id: memoryChunks.id,
  memoryId: memoryChunks.memoryId,
  chunkIndex: memoryChunks.chunkIndex,
  kind: memoryChunks.kind,
  text: memoryChunks.text,
  charStart: memoryChunks.charStart,
  charEnd: memoryChunks.charEnd,
  vector: memoryChunks.vector,
  createdAt: memoryChunks.createdAt,
};

/** Read only the candidates/chunks actually used; unrelated corpus drift is irrelevant. */
async function captureBoundedCandidates(
  db: AppDb,
  input: SuggestRelatedForWriteInput,
  chunkIds: string[],
  candidateIds?: string[],
): Promise<RelatedReadSet> {
  const owners = input.visibleStageOwnerIds ?? [];
  const readDb = owners.length > 0 ? effectiveMemoryReadDb(db, input.projectId, owners) : db;
  const eligible = and(
    eq(memories.projectId, input.projectId),
    ne(memories.id, input.selfMemoryId),
    isNull(memories.migratedToRuleAt),
    visibilityFilterSql(input.visibilityBit),
  );
  const chunks =
    chunkIds.length === 0
      ? []
      : await readDb
          .select(relatedChunkColumns)
          .from(memoryChunks)
          .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
          .where(and(eligible, inArray(memoryChunks.id, chunkIds)))
          .orderBy(asc(memoryChunks.id));
  const ids = candidateIds ?? [...new Set(chunks.map((chunk) => chunk.memoryId))];
  const candidates =
    ids.length === 0
      ? []
      : await readDb
          .select(relatedCandidateColumns)
          .from(memories)
          .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
          .where(and(eligible, inArray(memories.id, ids)))
          .orderBy(asc(memories.id));
  const stages =
    owners.length === 0 || candidates.length === 0
      ? undefined
      : await db.execute<{ id: string; revision: number }>(sql`
    SELECT DISTINCT ON (seq) id, revision FROM memory_stages
    WHERE project_id = ${input.projectId} AND owner_task_id IN ${owners} AND status IN ('pending', 'conflict')
      AND seq IN ${candidates.map((candidate) => candidate.seq)}
    ORDER BY seq, array_position(ARRAY[${sql.join(
      owners.map((id) => sql`${id}::text`),
      sql`, `,
    )}]::text[], owner_task_id)
  `);
  return {
    mode: "cosine",
    eligibleChunks: chunks,
    candidates,
    edges: [],
    ann: [],
    ...(stages ? { stages: stages.rows } : {}),
  };
}

/**
 * Exact ANN statement, also used by production-shaped PostgreSQL plan checks.
 * OFFSET 0 retains the eligibility EXISTS as an index-probed correlated filter:
 * flattening it into a join permits a full-corpus hash join + distance sort.
 */
export function writeAdviceNeighborQuery(
  input: SuggestRelatedForWriteInput,
  vector: readonly number[],
) {
  return sql`
    SELECT c.id FROM memory_chunks c
    WHERE c.memory_id <> ${input.selfMemoryId}
      AND EXISTS (
        SELECT 1 FROM memories m
        WHERE m.id = c.memory_id
          AND m.project_id = ${input.projectId}
          AND m.migrated_to_rule_at IS NULL
          AND ${
            input.visibleStageOwnerIds?.length
              ? sql`NOT EXISTS (
            SELECT 1 FROM memory_stages s WHERE s.project_id = m.project_id AND s.seq = m.seq
              AND s.owner_task_id IN ${input.visibleStageOwnerIds} AND s.status IN ('pending', 'conflict')
          )`
              : sql`true`
          }
          AND (m.visibility & ${input.visibilityBit}) <> 0

        OFFSET 0
      )
    ORDER BY c.vector <=> ${`[${vector.join(",")}]`}::vector
    LIMIT ${WRITE_ADVICE_NEIGHBORS}
  `;
}

/**
 * Write advice is bounded ANN + threshold cosine, independent of the PPR setting.
 * Each distance ORDER BY has no secondary sort, preserving the HNSW access path.
 * Description vectors join changed-region vectors in queryVecs at the caller.
 */
export async function suggestRelatedForWrite(
  db: AppDb,
  input: SuggestRelatedForWriteInput,
): Promise<RelatedRankingResult> {
  const ids = new Set<string>();
  if (input.queryVecs.length > 0) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`);
      for (const vector of input.queryVecs) {
        const rows = await tx.execute<{ id: string }>(writeAdviceNeighborQuery(input, vector));
        for (const row of rows.rows) ids.add(row.id);
        const owners = input.visibleStageOwnerIds ?? [];
        if (owners.length > 0) {
          const staged = await tx.execute<{ id: string }>(sql`
            WITH heads AS (SELECT DISTINCT ON (seq) * FROM memory_stages
              WHERE project_id = ${input.projectId} AND owner_task_id IN ${owners} AND status IN ('pending', 'conflict')
              ORDER BY seq, array_position(ARRAY[${sql.join(
                owners.map((id) => sql`${id}::text`),
                sql`, `,
              )}]::text[], owner_task_id))
            SELECT c.id FROM memory_stage_chunks c JOIN heads h ON h.id = c.stage_id
            WHERE h.op <> 'delete' AND coalesce(h.memory_id, h.id) <> ${input.selfMemoryId}
              AND (h.visibility & ${input.visibilityBit}) <> 0
            ORDER BY c.vector <=> ${`[${vector.join(",")}]`}::vector LIMIT ${WRITE_ADVICE_NEIGHBORS}
          `);
          for (const row of staged.rows) ids.add(row.id);
        }
      }
    });
  }
  const readSet = await captureBoundedCandidates(db, input, [...ids]);
  const candidateById = new Map(readSet.candidates.map((candidate) => [candidate.id, candidate]));
  const chunks = readSet.eligibleChunks.filter((chunk) => candidateById.has(chunk.memoryId));
  const suggestions = relatedRegions(
    {
      chunks: chunks.map((chunk) => ({
        memorySeq: candidateById.get(chunk.memoryId)?.seq ?? input.querySeq,
        chunkIndex: chunk.chunkIndex,
        text: chunk.text,
      })),
      vectors: chunks.map((chunk) => chunk.vector),
    },
    input.queryVecs,
    input.querySeq,
    input,
  ).map((suggestion) => ({ ...suggestion, sim: round3(suggestion.sim) }));
  return { suggestions, readSet };
}

/** Recapture exact read facts, never rerun ANN or load a project-wide corpus. */
export async function recaptureRelatedReadSet(
  db: AppDb,
  input: SuggestRelatedForWriteInput,
  readSet: RelatedReadSet,
): Promise<RelatedReadSet> {
  return captureBoundedCandidates(
    db,
    input,
    readSet.eligibleChunks.map((chunk) => chunk.id),
    readSet.candidates.map((candidate) => candidate.id),
  );
}
