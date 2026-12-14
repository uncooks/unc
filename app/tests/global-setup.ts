// Vitest globalSetup — runs ONCE in a single process before any test worker
// starts. We use it to pre-warm the bge-small embedding model cache.
//
// Why: vitest runs test files in parallel forks. Both the embedding-embed and
// embedding-reindex suites load the model, and Transformers.js downloads it to
// a shared on-disk cache dir. Two workers downloading model.onnx concurrently
// corrupt the file ("Protobuf parsing failed"). Warming it here guarantees a
// fully-written model on disk before any worker reads it, so workers only hit
// the cache. No-op when embedding tests are skipped.
//
// CI runners occasionally hit a transient `ConnectTimeoutError` mid-download;
// without a retry that single blip rejects globalSetup and aborts the entire
// run ("No test files found, exiting with code 1").
import { primeEmbedModelCache } from "@/server/engine/memory/embedding/model-cache";

const MAX_ATTEMPTS = 5;
const BACKOFF_MS = 3000;

export default async function setup(): Promise<void> {
  if (process.env.SKIP_EMBED_TESTS) return;
  await primeEmbedModelCache({ attempts: MAX_ATTEMPTS, backoffMs: BACKOFF_MS });
}
