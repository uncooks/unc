// Concept clustering: kNN graph + Louvain community detection.
// Ported from the parity-proven prototype (memory_v2/src/concepts.mjs) — see its
// IMPLEMENTATION.md for the full rationale. Both were removed in 1994d9653.
// k-means does NOT work on this data; Louvain on the kNN graph is stable
// (ARI 0.74) and discriminative.
//
// All types are strict; no `any` in user-facing paths.
import Graph from "graphology";
import louvain from "graphology-communities-louvain";
import type { ConceptsConfig } from "./config";

// ---------------------------------------------------------------------------
// Input / output types (contract)
// ---------------------------------------------------------------------------

/** One chunk entry in the aligned index arrays. */
export interface ConceptChunk {
  memorySeq: number;
  chunkIndex: number;
  text: string;
}

/** Aligned arrays: chunks[i] and vectors[i] correspond to the same chunk. */
export interface ConceptIndex {
  chunks: ConceptChunk[];
  vectors: number[][];
}

/** A Louvain community = a concept. */
export interface ConceptCommunity {
  id: number;
  size: number;
  /** Chunk indices into the aligned ConceptIndex arrays. */
  members: number[];
  /** Unique memorySeq values whose chunks are in this community. */
  memories: number[];
  /** Top-6 c-TF-IDF label tokens, comma-separated. */
  label: string;
}

/** One node in the concept graph (one per chunk). */
export interface ConceptNode {
  /** Global chunk index into ConceptIndex. */
  id: number;
  memorySeq: number;
  chunkIndex: number;
  /** Louvain community id (−1 if isolated / no community). */
  community: number;
  text: string;
}

/** One edge in the kNN concept graph (undirected, deduped). */
export interface ConceptEdge {
  source: number;
  target: number;
  sim: number;
}

/**
 * One edge in the community-level overview graph: cosine similarity between two
 * communities' centroid vectors. `source`/`target` are community ids.
 */
export interface ConceptCommunityEdge {
  source: number;
  target: number;
  sim: number;
}

/** Full output of buildConcepts. */
export interface ConceptsResult {
  communities: ConceptCommunity[];
  nodes: ConceptNode[];
  edges: ConceptEdge[];
  /** Community-level edges (centroid similarity) for the drill-down overview. */
  communityEdges: ConceptCommunityEdge[];
  /** Chunks not in any community (size < 2 communities absorbed them). */
  isolated: number;
  /** Total chunk count. */
  total: number;
}

/** Top-N centroid neighbors linked per community in the overview graph. Kept
 * low so the overview doesn't turn into a hairball — centroid distances cluster
 * in a narrow band, so more edges just add congestion without adding spread. */
const COMMUNITY_KNN = 2;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
}

/** Drop path-like label tokens: anything containing a `/` or ending in a code
 *  extension. Keeps concept labels free of `app/src/...` and `mod.rs`. */
const PATH_TOKEN_RE =
  /\/|\.(?:ts|tsx|js|jsx|mjs|cjs|rs|json|jsonc|md|mdx|css|scss|sass|less|sql|sh|bash|toml|yaml|yml|lock|py|go|rb|java|kt|c|h|cpp|hpp)$/;

function tokenize(t: string, blacklist: ReadonlySet<string>): string[] {
  const raw = t.toLowerCase().match(/[a-z][a-z0-9_./-]{2,}/g) ?? [];
  return raw.filter((w) => !blacklist.has(w) && !PATH_TOKEN_RE.test(w));
}

// ---------------------------------------------------------------------------
// Over-merge split (hierarchical refinement)
// ---------------------------------------------------------------------------
// Louvain on the full kNN graph fuses topically-adjacent material into coarse
// "umbrella" communities (e.g. everything about spawning, or every skill) because
// cross-cluster bridge edges hold them together. Re-running Louvain on a single
// community's INDUCED subgraph — with those external bridges removed — lets its
// internal sub-structure dominate, splitting it into focused sub-concepts. We
// accept the split only when the sub-partition's modularity Q clears
// SPLIT_Q_MIN: a genuinely single concept is a uniform blob (low Q → kept whole),
// an over-merge is several dense sub-clusters bridged (high Q → split). Q is the
// graph-native "is there real sub-structure here?" test and is corpus-robust
// (unlike a prose/lexical template heuristic, which overfits one corpus's style).

const SPLIT_MIN_SIZE = 8; // don't bother trying to split small communities
const SPLIT_Q_MIN = 0.35; // accept a split only if the sub-partition is this modular

/** Deterministic LCG RNG (same constants as the prototype) for reproducible Louvain. */
function makeLcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Newman weighted modularity of `communityOf` over the given internal edge set.
 *  Exported for unit testing. */
export function modularityOf(
  internal: readonly { a: number; b: number; w: number }[],
  communityOf: (i: number) => number,
): number {
  let m = 0;
  const deg = new Map<number, number>();
  for (const e of internal) {
    m += e.w;
    deg.set(e.a, (deg.get(e.a) ?? 0) + e.w);
    deg.set(e.b, (deg.get(e.b) ?? 0) + e.w);
  }
  if (m === 0) return 0;
  const inC = new Map<number, number>();
  const totC = new Map<number, number>();
  for (const [i, dv] of deg) {
    const c = communityOf(i);
    totC.set(c, (totC.get(c) ?? 0) + dv);
  }
  for (const e of internal) {
    if (communityOf(e.a) === communityOf(e.b)) {
      const c = communityOf(e.a);
      inC.set(c, (inC.get(c) ?? 0) + e.w);
    }
  }
  let q = 0;
  for (const c of totC.keys()) q += (inC.get(c) ?? 0) / m - ((totC.get(c) ?? 0) / (2 * m)) ** 2;
  return q;
}

/**
 * Split one community by re-clustering its induced subgraph, accepting the split
 * only if its modularity clears SPLIT_Q_MIN. Returns the member arrays to use:
 * the sub-communities (size ≥ 2; singletons drop out → isolated) when split, or
 * `[members]` unchanged otherwise. Exported for unit testing.
 */
export function refineCommunity(
  members: number[],
  g: Graph,
  resolution: number,
  seed: number,
): number[][] {
  if (members.length < SPLIT_MIN_SIZE) return [members];
  const set = new Set(members);
  const sub = new Graph({ type: "undirected" });
  for (const i of members) sub.addNode(i);
  const internal: { a: number; b: number; w: number }[] = [];
  g.forEachEdge((_e, attr, s, t) => {
    const a = Number(s);
    const b = Number(t);
    if (set.has(a) && set.has(b)) {
      const w = (attr as { weight: number }).weight;
      if (!sub.hasEdge(a, b)) sub.addEdge(a, b, { weight: w });
      internal.push({ a, b, w });
    }
  });
  if (internal.length === 0) return [members];

  const part = louvain(sub, { resolution, getEdgeWeight: "weight", rng: makeLcg(seed) });
  const subgroups = new Map<number, number[]>();
  for (const [node, c] of Object.entries(part)) {
    const existing = subgroups.get(c);
    if (existing) existing.push(Number(node));
    else subgroups.set(c, [Number(node)]);
  }
  if (subgroups.size < 2) return [members];
  if (modularityOf(internal, (i) => part[String(i)] ?? -1) < SPLIT_Q_MIN) return [members];
  return [...subgroups.values()].filter((m) => m.length >= 2);
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Build a kNN graph over chunk vectors, run Louvain community detection, and
 * label each community with c-TF-IDF top-6 tokens.
 *
 * @param index  Aligned { chunks, vectors } (same shape as related.ts).
 * @param cfg    Concept-clustering knobs from the project's resolved settings.
 */
export function buildConcepts(
  index: ConceptIndex,
  cfg: ConceptsConfig,
  blacklist: readonly string[] = [],
): ConceptsResult {
  const { chunks, vectors } = index;
  const N = vectors.length;
  const blacklistSet = new Set(blacklist.map((w) => w.toLowerCase()));

  if (N === 0) {
    return { communities: [], nodes: [], edges: [], communityEdges: [], isolated: 0, total: 0 };
  }

  // ── kNN graph ─────────────────────────────────────────────────────────────
  const g = new Graph({ type: "undirected" });
  for (let i = 0; i < N; i++) g.addNode(i);

  // Collect undirected edges (deduplicated via hasEdge) with their sim.
  const edgeMap = new Map<string, number>(); // "min,max" → sim

  // Per-node source memory, used to exclude same-memory neighbors below.
  const memSeq = chunks.map((c) => c.memorySeq);

  for (let i = 0; i < N; i++) {
    const vi = vectors[i];
    if (!vi) continue;
    const sims = vectors.map((v) => dot(v, vi));
    // Exclude self AND same-memory siblings: a long memory's sequential chunks
    // are mutually similar and would otherwise chain into 1-D filaments that
    // reflect document order, not cross-memory concept structure. Zeroing them
    // out before top-k also stops siblings from eating the knnK budget, so each
    // chunk's edges go to OTHER memories.
    const mi = memSeq[i];
    for (let j = 0; j < N; j++) {
      if (memSeq[j] === mi) sims[j] = -1;
    }
    const nbrs = ([...sims.keys()] as number[])
      .sort((a, b) => (sims[b] ?? -1) - (sims[a] ?? -1))
      .slice(0, cfg.knnK);
    for (const j of nbrs) {
      const s = sims[j] ?? -1;
      if (s < cfg.edgeMin) continue;
      if (g.hasEdge(i, j)) continue;
      g.addEdge(i, j, { weight: s });
      const key = `${String(Math.min(i, j))},${String(Math.max(i, j))}`;
      if (!edgeMap.has(key)) edgeMap.set(key, s);
    }
  }

  // ── Louvain community detection ───────────────────────────────────────────
  const node2c = louvain(g, {
    resolution: cfg.resolution,
    getEdgeWeight: "weight",
    rng: makeLcg(cfg.seed),
  });

  // ── Group nodes into communities ──────────────────────────────────────────
  const groups = new Map<number, number[]>();
  for (const [node, c] of Object.entries(node2c)) {
    const i = Number(node);
    const existing = groups.get(c);
    if (existing) existing.push(i);
    else groups.set(c, [i]);
  }

  // ── c-TF-IDF labels ───────────────────────────────────────────────────────
  const df = new Map<string, number>();
  for (const ch of chunks) {
    for (const w of new Set(tokenize(ch.text, blacklistSet))) {
      df.set(w, (df.get(w) ?? 0) + 1);
    }
  }
  const idf = (w: string): number => Math.log(N / (df.get(w) ?? 1));

  const labelOf = (members: number[]): string => {
    const score = new Map<string, number>();
    for (const i of members) {
      const ch = chunks[i];
      if (!ch) continue;
      for (const w of tokenize(ch.text, blacklistSet)) {
        score.set(w, (score.get(w) ?? 0) + idf(w));
      }
    }
    return [...score.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map((x) => x[0])
      .join(", ");
  };

  // ── Build communities (≥2 members), splitting over-merged umbrellas ───────
  // Each top-level community is refined by re-clustering its induced subgraph;
  // an over-merge yields multiple focused sub-concepts (see refineCommunity),
  // a genuine concept comes back unchanged. Chunks dropped as singletons during a
  // split fall through to `isolated` via the clusteredSet derivation below.
  const refinedMembers: number[][] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    for (const sub of refineCommunity(members, g, cfg.resolution, cfg.seed)) {
      if (sub.length >= 2) refinedMembers.push(sub);
    }
  }
  const communities: ConceptCommunity[] = refinedMembers
    .map((members, id) => ({
      id,
      size: members.length,
      memories: [...new Set(members.map((i) => chunks[i]?.memorySeq ?? -1))].filter(
        (seq) => seq !== -1,
      ),
      members,
      label: labelOf(members),
    }))
    .sort((a, b) => b.memories.length - a.memories.length);

  const clusteredSet = new Set<number>(communities.flatMap((c) => c.members));
  const isolated = N - clusteredSet.size;

  // ── Community-level overview edges (centroid kNN) ─────────────────────────
  // Collapse each community to a normalized centroid (mean of its member chunk
  // vectors), then link each centroid to its top-COMMUNITY_KNN nearest other
  // centroids. Drives the drill-down overview: one node per concept, edges =
  // how related two concepts are. `communities[a].id` is the stable color id
  // (assigned pre-sort), so edges carry ids, not array positions.
  const dim = vectors[0]?.length ?? 0;
  const centroids = communities.map((c) => {
    const cen = new Array<number>(dim).fill(0);
    for (const i of c.members) {
      const v = vectors[i];
      if (!v) continue;
      for (let d = 0; d < dim; d++) cen[d] = (cen[d] ?? 0) + (v[d] ?? 0);
    }
    let norm = 0;
    for (const x of cen) norm += x * x;
    norm = Math.sqrt(norm);
    if (norm > 0) for (let d = 0; d < dim; d++) cen[d] = (cen[d] ?? 0) / norm;
    return cen;
  });

  const communityEdges: ConceptCommunityEdge[] = [];
  const cEdgeSeen = new Set<string>();
  const C = communities.length;
  for (let a = 0; a < C; a++) {
    const ca = centroids[a];
    if (!ca) continue;
    const sims = centroids.map((cb) => dot(ca, cb));
    sims[a] = -1; // exclude self
    const nbrs = ([...sims.keys()] as number[])
      .sort((x, y) => (sims[y] ?? -1) - (sims[x] ?? -1))
      .slice(0, COMMUNITY_KNN);
    for (const b of nbrs) {
      const s = sims[b] ?? -1;
      if (s <= 0) continue;
      const key = `${String(Math.min(a, b))},${String(Math.max(a, b))}`;
      if (cEdgeSeen.has(key)) continue;
      cEdgeSeen.add(key);
      communityEdges.push({
        source: communities[a]?.id ?? a,
        target: communities[b]?.id ?? b,
        sim: s,
      });
    }
  }

  // ── Build the community-id lookup from Louvain output ────────────────────
  // Map global chunk index → canonical community id (in the communities array)
  // or -1 if isolated (no community of size ≥ 2).
  const chunkToCommunity = new Map<number, number>();
  for (const c of communities) {
    for (const i of c.members) chunkToCommunity.set(i, c.id);
  }

  // ── Nodes ─────────────────────────────────────────────────────────────────
  const nodes: ConceptNode[] = chunks.map((ch, i) => ({
    id: i,
    memorySeq: ch.memorySeq,
    chunkIndex: ch.chunkIndex,
    community: chunkToCommunity.get(i) ?? -1,
    text: ch.text,
  }));

  // ── Edges ─────────────────────────────────────────────────────────────────
  const edges: ConceptEdge[] = [];
  for (const [key, sim] of edgeMap) {
    const comma = key.indexOf(",");
    const src = Number(key.slice(0, comma));
    const tgt = Number(key.slice(comma + 1));
    edges.push({ source: src, target: tgt, sim });
  }

  return { communities, nodes, edges, communityEdges, isolated, total: N };
}
