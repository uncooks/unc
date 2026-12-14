import { memoryVisibleOwnerTaskIds } from "./stage-context";
import { memoryReadDb } from "./stage-read";
import { and, asc, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { events, memories, memoryKinds } from "@/server/db/schema";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import {
  computeMemoryHealth,
  countProjectDreams,
  loadTaskTouchedMemoryIds,
} from "@/server/engine/memory/health";

/**
 * Pulls zero-result `memory_search` queries from the events journal for the
 * dreaming-phase prompt. Surfaces the agent's "I tried to find something and
 * couldn't" moments so it can improve the relevant memories' descriptions
 * while the task context is still loaded.
 *
 * Scope:
 *   - Worker: `(taskId, agentId)` — only that worker's own searches.
 *   - Coordinator: `(taskId)` — `agentId` omitted; task-wide visibility.
 *
 * Cutoff: `events.createdAt < before`. Caller mints the cutoff timestamp
 * BEFORE writing `agents.dreamingRequestedAt` so the prompt-generation event
 * itself never appears in the result set.
 *
 * Returns dedupe-preserve-first-seen list of query strings. Drops events whose
 * stored `args` is missing the `query` field (kind-only searches) or whose
 * args fail to parse.
 */
export async function loadZeroResultQueries(
  db: AppDb,
  opts: { taskId: string; agentId?: number; after?: Date; before: Date },
): Promise<string[]> {
  const conditions = [
    eq(events.taskId, opts.taskId),
    eq(events.eventType, "McpToolCall"),
    lt(events.createdAt, opts.before),
    sql`${events.payload}->>'tool' = 'memory_search'`,
    // Require `resultSeqs` to be present in the payload — `memory_search`
    // events written before this code shipped don't carry the field at all
    // and must not be retroactively interpreted as zero-result. Then check
    // the array length.
    sql`${events.payload} ? 'resultSeqs'`,
    sql`jsonb_array_length(${events.payload}->'resultSeqs') = 0`,
  ];
  if (opts.agentId !== undefined) {
    conditions.push(eq(events.agentId, opts.agentId));
  }
  if (opts.after !== undefined) {
    conditions.push(gt(events.createdAt, opts.after));
  }

  const rows = await db
    .select({ args: sql<string>`${events.payload}->>'args'` })
    .from(events)
    .where(and(...conditions))
    .orderBy(asc(events.createdAt));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const query = extractQuery(row.args);
    if (query === null) continue;
    if (seen.has(query)) continue;
    seen.add(query);
    out.push(query);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Gardening candidates
// ---------------------------------------------------------------------------

/**
 * A memory that the coordinator should consider acting on during dreaming.
 * `kind` determines the suggested action: "link" → add a connection,
 * "merge" → investigate a possible duplicate, "prune" → consider removing.
 */
export interface GardeningCandidate {
  seq: number;
  description: string;
  kind: "link" | "merge" | "prune";
  targetSeq?: number;
  cosine?: number;
}

/**
 * Derive a short list of gardening candidates for the coordinator's dreaming
 * prompt.
 *
 * Strategy:
 *  1. Task-relevant link/merge candidates: memories touched by this task
 *     (and their nearest-dup neighbors) that carry `linkSuggested` or
 *     `mergeReview` flags.
 *  2. One global rotating prune slot: the dead memory at rotating index
 *     `priorDreamCount % deadCount`, chosen coldest-first. Never starved —
 *     always included before link/merge when present.
 *
 * All event-derived queries honour `createdAt < before`.
 */
export async function loadGardeningCandidates(
  db: AppDb,
  opts: { taskId: string; projectId: string; before: Date; limit?: number },
): Promise<GardeningCandidate[]> {
  const limit = opts.limit ?? 3;
  const owners = await memoryVisibleOwnerTaskIds(db, opts.projectId, opts.taskId);
  const readDb = await memoryReadDb(db, opts.projectId, owners);

  // Load health + memory descriptions in parallel
  const [health, descRows, touchedIds, priorDreamCount] = await Promise.all([
    computeMemoryHealth(db, opts.projectId, { visibleStageOwnerIds: owners }),
    readDb
      .select({ seq: memories.seq, description: memories.description })
      .from(memories)
      .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
      .where(
        and(
          eq(memories.projectId, opts.projectId),
          eq(memories.readOnly, false),
          isNull(memories.migratedToRuleAt),
          ne(memoryKinds.name, UNC_KIND_NAME),
        ),
      ),
    loadTaskTouchedMemoryIds(db, opts.taskId, opts.before),
    countProjectDreams(db, opts.projectId, opts.before),
  ]);

  const descBySeq = new Map(descRows.map((r) => [r.seq, r.description]));
  const healthBySeq = new Map(health.map((h) => [h.seq, h]));

  // ── Prune slot (rotating, prioritised) ────────────────────────────────────
  const deadMemories = health
    .filter((h) => h.flags.dead)
    .sort((a, b) => {
      if (a.reads !== b.reads) return a.reads - b.reads;
      if (a.searchHits !== b.searchHits) return a.searchHits - b.searchHits;
      // lastReadAt asc nulls first
      const atA = a.lastReadAt?.getTime() ?? -Infinity;
      const atB = b.lastReadAt?.getTime() ?? -Infinity;
      if (atA !== atB) return atA - atB;
      return a.seq - b.seq;
    });

  let pruneCandidate: GardeningCandidate | null = null;
  if (deadMemories.length > 0) {
    const idx = priorDreamCount % deadMemories.length;
    const dead = deadMemories[idx];
    if (dead) {
      pruneCandidate = {
        seq: dead.seq,
        description: descBySeq.get(dead.seq) ?? "",
        kind: "prune",
      };
    }
  }

  // ── Task-relevant link/merge candidates ───────────────────────────────────
  // Candidate pool: touched memories + their nearest-dup neighbors
  const candidateSeqs = new Set<number>();
  for (const id of touchedIds) {
    const h = healthBySeq.get(Number(id));
    if (h) {
      candidateSeqs.add(h.seq);
      if (h.nearestDup) candidateSeqs.add(h.nearestDup.seq);
    }
  }

  const emittedSeqs = new Set<number>();
  // Exclude the prune slot's seq from the link/merge pool to avoid double-emitting
  if (pruneCandidate) emittedSeqs.add(pruneCandidate.seq);
  const linkMergeCandidates: GardeningCandidate[] = [];
  for (const seq of candidateSeqs) {
    const h = healthBySeq.get(seq);
    if (!h) continue;
    if (emittedSeqs.has(seq)) continue;
    const description = descBySeq.get(seq) ?? "";

    if (h.flags.linkSuggested && h.linkSuggestedTarget !== null) {
      emittedSeqs.add(seq);
      linkMergeCandidates.push({
        seq,
        description,
        kind: "link",
        targetSeq: h.linkSuggestedTarget,
        cosine: h.nearestDup?.cosine,
      });
    } else if (h.flags.mergeReview && h.nearestDup !== null) {
      emittedSeqs.add(seq);
      linkMergeCandidates.push({
        seq,
        description,
        kind: "merge",
        targetSeq: h.nearestDup.seq,
        cosine: h.nearestDup.cosine,
      });
    }
  }

  // ── Assemble result, prune slot first ─────────────────────────────────────
  const result: GardeningCandidate[] = [];
  if (pruneCandidate) result.push(pruneCandidate);
  for (const c of linkMergeCandidates) {
    if (result.length >= limit) break;
    result.push(c);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Zero-result query loader
// ---------------------------------------------------------------------------

/**
 * `payload->>'args'` returns the JSON-stringified MCP tool input, the same
 * string that the agent sent (see `safeStringify` in register-tools.ts).
 * Parse defensively — malformed JSON yields null and the row is skipped.
 */
function extractQuery(args: string | null): string | null {
  if (!args) return null;
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(args) as JsonValue;
  } catch {
    return null;
  }
  if (!isJsonObject(parsed)) return null;
  const query = parsed.query;
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  return trimmed.length > 0 ? trimmed : null;
}
