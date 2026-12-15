// Full reindex of the memory embedding index. This is the shared path behind:
// the UI "Reindex" button, a model/index-setting change, and
// the initial backfill. Idempotent per project — it rebuilds all derived rows
// from the current memory content/descriptions.
//
// Indexable set = `kind != 'unc' AND readOnly = false` (mirrors the
// memory_search filters: unc is system guidance, read-only memories are already
// injected into every agent). Non-indexable memories get no chunks and a NULL
// `description_embedding`.
//
// INCREMENTAL: the work is processed one `seq`-ordered batch of memories at a
// time and committed per batch, so progress is durable and a long run never has
// to fit in a single request/transaction. `reindexProjectBatch` is the unit of
// work (driven by the UI cursor loop); `reindexProject` loops it to completion
// for the CLI/tests. Because batches commit independently we drop the old
// whole-project atomicity: a concurrent embedding search can briefly observe a
// half-reindexed corpus. That's benign while *adding/retuning* an index, but on
// a model CHANGE the new-model and old-model vectors aren't comparable until the
// run finishes — acceptable since search ranking is advisory and a reindex is
// rare. `indexedWith` is updated by the caller only
// once the final batch lands (see memory router), so an abandoned run correctly
// leaves the drift badge saying "reindex needed".
import { and, asc, count, eq, gt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memories, memoryKinds, projects } from "@/server/db/schema";
import {
  applyMemoryIndexes,
  lockMemoriesForIndex,
  computeMemoryIndex,
  type ComputedIndex,
} from "./incremental";
import { buildChunkNeighborGraph } from "./graph";
import { persistSearchCalibration } from "./epsilon";
import { resolveMemorySettings } from "./settings";

/** Memories processed per batch. Bounds peak embedding memory + request time. */
export const REINDEX_BATCH_SIZE = 25;

export interface ReindexResult {
  /** Memories whose description was embedded (the indexable set). */
  memoriesIndexed: number;
  /** Total content-chunk rows written. */
  chunksWritten: number;
}

export interface ReindexBatchResult extends ReindexResult {
  /** Memories visited this batch (indexable or not). */
  processed: number;
  /** Cursor for the next batch: the highest `seq` processed, or null when done. */
  nextSeq: number | null;
  /** True once the final batch has been processed. */
  done: boolean;
  /** Total memories in the project (snapshot for a progress denominator). */
  total: number;
}

/**
 * Reindex ONE `seq`-ordered batch of a project's memories, committing the result
 * in a single transaction so progress is durable across a multi-batch run.
 *
 * The query is deliberately UNFILTERED by indexability: it visits every memory in
 * the seq window so that ones which became non-indexable (turned read-only / unc
 * kind) get their stale chunks + description embedding cleared via an empty index.
 * Do not add a `kind != 'unc'` filter here — that would leave stale rows behind.
 *
 * @param opts.afterSeq  Process memories with `seq > afterSeq`; null starts at the beginning.
 * @param opts.batchSize Memories per batch (defaults to {@link REINDEX_BATCH_SIZE}).
 * @param opts.total     Pre-computed project memory count to avoid recounting each batch.
 */
export async function reindexProjectBatch(
  db: AppDb,
  projectId: string,
  opts: { afterSeq: number | null; batchSize?: number; total?: number },
): Promise<ReindexBatchResult> {
  const batchSize = opts.batchSize ?? REINDEX_BATCH_SIZE;

  // Per-project settings drive the chunking knobs (minWords/skipKinds) and the
  // embed model choice; merged with code defaults by resolveMemorySettings.
  const projRows = await db
    .select({ memorySettings: projects.memorySettings })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const settings = resolveMemorySettings(projRows[0]?.memorySettings);

  const total =
    opts.total ??
    (await db.select({ value: count() }).from(memories).where(eq(memories.projectId, projectId)))[0]
      ?.value ??
    0;

  const rows = await db
    .select({
      id: memories.id,
      seq: memories.seq,
      content: memories.content,
      description: memories.description,
      readOnly: memories.readOnly,
      migratedToRuleAt: memories.migratedToRuleAt,
      kindName: memoryKinds.name,
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(
      opts.afterSeq === null
        ? eq(memories.projectId, projectId)
        : and(eq(memories.projectId, projectId), gt(memories.seq, opts.afterSeq)),
    )
    .orderBy(asc(memories.seq))
    .limit(batchSize);

  // Chunk + embed BEFORE the transaction (never hold DB locks across model
  // inference). Sequential to keep peak memory to one memory's vectors at a time.
  const computed: { id: string; index: ComputedIndex }[] = [];
  let memoriesIndexed = 0;
  let chunksWritten = 0;
  for (const r of rows) {
    const index = await computeMemoryIndex(
      {
        content: r.content,
        description: r.description,
        kindName: r.kindName,
        readOnly: r.readOnly,
        migratedToRuleAt: r.migratedToRuleAt,
      },
      settings,
    );
    computed.push({ id: r.id, index });
    // descriptionVector is non-null iff the memory is indexable.
    if (index.descriptionVector !== null) memoriesIndexed++;
    chunksWritten += index.chunks.length;
  }

  // Memory rows in id order, then one set-based write whose single ordered edge
  // prelock covers the whole batch. A memory deleted since the read is skipped.
  await db.transaction(async (tx) => {
    const held = await lockMemoriesForIndex(
      tx,
      projectId,
      computed.map((c) => c.id),
    );
    await applyMemoryIndexes(
      tx,
      projectId,
      computed.flatMap((c) =>
        held.has(c.id) ? [{ memoryId: c.id, index: c.index, existing: true }] : [],
      ),
    );
  });

  const done = rows.length < batchSize;
  const lastSeq = rows.length > 0 ? (rows[rows.length - 1]?.seq ?? null) : null;
  return {
    memoriesIndexed,
    chunksWritten,
    processed: rows.length,
    nextSeq: done ? null : lastSeq,
    done,
    total,
  };
}

/**
 * Rebuild the embedding index for a single project by looping
 * {@link reindexProjectBatch} to completion, then building the materialized
 * chunk-neighbor graph. Used by the CLI backfill (`pnpm db:reindex`) and tests;
 * the UI drives the batches itself (graph built in the `if (result.done)` block
 * of the `reindex` tRPC mutation).
 */
export async function reindexProject(db: AppDb, projectId: string): Promise<ReindexResult> {
  let afterSeq: number | null = null;
  let total: number | undefined;
  let memoriesIndexed = 0;
  let chunksWritten = 0;
  for (;;) {
    const batch = await reindexProjectBatch(db, projectId, { afterSeq, total });
    memoriesIndexed += batch.memoriesIndexed;
    chunksWritten += batch.chunksWritten;
    total = batch.total;
    if (batch.done || batch.nextSeq === null) break;
    afterSeq = batch.nextSeq;
  }
  // A full reindex rewrites every chunk row, so the planner's stats for
  // `memory_chunks` are stale by the time the graph build runs. With no usable
  // stats it picks a sort over the nested loop — measured 19.1 s instead of 1.2 s
  // under PGlite. `memories` matters just as much: the lateral's plan hinges on the
  // row estimate for `project_id`, and an unanalyzed `memories` (fresh DB, restored
  // dump, dev seed) makes the planner guess ~1 row and abandon the HNSW index for a
  // bitmap+sort. Outside any transaction, and best-effort: insufficient privilege is
  // a warning, not an error.
  await db.execute(sql`ANALYZE memory_chunks`);
  await db.execute(sql`ANALYZE memories`);
  // Build the materialized kNN graph as the final pass — runs once all chunks
  // are embedded so it reflects the complete, globally-consistent index.
  await buildChunkNeighborGraph(db, projectId);
  // Resolve + cache the description tie-break ε and relevance floor from the
  // now-consistent corpus (same proxy-query pass; no model calls). Both are read
  // by embedding `memory_search`.
  await persistSearchCalibration(db, projectId);
  return { memoriesIndexed, chunksWritten };
}

/**
 * Reindex every project that has any memory. Enumeration is unfiltered on
 * purpose: a project whose memories are now all non-indexable
 * (read-only/unc) still needs `reindexProject` to run so its stale chunk rows
 * and description embeddings get cleared.
 */
export async function reindexAllProjects(db: AppDb): Promise<Map<string, ReindexResult>> {
  const projectRows = await db.selectDistinct({ projectId: memories.projectId }).from(memories);

  const results = new Map<string, ReindexResult>();
  for (const { projectId } of projectRows) {
    results.set(projectId, await reindexProject(db, projectId));
  }
  return results;
}
