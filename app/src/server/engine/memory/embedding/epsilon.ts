// Description tie-break ε and relevance floor for embedding `memory_search`.
//
// The ranking adds a small head-start ε to the description cosine so a genuine
// description hit wins a near-tie against `max(chunkCos)` (a max over a memory's
// ~7 chunks, structurally inflated). ε is corpus-specific, resolved from the
// corpus at reindex time — the proxy-query median Δ(chunk−desc) over top-K,
// computed purely from stored vectors (no model calls) — and cached in
// `projects.memory_settings.search_resolvedEpsilon`.
//
// The relevance floor is the p-th percentile of the background rankScore
// distribution collected from the same proxy-query pass. Embedding search drops
// rows below this cosine. Cached in `memory_settings.search_resolvedFloor`.
//
// Both caches are cleared on index-affecting settings changes (see the
// `updateSettings` mutation); read at query time with cold-start fallbacks.
import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memories, memoryChunks, projects } from "@/server/db/schema";
import type { MemorySettings } from "@/server/db/json-types";
import { resolveMemorySettings } from "./settings";
import { resolveSearchCalibration } from "./stats";
import { resolveRrfFloor } from "./rrf-floor";

/**
 * Compute the corpus-resolved tie-break ε and relevance floor for a project and
 * persist them to `memory_settings.search_resolvedEpsilon` and
 * `memory_settings.search_resolvedFloor`. Loads the indexable memories'
 * description embeddings and content-chunk vectors, then delegates to the pure
 * {@link resolveSearchCalibration}. Returns the resolved values (the ε₀ fallback
 * and null floor when the corpus is too small to yield samples).
 *
 * Call this only once a project's index is globally consistent (end of a full
 * reindex) — it ranks every memory against every proxy query.
 */
export async function persistSearchCalibration(
  db: AppDb,
  projectId: string,
): Promise<{ epsilon: number; floor: number | null; rrfFloor: number | null }> {
  // All project memories. Non-indexable ones (unc kind / read-only) carry a
  // NULL description embedding and no chunks after reindex, so they contribute
  // nothing and are naturally excluded by the resolver — no explicit filter needed.
  const memRows = await db
    .select({ id: memories.id, descriptionEmbedding: memories.descriptionEmbedding })
    .from(memories)
    .where(and(eq(memories.projectId, projectId), isNull(memories.migratedToRuleAt)));

  const chunkRows = await db
    .select({ memoryId: memoryChunks.memoryId, vector: memoryChunks.vector })
    .from(memoryChunks)
    .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
    .where(and(eq(memories.projectId, projectId), isNull(memories.migratedToRuleAt)));

  const chunksByMemoryId = new Map<string, number[][]>();
  for (const c of chunkRows) {
    const list = chunksByMemoryId.get(c.memoryId);
    if (list) list.push(c.vector);
    else chunksByMemoryId.set(c.memoryId, [c.vector]);
  }

  const descVectors = memRows.map((m) => m.descriptionEmbedding ?? null);
  const chunkVectorsByMemory = memRows.map((m) => chunksByMemoryId.get(m.id) ?? []);

  const [projRow] = await db
    .select({ memorySettings: projects.memorySettings })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const settings = resolveMemorySettings(projRow?.memorySettings);

  const { epsilon, floor } = resolveSearchCalibration(
    { descVectors, chunkVectorsByMemory },
    { percentile: settings.search_floorPercentile },
  );

  // Resolve the RRF relevance floor from stored vectors + text (no model calls).
  // Runs after resolveSearchCalibration so we have ε available.
  const rrfFloor = await resolveRrfFloor(db, projectId, {
    percentile: settings.search_floorPercentile,
    weights: settings.search_rrfWeights,
    k: settings.search_rrfK,
    epsilon,
  });

  const updated: MemorySettings = {
    ...settings,
    search_resolvedEpsilon: epsilon,
    search_resolvedFloor: floor,
    search_resolvedRrfFloor: rrfFloor,
  };
  await db.update(projects).set({ memorySettings: updated }).where(eq(projects.id, projectId));

  return { epsilon, floor, rrfFloor };
}
