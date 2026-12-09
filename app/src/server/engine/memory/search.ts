import { prepareMemoryRead } from "./stage-read";
import { and, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  memories,
  memoryChunks,
  memoryKinds,
  MEMORY_VISIBILITY_COORDINATOR,
  MEMORY_VISIBILITY_MANAGER,
  MEMORY_VISIBILITY_WORKER,
  MEMORY_VISIBILITY_VALIDATOR,
} from "@/server/db/schema";
import { embedOne } from "@/server/engine/memory/embedding/embed";
import {
  DEFAULT_TIE_BREAK_EPSILON,
  DEFAULT_RRF_WEIGHTS,
  DEFAULT_RRF_K,
  RRF_POOL_DEPTH,
} from "@/server/engine/memory/embedding/config";
import { toOrQuery } from "@/server/engine/memory/query";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";

/** Serialize a vector as a pgvector literal for an `::vector` cast parameter. */
function toVectorParam(vec: number[]): string {
  return `[${vec.join(",")}]`;
}

/** Max length of the rendered matched-chunk snippet (chars). */
const SNIPPET_MAX_CHARS = 160;

/**
 * Slice the matched chunk's ORIGINAL source span out of the memory's raw
 * `content` (stored chunk text is path/blacklist-stripped — good for the vector,
 * ugly to read). `charStart/charEnd` are JS-string offsets, so slice in JS.
 * Whitespace-collapsed and trimmed to {@link SNIPPET_MAX_CHARS} with an ellipsis.
 */
function buildSnippet(content: string, charStart: number, charEnd: number): string {
  const raw = content.slice(charStart, charEnd).replace(/\s+/g, " ").trim();
  return raw.length > SNIPPET_MAX_CHARS ? `${raw.slice(0, SNIPPET_MAX_CHARS).trimEnd()}…` : raw;
}

/**
 * Result row shared by both the MCP `memory_search` tool and the chat-transcript
 * `memory.searchAsAgent` tRPC procedure. Stable shape — both callers project the
 * same fields.
 */
export interface MemorySearchResult {
  seq: number;
  description: string;
  kindName: string;
  /**
   * Original-span snippet of the content chunk that drove this hit, set ONLY in
   * embedding mode when a chunk out-scored the description by more than the
   * tie-break ε (so the match reason isn't invisible). null for description-driven
   * embedding hits and for all lexical-mode hits.
   */
  matchedChunk: string | null;
  /** The row is the caller's staged head, not the shared memory — read in the same statement as `description`. */
  staged: boolean;
  /** The `memory_stages.id` of that staged head; null exactly when `staged` is false. */
  stageId: string | null;
}

export interface MemorySearchInput {
  visibleStageOwnerIds?: readonly string[];
  /** Project to search inside. */
  projectId: string;
  /**
   * Role kind that drives the visibility-bit filter, or `null` for a human UI
   * caller. See {@link MemoryFilterInput.roleKind}.
   */
  roleKind: MemoryRoleKind | null;
  /** Mask that replaces the role's single visibility bit (see {@link memoryVisibilityMask}). */
  visibilityMask?: number;
  /** Optional kind name. Caller is responsible for resolving "unknown kind"
   *  semantics (the MCP tool throws; the UI returns empty). When provided,
   *  pass the already-validated kind id to scope by FK; otherwise the
   *  default `ne(kindName, UNC_KIND_NAME)` exclusion applies. */
  kindId?: string;
  /** Raw user query — passed through `toOrQuery` to relax space-as-AND. */
  query?: string;
  /**
   * When true AND a query is present, rank by dense embedding similarity
   * (`max(description cosine, best content-chunk cosine)`) instead of the
   * lexical tsquery ranking. Same filters apply in both modes. Read from the
   * project-level `memoryEmbeddingSearch` switch by the callers.
   */
  embeddingSearch?: boolean;
  /**
   * Whether the search also considers content chunks (vs the description alone).
   * Orthogonal to {@link embeddingSearch} — every method×scope combination is
   * valid. When omitted it defaults to the legacy coupling (`embeddingSearch`):
   * embedding mode searched chunks, lexical mode did not, so all pre-existing
   * callers stay byte-identical. Only the chat-transcript search drawer passes
   * an explicit override to preview the other two combinations.
   */
  searchChunks?: boolean;
  /**
   * Description tie-break ε for embedding mode: a head-start added to the
   * description cosine so a genuine description hit wins a near-tie against the
   * structurally-inflated `max(chunkCos)`, and the same threshold that decides
   * whether a hit is "chunk-driven" (and thus carries a snippet). Caller resolves
   * it from `memory_settings.search_resolvedEpsilon`; defaults to
   * {@link DEFAULT_TIE_BREAK_EPSILON} when unset. Ignored in lexical mode.
   */
  epsilon?: number;
  /**
   * Corpus-resolved relevance floor: the p-th percentile of the background
   * rankScore distribution. Rows with `rankScore < floor` are dropped
   * before the result is returned. null/undefined = no floor = byte-identical to
   * pre-floor behavior (cold-start parity). Embedding mode only — ignored in
   * lexical mode.
   */
  floor?: number | null;
  /**
   * Explicit search mode. When set, takes precedence over `embeddingSearch`.
   * When neither `mode` nor `embeddingSearch` is set, defaults to "rrf" (weighted
   * Reciprocal Rank Fusion over title-lexical + chunk-lexical + embedding legs).
   * "embedding" / "lexical" give the pre-RRF single-leg behaviour for backward compat.
   */
  mode?: "rrf" | "embedding" | "lexical";
  /**
   * Per-leg RRF weights `{ title, chunkLexical, embedding }`. Only used
   * when `mode === "rrf"`. Absent → `DEFAULT_RRF_WEIGHTS` (0.25 / 0.6 / 0.45).
   */
  rrfWeights?: { title: number; chunkLexical: number; embedding: number };
  /**
   * RRF k parameter (rank denominator). Only used when `mode === "rrf"`.
   * Absent → `DEFAULT_RRF_K` (10).
   */
  rrfK?: number;
  /**
   * Minimum RRF score floor. Rows with score below this are dropped.
   * null / undefined = no floor. Only used when `mode === "rrf"`.
   */
  rrfFloor?: number | null;
  limit: number;
  skip: number;
}

export type MemoryRoleKind = "manager" | "coordinator" | "worker" | "validator";

export function visibilityBitForRole(roleKind: MemoryRoleKind): number {
  switch (roleKind) {
    case "manager":
      return MEMORY_VISIBILITY_MANAGER;
    case "coordinator":
      return MEMORY_VISIBILITY_COORDINATOR;
    case "worker":
      return MEMORY_VISIBILITY_WORKER;
    case "validator":
      return MEMORY_VISIBILITY_VALIDATOR;
  }
}

/**
 * Visibility mask a role reads and writes memory with. A validator reviews its
 * task's work, so it shares the task's audience: the coordinator's, plus the
 * workers' when the task has non-validator colleagues. Every visibility check is `& mask <> 0`.
 */
export function memoryVisibilityMask(roleKind: MemoryRoleKind, solo: boolean): number {
  if (roleKind !== "validator") return visibilityBitForRole(roleKind);
  return (
    MEMORY_VISIBILITY_VALIDATOR |
    MEMORY_VISIBILITY_COORDINATOR |
    (solo ? 0 : MEMORY_VISIBILITY_WORKER)
  );
}

/**
 * The filter half of a memory search: everything that decides which memories are
 * *eligible*, before any ranking. Shared by {@link searchMemoriesForRole} and
 * {@link rankMemoriesByRrf} so the agent-facing search and the human-facing one
 * cannot drift apart on scope.
 */
export interface MemoryFilterInput {
  visibleStageOwnerIds?: readonly string[];
  /** Project to search inside. */
  projectId: string;
  /**
   * Role kind whose visibility bit gates the result set: the agent-facing
   * behaviour.
   *
   * `null` is the human/UI caller (the memory settings tab): no visibility bit,
   * no `readOnly = false` exclusion. A project member
   * browsing the memory table sees every memory in the project, which is what
   * that table has always shown; only the ranking is shared with the agents.
   */
  roleKind: MemoryRoleKind | null;
  /** Mask that replaces the role's single visibility bit (see {@link memoryVisibilityMask}). */
  visibilityMask?: number;
  /** Optional already-validated kind id; when absent the `unc` kind is excluded. */
  kindId?: string;
}

/**
 * Shared eligibility predicates for every ranking leg and detail fetch.
 */
function buildMemoryFilters(input: MemoryFilterInput): {
  conditions: SQL[];
} {
  const conditions: SQL[] = [
    eq(memories.projectId, input.projectId),
    isNull(memories.migratedToRuleAt),
  ];

  // Role-gated filters. A human caller skips both: the settings table renders
  // read-only memories (with a badge) and manager-only ones alike.
  if (input.roleKind !== null) {
    const visibilityBit = input.visibilityMask ?? visibilityBitForRole(input.roleKind);
    conditions.push(eq(memories.readOnly, false));
    conditions.push(sql`(${memories.visibility} & ${visibilityBit}) <> 0`);
  }

  if (input.kindId) {
    conditions.push(eq(memories.kindId, input.kindId));
  } else {
    conditions.push(ne(memoryKinds.name, UNC_KIND_NAME));
  }

  return { conditions };
}

export interface MemoryRrfRankInput extends MemoryFilterInput {
  /** Raw user query, non-empty; passed through `toOrQuery`. */
  query: string;
  /** Per-leg RRF weights. Absent → {@link DEFAULT_RRF_WEIGHTS}. */
  rrfWeights?: { title: number; chunkLexical: number; embedding: number };
  /** RRF rank denominator. Absent → {@link DEFAULT_RRF_K}. */
  rrfK?: number;
  /** Description tie-break ε for the embedding leg. */
  epsilon?: number;
  /** Fused-score floor; rows below it are dropped. null/undefined = no floor. */
  rrfFloor?: number | null;
}

/** One memory's place in the fused ranking. */
export interface RankedMemory {
  id: string;
  seq: number;
  /** Fused RRF score, `Σ w_leg/(k + rank_leg)`. */
  score: number;
  /** True when the chunk-lexical leg matched; drives snippet attribution. */
  lcMatch: boolean;
}

/**
 * The ranking half of RRF search: the FULL fused result set, floor-filtered and
 * sorted (score DESC, seq ASC), with no paging. Callers page it themselves.
 *
 * Three legs run in parallel against the same filter base:
 *   lt — title lexical (ts_rank over description_vec)
 *   lc — chunk body lexical (ts_rank over memoryChunks.textVec, MAX per memory)
 *   em — embedding (GREATEST(descCos+ε, max chunkCos) — mirrors prod embedding)
 *
 * Robustness: (1) embedOne is tried; on failure qvec=null and the em leg is
 * skipped so RRF degrades gracefully to lt+lc lexical legs. (2) Even when the
 * model is available, the em leg filters to memories that have a real embedding
 * or at least one chunk vector — cold-start memories (NULL embedding + no
 * chunks) all score GREATEST(-1+ε, -1) identically and would rank by seq rather
 * than relevance, polluting the fusion with non-matching memories.
 *
 * `qvec` comes back with the ranking so a caller that also wants snippets can
 * build its detail-fetch expressions without embedding the query twice.
 */
export async function rankMemoriesByRrf(
  db: AppDb,
  input: MemoryRrfRankInput,
  preparedRead?: Awaited<ReturnType<typeof prepareMemoryRead>>,
): Promise<{ ranked: RankedMemory[]; qvec: number[] | null }> {
  const readDbFor =
    preparedRead ?? (await prepareMemoryRead(db, input.projectId, input.visibleStageOwnerIds));
  const { conditions } = buildMemoryFilters(input);

  const w = input.rrfWeights ?? DEFAULT_RRF_WEIGHTS;
  const k = input.rrfK ?? DEFAULT_RRF_K;
  const eps = input.epsilon ?? DEFAULT_TIE_BREAK_EPSILON;
  const wsq = sql`websearch_to_tsquery('english', ${toOrQuery(input.query)})`;
  const pool = RRF_POOL_DEPTH;

  // Attempt to embed the query; on model failure fall back to lt+lc only.
  let qvec: number[] | null = null;
  try {
    qvec = await embedOne(input.query);
  } catch {
    // Embedding model unavailable — RRF degrades to lexical legs (lt + lc).
  }
  const q = qvec !== null ? sql`${toVectorParam(qvec)}::vector` : null;

  const [ltRows, lcRows, emRows] = [
    // lt leg: title lexical — description_vec @@ wsq, ranked by ts_rank
    await readDbFor(db)
      .select({ id: memories.id, seq: memories.seq })
      .from(memories)
      .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
      .where(and(...conditions, sql`${memories.descriptionVec} @@ ${wsq}`))
      .orderBy(sql`ts_rank(${memories.descriptionVec}, ${wsq}) DESC`, sql`${memories.seq} ASC`)
      .limit(pool),

    // lc leg: chunk body lexical — textVec @@ wsq, MAX ts_rank per memory
    await readDbFor(db)
      .select({ id: memoryChunks.memoryId, seq: memories.seq })
      .from(memoryChunks)
      .innerJoin(memories, eq(memoryChunks.memoryId, memories.id))
      .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
      .where(and(...conditions, sql`${memoryChunks.textVec} @@ ${wsq}`))
      .groupBy(memoryChunks.memoryId, memories.seq)
      .orderBy(sql`MAX(ts_rank(${memoryChunks.textVec}, ${wsq})) DESC`, sql`${memories.seq} ASC`)
      .limit(pool),

    // em leg: embedding — only when we have a query vector, and only for
    // memories that have a real embedding or chunk vectors so cold-start
    // members don't inject rank noise into the fusion.
    q !== null
      ? await readDbFor(db)
          .select({ id: memories.id, seq: memories.seq })
          .from(memories)
          .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
          .where(
            and(
              ...conditions,
              sql`(${memories.descriptionEmbedding} IS NOT NULL OR EXISTS (SELECT 1 FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id}))`,
            ),
          )
          .orderBy(
            sql`GREATEST(
              COALESCE(1-(${memories.descriptionEmbedding} <=> ${q}),-1)+${eps},
              COALESCE((SELECT max(1-(mc.vector <=> ${q})) FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id}),-1)
            ) DESC`,
            sql`${memories.seq} ASC`,
          )
          .limit(pool)
      : ([] as { id: string; seq: number }[]),
  ];

  // Build rank maps (1-based)
  const ltMap = new Map(ltRows.map((r, i) => [r.id, i + 1]));
  const lcMap = new Map(lcRows.map((r, i) => [r.id, i + 1]));
  const emMap = new Map(emRows.map((r, i) => [r.id, i + 1]));

  // Seq lookup for stable tiebreak ordering
  const seqById = new Map<string, number>();
  for (const r of [...ltRows, ...lcRows, ...emRows]) seqById.set(r.id, r.seq);

  // Fuse all unique IDs with weighted RRF scores
  const allIds = new Set([...ltMap.keys(), ...lcMap.keys(), ...emMap.keys()]);
  const scored = [...allIds].map((id) => {
    const ltRn = ltMap.get(id);
    const lcRn = lcMap.get(id);
    const emRn = emMap.get(id);
    const score =
      (ltRn !== undefined ? w.title / (k + ltRn) : 0) +
      (lcRn !== undefined ? w.chunkLexical / (k + lcRn) : 0) +
      (emRn !== undefined ? w.embedding / (k + emRn) : 0);
    return { id, score, seq: seqById.get(id) ?? 0, lcMatch: lcRn !== undefined };
  });

  const rrfFloor = input.rrfFloor;
  const filtered = rrfFloor != null ? scored.filter((r) => r.score >= rrfFloor) : scored;

  const ranked = filtered.sort((a, b) => b.score - a.score || a.seq - b.seq);
  return { ranked, qvec };
}

/**
 * Shared filter + ranking implementation behind `memory_search`. Applies:
 *   - `projectId` scope
 *   - `readOnly = false`
 *   - visibility bit derived from `roleKind`
 *   - optional `kindId` (or `kindName != 'unc'` exclusion when omitted)
 *   - optional full-text query via `websearch_to_tsquery`, ranked by `ts_rank`
 *
 * Order is `ts_rank DESC, seq ASC` when a query is present, else `seq ASC`.
 */
export async function searchMemoriesForRole(
  db: AppDb,
  input: MemorySearchInput,
): Promise<MemorySearchResult[]> {
  const readDbFor = await prepareMemoryRead(db, input.projectId, input.visibleStageOwnerIds);
  const { conditions } = buildMemoryFilters(input);

  const query = input.query?.trim() ? input.query : undefined;

  // Effective mode: explicit `mode` wins; otherwise back-compat mapping from the
  // legacy `embeddingSearch` boolean; when neither is set default to "rrf".
  const mode =
    input.mode ??
    (input.embeddingSearch !== undefined
      ? input.embeddingSearch
        ? "embedding"
        : "lexical"
      : "rrf");

  // Scope axis (description-only vs description+chunks) is orthogonal to the
  // method axis (embedding vs lexical). When the caller leaves it unset, fall
  // back to the legacy coupling so existing callers are byte-identical:
  // embedding searched chunks, lexical did not.
  const searchChunks = input.searchChunks ?? input.embeddingSearch ?? false;

  // ── RRF: weighted Reciprocal Rank Fusion ─────────────────────────
  // Ranking lives in `rankMemoriesByRrf` (shared with the human-facing
  // `memory.list` search); this branch pages the fused set and fetches the
  // detail + snippet columns for the page.
  if (query && mode === "rrf") {
    const eps = input.epsilon ?? DEFAULT_TIE_BREAK_EPSILON;
    const { ranked, qvec } = await rankMemoriesByRrf(
      db,
      {
        visibleStageOwnerIds: input.visibleStageOwnerIds,
        projectId: input.projectId,
        roleKind: input.roleKind,
        visibilityMask: input.visibilityMask,
        kindId: input.kindId,
        query,
        rrfWeights: input.rrfWeights,
        rrfK: input.rrfK,
        epsilon: eps,
        rrfFloor: input.rrfFloor,
      },
      readDbFor,
    );
    const wsq = sql`websearch_to_tsquery('english', ${toOrQuery(query)})`;
    const q = qvec !== null ? sql`${toVectorParam(qvec)}::vector` : null;

    // Guard skip/limit against NaN/undefined that can arise when input bypasses
    // Zod validation (e.g. in tests using a bare mock MCP server). In production
    // the MCP SDK always applies Zod defaults before calling the handler, so
    // these are always valid numbers; the guards are purely defensive.
    const safeSkip = Number.isFinite(input.skip) ? input.skip : 0;
    const safeLimitVal = Number.isFinite(input.limit) && input.limit > 0 ? input.limit : Infinity;
    const page = ranked.slice(safeSkip, safeSkip + safeLimitVal);

    if (page.length === 0) return [];

    const pageIds = page.map((r) => r.id);

    // Build conditional column expressions for embedding-based detail fields.
    // When q is null (model unavailable), use sentinel values (-1 / NULL) so
    // the emChunkDriven flag is always false and no snippet is generated.
    const descCosExpr =
      q !== null
        ? sql<number>`COALESCE(1-(${memories.descriptionEmbedding} <=> ${q}),-1)`
        : sql<number>`-1`;
    const chunkCosExpr =
      q !== null
        ? sql<number>`COALESCE((SELECT max(1-(mc.vector <=> ${q})) FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id}),-1)`
        : sql<number>`-1`;
    const emCharStartExpr =
      q !== null
        ? sql<
            number | null
          >`(SELECT mc.char_start FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id} ORDER BY mc.vector <=> ${q}, mc.chunk_index ASC LIMIT 1)`
        : sql<number | null>`NULL`;
    const emCharEndExpr =
      q !== null
        ? sql<
            number | null
          >`(SELECT mc.char_end FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id} ORDER BY mc.vector <=> ${q}, mc.chunk_index ASC LIMIT 1)`
        : sql<number | null>`NULL`;

    // Fetch description + snippet data for the result page in one query
    const detailRows = await readDbFor(db)
      .select({
        id: memories.id,
        seq: memories.seq,
        description: memories.description,
        stageId: readDbFor.stageHeadId,
        kindName: memoryKinds.name,
        content: memories.content,
        // em_chunk_driven: max chunk cos vs desc cos + ε
        descCos: descCosExpr,
        chunkCos: chunkCosExpr,
        // Lexical-chunk span: best matching chunk by ts_rank (for lc-driven hits)
        lcCharStart: sql<
          number | null
        >`(SELECT mc.char_start FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id} AND mc.text_vec @@ ${wsq} ORDER BY ts_rank(mc.text_vec,${wsq}) DESC, mc.chunk_index ASC LIMIT 1)`,
        lcCharEnd: sql<
          number | null
        >`(SELECT mc.char_end FROM ${memoryChunks} mc WHERE mc.memory_id=${memories.id} AND mc.text_vec @@ ${wsq} ORDER BY ts_rank(mc.text_vec,${wsq}) DESC, mc.chunk_index ASC LIMIT 1)`,
        // Embedding argmax span: nearest chunk by cosine (for em-chunk-driven hits)
        emCharStart: emCharStartExpr,
        emCharEnd: emCharEndExpr,
      })
      .from(memories)
      .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
      .where(and(inArray(memories.id, pageIds), isNull(memories.migratedToRuleAt)));

    const detailMap = new Map(detailRows.map((r) => [r.id, r]));

    return page
      .map((p) => {
        const d = detailMap.get(p.id);
        if (!d) return null;
        const emChunkDriven = d.chunkCos > d.descCos + eps;
        let matchedChunk: string | null = null;
        if (p.lcMatch && d.lcCharStart != null && d.lcCharEnd != null) {
          matchedChunk = buildSnippet(d.content, d.lcCharStart, d.lcCharEnd);
        } else if (emChunkDriven && d.emCharStart != null && d.emCharEnd != null) {
          matchedChunk = buildSnippet(d.content, d.emCharStart, d.emCharEnd);
        }
        return {
          seq: d.seq,
          description: d.description,
          kindName: d.kindName,
          matchedChunk,
          staged: d.stageId !== null,
          stageId: d.stageId,
        };
      })
      .filter((r): r is MemorySearchResult => r !== null);
  }

  if (query && mode === "embedding") {
    const eps = input.epsilon ?? DEFAULT_TIE_BREAK_EPSILON;
    const qvec = await embedOne(query);
    const q = sql`${toVectorParam(qvec)}::vector`;
    // Cosine = 1 - (vec <=> qvec); a missing embedding/chunk coalesces to -1 so
    // it sorts last.
    const descCos = sql`COALESCE(1 - (${memories.descriptionEmbedding} <=> ${q}), -1)`;

    if (!searchChunks) {
      // Embedding · description-only: rank purely by the description-embedding
      // cosine. No chunk subquery, no ε head-start, never chunk-driven. The floor
      // (when set) filters on the same descCos that orders the rows.
      if (input.floor != null) conditions.push(sql`${descCos} >= ${input.floor}`);

      const rows = await readDbFor(db)
        .select({
          seq: memories.seq,
          description: memories.description,
          stageId: readDbFor.stageHeadId,
          kindName: memoryKinds.name,
        })
        .from(memories)
        .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
        .where(and(...conditions))
        .orderBy(sql`${descCos} DESC`, sql`${memories.seq} ASC`)
        .limit(input.limit)
        .offset(input.skip);

      return rows.map((r) => ({ ...r, staged: r.stageId !== null, matchedChunk: null }));
    }

    // Embedding · description+chunks: rank each memory by the higher of its
    // description-embedding cosine (given an ε head-start) and its best
    // content-chunk cosine. When `floor` is non-null a rankScore >= floor filter
    // is applied before returning results (null/undefined floor = no filter,
    // cold-start parity).
    const chunkCos = sql`COALESCE((SELECT max(1 - (mc.vector <=> ${q})) FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id}), -1)`;
    // ε head-start on the description side decides BOTH the ordering and whether
    // a hit is "chunk-driven" (chunk out-scored description by more than ε).
    const rankScore = sql`GREATEST((${descCos}) + ${eps}, ${chunkCos})`;
    const chunkDriven = sql<boolean>`(${chunkCos}) > (${descCos}) + ${eps}`;

    if (input.floor != null) conditions.push(sql`${rankScore} >= ${input.floor}`);

    const rows = await readDbFor(db)
      .select({
        seq: memories.seq,
        description: memories.description,
        stageId: readDbFor.stageHeadId,
        kindName: memoryKinds.name,
        content: memories.content,
        chunkDriven,
        // Char span of the argmax chunk — sliced from `content` in JS for the
        // snippet. Two correlated scalar subqueries (no LATERAL); both order
        // identically with a chunk_index tiebreak so the span is deterministic.
        charStart: sql<
          number | null
        >`(SELECT mc.char_start FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id} ORDER BY mc.vector <=> ${q}, mc.chunk_index LIMIT 1)`,
        charEnd: sql<
          number | null
        >`(SELECT mc.char_end FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id} ORDER BY mc.vector <=> ${q}, mc.chunk_index LIMIT 1)`,
      })
      .from(memories)
      .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
      .where(and(...conditions))
      .orderBy(sql`${rankScore} DESC`, sql`${memories.seq} ASC`)
      .limit(input.limit)
      .offset(input.skip);

    return rows.map((r) => ({
      seq: r.seq,
      description: r.description,
      staged: r.stageId !== null,
      stageId: r.stageId,
      kindName: r.kindName,
      matchedChunk:
        r.chunkDriven && r.charStart !== null && r.charEnd !== null
          ? buildSnippet(r.content, r.charStart, r.charEnd)
          : null,
    }));
  }

  // Lexical mode.
  const tsQuery = query ? toOrQuery(query) : null;

  if (tsQuery && searchChunks) {
    // Lexical · description+chunks: a hit matches when the description tsvector
    // OR any content chunk's text matches the query. Chunks carry no stored
    // tsvector (this path is drawer-only, never the agent MCP path), so
    // `to_tsvector` is computed at query time. Rank by the better of the two
    // ts_ranks; a hit is chunk-driven when the best chunk out-ranks the
    // description, in which case it carries the matched-chunk snippet.
    const wsq = sql`websearch_to_tsquery('english', ${tsQuery})`;
    const descRank = sql`COALESCE(ts_rank(${memories.descriptionVec}, ${wsq}), 0)`;
    const chunkRank = sql`COALESCE((SELECT max(ts_rank(to_tsvector('english', mc.text), ${wsq})) FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id} AND to_tsvector('english', mc.text) @@ ${wsq}), 0)`;
    const descMatch = sql`${memories.descriptionVec} @@ ${wsq}`;
    const chunkMatch = sql`EXISTS (SELECT 1 FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id} AND to_tsvector('english', mc.text) @@ ${wsq})`;
    const rankScore = sql`GREATEST(${descRank}, ${chunkRank})`;
    const chunkDriven = sql<boolean>`(${chunkRank}) > (${descRank})`;

    conditions.push(sql`(${descMatch} OR ${chunkMatch})`);

    const rows = await readDbFor(db)
      .select({
        seq: memories.seq,
        description: memories.description,
        stageId: readDbFor.stageHeadId,
        kindName: memoryKinds.name,
        content: memories.content,
        chunkDriven,
        // Best-matching chunk's source span (highest ts_rank, chunk_index tiebreak).
        charStart: sql<
          number | null
        >`(SELECT mc.char_start FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id} AND to_tsvector('english', mc.text) @@ ${wsq} ORDER BY ts_rank(to_tsvector('english', mc.text), ${wsq}) DESC, mc.chunk_index LIMIT 1)`,
        charEnd: sql<
          number | null
        >`(SELECT mc.char_end FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id} AND to_tsvector('english', mc.text) @@ ${wsq} ORDER BY ts_rank(to_tsvector('english', mc.text), ${wsq}) DESC, mc.chunk_index LIMIT 1)`,
      })
      .from(memories)
      .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
      .where(and(...conditions))
      .orderBy(sql`${rankScore} DESC`, sql`${memories.seq} ASC`)
      .limit(input.limit)
      .offset(input.skip);

    return rows.map((r) => ({
      seq: r.seq,
      description: r.description,
      staged: r.stageId !== null,
      stageId: r.stageId,
      kindName: r.kindName,
      matchedChunk:
        r.chunkDriven && r.charStart !== null && r.charEnd !== null
          ? buildSnippet(r.content, r.charStart, r.charEnd)
          : null,
    }));
  }

  // Lexical · description-only.
  if (tsQuery) {
    conditions.push(sql`${memories.descriptionVec} @@ websearch_to_tsquery('english', ${tsQuery})`);
  }
  const orderBy: SQL[] = tsQuery
    ? [
        sql`ts_rank(${memories.descriptionVec}, websearch_to_tsquery('english', ${tsQuery})) DESC`,
        sql`${memories.seq} ASC`,
      ]
    : [sql`${memories.seq} ASC`];

  const rows = await readDbFor(db)
    .select({
      seq: memories.seq,
      description: memories.description,
      stageId: readDbFor.stageHeadId,
      kindName: memoryKinds.name,
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
    .where(and(...conditions))
    .orderBy(...orderBy)
    .limit(input.limit)
    .offset(input.skip);

  // Description-only lexical mode never searches chunks — no match snippet.
  return rows.map((r) => ({ ...r, staged: r.stageId !== null, matchedChunk: null }));
}
