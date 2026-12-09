// Vitest globalSetup — runs ONCE in a single process before any test worker
// starts. We use it to pre-warm the bge-small embedding model cache.
//
// Why: vitest runs test files in parallel forks. Both the embedding-embed and
// embedding-reindex suites load the model, and Transformers.js downloads it to
// a shared on-disk cache dir. Two workers downloading model.onnx concurrently
// corrupt the file ("Protobuf parsing failed"). Warming it here guarantees a
// fully-written model on disk before any worker reads it, so workers only hit
// the cache. No-op when embedding tests are skipped.
import fs from "node:fs/promises";
import path from "node:path";
import { embeddingConfig } from "@/server/engine/memory/embedding/config";
import { embed, resetExtractor } from "@/server/engine/memory/embedding/embed";

// Resolve the on-disk model dir from Transformers.js's own `env.cacheDir` — the
// exact location embed.ts configured (HF_HOME-derived when set, else the
// package-local `.cache`). Reading it back from the module avoids re-deriving
// the path and any `require.resolve` fragility.
async function modelCacheDir(): Promise<string> {
  const { env } = await import("@huggingface/transformers");
  // `null` only where no file system is available, which a Node test run never is.
  if (env.cacheDir === null) throw new Error("Transformers.js has no file-system cache dir");
  return path.join(env.cacheDir, embeddingConfig.embed.model);
}

// The warm-up downloads the bge-small model from the HuggingFace CDN on a cold
// cache. CI runners occasionally hit a transient `ConnectTimeoutError` mid-
// download; without a retry that single network blip rejects globalSetup and
// aborts the entire run ("No test files found, exiting with code 1"). Retry a
// few times with backoff, resetting the (now poisoned) extractor singleton
// between attempts so each retry re-loads cleanly. Only rethrow after the last
// attempt so a genuine, persistent outage still surfaces loudly.
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = 3000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Resetting the extractor singleton alone is NOT enough between retries: a
// download truncated by a flaky network leaves a partial `model.onnx` on disk,
// and every later attempt re-reads that same corrupt file ("Protobuf parsing
// failed") instead of re-fetching — so all retries fail identically. Delete the
// model dir so the next attempt downloads fresh.
async function purgeModelCache(): Promise<void> {
  await fs.rm(await modelCacheDir(), { recursive: true, force: true });
}

export default async function setup(): Promise<void> {
  if (process.env.SKIP_EMBED_TESTS) return;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await embed(["warm up the embedding model cache"]);
      return;
    } catch (err) {
      if (attempt === MAX_ATTEMPTS) throw err;
      console.warn(
        `[global-setup] embedding warm-up attempt ${String(attempt)}/${String(
          MAX_ATTEMPTS,
        )} failed (${err instanceof Error ? err.message : String(err)}); retrying in ${String(
          BACKOFF_MS,
        )}ms`,
      );
      resetExtractor();
      // Drop any partially-written model so the retry re-downloads instead of
      // re-reading a corrupt file. Best-effort: never let cleanup mask the
      // original failure.
      await purgeModelCache().catch((e: Error) => {
        console.log(e);
      });
      await sleep(BACKOFF_MS);
    }
  }
}
