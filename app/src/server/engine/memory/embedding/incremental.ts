// Incremental re-index of a SINGLE memory on the live write path (save / update /
// patch / tRPC create / update). Unlike `reindexProject` (which rebuilds the whole
// corpus), this re-chunks + re-embeds only the one edited memory and rewrites just
// its `memory_chunks` rows + `description_embedding`.
//
// Indexable set mirrors `reindexProject` / `memory_search`: `kind != 'unc' AND
// readOnly = false`. Embedding runs BEFORE the caller's transaction (same
// convention as reindex.ts — never hold DB locks across model inference); the
// cheap row writes happen inside it via `applyMemoryIndex`.
import { recordMemoryGraphChunkRemoval } from "@/server/scheduler/due-work-producers";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { memories, memoryChunks } from "@/server/db/schema";
import { chunkContent } from "./chunk";
import { embed, embedOne } from "./embed";
import { embeddingConfig, poolingForModel, type ChunkConfig, type EmbedConfig } from "./config";
import type { MemorySettings } from "@/server/db/json-types";
import { defaultMemorySettings } from "./settings";
import { tracer, recordError } from "@/server/tracing";
import { SpanStatusCode } from "@opentelemetry/api";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface ComputedChunk {
  chunkIndex: number;
  kind: string;
  text: string;
  charStart: number;
  charEnd: number;
  vector: number[];
}

export interface ComputedIndex {
  chunks: ComputedChunk[];
  /** Null for non-indexable memories (unc kind or read-only). */
  descriptionVector: number[] | null;
}

export interface MemoryIndexSource {
  content: string;
  description: string;
  kindName: string;
  readOnly: boolean;
  /** Archived rule sources remain non-indexable even if legacy data says otherwise. */
  migratedToRuleAt?: Date | string | null;
}

function isIndexable(src: MemoryIndexSource, settings: MemorySettings): boolean {
  return (
    !src.readOnly &&
    src.migratedToRuleAt == null &&
    !settings.chunk.skipKinds.includes(src.kindName)
  );
}

/**
 * Chunk + embed one memory's content and description. Non-indexable memories
 * (unc / read-only) yield an empty index so `applyMemoryIndex` clears any stale
 * rows. Throws if the embedding model fails — callers that must stay resilient
 * use `computeMemoryIndexSafe`.
 *
 * @param settings  Resolved per-project settings (defaults to project defaults).
 *                  Drives chunk.minWords/skipKinds and embed.model.
 */
export async function computeMemoryIndex(
  src: MemoryIndexSource,
  settings: MemorySettings = defaultMemorySettings(),
): Promise<ComputedIndex> {
  if (!isIndexable(src, settings)) {
    return { chunks: [], descriptionVector: null };
  }
  // Merge per-project chunk/embed overrides over the static defaults.
  // `maxChunkChars` is not user-tunable (kept in sync with the model's 512-token
  // limit) so we always inherit it from embeddingConfig.
  const chunkCfg = { ...embeddingConfig.chunk, ...settings.chunk };
  const embedCfg: EmbedConfig = {
    ...embeddingConfig.embed,
    model: settings.embed.model,
    pooling: poolingForModel(settings.embed.model),
  };
  const contentChunks = chunkContent(src.content, chunkCfg);
  const [chunkVectors, descriptionVector] = await Promise.all([
    embed(
      contentChunks.map((c) => c.text),
      embedCfg,
    ),
    embedOne(src.description, embedCfg),
  ]);
  const chunks: ComputedChunk[] = contentChunks.map((c, i) => ({
    chunkIndex: i,
    kind: src.kindName,
    text: c.text,
    charStart: c.charStart,
    charEnd: c.charEnd,
    vector: chunkVectors[i] ?? [],
  }));
  return { chunks, descriptionVector };
}

/**
 * Resilient variant: returns `null` when the embedding model fails so the caller
 * can SKIP re-indexing (leaving the prior chunk rows intact) rather than wiping a
 * good index on a transient hiccup. A model failure must never break a memory
 * write — the full reindex routine backfills later. A non-indexable memory still
 * returns a real empty index (so its stale rows get cleared).
 *
 * Emits a `memory.reindex.incremental` span (success AND failure) so re-embedding
 * is observable in HyperDX/ClickHouse without grepping ERROR logs: a silent embed
 * outage (the model failing to load) shows up as a run of `memory.outcome=failure`
 * spans rather than vanishing into a swallowed `null`. `telemetry` carries the
 * project/memory ids for the span attributes (purely for observability).
 */
export async function computeMemoryIndexSafe(
  src: MemoryIndexSource,
  settings?: MemorySettings,
  telemetry?: { projectId?: string; memoryId?: string },
): Promise<ComputedIndex | null> {
  return tracer.startActiveSpan(
    "memory.reindex.incremental",
    {
      attributes: {
        "memory.project_id": telemetry?.projectId ?? "",
        "memory.id": telemetry?.memoryId ?? "",
        "memory.kind": src.kindName,
      },
    },
    async (span) => {
      const start = Date.now();
      try {
        const index = await computeMemoryIndex(src, settings);
        span.setAttributes({
          "memory.indexable": index.descriptionVector !== null,
          "memory.chunk_count": index.chunks.length,
          "memory.duration_ms": Date.now() - start,
          "memory.outcome": "success",
        });
        span.setStatus({ code: SpanStatusCode.OK });
        return index;
      } catch (err) {
        // Non-fatal: record on the span (ERROR status + exception) and swallow so
        // the memory write still succeeds; the full reindex backfills later.
        span.setAttributes({
          "memory.duration_ms": Date.now() - start,
          "memory.outcome": "failure",
        });
        recordError(span, err as Error, "incremental re-index embedding failed; skipping");
        return null;
      } finally {
        span.end();
      }
    },
  );
}

/**
 * Replace one memory's derived index rows inside the caller's transaction:
 * delete its existing chunks, insert the recomputed chunks, and set its
 * description embedding (null for non-indexable). Cheap — no model inference.
 * One memory per transaction: a transaction writing several memories uses
 * `applyMemoryIndexes`, whose single edge prelock keeps one lock order.
 */
export async function applyMemoryIndex(
  tx: Tx,
  memoryId: string,
  index: ComputedIndex,
): Promise<void> {
  const [memory] = await tx
    .select({ projectId: memories.projectId })
    .from(memories)
    .where(eq(memories.id, memoryId));
  if (!memory) throw new Error(`cannot index missing memory ${memoryId}`);
  await recordMemoryGraphChunkRemoval(tx, memory.projectId, [memoryId]);
  await tx.delete(memoryChunks).where(eq(memoryChunks.memoryId, memoryId));
  if (index.chunks.length > 0) {
    await tx.insert(memoryChunks).values(
      index.chunks.map((c) => ({
        id: ulid(),
        memoryId,
        chunkIndex: c.chunkIndex,
        kind: c.kind,
        text: c.text,
        charStart: c.charStart,
        charEnd: c.charEnd,
        vector: c.vector,
      })),
    );
  }
  await tx
    .update(memories)
    .set({ descriptionEmbedding: index.descriptionVector })
    .where(eq(memories.id, memoryId));
}

/**
 * Rows per chunk INSERT and per description UPDATE in `applyMemoryIndexes`. At
 * eight and two binds per row both stay under PostgreSQL's 65,535 bind limit.
 */
const MEMORY_INDEX_WRITE_ROWS = 4096;

/**
 * Locks the rows of the given memories of one project in id order and returns
 * the ids still present. Writers hold a memory's row before its edges: edits and
 * deletes update or lock it first, stage units lock theirs in id order. A writer
 * that indexes memories it has not locked calls this before `applyMemoryIndexes`
 * so its edge prelock never waits on a row held by a writer waiting on its edges.
 */
export async function lockMemoriesForIndex(
  tx: Tx,
  projectId: string,
  memoryIds: readonly string[],
): Promise<Set<string>> {
  if (memoryIds.length === 0) return new Set();
  const locked = await tx.execute<{ id: string }>(sql`
    SELECT id FROM memories
    WHERE project_id = ${projectId}
      AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(memoryIds)}::jsonb))
    ORDER BY id
    FOR NO KEY UPDATE
  `);
  return new Set(locked.rows.map((row) => row.id));
}

/**
 * Set-based `applyMemoryIndex` for memories of one project, any number of them
 * in one transaction: one edge prelock and graph-dirty upsert, one chunk delete
 * for pre-existing memories, then chunk inserts and description-embedding
 * updates of at most `MEMORY_INDEX_WRITE_ROWS` rows each. The caller already
 * holds every memory row (see `lockMemoriesForIndex`).
 */
export async function applyMemoryIndexes(
  tx: Tx,
  projectId: string,
  entries: readonly { memoryId: string; index: ComputedIndex; existing: boolean }[],
): Promise<void> {
  if (entries.length === 0) return;
  await recordMemoryGraphChunkRemoval(
    tx,
    projectId,
    entries.map((e) => e.memoryId),
  );
  const existing = entries.filter((e) => e.existing).map((e) => e.memoryId);
  if (existing.length)
    await tx.execute(sql`
      DELETE FROM memory_chunks
      WHERE memory_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(existing)}::jsonb))
    `);
  const chunks = entries.flatMap((e) =>
    e.index.chunks.map((c) => ({
      id: ulid(),
      memoryId: e.memoryId,
      chunkIndex: c.chunkIndex,
      kind: c.kind,
      text: c.text,
      charStart: c.charStart,
      charEnd: c.charEnd,
      vector: c.vector,
    })),
  );
  for (let start = 0; start < chunks.length; start += MEMORY_INDEX_WRITE_ROWS)
    await tx.insert(memoryChunks).values(chunks.slice(start, start + MEMORY_INDEX_WRITE_ROWS));
  for (let start = 0; start < entries.length; start += MEMORY_INDEX_WRITE_ROWS) {
    const rows = sql.join(
      entries
        .slice(start, start + MEMORY_INDEX_WRITE_ROWS)
        .map(
          (e) =>
            sql`(${e.memoryId}::text, ${
              e.index.descriptionVector ? `[${e.index.descriptionVector.join(",")}]` : null
            }::text)`,
        ),
      sql`, `,
    );
    await tx.execute(sql`
      UPDATE memories AS m SET description_embedding = v.embedding::vector
      FROM (VALUES ${rows}) AS v(id, embedding)
      WHERE m.id = v.id AND m.project_id = ${projectId}
    `);
  }
}

/**
 * Set of a content's chunk texts — the "prior regions" baseline for a set-diff.
 * MUST use the same chunk config (esp. blacklist) as the new index it's diffed
 * against, or cleaned-text equality misses and unchanged regions look "changed".
 */
export function priorChunkTextSet(
  content: string,
  cfg: ChunkConfig = embeddingConfig.chunk,
): Set<string> {
  return new Set(chunkContent(content, cfg).map((c) => c.text));
}

/**
 * The vectors of the recomputed chunks whose text is NOT in the prior region set
 * — i.e. the added/changed regions of the edit. These are the query vectors for
 * related-region suggestions. For a brand-new memory, pass an empty prior set so
 * every chunk counts as new.
 */
export function changedRegionVectors(index: ComputedIndex, priorTexts: Set<string>): number[][] {
  return index.chunks.filter((c) => !priorTexts.has(c.text)).map((c) => c.vector);
}
