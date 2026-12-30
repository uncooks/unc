import { effectiveMemoryReadDb } from "../stage-read";
// Related-region suggestions: given the vectors of an edited memory's changed
// regions, find the single best matching region in each OTHER memory that clears
// the similarity threshold, and return the top-N. Ported from the parity-proven
// prototype (memory_v2/src/related.mjs, removed in 1994d9653).
//
// These are topical "same-concept" matches — correct for a *suggestion* the agent
// reviews, not an authoritative link. Silence (empty result) is correct when
// nothing clears the threshold.
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { memories, memoryChunks, memoryKinds } from "@/server/db/schema";

function visibilityFilterSql(visibilityBit: number) {
  return sql`(${memories.visibility} & ${visibilityBit}) <> 0`;
}

/** Dot product of two equal-length vectors. Inputs are L2-normalized (cosine == dot). */
function dot(a: number[], b: number[]): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += (a[i] ?? 0) * (b[i] ?? 0);
  return s;
}

/** A candidate region in the corpus: a chunk plus the memory it belongs to. */
export interface RegionEntry {
  memorySeq: number;
  chunkIndex: number;
  text: string;
}

/** In-memory index of candidate regions and their aligned vectors. */
export interface RegionIndex {
  chunks: RegionEntry[];
  vectors: number[][];
}

/** A single related-region suggestion returned to the caller. */
export interface RelatedSuggestion {
  memorySeq: number;
  sim: number;
  region: string;
}

export interface RelatedOptions {
  /** Minimum cosine similarity to qualify. */
  threshold: number;
  /** Max distinct related memories to surface. */
  maxSuggestions: number;
  /**
   * Memory seqs to omit from the results (e.g. memories the just-written content
   * already references). Filtered before the top-N slice so a dropped entry is
   * backfilled by the next-best candidate. Never affects `querySeq` handling.
   */
  excludeSeqs?: ReadonlySet<number>;
}

/**
 * Core suggestion logic. For each query vector (one per changed/added region),
 * score it against every candidate region, keep the best region per OTHER memory
 * above threshold, merge across all query vectors keeping the global best region
 * per memory, then return the top `maxSuggestions` by similarity.
 *
 * Pure and deterministic — the unit-tested core. `querySeq` is the edited memory,
 * which is never suggested back to itself.
 */
export function relatedRegions(
  index: RegionIndex,
  queryVecs: number[][],
  querySeq: number,
  { threshold, maxSuggestions, excludeSeqs }: RelatedOptions,
): RelatedSuggestion[] {
  const { chunks, vectors } = index;
  // memorySeq -> best { sim, region } seen across all query vectors.
  const best = new Map<number, { sim: number; region: string }>();

  for (const q of queryVecs) {
    for (let j = 0; j < vectors.length; j++) {
      const vec = vectors[j];
      const entry = chunks[j];
      if (!vec || !entry) continue;
      if (entry.memorySeq === querySeq) continue; // never suggest the edited memory
      if (excludeSeqs?.has(entry.memorySeq)) continue; // already-referenced memory
      const sim = dot(vec, q);
      if (sim < threshold) continue;
      const prev = best.get(entry.memorySeq);
      if (!prev || sim > prev.sim) {
        best.set(entry.memorySeq, { sim, region: entry.text });
      }
    }
  }

  return [...best.entries()]
    .map(([memorySeq, v]) => ({ memorySeq, sim: v.sim, region: v.region }))
    .sort((a, b) => b.sim - a.sim || a.memorySeq - b.memorySeq)
    .slice(0, maxSuggestions);
}

/** Round a cosine similarity for a tidy, stable wire value. */
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

export interface RelatedCandidateFact {
  id: string;
  projectId: string;
  seq: number;
  visibility: number;
  readOnly: boolean;
  migratedToRuleAt: Date | null;
  kindId: string;
  kindName: string;
  description: string;
  content: string;
  updatedAt: Date;
}

export interface RelatedChunkFact {
  id: string;
  memoryId: string;
  chunkIndex: number;
  kind: string;
  text: string;
  charStart: number;
  charEnd: number;
  vector: number[];
  createdAt: Date;
}

export interface RelatedEdgeFact {
  chunkId: string;
  neighborChunkId: string;
  sim: number;
}

export interface RelatedAnnFact extends RelatedEdgeFact {
  seedChunkId: string;
}

export interface RelatedReadSet {
  stages?: { id: string; revision: number }[];
  mode: "cosine" | "cold-pagerank" | "materialized-pagerank";
  eligibleChunks: RelatedChunkFact[];
  candidates: RelatedCandidateFact[];
  edges: RelatedEdgeFact[];
  ann: RelatedAnnFact[];
}

export interface RelatedRankingResult {
  suggestions: RelatedSuggestion[];
  readSet: RelatedReadSet;
}

export interface SuggestRelatedForWriteInput {
  visibleStageOwnerIds?: readonly string[];
  ranker: "cosine" | "pagerank";
  projectId: string;
  selfMemoryId: string;
  querySeq: number;
  queryVecs: number[][];
  threshold: number;
  maxSuggestions: number;
  knnK: number;
  edgeMin: number;
  damping?: number;
  iterations?: number;
  /** Audience bit the caller may read. */
  visibilityBit: number;
  /**
   * Memory seqs to omit from the results — typically the seqs the just-written
   * content already references. Excluding them keeps the write's
   * own outgoing links out of its related suggestions (pure redundancy). Applied
   * before the top-N slice; excluded memories still act as pagerank bridge nodes.
   */
  excludeSeqs?: ReadonlySet<number>;
}

/** Maximum candidate chunks per changed-region/description vector. */
export const WRITE_ADVICE_NEIGHBORS = 30;

const relatedCandidateColumns = {
  id: memories.id,
  projectId: memories.projectId,
  seq: memories.seq,
  visibility: memories.visibility,
  readOnly: memories.readOnly,
  migratedToRuleAt: memories.migratedToRuleAt,
  kindId: memories.kindId,
  kindName: memoryKinds.name,
  description: memories.description,
  content: memories.content,
  updatedAt: memories.updatedAt,
};

const relatedChunkColumns = {
  id: memoryChunks.id,
  memoryId: memoryChunks.memoryId,
  chunkIndex: memoryChunks.chunkIndex,
  kind: memoryChunks.kind,
  text: memoryChunks.text,
  charStart: memoryChunks.charStart,
  charEnd: memoryChunks.charEnd,
  vector: memoryChunks.vector,
  createdAt: memoryChunks.createdAt,
};

/** Read only the candidates/chunks actually used; unrelated corpus drift is irrelevant. */
async function captureBoundedCandidates(
  db: AppDb,
  input: SuggestRelatedForWriteInput,
  chunkIds: string[],
  candidateIds?: string[],
): Promise<RelatedReadSet> {
  const owners = input.visibleStageOwnerIds ?? [];
  const readDb = owners.length > 0 ? effectiveMemoryReadDb(db, input.projectId, owners) : db;
  const eligible = and(
    eq(memories.projectId, input.projectId),
    ne(memories.id, input.selfMemoryId),
    isNull(memories.migratedToRuleAt),
    visibilityFilterSql(input.visibilityBit),
  );
  const chunks =
    chunkIds.length === 0
      ? []
      : await readDb
          .select(relatedChunkColumns)
          .from(memoryChunks)
          .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
          .where(and(eligible, inArray(memoryChunks.id, chunkIds)))
          .orderBy(asc(memoryChunks.id));
  const ids = candidateIds ?? [...new Set(chunks.map((chunk) => chunk.memoryId))];
  const candidates =
    ids.length === 0
      ? []
      : await readDb
          .select(relatedCandidateColumns)
          .from(memories)
          .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
          .where(and(eligible, inArray(memories.id, ids)))
          .orderBy(asc(memories.id));
  const stages =
    owners.length === 0 || candidates.length === 0
      ? undefined
      : await db.execute<{ id: string; revision: number }>(sql`
    SELECT DISTINCT ON (seq) id, revision FROM memory_stages
    WHERE project_id = ${input.projectId} AND owner_task_id IN ${owners} AND status IN ('pending', 'conflict')
      AND seq IN ${candidates.map((candidate) => candidate.seq)}
    ORDER BY seq, array_position(ARRAY[${sql.join(
      owners.map((id) => sql`${id}::text`),
      sql`, `,
    )}]::text[], owner_task_id)
  `);
  return {
    mode: "cosine",
    eligibleChunks: chunks,
    candidates,
    edges: [],
    ann: [],
    ...(stages ? { stages: stages.rows } : {}),
  };
}

/**
 * Exact ANN statement, also used by production-shaped PostgreSQL plan checks.
 * OFFSET 0 retains the eligibility EXISTS as an index-probed correlated filter:
 * flattening it into a join permits a full-corpus hash join + distance sort.
 */
export function writeAdviceNeighborQuery(
  input: SuggestRelatedForWriteInput,
  vector: readonly number[],
) {
  return sql`
    SELECT c.id FROM memory_chunks c
    WHERE c.memory_id <> ${input.selfMemoryId}
      AND EXISTS (
        SELECT 1 FROM memories m
        WHERE m.id = c.memory_id
          AND m.project_id = ${input.projectId}
          AND m.migrated_to_rule_at IS NULL
          AND ${
            input.visibleStageOwnerIds?.length
              ? sql`NOT EXISTS (
            SELECT 1 FROM memory_stages s WHERE s.project_id = m.project_id AND s.seq = m.seq
              AND s.owner_task_id IN ${input.visibleStageOwnerIds} AND s.status IN ('pending', 'conflict')
          )`
              : sql`true`
          }
          AND (m.visibility & ${input.visibilityBit}) <> 0

        OFFSET 0
      )
    ORDER BY c.vector <=> ${`[${vector.join(",")}]`}::vector
    LIMIT ${WRITE_ADVICE_NEIGHBORS}
  `;
}

/**
 * Write advice is bounded ANN + threshold cosine, independent of the PPR setting.
 * Each distance ORDER BY has no secondary sort, preserving the HNSW access path.
 * Description vectors join changed-region vectors in queryVecs at the caller.
 */
export async function suggestRelatedForWrite(
  db: AppDb,
  input: SuggestRelatedForWriteInput,
): Promise<RelatedRankingResult> {
  const ids = new Set<string>();
  if (input.queryVecs.length > 0) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      await tx.execute(sql`SET LOCAL hnsw.ef_search = 100`);
      for (const vector of input.queryVecs) {
        const rows = await tx.execute<{ id: string }>(writeAdviceNeighborQuery(input, vector));
        for (const row of rows.rows) ids.add(row.id);
        const owners = input.visibleStageOwnerIds ?? [];
        if (owners.length > 0) {
          const staged = await tx.execute<{ id: string }>(sql`
            WITH heads AS (SELECT DISTINCT ON (seq) * FROM memory_stages
              WHERE project_id = ${input.projectId} AND owner_task_id IN ${owners} AND status IN ('pending', 'conflict')
              ORDER BY seq, array_position(ARRAY[${sql.join(
                owners.map((id) => sql`${id}::text`),
                sql`, `,
              )}]::text[], owner_task_id))
            SELECT c.id FROM memory_stage_chunks c JOIN heads h ON h.id = c.stage_id
            WHERE h.op <> 'delete' AND coalesce(h.memory_id, h.id) <> ${input.selfMemoryId}
              AND (h.visibility & ${input.visibilityBit}) <> 0
            ORDER BY c.vector <=> ${`[${vector.join(",")}]`}::vector LIMIT ${WRITE_ADVICE_NEIGHBORS}
          `);
          for (const row of staged.rows) ids.add(row.id);
        }
      }
    });
  }
  const readSet = await captureBoundedCandidates(db, input, [...ids]);
  const candidateById = new Map(readSet.candidates.map((candidate) => [candidate.id, candidate]));
  const chunks = readSet.eligibleChunks.filter((chunk) => candidateById.has(chunk.memoryId));
  const suggestions = relatedRegions(
    {
      chunks: chunks.map((chunk) => ({
        memorySeq: candidateById.get(chunk.memoryId)?.seq ?? input.querySeq,
        chunkIndex: chunk.chunkIndex,
        text: chunk.text,
      })),
      vectors: chunks.map((chunk) => chunk.vector),
    },
    input.queryVecs,
    input.querySeq,
    input,
  ).map((suggestion) => ({ ...suggestion, sim: round3(suggestion.sim) }));
  return { suggestions, readSet };
}

/** Recapture exact read facts, never rerun ANN or load a project-wide corpus. */
export async function recaptureRelatedReadSet(
  db: AppDb,
  input: SuggestRelatedForWriteInput,
  readSet: RelatedReadSet,
): Promise<RelatedReadSet> {
  return captureBoundedCandidates(
    db,
    input,
    readSet.eligibleChunks.map((chunk) => chunk.id),
    readSet.candidates.map((candidate) => candidate.id),
  );
}
