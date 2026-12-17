import { TASK_RETENTION_GUARD_BOOTSTRAP_SQL } from "./task-retention-guard-bootstrap";
import { TASK_EFFECT_KIND_STATE_STATISTICS_SQL } from "@/server/db/task-effect-statistics";
import { AGENT_EXECUTION_STATUS_SQL } from "@/server/db/agent-execution-status";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readSchemaShape } from "./pglite-reset";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pushSchema } from "drizzle-kit/api-postgres";
import * as schema from "@/server/db/schema";
import { createPgliteDb } from "./pglite-db";
import { LOOP_SEED_INVALIDATION_SQL } from "@/server/db/loop-seed-invalidation";
import { TEXT_SEARCH_BOOTSTRAP_SQL } from "@/server/db/text-search";

/**
 * The default `shared_buffers=128MB` makes each instance's wasm heap 189 MB;
 * 16 MB makes it 128 MB and the restored instance ~145 MB smaller resident.
 * Test databases hold a few hundred rows, so the buffer pool never fills.
 *
 * A single-user instance that loads a data dir starts a 10 s startup-progress
 * timeout that repeats for its lifetime. PGlite emulates the alarm with the
 * global `setTimeout`, so under fake timers it lands on the fake clock; a zero
 * interval never starts it.
 */
export const TEST_POSTGRESQL_CONF = ["shared_buffers=16MB", "log_startup_progress_interval=0"];

// The vitest global setup creates one root before worker forks. Every worker
// reads the same template file from that run-scoped directory.
export function templateFilePath(): string {
  const runDir = process.env.UNC_TEST_RUN_DIR;
  if (!runDir) throw new Error("UNC_TEST_RUN_DIR is not set by vitest global setup");
  return path.join(runDir, "unc-pglite-schema-template.tar.gz");
}

export function templateMetadataPath(): string {
  return templateFilePath() + ".json";
}

const metadataSchema = z.object({
  version: z.literal(1),
  dumpSha256: z.string(),
  shape: z.object({
    tables: z.array(z.string()),
    sequences: z.array(z.string()),
    fingerprint: z.string(),
  }),
});

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Only metadata belonging to these exact dump bytes can skip discovery. */
export function parseTemplateMetadata(json: string, bytes: Uint8Array) {
  try {
    const parsed = metadataSchema.safeParse(JSON.parse(json));
    return parsed.success && parsed.data.dumpSha256 === digest(bytes) ? parsed.data.shape : null;
  } catch {
    return null;
  }
}

export async function buildTemplateDump() {
  // The `vector` extension must be registered at construction so PGlite can
  // create/operate the pgvector types + HNSW indexes that pushSchema emits
  // for `memory_chunks.vector` / `memories.description_embedding`.
  const pglite = new PGlite({ extensions: { vector }, postgresqlconf: TEST_POSTGRESQL_CONF });
  const db = createPgliteDb(pglite);
  // Bootstrap migration-defined SQL that pushSchema (table-level DDL only)
  // can't recreate, BEFORE pushSchema runs:
  //   - `CREATE EXTENSION vector` — backs the embedding columns/indexes.
  //   - `TEXT_SEARCH_BOOTSTRAP_SQL` — the `unc_simple` text
  //     search config and the `unc_search_vec` functions that the GENERATED
  //     tsvector columns and the chat expression index call.
  // Without these, `CREATE TABLE ... vector(384)` / `... GENERATED ALWAYS AS`
  // fail when pushSchema executes.
  await pglite.exec(`CREATE EXTENSION IF NOT EXISTS vector;`);
  await pglite.exec(TEXT_SEARCH_BOOTSTRAP_SQL);
  const { apply } = await pushSchema(schema, db);
  await apply();
  await pglite.exec(LOOP_SEED_INVALIDATION_SQL);
  await pglite.exec(AGENT_EXECUTION_STATUS_SQL);
  await pglite.exec(TASK_EFFECT_KIND_STATE_STATISTICS_SQL);
  await pglite.exec(TASK_RETENTION_GUARD_BOOTSTRAP_SQL);
  const shape = await readSchemaShape(pglite);
  const dump = await pglite.dumpDataDir();
  await pglite.close();
  const bytes = new Uint8Array(await dump.arrayBuffer());
  return { dump, metadata: { version: 1, dumpSha256: digest(bytes), shape } };
}
