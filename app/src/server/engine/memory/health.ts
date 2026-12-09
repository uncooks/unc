import { prepareMemoryRead } from "./stage-read";
/**
 * Memory health computation for the memory-gardening feature.
 *
 * `computeMemoryHealth` produces one `MemoryHealth` entry per indexable memory
 * (non-unc, readOnly=false) in the project. It derives structural health
 * signals (degree, reads, search hits, nearest duplicate) and derives six
 * boolean flags the coordinator uses during dreaming to curate the memory graph.
 *
 * Call-based metrics (reads, searchHits, lastReadAt) read the project's
 * `memory_calls` over the trailing window of `MEMORY_CALL_RETENTION_FACTOR` ×
 * its task retention (all history when retention is disabled), counting calls
 * on its memories from any task, including tasks deleted by data retention.
 *
 * Flag precedence: when `foundational` is true all other flags are forced false
 * so foundational memories are never surfaced as gardening candidates.
 */
import { and, eq, isNull, lt, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  analyticsArchivedDreams,
  analyticsArchivedTasks,
  events,
  memories,
  memoryChangelog,
  memoryConnections,
  memoryKinds,
  projects,
  tasks,
} from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { resolveMemorySettings } from "@/server/engine/memory/embedding/settings";
import { pctl } from "@/server/engine/memory/embedding/stats";
import { memoryCallSource, memoryCallWindowStart } from "@/server/db/analytics-archive";

// ---------------------------------------------------------------------------
// Exported types
// ---------------------------------------------------------------------------

export interface MemoryHealthFlags {
  orphan: boolean;
  cold: boolean;
  dead: boolean;
  foundational: boolean;
  linkSuggested: boolean;
  mergeReview: boolean;
}

export interface MemoryHealth {
  seq: number;
  id: string;
  degree: number;
  reads: number;
  searchHits: number;
  lastReadAt: Date | null;
  nearestDup: { seq: number; cosine: number } | null;
  linkSuggestedTarget: number | null;
  flags: MemoryHealthFlags;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

export async function computeMemoryHealth(
  db: AppDb,
  projectId: string,
  opts?: { mergePercentile?: number; visibleStageOwnerIds?: readonly string[]; now?: Date },
): Promise<MemoryHealth[]> {
  type RawRow = Record<string, string | number | Date | null>;

  // One visibility probe; every read below rebuilds the overlay on its own handle.
  const readDb = (await prepareMemoryRead(db, projectId, opts?.visibleStageOwnerIds))(db);
  const indexable = and(
    eq(memories.projectId, projectId),
    ne(memoryKinds.name, UNC_KIND_NAME),
    eq(memories.readOnly, false),
    isNull(memories.migratedToRuleAt),
  );

  // ── 1. Load all indexable memories ────────────────────────────────────────
  const memRows = await readDb
    .select({
      id: memories.id,
      seq: memories.seq,
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(indexable)
    .orderBy(memories.seq);

  if (memRows.length === 0) return [];

  const memoryIds = new Set(memRows.map((m) => m.id));
  const seqById = new Map<string, number>(memRows.map((m) => [m.id, m.seq]));

  // Embedded candidates for the nearest-duplicate scan. The `::real[]::vector` round
  // trip detoasts each embedding once into the materialized CTE; comparing the stored
  // (TOAST) column directly would detoast both sides of every one of the N² pairs.
  const candidates = readDb
    .select({
      id: memories.id,
      seq: memories.seq,
      e: sql`${memories.descriptionEmbedding}::real[]::vector`.as("e"),
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(and(indexable, sql`${memories.descriptionEmbedding} IS NOT NULL`));

  // ── 2. Connection-scoped data loads ──────────────────────────────────────────────────
  // Project settings: related.threshold and the memory-call window.
  const projRow = await db
    .select({
      memorySettings: projects.memorySettings,
      taskDataRetentionDays: projects.taskDataRetentionDays,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const now = opts?.now ?? new Date();
  const windowStart = memoryCallWindowStart(projRow[0]?.taskDataRetentionDays ?? null, now);
  const callWindow = windowStart ? { from: windowStart } : {};

  const [connRows, readRows, searchHitRows, nearestDupRows] = [
    // Connections scoped to project (join on fromMemory side covers all in-project edges)
    await readDb
      .select({ fromId: memoryConnections.fromMemory, toId: memoryConnections.toMemory })
      .from(memoryConnections)
      .innerJoin(memories, eq(memories.id, memoryConnections.fromMemory))
      .where(eq(memories.projectId, projectId)),

    // Windowed reads per memory seq (same keying as analytics.memoryPerMemory)
    await db.execute(sql`
      SELECT m.memory_seq AS seq, COUNT(*) AS cnt, MAX(m.created_at) AS last_at
      FROM ${memoryCallSource(projectId, callWindow, now)} m
      WHERE m.tool = 'get_memory' AND m.memory_seq IS NOT NULL
      GROUP BY m.memory_seq
    `),

    // Windowed search hits per memory seq (same keying as analytics.memoryPerMemory)
    await db.execute(sql`
      SELECT hit.seq, COUNT(*) AS cnt
      FROM ${memoryCallSource(projectId, callWindow, now)} m
      CROSS JOIN LATERAL unnest(m.result_seqs) AS hit(seq)
      WHERE m.tool = 'memory_search'
      GROUP BY hit.seq
    `),

    // Nearest other embedded memory per memory, one pass over the materialized
    // candidates. cosine = 1 - pgvector distance (L2-normalised vectors → cosine == dot).
    await db.execute(sql`
      WITH nn_candidates AS MATERIALIZED (${candidates})
      SELECT a.id, a.seq, nn.seq AS nn_seq, 1 - nn.distance AS nn_cosine
      FROM nn_candidates a
      CROSS JOIN LATERAL (
        SELECT b.seq, a.e <=> b.e AS distance FROM nn_candidates b
        WHERE b.id <> a.id ORDER BY distance, b.seq LIMIT 1
      ) nn
    `),
  ];

  // ── 3. Build lookup maps ───────────────────────────────────────────────────
  const toNum = (v: string | number | Date | null | undefined): number => {
    if (v === null || v === undefined) return 0;
    if (v instanceof Date) return v.getTime();
    return typeof v === "number" ? v : Number.parseInt(v, 10) || 0;
  };
  const toDate = (v: string | number | Date | null | undefined): Date | null => {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return v;
    return new Date(v);
  };

  // Degree (in+out) per memory id
  const degreeMap = new Map<string, number>();
  for (const c of connRows) {
    if (memoryIds.has(c.fromId)) {
      degreeMap.set(c.fromId, (degreeMap.get(c.fromId) ?? 0) + 1);
    }
    if (memoryIds.has(c.toId)) {
      degreeMap.set(c.toId, (degreeMap.get(c.toId) ?? 0) + 1);
    }
  }

  // Already-linked pairs as canonical `min,max` seq strings
  const linkedPairs = new Set<string>();
  for (const c of connRows) {
    const seqA = seqById.get(c.fromId);
    const seqB = seqById.get(c.toId);
    if (seqA !== undefined && seqB !== undefined) {
      const lo = Math.min(seqA, seqB);
      const hi = Math.max(seqA, seqB);
      linkedPairs.add(`${String(lo)},${String(hi)}`);
    }
  }

  // Reads + lastReadAt per seq
  const readsBySeq = new Map<number, { cnt: number; lastAt: Date | null }>();
  for (const row of readRows.rows as RawRow[]) {
    const seq = toNum(row.seq);
    readsBySeq.set(seq, { cnt: toNum(row.cnt), lastAt: toDate(row.last_at) });
  }

  // Search hits per seq
  const searchHitsBySeq = new Map<number, number>();
  for (const row of searchHitRows.rows as RawRow[]) {
    searchHitsBySeq.set(toNum(row.seq), toNum(row.cnt));
  }

  // Nearest dup per memory id
  const nearestDupById = new Map<string, { seq: number; cosine: number }>();
  for (const row of nearestDupRows.rows as RawRow[]) {
    const id = String(row.id ?? "");
    const nnSeq = row.nn_seq;
    const nnCosine = row.nn_cosine;
    if (
      id &&
      nnSeq !== null &&
      nnSeq !== undefined &&
      nnCosine !== null &&
      nnCosine !== undefined
    ) {
      nearestDupById.set(id, { seq: toNum(nnSeq), cosine: Number(nnCosine) });
    }
  }

  // Resolve related.threshold from project settings
  const settings = resolveMemorySettings(projRow[0]?.memorySettings);
  const relatedThreshold = settings.related.threshold;

  // Merge-review cutoff: p-th percentile of all nearestDup cosines
  const allNearestCosines = [...nearestDupById.values()].map((v) => v.cosine).sort((a, b) => a - b);
  const mergePercentile = opts?.mergePercentile ?? 99;
  const mergeCutoff = pctl(allNearestCosines, mergePercentile);

  // ── 4. Assemble health rows ────────────────────────────────────────────────
  return memRows.map((m) => {
    const degree = degreeMap.get(m.id) ?? 0;
    const readData = readsBySeq.get(m.seq);
    const reads = readData?.cnt ?? 0;
    const lastReadAt = readData?.lastAt ?? null;
    const searchHits = searchHitsBySeq.get(m.seq) ?? 0;
    const nearestDup = nearestDupById.get(m.id) ?? null;

    // linkSuggested: NN is above the related threshold AND pair not already linked
    let linkSuggested = false;
    let linkSuggestedTarget: number | null = null;
    if (nearestDup !== null && nearestDup.cosine >= relatedThreshold) {
      const lo = Math.min(m.seq, nearestDup.seq);
      const hi = Math.max(m.seq, nearestDup.seq);
      if (!linkedPairs.has(`${String(lo)},${String(hi)}`)) {
        linkSuggested = true;
        linkSuggestedTarget = nearestDup.seq;
      }
    }

    const mergeReview = nearestDup !== null && nearestDup.cosine >= mergeCutoff;
    const orphan = degree === 0;
    const cold = reads <= 2 && searchHits <= 5;
    const dead = orphan && cold && (nearestDup === null || nearestDup.cosine < relatedThreshold);
    const foundational = degree >= 4 || searchHits >= 20;

    const flags: MemoryHealthFlags = foundational
      ? {
          foundational: true,
          orphan: false,
          cold: false,
          dead: false,
          linkSuggested: false,
          mergeReview: false,
        }
      : { orphan, cold, dead, foundational: false, linkSuggested, mergeReview };

    return {
      seq: m.seq,
      id: m.id,
      degree,
      reads,
      searchHits,
      lastReadAt,
      nearestDup,
      linkSuggestedTarget: flags.linkSuggested ? linkSuggestedTarget : null,
      flags,
    };
  });
}

// ---------------------------------------------------------------------------
// Task-changelog helpers (used by loadGardeningCandidates in dream-metrics.ts)
// ---------------------------------------------------------------------------

/**
 * Load project-local seq identities touched by a task before the cutoff.
 * Pending and applied events participate; discarded events do not.
 */
export async function loadTaskTouchedMemoryIds(
  db: AppDb,
  taskId: string,
  before: Date,
): Promise<Set<string>> {
  const rows = await db
    .select({ seq: sql<number | null>`coalesce(${memoryChangelog.seq}, ${memories.seq})` })
    .from(memoryChangelog)
    .leftJoin(memories, eq(memories.id, memoryChangelog.memoryId))
    .where(
      and(
        eq(memoryChangelog.taskId, taskId),
        ne(memoryChangelog.status, "discarded"),
        lt(memoryChangelog.createdAt, before),
      ),
    );
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.seq !== null) ids.add(String(r.seq));
  }
  return ids;
}

/**
 * Count AgentDreamingStarted events for the project with `createdAt < before`,
 * including dreams of tasks deleted by data retention.
 * Used as the rotation index for the dead-memory prune slot.
 */
export async function countProjectDreams(
  db: AppDb,
  projectId: string,
  before: Date,
): Promise<number> {
  const result = await db.execute<{ count: number | string }>(sql`
    SELECT (
      SELECT count(*)
      FROM ${events} e
      INNER JOIN ${tasks} t ON t.id = e.task_id
      WHERE t.project_id = ${projectId}
        AND e.event_type = 'AgentDreamingStarted'
        AND e.created_at < ${before}
    ) + (
      SELECT count(*)
      FROM ${analyticsArchivedDreams} d
      INNER JOIN ${analyticsArchivedTasks} ar ON ar.task_id = d.task_id
      WHERE ar.project_id = ${projectId}
        AND d.created_at < ${before}
    ) AS count
  `);
  return Number(result.rows[0]?.count ?? 0);
}
