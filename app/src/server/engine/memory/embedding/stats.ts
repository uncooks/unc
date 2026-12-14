// Observability / calibration statistics for the memory embedding corpus.
// Ported from memory_v2/src/stats.mjs (removed in 1994d9653). Powers the
// calibration UI: show distributions → user tunes threshold/resolution →
// recompute → inspect.
//
// Functions operate on pre-loaded in-process vectors; no DB access.
import type { ConceptsResult } from "./concepts";
import { DEFAULT_SEARCH_FLOOR_PERCENTILE } from "./config";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DistStats {
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  mean: number;
}

export interface CorpusStats {
  memories: {
    count: number;
    perKind: Record<string, number>;
  };
  chunks: {
    total: number;
    perMemory: {
      min: number;
      median: number;
      max: number;
      mean: number;
    };
  };
  /** Distribution of pairwise cosines (sampled). Shows corpus baseline/anisotropy. */
  pairwiseSimilarity: DistStats;
  /** Distribution of per-chunk nearest-neighbor cosines (sampled). Shows where related cutoff should sit. */
  nearestNeighbor: DistStats;
  /** Auto-derived threshold (~top-1% pairwise). */
  suggestedThreshold: number;
  /** What that threshold yields (candidate pairs / memories with ≥1 suggestion). */
  yield: ThresholdYield;
}

export interface ThresholdYield {
  threshold: number;
  sampled: number;
  candidatePairs: number;
  memoriesWithSuggestion: number;
}

export interface ConceptStats {
  communityCount: number;
  size: {
    min: number;
    median: number;
    max: number;
    mean: number;
  };
  /** Fraction of chunks not in any community. */
  isolatedPct: number;
  /** Fraction of communities spanning ≥2 distinct memories. */
  spanning2Pct: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function round(x: number, d = 3): number {
  return Math.round(x * 10 ** d) / 10 ** d;
}

export function pctl(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

function distStats(xs: number[]): DistStats {
  if (xs.length === 0) {
    return { p5: 0, p25: 0, p50: 0, p75: 0, p95: 0, mean: 0 };
  }
  const s = [...xs].sort((a, b) => a - b);
  return {
    p5: round(pctl(s, 5)),
    p25: round(pctl(s, 25)),
    p50: round(pctl(s, 50)),
    p75: round(pctl(s, 75)),
    p95: round(pctl(s, 95)),
    mean: round(s.reduce((a, b) => a + b, 0) / s.length),
  };
}

/** Deterministic sample of k indices from N (LCG, same as prototype). */
export function sample(N: number, k: number, seed = 1): number[] {
  if (N <= k) return [...Array(N).keys()];
  let s = seed >>> 0;
  const rng = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  const set = new Set<number>();
  while (set.size < k) set.add(Math.floor(rng() * N));
  return [...set];
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface StatsInput {
  memories: { kindName: string }[];
  chunks: { memorySeq: number }[];
  vectors: number[][];
}

/**
 * Compute corpus observability statistics. Pairwise + NN distributions are
 * sampled (O(sampleSize²)) to bound compute on large corpora.
 */
export function computeStats(
  input: StatsInput,
  { sampleSize = 1500 }: { sampleSize?: number } = {},
): Omit<CorpusStats, "yield"> {
  const { memories: mems, chunks, vectors } = input;
  const N = vectors.length;

  // Per-kind memory count
  const perKind: Record<string, number> = {};
  for (const m of mems) {
    perKind[m.kindName] = (perKind[m.kindName] ?? 0) + 1;
  }

  // Chunks per memory
  const perMem: Record<number, number> = {};
  for (const c of chunks) {
    perMem[c.memorySeq] = (perMem[c.memorySeq] ?? 0) + 1;
  }
  const cpm = Object.values(perMem).sort((a, b) => a - b);

  // Pairwise + nearest-neighbor distributions on a sample
  const idx = sample(N, sampleSize);
  const pair: number[] = [];
  const nn = new Array<number>(idx.length).fill(-1);

  for (let a = 0; a < idx.length; a++) {
    const ai = idx[a];
    if (ai === undefined) continue;
    const va = vectors[ai];
    if (!va) continue;
    for (let b = a + 1; b < idx.length; b++) {
      const bi = idx[b];
      if (bi === undefined) continue;
      const vb = vectors[bi];
      if (!vb) continue;
      const s = dot(va, vb);
      pair.push(s);
      if (s > (nn[a] ?? -1)) nn[a] = s;
      if (s > (nn[b] ?? -1)) nn[b] = s;
    }
  }
  const nnVals = nn.filter((x) => x > -1);
  // Suggested threshold = median of the nearest-neighbor distribution: "as good as a
  // typical chunk's real best match". NOT a pairwise percentile — the pairwise
  // distribution is too dense near the top (p99 pairwise ≈ 0.72 fires for ~94% of
  // chunks), so a pairwise percentile can't express a useful suggestion cutoff.
  const suggestedThreshold = round(
    pctl(
      [...nnVals].sort((a, b) => a - b),
      50,
    ),
  );

  return {
    memories: { count: mems.length, perKind },
    chunks: {
      total: N,
      perMemory: {
        min: cpm[0] ?? 0,
        median: pctl(cpm, 50),
        max: cpm[cpm.length - 1] ?? 0,
        mean: round(cpm.length > 0 ? cpm.reduce((a, b) => a + b, 0) / cpm.length : 0, 1),
      },
    },
    pairwiseSimilarity: distStats(pair),
    nearestNeighbor: distStats(nnVals),
    suggestedThreshold,
  };
}

/**
 * What a given threshold yields (precision/recall feel). Sampled for large N.
 */
export function thresholdYield(
  input: Pick<StatsInput, "chunks" | "vectors">,
  threshold: number,
  { sampleSize = 1500 }: { sampleSize?: number } = {},
): ThresholdYield {
  const { chunks, vectors } = input;
  const N = vectors.length;
  const idx = sample(N, sampleSize);
  let candidatePairs = 0;
  const memsWith = new Set<number>();

  for (let a = 0; a < idx.length; a++) {
    const ai = idx[a];
    if (ai === undefined) continue;
    const va = vectors[ai];
    if (!va) continue;
    for (let b = a + 1; b < idx.length; b++) {
      const bi = idx[b];
      if (bi === undefined) continue;
      const vb = vectors[bi];
      if (!vb) continue;
      if (dot(va, vb) >= threshold) {
        candidatePairs++;
        const ca = chunks[ai];
        const cb = chunks[bi];
        if (ca) memsWith.add(ca.memorySeq);
        if (cb) memsWith.add(cb.memorySeq);
      }
    }
  }

  return {
    threshold,
    sampled: idx.length,
    candidatePairs,
    memoriesWithSuggestion: memsWith.size,
  };
}

// ---------------------------------------------------------------------------
// Description tie-break ε resolver
// ---------------------------------------------------------------------------

export interface TieBreakEpsilonInput {
  /** Per-memory description embedding (index-aligned). null = non-indexable. */
  descVectors: (number[] | null)[];
  /** Per-memory list of content-chunk vectors (index-aligned with descVectors). */
  chunkVectorsByMemory: number[][][];
}

/**
 * Combined result of the proxy-query calibration pass: the tie-break ε and the
 * corpus-resolved relevance floor (p-th percentile of the background rankScore
 * distribution). Both derive from the same proxy-query scan so the extra cost
 * of the floor is negligible.
 */
export interface SearchCalibration {
  epsilon: number;
  floor: number | null;
}

/**
 * Resolve the description tie-break ε AND the relevance floor from a single
 * proxy-query scan of the corpus.
 *
 * **ε** (`epsilon`): median Δ(chunk−desc) over the top-K hits of each proxy
 * query; clamped to ≥0. Adding ε to the description cosine neutralises the
 * structural inflation of `max(chunkCos)` (a max over ~7 chunks).
 *
 * **floor** (`floor`): p-th percentile of the complete background rankScore pool
 * (one `rank = max(descCos, chunkCos)` per non-self memory per proxy query,
 * accumulated across all proxy queries). Embedding search filters out rows below
 * this cosine. Returns null when the pool is empty (corpus too small).
 *
 * Proxy-query method: each memory's `description_embedding` is used as a stand-in
 * query against the corpus (validated to track real-query Δ within ~0.01). No
 * model calls — operates purely on stored vectors. Self is excluded from each
 * proxy query's ranking. Proxy queries are sampled to bound compute on large
 * corpora.
 *
 * Early return when `indexable.length < 2`: `{ epsilon: epsilon0, floor: null }`.
 */
export function resolveSearchCalibration(
  input: TieBreakEpsilonInput,
  {
    topK = 8,
    epsilon0 = 0.05,
    sampleSize = 300,
    seed = 1,
    percentile = DEFAULT_SEARCH_FLOOR_PERCENTILE,
  }: {
    topK?: number;
    epsilon0?: number;
    sampleSize?: number;
    seed?: number;
    percentile?: number;
  } = {},
): SearchCalibration {
  const { descVectors, chunkVectorsByMemory } = input;
  const N = descVectors.length;

  // Gather indexable memory indices (have a desc vector).
  const indexable: number[] = [];
  for (let i = 0; i < N; i++) if (descVectors[i]) indexable.push(i);
  if (indexable.length < 2) return { epsilon: epsilon0, floor: null };

  // Sample proxy queries from the indexable set.
  const sampled = sample(indexable.length, sampleSize, seed).map((j) => indexable[j] ?? -1);

  const deltas: number[] = [];
  const background: number[] = [];
  for (const p of sampled) {
    if (p < 0) continue;
    const q = descVectors[p];
    if (!q) continue;

    // Score every other memory by max(descCos, bestChunkCos) against q.
    const scored: { descCos: number; chunkCos: number; rank: number }[] = [];
    for (let i = 0; i < N; i++) {
      if (i === p) continue; // exclude self
      const dv = descVectors[i];
      const descCos = dv ? dot(q, dv) : -1;
      let chunkCos = -1;
      const chunks = chunkVectorsByMemory[i];
      if (chunks) {
        for (const cv of chunks) {
          const c = dot(q, cv);
          if (c > chunkCos) chunkCos = c;
        }
      }
      if (descCos < 0 && chunkCos < 0) continue;
      const rank = Math.max(descCos, chunkCos);
      scored.push({ descCos, chunkCos, rank });
      // Accumulate every ranked entry into the background pool for the floor.
      background.push(rank);
    }
    if (scored.length === 0) continue;

    scored.sort((a, b) => b.rank - a.rank);
    const top = scored.slice(0, topK);
    for (const r of top) {
      // Δ only defined where both cosines exist.
      if (r.descCos >= -0.999 && r.chunkCos >= -0.999) deltas.push(r.chunkCos - r.descCos);
    }
  }

  let epsilon: number;
  if (deltas.length === 0) {
    epsilon = epsilon0;
  } else {
    deltas.sort((a, b) => a - b);
    const median = deltas[Math.floor(deltas.length / 2)] ?? epsilon0;
    epsilon = Math.max(0, round(median));
  }

  let floor: number | null;
  if (background.length === 0) {
    floor = null;
  } else {
    background.sort((a, b) => a - b);
    floor = round(pctl(background, percentile));
  }

  return { epsilon, floor };
}

/**
 * Resolve the description tie-break ε for embedding `memory_search`.
 *
 * Delegates to {@link resolveSearchCalibration} and returns only the ε —
 * kept for backward-compatibility with call sites that only need ε.
 *
 * Returns `max(0, median(Δ pool))`, or `epsilon0` when the corpus yields no Δ
 * samples (cold start / too few indexable memories).
 */
export function resolveTieBreakEpsilon(
  input: TieBreakEpsilonInput,
  opts: { topK?: number; epsilon0?: number; sampleSize?: number; seed?: number } = {},
): number {
  return resolveSearchCalibration(input, opts).epsilon;
}

/**
 * Derive summary stats from a `buildConcepts` result for the calibration UI.
 */
export function conceptStats(result: ConceptsResult): ConceptStats {
  const { communities, isolated, total } = result;

  if (communities.length === 0) {
    return {
      communityCount: 0,
      size: { min: 0, median: 0, max: 0, mean: 0 },
      isolatedPct: total > 0 ? 1 : 0,
      spanning2Pct: 0,
    };
  }

  const sizes = communities.map((c) => c.size).sort((a, b) => a - b);
  const spanning = communities.filter((c) => c.memories.length >= 2).length;

  return {
    communityCount: communities.length,
    size: {
      min: sizes[0] ?? 0,
      median: pctl(sizes, 50),
      max: sizes[sizes.length - 1] ?? 0,
      mean: round(sizes.reduce((a, b) => a + b, 0) / sizes.length, 1),
    },
    isolatedPct: round(total > 0 ? isolated / total : 0),
    spanning2Pct: round(communities.length > 0 ? spanning / communities.length : 0),
  };
}
