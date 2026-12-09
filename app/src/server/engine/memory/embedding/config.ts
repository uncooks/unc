// Tunable settings for the memory embedding index.
// Index-time settings (chunk.*, embed.*) require re-embedding when changed;
// query/cluster settings (related.*, concepts.*) do not.
// Keep `embed.dimensions` pinned to 384 in lockstep with the `vector(384)`
// columns in schema.ts (MEMORY_EMBEDDING_DIM).
import { MEMORY_EMBEDDING_DIM } from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";

export interface ChunkConfig {
  /** Drop chunks with fewer than this many real (alphanumeric) words. */
  minWords: number;
  /**
   * Soft target chunk length in characters. The packer greedily merges
   * contiguous same-section blocks (list items, short paragraphs) until adding
   * the next would exceed this, then starts a new chunk. Combats the
   * over-splitting of one-block-per-item (tiny low-signal fragments) without
   * smearing context across chunks (each source block lands in exactly one
   * chunk; headings and code are hard pack boundaries). Capped at
   * `maxChunkChars`.
   */
  targetChunkChars: number;
  /**
   * Hard upper bound on chunk length in characters. bge's max sequence is 512
   * tokens; the tokenizer would silently truncate longer input. Blocks over
   * this cap are split on sentence boundaries (then whitespace as a fallback)
   * into multiple chunks instead of being truncated. Sized conservatively
   * (~4 chars/token ⇒ well under 512).
   */
  maxChunkChars: number;
  /** Memory kinds that are meta/system noise, not domain concepts (skipped). */
  skipKinds: readonly string[];
  /**
   * Code-noise tokens (generic keywords) stripped from chunk text and excluded
   * from concept labels. File paths are handled separately (always stripped), so
   * filenames do NOT belong here. Per-project tunable via memory settings.
   */
  blacklist: readonly string[];
}

export interface EmbedConfig {
  model: string;
  /** IMPORTANT: bge uses CLS pooling, not mean (mean → wrong vectors). */
  pooling: "cls" | "mean";
  dtype: "fp32" | "fp16" | "q8";
  /**
   * Texts per ONNX Runtime inference call. Sizes the attention workspace as
   * `batch x heads x seq^2`, and ORT's CPU arena never returns that peak to the
   * OS — so this sets a permanent floor on process RSS, not a transient cost.
   * Measured on bge-small fp32 with `maxChunkChars` inputs: 8 -> ~580 MB,
   * 16 -> ~740 MB, 64 -> ~1800 MB retained. Per-text throughput is flat across
   * all three (~0.32 s), so raising it buys nothing and costs a gigabyte.
   */
  batchSize: number;
  /** Output vector dimension — pinned to the schema column dimension. */
  dimensions: number;
}

export interface RelatedConfig {
  /**
   * Minimum cosine similarity for a region to be suggested as related.
   * IMPORTANT: this is a corpus/model-specific cosine (bge ≈ 0.78, nomic ≈ 0.80)
   * and is NOT portable — it is only the in-code fallback default. The stored override uses
   * a tunable corpus percentile that the app resolves
   * it to a cosine via the `stats` module; until then the suggestion write paths
   * use this constant.
   */
  threshold: number;
  /** Max distinct related memories to surface per write (one best region each). */
  maxSuggestions: number;
  /** Ranking algorithm for related-region suggestions (query-time, no reindex needed). */
  ranker: "cosine" | "pagerank";
}

export interface ConceptsConfig {
  /** Top-K nearest neighbors per chunk (graph density). */
  knnK: number;
  /** Minimum cosine similarity to add an edge. */
  edgeMin: number;
  /** Louvain resolution — higher splits umbrella concepts. */
  resolution: number;
  /** LCG seed for reproducible Louvain communities. */
  seed: number;
}

export interface EmbeddingConfig {
  chunk: ChunkConfig;
  embed: EmbedConfig;
  related: RelatedConfig;
  concepts: ConceptsConfig;
}

/** Embedding models supported for indexing (both 384-dim). */
export const ALLOWED_EMBED_MODELS = [
  "Xenova/bge-small-en-v1.5",
  "Xenova/all-MiniLM-L6-v2",
] as const;
export type AllowedEmbedModel = (typeof ALLOWED_EMBED_MODELS)[number];

/**
 * Per-model pooling metadata. The flat `ALLOWED_EMBED_MODELS` string array is
 * kept for backward-compatibility (z.enum, test fixtures); this carries the
 * pooling strategy needed when building an `EmbedConfig` for a non-default model.
 *
 * IMPORTANT: `all-MiniLM-L6-v2` uses MEAN pooling — CLS pooling on it gives
 * garbage vectors. `bge-small-en-v1.5` uses CLS (the Transformers.js default).
 */
export const EMBED_MODEL_ENTRIES = [
  { model: "Xenova/bge-small-en-v1.5" as const, pooling: "cls" as const },
  { model: "Xenova/all-MiniLM-L6-v2" as const, pooling: "mean" as const },
] satisfies readonly { model: AllowedEmbedModel; pooling: "cls" | "mean" }[];

/** Look up the correct pooling strategy for a model (falls back to "cls" if unknown). */
export function poolingForModel(model: string): "cls" | "mean" {
  const entry = EMBED_MODEL_ENTRIES.find((e) => e.model === model);
  return entry?.pooling ?? "cls";
}

/**
 * Default chunk blacklist: generic code keywords that carry no discriminative
 * value (every file has them) and only add noise to embeddings + concept labels.
 * Filenames/paths are NOT here — they are stripped by the path logic in chunk.ts.
 */
export const DEFAULT_CHUNK_BLACKLIST: readonly string[] = [
  "const",
  "let",
  "var",
  "async",
  "await",
  "export",
  "import",
  "return",
  "function",
  "fn",
  "impl",
  "pub",
  "type",
  "interface",
  "enum",
  "struct",
  "void",
  "null",
  "undefined",
];

/**
 * Maximum cross-memory neighbors stored per chunk in `memory_chunk_neighbors`.
 * Matches the UI knnK max (30) so the stored graph is always a superset of any
 * query-time knnK setting — trimming to the actual knnK happens at query time.
 */
export const CHUNK_NEIGHBOR_K_MAX = 30;

/**
 * Cold-start fallback for the embedding-`memory_search` description tie-break ε.
 * The real ε is corpus-resolved at reindex (proxy-query median
 * Δ(chunk−desc) over top-K) and cached in `memory_settings.search_resolvedEpsilon`;
 * this constant is used only until that cache is populated. A small head-start
 * added to the description cosine so a description hit wins a near-tie against a
 * structurally-inflated `max(chunkCos)` (a `max` over ~7 chunks). Validated
 * range across the 274 corpora: ~0.035 (unc) … ~0.087 (mechanics).
 */
export const DEFAULT_TIE_BREAK_EPSILON = 0.05;

/**
 * Per-leg weights for the weighted RRF `memory_search`. Per-project tunable via
 * `memory_settings.search_rrfWeights`. Only the RATIOS matter — RRF scores scale
 * linearly, so {0.25, 0.6, 0.45} ranks identically to {0.42, 1.0, 0.75}.
 *
 * embedding sits BELOW chunkLexical. Swept offline over 1203 real agent queries
 * (relevance labelled by whether the agent went on to `mem get` the result),
 * split train/test by session: holding chunkLexical at 1.0, MRR@5 climbs from
 * 0.49 at embedding=0 to a plateau at 0.7–0.9 and falls away monotonically to
 * 0.54 at 2.5, while recovery of memories the ranker had failed to surface peaks
 * earlier still (0.4–0.6). 0.45 (= 0.75 normalised) sits at the joint optimum;
 * the previous 1.0 sat on the declining tail of both curves.
 *
 * Read that as a broad plateau, not a knife edge — the surface is smooth, and a
 * single-config holdout comparison against the old weights lands at roughly
 * +0.017 MRR@5 with a 95% CI that brushes zero. The SHAPE is the evidence; the
 * third decimal is not. Note embedding=0 is markedly worse than any positive
 * weight: the leg carries real signal, it was simply over-weighted ~2x.
 */
export const DEFAULT_RRF_WEIGHTS = {
  title: 0.25,
  chunkLexical: 0.6,
  embedding: 0.45,
} as const;

/**
 * RRF k parameter (rank denominator). k=10 is tuned for this corpus; the
 * canonical Cormack & Clarke default is 60 (less sensitive to top-rank variance).
 * Lower k amplifies the score gap between top and middle ranks. Per-project
 * tunable via `memory_settings.search_rrfK`.
 */
export const DEFAULT_RRF_K = 10;

/**
 * Default search mode used when neither `mode` nor the legacy `embeddingSearch`
 * flag is set by the caller. "rrf" activates the weighted Reciprocal Rank Fusion
 * path (title-lexical + chunk-lexical + embedding).
 */
export const DEFAULT_SEARCH_MODE = "rrf" as const;

/**
 * Per-leg candidate pool depth for RRF. Each of the three legs retrieves up to
 * this many candidates before fusion; results outside the pool get no score
 * contribution from that leg.
 */
export const RRF_POOL_DEPTH = 200;

/**
 * Default corpus percentile of the background rankScore distribution used as a
 * relevance floor for embedding `memory_search`. p80 yields ~99%
 * recall with ~80% noise-cut on validated corpora. The percentile is resolved to
 * a cosine at reindex time and cached in
 * `memory_settings.search_resolvedFloor`; that cache is null until the first
 * reindex after this setting is written.
 */
export const DEFAULT_SEARCH_FLOOR_PERCENTILE = 80;

/**
 * Default page size of the agent-facing `memory_search` MCP tool (and thus the
 * `mem` CLI) when the caller omits `limit`. Per-project tunable via
 * `memory_settings.search_maxResults`; an explicit `limit` overrides it.
 */
export const DEFAULT_SEARCH_MAX_RESULTS = 5;

export const embeddingConfig: EmbeddingConfig = {
  chunk: {
    minWords: 5,
    targetChunkChars: 400,
    maxChunkChars: 1600,
    skipKinds: [UNC_KIND_NAME],
    blacklist: DEFAULT_CHUNK_BLACKLIST,
  },
  embed: {
    model: "Xenova/bge-small-en-v1.5",
    pooling: "cls",
    dtype: "fp32",
    batchSize: 16,
    dimensions: MEMORY_EMBEDDING_DIM,
  },
  related: {
    threshold: 0.78,
    maxSuggestions: 5,
    ranker: "pagerank",
  },
  concepts: {
    knnK: 8,
    edgeMin: 0.78,
    resolution: 1.0,
    seed: 1,
  },
};
