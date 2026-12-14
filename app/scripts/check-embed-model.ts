// Run in the final image as nextjs, with networking disabled.
import assert from "node:assert/strict";
import { access, constants, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { embeddingConfig } from "../src/server/engine/memory/embedding/config";
import { embedOne } from "../src/server/engine/memory/embedding/embed";

async function main() {
  const { HF_HOME: cache, MEMORY_EMBED_MODEL_DIR: models } = process.env;
  assert(cache && models, "Expected both a writable cache and a bundled model directory");
  await access(cache, constants.W_OK);
  assert.deepEqual(await readdir(cache), []);
  const license = path.join(models, embeddingConfig.embed.model, "LICENSE");
  assert.match(await readFile(license, "utf8"), /Permission is hereby granted/);

  // Optional file lookups can swallow a fetch failure. Count attempts too.
  let requests = 0;
  globalThis.fetch = () => {
    requests++;
    throw new Error("Unexpected download during offline inference");
  };
  const vector = await embedOne("offline model check");
  assert.equal(vector.length, 384);
  assert(vector.every(Number.isFinite));
  assert.equal(requests, 0);
  assert.deepEqual(await readdir(cache), []);
}

void main().catch((error: Error) => {
  console.error("Offline embedding check failed", error);
  process.exitCode = 1;
});
