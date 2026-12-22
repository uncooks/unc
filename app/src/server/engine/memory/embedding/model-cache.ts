// Fill the Transformers.js file cache with an embedding model, re-downloading a
// copy a flaky network left truncated. Used by the Vitest global setup and by
// the image build (scripts/bake-embed-model.ts).
import fs from "node:fs/promises";
import path from "node:path";
import { embeddingConfig, type EmbedConfig } from "./config";
import { embed, resetExtractor } from "./embed";

/**
 * The model's directory inside Transformers.js's own `env.cacheDir`, the exact
 * location embed.ts configured (HF_HOME-derived when set, else the
 * package-local `.cache`). Valid once `embed` has run at least once.
 */
async function embedModelCacheDir(cfg: EmbedConfig = embeddingConfig.embed): Promise<string> {
  // oxlint-disable-next-line unc/no-runtime-dynamic-import -- The package loads native ONNX at evaluation; defer it until model cache access.
  const { env } = await import("@huggingface/transformers");
  // `null` only where no file system is available, which Node never is.
  if (env.cacheDir === null) throw new Error("Transformers.js has no file-system cache dir");
  return path.join(env.cacheDir, cfg.model);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Load the model (downloading it on a cold cache) and return its cache
 * directory. A transient network failure is retried with backoff. Resetting the
 * extractor alone is not enough between attempts: a truncated download leaves a
 * partial `model.onnx` that every later attempt re-reads ("Protobuf parsing
 * failed"), so the model directory is deleted before the next attempt. The last
 * failure is rethrown so a persistent outage still surfaces.
 */
export async function primeEmbedModelCache(
  { attempts, backoffMs }: { attempts: number; backoffMs: number },
  cfg: EmbedConfig = embeddingConfig.embed,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      await embed(["warm up the embedding model cache"], cfg);
      return await embedModelCacheDir(cfg);
    } catch (err) {
      if (attempt >= attempts) throw err;
      console.warn(
        `[memory] embedding model cache attempt ${String(attempt)}/${String(attempts)} failed (${
          err instanceof Error ? err.message : String(err)
        }); retrying in ${String(backoffMs)}ms`,
      );
      resetExtractor(cfg.model);
      // Best-effort: never let cleanup mask the original failure.
      await fs
        .rm(await embedModelCacheDir(cfg), { recursive: true, force: true })
        .catch((e: Error) => {
          console.warn("[memory] embedding model cache purge failed", e);
        });
      await sleep(backoffMs);
    }
  }
}
