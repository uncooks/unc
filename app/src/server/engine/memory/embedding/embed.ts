// Chunk/description texts -> normalized vectors via Transformers.js bge-small
// (CLS pooling, fp32). Ported from memory_v2/src/embed.mjs (removed in 1994d9653),
// which reproduces the Python fastembed vectors at cosine >= 0.99999. Output is
// L2-normalized so cosine similarity == dot product.
//
// Runs IN-PROCESS in the control plane. Each model file
// resolves from `env.cacheDir` (HF_HOME-derived, so a volume can persist it),
// then from `env.localModelPath` (MEMORY_EMBED_MODEL_DIR: Dockerfile.app bakes
// the default model there), and only then downloads from the HF CDN.
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import path from "node:path";
import type { FeatureExtractionPipeline } from "@huggingface/transformers";
import { embeddingConfig, type EmbedConfig } from "./config";

// `@huggingface/transformers` dlopen()s the onnxruntime-node native library at
// module-eval time. A *static* import would load that .so whenever this module
// is reached — including `next build` page-data collection of routes whose graph
// transitively imports embed.ts (e.g. /mcp → memory tools), which fails in the
// glibc-less builder image. So load it LAZILY via dynamic import(): the native
// binary loads only at runtime, when embedding actually runs. (The package is
// also in next.config serverExternalPackages so the dynamic import resolves to
// the real package at runtime instead of being bundled.)
let cacheDirConfigured = false;
export const EMBED_MODEL_DOWNLOAD_TIMEOUT_MS = 120_000;

async function fetchEmbedModel(input: string | URL, init?: RequestInit): Promise<Response> {
  const deadline = AbortSignal.timeout(EMBED_MODEL_DOWNLOAD_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  try {
    return await fetch(input, { ...init, signal });
  } catch (error) {
    throw new Error("Embedding model download failed", { cause: error });
  }
}

async function loadExtractor(cfg: EmbedConfig): Promise<FeatureExtractionPipeline> {
  // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Load native ONNX only when embedding runs, not during the build.
  const { env, pipeline } = await import("@huggingface/transformers");
  // Transformers.js does not read HF_HOME automatically — it uses `env.cacheDir`.
  // Derive a stable cache location from HF_HOME when set so a Docker volume can
  // persist the model across restarts. Configure once, on first load.
  if (!cacheDirConfigured) {
    env.fetch = fetchEmbedModel;
    const hfHome = process.env.HF_HOME;
    if (hfHome && hfHome.trim().length > 0) {
      env.cacheDir = path.join(hfHome, "transformers");
    }
    // Models shipped with the image, laid out as `<dir>/<model id>/<file>`.
    // Transformers.js reads a file from here when the cache lacks it and never
    // copies it into the cache.
    const bakedDir = process.env.MEMORY_EMBED_MODEL_DIR;
    if (bakedDir && bakedDir.trim().length > 0) {
      env.localModelPath = bakedDir;
    }
    cacheDirConfigured = true;
  }
  // onnxruntime-node sizes its intra-op thread pool from the host's logical core
  // count, ignoring any cgroup cpus limit. On a many-core box under a container
  // CPU cap that oversubscribes wildly (40 threads fighting over a few cores ->
  // context-switch thrash + CFS throttling), so a reindex pegs CPU and times out
  // while making little progress. Cap it to MEMORY_EMBED_THREADS (default 2; bge
  // -small is tiny and stops scaling past ~2-4 intra-op threads anyway).
  const intraOpNumThreads = Math.max(1, Number(process.env.MEMORY_EMBED_THREADS) || 2);
  // `pipeline` is typed as a union over every task's pipeline; annotating the
  // task-specific return type avoids TS2590 (union too complex to represent).
  return pipeline<"feature-extraction">("feature-extraction", cfg.model, {
    dtype: cfg.dtype,
    session_options: { intraOpNumThreads, interOpNumThreads: 1 },
  });
}

// Model-keyed cache so multiple projects with different embed.model settings
// each get their own pipeline promise without stomping each other.
const extractorCache = new Map<string, Promise<FeatureExtractionPipeline>>();

function getExtractor(cfg: EmbedConfig): Promise<FeatureExtractionPipeline> {
  // Cache the *promise* (not the resolved value) so concurrent first-callers
  // coalesce onto a single load per model.
  const cached = extractorCache.get(cfg.model);
  if (cached) return cached;
  const p = loadExtractor(cfg).catch((err: Error) => {
    // Don't cache a rejected load — a transient failure (e.g. first-use network
    // blip) would otherwise poison every later embed() until process restart.
    extractorCache.delete(cfg.model);
    throw err;
  });
  extractorCache.set(cfg.model, p);
  return p;
}

/** Reset the cached extractor for a specific model, or all models if omitted (tests). */
export function resetExtractor(model?: string): void {
  if (model) extractorCache.delete(model);
  else extractorCache.clear();
}

/**
 * Embed a batch of texts into L2-normalized vectors. Batched to bound peak
 * memory. Each returned vector has `cfg.dimensions` entries.
 */
export async function embed(
  texts: string[],
  cfg: EmbedConfig = embeddingConfig.embed,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const extractor = await getExtractor(cfg);
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += cfg.batchSize) {
    const batch = texts.slice(i, i + cfg.batchSize);
    const tensor = await extractor(batch, { pooling: cfg.pooling, normalize: true });
    const rows = tensor.tolist() as number[][];
    out.push(...rows);
  }
  return out;
}

/**
 * Whether this process should pre-warm the model at boot. Off under Vitest and
 * the PGlite/Playwright bootstrap (a 380ms freeze buys nothing in a run that
 * mocks `embedOne` anyway), and killable with `MEMORY_EMBED_PREWARM_DISABLED`.
 */
export function embedPrewarmEnabled(
  env: {
    NODE_ENV?: string;
    E2E_DB?: string;
    MEMORY_EMBED_PREWARM_DISABLED?: string;
  } = process.env,
): boolean {
  if (env.MEMORY_EMBED_PREWARM_DISABLED === "true") return false;
  if (e2eFixturesEnabled(env) || env.NODE_ENV === "test") return false;
  return true;
}

/** How long after boot the warm-up fires. Late enough that the freeze lands on
 *  an idle server rather than in the middle of the first requests. */
const PREWARM_DELAY_MS = 2000;

/**
 * Load the ONNX session ahead of the first real search so a user does not pay
 * for it. The load blocks the calling thread (~380ms with the model on disk,
 * ~9.4s when a download is required), so this NEVER runs inline with
 * boot: it schedules an unref'd timer and returns. Failure is logged and
 * dropped — the next `embedOne` retries, and an unavailable model degrades RRF
 * to its lexical legs rather than breaking search.
 */
export function warmEmbedModel(cfg: EmbedConfig = embeddingConfig.embed): void {
  if (!embedPrewarmEnabled()) return;
  const timer = setTimeout(() => {
    const started = Date.now();
    void embedOne("warm", cfg)
      .then(() => {
        console.log(`[memory] embedding model warm in ${String(Date.now() - started)}ms`);
      })
      .catch((err: Error) => {
        console.warn("[memory] embedding model pre-warm failed", err.message);
      });
  }, PREWARM_DELAY_MS);
  timer.unref();
}

/** Embed a single text (e.g. a memory description or one query region). */
export async function embedOne(
  text: string,
  cfg: EmbedConfig = embeddingConfig.embed,
): Promise<number[]> {
  const [vector] = await embed([text], cfg);
  if (!vector) throw new Error("embed: expected one vector for a single input");
  return vector;
}
