// RRF relevance-floor resolver for memory_search.
//
// Mirrors the three-leg RRF fusion from search.ts but operates purely on stored
// DB vectors and chunk tsvectors — no model calls. Used at the end of a full
// reindex to calibrate the `search_resolvedRrfFloor` cache (analogous to
// `persistSearchCalibration`'s `search_resolvedFloor` for the embedding path).
//
// Proxy-query method: sample up to `sampleSize` indexable memories, use each
// one's stored `description_embedding` as the embedding-leg query and its
// `description` text (via toOrQuery) as the lexical-leg query. Score every
// other indexable memory with the same weighted RRF math as the live search
// path, push all candidate fused scores into a background pool, and return the
// p-th percentile of that pool as the floor.
import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memories, memoryChunks, memoryKinds } from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { toOrQuery } from "@/server/engine/memory/query";
import { RRF_POOL_DEPTH } from "./config";
import { sample, pctl } from "./stats";

/** Serialize a vector as a pgvector literal for an `::vector` cast. */
function toVectorParam(vec: number[]): string {
  return `[${vec.join(",")}]`;
}

export interface RrfFloorOpts {
  /** Corpus percentile of the background score distribution to use as the floor. */
  percentile: number;
  /** Per-leg RRF weights — must match the live search weights for the floor to be meaningful. */
  weights: { title: number; chunkLexical: number; embedding: number };
  /** RRF k parameter (rank denominator). */
  k: number;
  /** Max proxy queries. Capped at 200 regardless of what is passed. Default 200. */
  sampleSize?: number;
  /** Per-leg pool depth. Default {@link RRF_POOL_DEPTH}. */
  poolDepth?: number;
  /** Description tie-break ε used in the embedding leg (same as the live search ε). */
  epsilon: number;
}

/**
 * Resolve the corpus RRF relevance floor for a project.
 *
 * Loads all indexable memories (`read_only=false`, kind≠unc,
 * `description_embedding IS NOT NULL`), samples up to `sampleSize` as proxy
 * queries, and for each proxy runs the three RRF legs (lt/lc/em) over the
 * corpus (self excluded). Fuses scores with `weights`/`k` in JS, pushes every
 * distinct candidate's fused score into a background pool, and returns the
 * `percentile`-th percentile of the sorted pool.
 *
 * Returns `null` when fewer than 2 indexable memories exist (cold start) or
 * when the background pool is empty (all proxies produced no results).
 *
 * Call only on a fully-consistent index (end of reindex) — the same constraint
 * as {@link resolveSearchCalibration}.
 *
 * **Role of this floor:** conservative "definitely-relevant" gate, analogous to
 * the embedding-mode `search_resolvedFloor`. It is `null` until the first
 * reindex after the floor is enabled, and a genuine target memory is never
 * dropped (validated: all labeled targets score above p80 on a 160-memory
 * corpus). However, **in-vocabulary noise suppression is NOT achievable via a
 * distribution percentile on vocabulary-dense corpora.** Empirically, no-true-
 * target queries whose tokens happen to appear in the project corpus (e.g. a
 * query for a removed feature whose name is still in other notes) score in the
 * same top percentile band (p96–100) as genuine identifier recoveries, because
 * the lexical legs fire on token overlap regardless of semantic relevance. No
 * percentile threshold separates them — the floor filters random off-topic
 * noise but cannot suppress in-vocabulary false matches.
 */
export async function resolveRrfFloor(
  db: AppDb,
  projectId: string,
  opts: RrfFloorOpts,
): Promise<number | null> {
  const { percentile, weights: w, k, poolDepth = RRF_POOL_DEPTH, epsilon: eps } = opts;
  // Enforce the cap: at most 200 proxy queries regardless of what the caller passes.
  const sampleSize = Math.min(opts.sampleSize ?? 200, 200);

  // ── Load indexable corpus ──────────────────────────────────────────────────
  const indexable = await db
    .select({
      id: memories.id,
      description: memories.description,
      descriptionEmbedding: memories.descriptionEmbedding,
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
    .where(
      and(
        eq(memories.projectId, projectId),
        eq(memories.readOnly, false),
        isNull(memories.migratedToRuleAt),
        ne(memoryKinds.name, UNC_KIND_NAME),
        isNotNull(memories.descriptionEmbedding),
      ),
    );

  if (indexable.length < 2) return null;

  // ── Sample proxy queries (LCG seed=1, same as epsilon resolver) ───────────
  const proxyIndices = sample(indexable.length, sampleSize, 1);

  const background: number[] = [];

  for (const idx of proxyIndices) {
    const proxy = indexable[idx];
    // descriptionEmbedding is guaranteed non-null by the isNotNull filter above,
    // but TypeScript's Drizzle types don't narrow through isNotNull — guard here.
    if (!proxy?.descriptionEmbedding) continue;
    if (!proxy.description.trim()) continue; // skip blank descriptions

    const tsqParam = toOrQuery(proxy.description);
    const wsq = sql`websearch_to_tsquery('english', ${tsqParam})`;
    const q = sql`${toVectorParam(proxy.descriptionEmbedding)}::vector`;

    // Same filter as the live search "base" conditions, minus the role-visibility
    // bit (calibration runs over the full indexable corpus). Self is excluded so
    // the proxy memory doesn't rank itself at the top.
    const baseConditions = [
      eq(memories.projectId, projectId),
      eq(memories.readOnly, false),
      isNull(memories.migratedToRuleAt),
      ne(memoryKinds.name, UNC_KIND_NAME),
      ne(memories.id, proxy.id),
    ];

    // ── Three legs in parallel (mirrors search.ts RRF branch) ───────────────
    const [ltRows, lcRows, emRows] = await Promise.all([
      // lt: title lexical — ts_rank over description_vec
      db
        .select({ id: memories.id })
        .from(memories)
        .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
        .where(and(...baseConditions, sql`${memories.descriptionVec} @@ ${wsq}`))
        .orderBy(sql`ts_rank(${memories.descriptionVec}, ${wsq}) DESC`, sql`${memories.seq} ASC`)
        .limit(poolDepth),

      // lc: chunk body lexical — MAX ts_rank(text_vec) per memory
      db
        .select({ id: memoryChunks.memoryId })
        .from(memoryChunks)
        .innerJoin(memories, eq(memoryChunks.memoryId, memories.id))
        .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
        .where(and(...baseConditions, sql`${memoryChunks.textVec} @@ ${wsq}`))
        .groupBy(memoryChunks.memoryId)
        .orderBy(sql`MAX(ts_rank(${memoryChunks.textVec}, ${wsq})) DESC`)
        .limit(poolDepth),

      // em: embedding — GREATEST(descCos+ε, max chunkCos), no model call
      db
        .select({ id: memories.id })
        .from(memories)
        .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
        .where(and(...baseConditions))
        .orderBy(
          sql`GREATEST(
            COALESCE(1-(${memories.descriptionEmbedding} <=> ${q}),-1)+${eps},
            COALESCE((SELECT max(1-(mc.vector <=> ${q})) FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id}),-1)
          ) DESC`,
          sql`${memories.seq} ASC`,
        )
        .limit(poolDepth),
    ]);

    // ── JS fusion (same weighted-RRF math as search.ts) ─────────────────────
    const ltMap = new Map(ltRows.map((r, i) => [r.id, i + 1]));
    const lcMap = new Map(lcRows.map((r, i) => [r.id, i + 1]));
    const emMap = new Map(emRows.map((r, i) => [r.id, i + 1]));

    const allIds = new Set([...ltMap.keys(), ...lcMap.keys(), ...emMap.keys()]);
    for (const id of allIds) {
      const ltRn = ltMap.get(id);
      const lcRn = lcMap.get(id);
      const emRn = emMap.get(id);
      const score =
        (ltRn !== undefined ? w.title / (k + ltRn) : 0) +
        (lcRn !== undefined ? w.chunkLexical / (k + lcRn) : 0) +
        (emRn !== undefined ? w.embedding / (k + emRn) : 0);
      background.push(score);
    }
  }

  if (background.length === 0) return null;

  // pctl expects a pre-sorted ascending array.
  background.sort((a, b) => a - b);
  return pctl(background, percentile);
}
