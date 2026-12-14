// Usage: HF_HOME=<cache> node --import tsx scripts/bake-embed-model.ts <outDir>
//
// Loads the default embedding model through the production loader (download on
// a cold cache, then an ONNX session and one inference, which proves the bytes
// are usable) and copies it to `<outDir>/<model id>`, the layout embed.ts reads
// through MEMORY_EMBED_MODEL_DIR. Dockerfile.app runs it so a container never
// downloads the model at boot.
import fs from "node:fs/promises";
import path from "node:path";
import { embeddingConfig } from "../src/server/engine/memory/embedding/config";
import { primeEmbedModelCache } from "../src/server/engine/memory/embedding/model-cache";

const ATTEMPTS = 3;
const BACKOFF_MS = 3000;

async function main() {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("usage: bake-embed-model.ts <outDir>");
    process.exitCode = 1;
    return;
  }
  // The copy reads the file cache, so a previously baked dir must not serve the load.
  delete process.env.MEMORY_EMBED_MODEL_DIR;
  const source = await primeEmbedModelCache({ attempts: ATTEMPTS, backoffMs: BACKOFF_MS });
  const target = path.join(outDir, embeddingConfig.embed.model);
  await fs.rm(target, { recursive: true, force: true });
  await fs.cp(source, target, {
    recursive: true,
    // Skip a partial write another process left behind (`<file>.tmp.<pid>.<rand>`).
    filter: (file) => !/\.tmp\.[^/]*$/.test(file),
  });
  console.log(`baked ${embeddingConfig.embed.model} into ${target}`);
}

void main().catch((error: Error) => {
  console.error("bake-embed-model failed", error);
  process.exitCode = 1;
});
