// Vitest globalSetup — runs ONCE in the main process before any test worker
// forks. Builds the PGlite schema template (pushSchema + pgvector bootstrap,
// see tests/helpers/pglite-template.ts) exactly once and writes it to a
// shared on-disk path, instead of every one of the ~200+ DB-using test files
// rebuilding it independently in its own forked worker.
//
// Why this is safe despite `pool:"forks"` + `isolate:true`: those settings
// isolate *module state* between test files (see the comment on
// `vitestTestDb` in src/server/db/client.ts and on `pool` in
// vitest.config.mts) — they say nothing about the filesystem, which is process-
// wide and outlives any single worker fork. Writing the built template here
// and reading it back in `tests/helpers/db.ts` shares the (expensive) schema
// build without sharing any live DB/module state between files.
//
// Effectively no skip guard: unlike the embedding warm-up in global-setup.ts
// (SKIP_EMBED_TESTS), every DB-using test file needs this template, so it
// always runs. The single exception is `UNC_SKIP_PGLITE_TEMPLATE`, set only by
// `scripts/postgres-concurrency.mjs` — that lane selects `*.postgres.test.ts`
// exclusively, none of which touch PGlite, so building the template there is
// pure cost. `tests/helpers/db.ts` falls back to building it inline anyway if a
// PGlite file ever runs without the cached file present, so this can only cost
// time, never correctness.
import fs from "node:fs/promises";
import path from "node:path";
import {
  buildTemplateDump,
  templateFilePath,
  templateMetadataPath,
} from "./helpers/pglite-template";

export default async function setup(): Promise<() => Promise<void>> {
  if (process.env.UNC_SKIP_PGLITE_TEMPLATE) return () => Promise.resolve();
  const { dump, metadata } = await buildTemplateDump();
  const filePath = templateFilePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, Buffer.from(await dump.arrayBuffer()));
  await fs.writeFile(templateMetadataPath(), JSON.stringify(metadata));
  console.log(`[pglite-template-setup] wrote schema template to ${filePath}`);

  return async () => {
    // Best-effort cleanup: never let teardown failures mask real test
    // results.
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    await fs.rm(templateMetadataPath(), { force: true }).catch(() => undefined);
  };
}
