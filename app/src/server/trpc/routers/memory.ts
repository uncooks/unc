import { publishProjectChanged } from "@/server/engine/user-signals";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import { assertTrpcMarkdownDiagrams } from "@/server/trpc/markdown-diagrams";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { terminalMemoryRepairPayloadSchema } from "@/server/engine/memory/terminal-repair-contract";
import type {
  TaskMemoryChange,
  TaskMemoryChangeSummary,
  DirectMemoryChange,
  MemoryChangeFields,
} from "@/lib/task-memory-changes";
import type { AppDb } from "@/server/db/client";
import { repairCoordinatorPayloadSchema } from "@/server/engine/memory/repair-coordinator-contract";
import {
  memoryVisibleOwnerTaskIds,
  validatorMemoryScope,
} from "@/server/engine/memory/stage-context";
import { hasMemoryConflictMarkers } from "@/server/engine/memory/write-guards";
import {
  armMemoryGraphWork,
  recordMemoryGraphChunkRemoval,
} from "@/server/scheduler/due-work-producers";
import { TRPCError } from "@trpc/server";
import { isUniqueViolation } from "@/server/db/errors";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  inArray,
  isNull,
  max,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import {
  agents,
  members,
  memories,
  memoryChangelog,
  memoryConnections,
  memoryChunks,
  memoryKinds,
  memoryStages,
  memoryStageContributions,
  projects,
  pendingAgentInputs,
  roles,
  tasks,
  taskEffects,
  isValidVisibility,
  workflows,
  MEMORY_CONTENT_MAX_DEFAULT,
  MEMORY_EMBEDDING_DIM,
  MEMORY_VISIBILITY_ALL,
  MEMORY_VISIBILITY_MANAGER,
} from "@/server/db/schema";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { MAX_PG_INTEGER } from "@/lib/pg-limits";
import { embeddingConfig, ALLOWED_EMBED_MODELS } from "@/server/engine/memory/embedding/config";
import {
  memoryIndexGenerationMatchesSettings,
  memoryWriteSettingsDigest,
  resolveMemorySettings,
} from "@/server/engine/memory/embedding/settings";
import { buildConcepts } from "@/server/engine/memory/embedding/concepts";
import { computeStats, thresholdYield, conceptStats } from "@/server/engine/memory/embedding/stats";
import { reindexProjectBatch } from "@/server/engine/memory/embedding/reindex";
import { buildChunkNeighborGraph } from "@/server/engine/memory/embedding/graph";
import {
  clearChunkGraphRefresh,
  readChunkGraphClaim,
} from "@/server/engine/memory/embedding/graph-refresh";
import { persistSearchCalibration } from "@/server/engine/memory/embedding/epsilon";
import { withDbRetry } from "@/server/db/retry";
import { DEFAULT_TIE_BREAK_EPSILON } from "@/server/engine/memory/embedding/config";
import type { MemorySettings } from "@/server/db/json-types";
import {
  applyMemoryIndex,
  computeMemoryIndexSafe,
  priorChunkTextSet,
} from "@/server/engine/memory/embedding/incremental";
import {
  recaptureRelatedReadSet,
  suggestRelatedForWrite,
  type RelatedSuggestion,
  type SuggestRelatedForWriteInput,
} from "@/server/engine/memory/embedding/related";
import {
  MemoryReferenceSourceChangedError,
  MemoryReferenceSourceNotFoundError,
  writeAndSyncConnections,
} from "@/server/engine/memory/references";
import { rankMemoriesByRrf, searchMemoriesForRole } from "@/server/engine/memory/search";
import { stageDisclosureVisibility } from "@/server/engine/memory/conflict-access";
import { collectProjectMemoryPublication } from "@/server/engine/memory/stage-publication";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import {
  ARCHIVED_RULE_SOURCE_DELETE_ERROR,
  ARCHIVED_RULE_SOURCE_MODIFY_ERROR,
  GLOBAL_READ_ONLY_MEMORY_ERROR,
  isArchivedRuleSource,
} from "@/lib/agent-rules";

async function assertTaskMemoryReadable(
  db: AppDb,
  userId: string,
  input: { projectId: string; taskId: string },
): Promise<void> {
  await getProjectForUser(db, userId, input.projectId);
  const [task] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1);
  if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
}

function taskStageConditions(input: { projectId: string; taskId: string }) {
  return and(
    eq(memoryStages.projectId, input.projectId),
    eq(memoryStages.ownerTaskId, input.taskId),
  );
}

function taskDirectChangeConditions(
  input: { projectId: string; taskId: string },
  owners: readonly string[],
) {
  return and(
    eq(memoryChangelog.projectId, input.projectId),
    eq(memoryChangelog.taskId, input.taskId),
    isNull(memoryChangelog.stageId),
    eq(memoryChangelog.status, "applied"),
    or(isNull(memoryChangelog.stagedGoalTaskId), inArray(memoryChangelog.stagedGoalTaskId, owners)),
  );
}

/** Memory effects whose state or error the task's memory panel reports. */
function loadTaskMemoryEffects(db: AppDb, taskId: string) {
  return db
    .select({
      kind: taskEffects.effectKind,
      state: taskEffects.state,
      payload: taskEffects.payload,
      lastError: taskEffects.lastError,
    })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        inArray(taskEffects.effectKind, [
          "memory_repair_coordinator",
          "terminal_memory_repair",
          "result_document_apply",
        ]),
        inArray(taskEffects.state, ["pending", "leased", "ambiguous", "dead"]),
      ),
    );
}

function managerRepairRequired(effects: readonly { lastError: string | null }[]): boolean {
  return effects.some((effect) => effect.lastError === "Manager repair required");
}

function stageChangeTitle(change: {
  description: string;
  baseDescription: string | null;
  appliedDescription: string | null;
}): string {
  return change.description || (change.baseDescription ?? change.appliedDescription ?? "");
}

function directChangeOp(action: string): DirectMemoryChange["op"] {
  if (action === "memory-created") return "create";
  if (action === "memory-deleted") return "delete";
  return "update";
}

/**
 * Content-only writes record no description. Title them from the live row,
 * then from visible history (the row may be deleted since), then from the
 * task's own staged titles, never filling the recorded before/after fields.
 */
async function titleUntitledChanges(
  db: AppDb,
  projectId: string,
  owners: readonly string[],
  entries: { source: TaskMemoryChange["source"]; seq: number; title: string }[],
): Promise<void> {
  const untitled = [...new Set(entries.filter((entry) => !entry.title).map((entry) => entry.seq))];
  if (untitled.length === 0) return;
  const known = new Map<number, string>();
  const live = await db
    .select({ seq: memories.seq, description: memories.description })
    .from(memories)
    .where(and(eq(memories.projectId, projectId), inArray(memories.seq, untitled)));
  for (const row of live) if (row.description) known.set(row.seq, row.description);
  const missing = untitled.filter((seq) => !known.has(seq));
  if (missing.length > 0) {
    const history = await db
      .select({
        seq: memoryChangelog.seq,
        description: sql<{
          old: string | null;
          new: string | null;
        } | null>`${memoryChangelog.diff} -> 'description'`,
      })
      .from(memoryChangelog)
      .where(
        and(
          eq(memoryChangelog.projectId, projectId),
          inArray(memoryChangelog.seq, missing),
          sql`${memoryChangelog.diff} ? 'description'`,
          or(
            isNull(memoryChangelog.stagedGoalTaskId),
            inArray(memoryChangelog.stagedGoalTaskId, owners),
          ),
        ),
      )
      .orderBy(desc(memoryChangelog.createdAt), desc(memoryChangelog.id));
    for (const row of history) {
      const description = row.description?.new ?? row.description?.old;
      if (row.seq !== null && description && !known.has(row.seq)) known.set(row.seq, description);
    }
  }
  for (const entry of entries)
    if (entry.source === "stage" && entry.title && !known.has(entry.seq))
      known.set(entry.seq, entry.title);
  for (const entry of entries)
    if (!entry.title) entry.title = known.get(entry.seq) ?? `memory://${String(entry.seq)}`;
}

/** Newest first; the namespaced id breaks ties. */
function sortTaskMemoryChanges<T extends { id: string; updatedAt: Date }>(entries: T[]): T[] {
  return entries.sort(
    (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id),
  );
}

/**
 * Shared post-write suggestion step for the tRPC write paths (mirrors the MCP
 * tool's `computeWriteSuggestions`). Returns `[]` when indexing was skipped or
 * nothing changed/qualified.
 */
async function relatedSuggestionsForWrite(
  db: Parameters<typeof suggestRelatedForWrite>[0],
  opts: {
    indexApplied: boolean;
    projectId: string;
    memoryId: string;
    seq: number;
    priorContent: string;
    settings: MemorySettings;
    userId: string;
    expectedSource: HumanMemoryAdviceSourceFact;
  },
): Promise<RelatedSuggestion[]> {
  if (!opts.indexApplied) return [];
  const expectedSettingsDigest = memoryWriteSettingsDigest(opts.settings);
  const before = await captureHumanMemoryAdvice(db, opts);
  if (before?.settingsDigest !== expectedSettingsDigest) return [];
  if (before.sourceToken !== JSON.stringify(opts.expectedSource)) return [];
  if (!memoryIndexGenerationMatchesSettings(before.settings)) return [];
  if (before.sourceChunks.some((chunk) => chunk.vector.length !== MEMORY_EMBEDDING_DIM)) {
    return [];
  }
  const priorTexts = priorChunkTextSet(opts.priorContent, {
    ...embeddingConfig.chunk,
    ...before.settings.chunk,
  });
  const queryVecs = before.sourceChunks
    .filter((chunk) => !priorTexts.has(chunk.text))
    .map((chunk) => chunk.vector);
  if (before.descriptionVector) queryVecs.push(before.descriptionVector);
  if (queryVecs.length === 0) return [];
  const input: SuggestRelatedForWriteInput = {
    ranker: before.settings.related.ranker ?? embeddingConfig.related.ranker,
    projectId: opts.projectId,
    selfMemoryId: opts.memoryId,
    querySeq: opts.seq,
    queryVecs,
    threshold: before.settings.related.threshold,
    maxSuggestions: before.settings.related.maxSuggestions,
    knnK: before.settings.concepts.knnK,
    edgeMin: before.settings.concepts.edgeMin,
    visibilityBit: MEMORY_VISIBILITY_MANAGER,
    excludeSeqs: new Set(before.outgoing.map((edge) => edge.targetSeq)),
  };
  const ranking = await suggestRelatedForWrite(db, input);
  const after = await captureHumanMemoryAdvice(db, opts);
  if (after?.token !== before.token) return [];
  const currentReadSet = await recaptureRelatedReadSet(db, input, ranking.readSet);
  const finalSnapshot = await captureHumanMemoryAdvice(db, opts);
  if (
    finalSnapshot?.token !== before.token ||
    JSON.stringify(currentReadSet) !== JSON.stringify(ranking.readSet) ||
    currentReadSet.eligibleChunks.some((chunk) => chunk.vector.length !== MEMORY_EMBEDDING_DIM)
  ) {
    return [];
  }
  const candidateBySeq = new Map(
    currentReadSet.candidates.map((candidate) => [candidate.seq, candidate]),
  );
  return ranking.suggestions.every((suggestion) => {
    const candidate = candidateBySeq.get(suggestion.memorySeq);
    return (
      candidate?.projectId === opts.projectId &&
      candidate.migratedToRuleAt === null &&
      (candidate.visibility & MEMORY_VISIBILITY_MANAGER) !== 0
    );
  })
    ? ranking.suggestions
    : [];
}

interface HumanMemoryAdviceOptions {
  projectId: string;
  memoryId: string;
  seq: number;
  userId: string;
}

interface HumanMemoryAdviceSourceFact {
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

async function captureHumanMemoryAdvice(
  db: Parameters<typeof suggestRelatedForWrite>[0],
  opts: HumanMemoryAdviceOptions,
): Promise<{
  token: string;
  settings: MemorySettings;
  settingsDigest: string;
  sourceToken: string;
  sourceChunks: { text: string; vector: number[] }[];
  descriptionVector: number[] | null;
  outgoing: { targetSeq: number }[];
} | null> {
  const [project] = await db
    .select({
      membershipId: members.id,
      memorySettings: projects.memorySettings,
    })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, opts.userId)),
    )
    .where(eq(projects.id, opts.projectId))
    .limit(1);
  if (project === undefined) return null;
  const [source] = await db
    .select({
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
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(
      and(
        eq(memories.id, opts.memoryId),
        eq(memories.projectId, opts.projectId),
        eq(memories.seq, opts.seq),
      ),
    )
    .limit(1);
  if (source === undefined) return null;
  const sourceChunks = await db
    .select({
      id: memoryChunks.id,
      memoryId: memoryChunks.memoryId,
      chunkIndex: memoryChunks.chunkIndex,
      kind: memoryChunks.kind,
      text: memoryChunks.text,
      charStart: memoryChunks.charStart,
      charEnd: memoryChunks.charEnd,
      vector: memoryChunks.vector,
      createdAt: memoryChunks.createdAt,
    })
    .from(memoryChunks)
    .where(eq(memoryChunks.memoryId, opts.memoryId))
    .orderBy(memoryChunks.chunkIndex, memoryChunks.id);
  const outgoing = await db
    .select({
      id: memoryConnections.id,
      toMemory: memoryConnections.toMemory,
      targetSeq: memories.seq,
      label: memoryConnections.label,
      position: memoryConnections.position,
      createdAt: memoryConnections.createdAt,
    })
    .from(memoryConnections)
    .innerJoin(memories, eq(memories.id, memoryConnections.toMemory))
    .where(eq(memoryConnections.fromMemory, opts.memoryId))
    .orderBy(memoryConnections.position, memoryConnections.toMemory, memoryConnections.id);
  const settings = resolveMemorySettings(project.memorySettings);
  const settingsDigest = memoryWriteSettingsDigest(settings);
  const [indexedSource] = await db
    .select({ vector: memories.descriptionEmbedding })
    .from(memories)
    .where(eq(memories.id, opts.memoryId));
  return {
    token: JSON.stringify({
      membershipId: project.membershipId,
      source,
      settingsDigest,
      indexedWith: settings.indexedWith,
      descriptionVector: indexedSource?.vector ?? null,
      sourceChunks,
      outgoing,
    }),
    settings,
    descriptionVector: indexedSource?.vector ?? null,
    settingsDigest,
    sourceToken: JSON.stringify(source),
    sourceChunks: sourceChunks.map((chunk) => ({
      text: chunk.text,
      vector: [...chunk.vector],
    })),
    outgoing,
  };
}
import { memoryKindDescriptionSchema } from "@/lib/memory-kind-schema";
import { memoryKindNameSchema } from "@/server/mcp/memory-schemas";
import { getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

/**
 * Everything a single-memory fetch needs, stated. A bare `select()` also ships
 * `descriptionVec` and `descriptionEmbedding` — a tsvector and 384 floats no
 * client reads — and every row click in the settings table now goes through
 * `get`/`getBySeq`.
 */
const MEMORY_DETAIL_COLUMNS = {
  id: memories.id,
  projectId: memories.projectId,
  seq: memories.seq,
  description: memories.description,
  kindId: memories.kindId,
  content: memories.content,
  readOnly: memories.readOnly,
  visibility: memories.visibility,
  createdByAgentId: memories.createdByAgentId,
  createdAt: memories.createdAt,
  updatedAt: memories.updatedAt,
  migratedToRuleAt: memories.migratedToRuleAt,
};

/** Map source-row races to the public memory editor error contract. */
async function mapReferenceWriteError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof MemoryReferenceSourceNotFoundError) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Memory not found" });
    }
    if (err instanceof MemoryReferenceSourceChangedError) {
      throw new TRPCError({ code: "CONFLICT", message: err.message });
    }
    throw err;
  }
}

export const memoryRouter = router({
  /**
   * One page of the settings table. Returns `{ items, total }` — `total` is the
   * unpaged count under the same filters, which is what the pager needs to know
   * how far it can go.
   *
   * **No `content`.** A mature project runs to hundreds of memories, and the
   * bodies are the bulk of every one of them; sending them all to render a
   * table that shows description and kind meant shipping the whole corpus on
   * tab open. The editor fetches the one memory it opens via `memory.get`.
   *
   * **With a query it ranks through RRF**: the same fused ranker the
   * agents get, so the settings tab finds a memory by its body and orders hits
   * the way `memory_search` would. The role filters are bypassed
   * (`roleKind: null`): a member browsing the table still sees read-only,
   * task-scoped and manager-only memories, as this table always has.
   */
  list: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        kindId: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      const listColumns = {
        id: memories.id,
        projectId: memories.projectId,
        seq: memories.seq,
        description: memories.description,
        kindId: memories.kindId,
        readOnly: memories.readOnly,
        visibility: memories.visibility,
        createdByAgentId: memories.createdByAgentId,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
        kindName: memoryKinds.name,
      };

      const query = input.query?.trim() ? input.query : null;

      if (query) {
        const settings = resolveMemorySettings(project.memorySettings);
        const { ranked } = await rankMemoriesByRrf(ctx.db, {
          projectId: input.projectId,
          // Human caller: no visibility bit, no read-only exclusion, no task scope.
          roleKind: null,
          kindId: input.kindId,
          query,
          rrfWeights: settings.search_rrfWeights,
          rrfK: settings.search_rrfK,
          epsilon: settings.search_resolvedEpsilon ?? DEFAULT_TIE_BREAK_EPSILON,
          rrfFloor: settings.search_resolvedRrfFloor,
        });

        // `total` is the size of the FUSED set, not a corpus count: each leg
        // contributes at most `RRF_POOL_DEPTH` (200) rows, so a query matching
        // half the project reports the pool, not the half. Pages are 10 rows
        // and nobody pages to result 600 of a search.
        const total = ranked.length;
        const pageIds = ranked.slice(input.offset, input.offset + input.limit).map((r) => r.id);
        if (pageIds.length === 0) return { items: [], total };

        const rows = await ctx.db
          .select(listColumns)
          .from(memories)
          .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
          .where(inArray(memories.id, pageIds));

        // `inArray` returns rows in whatever order the plan produced; restore
        // the fused ranking.
        const byId = new Map(rows.map((r) => [r.id, r]));
        const items = pageIds
          .map((id) => byId.get(id))
          .filter((r): r is (typeof rows)[number] => r !== undefined);
        return { items, total };
      }

      const conditions = [
        eq(memories.projectId, input.projectId),
        isNull(memories.migratedToRuleAt),
      ];
      if (input.kindId) {
        conditions.push(eq(memories.kindId, input.kindId));
      } else {
        conditions.push(ne(memoryKinds.name, UNC_KIND_NAME));
      }

      const where = and(...conditions);

      const [items, totalRows] = await Promise.all([
        ctx.db
          .select(listColumns)
          .from(memories)
          .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
          .where(where)
          .orderBy(sql`${memories.seq} ASC`)
          .limit(input.limit)
          .offset(input.offset),
        // The join stays: the default branch filters on `memoryKinds.name`, so
        // counting off `memories` alone would count the internal `unc` kind the
        // page itself excludes.
        ctx.db
          .select({ value: count() })
          .from(memories)
          .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
          .where(where),
      ]);

      return { items, total: totalRows[0]?.value ?? 0 };
    }),

  /**
   * Nodes + aggregated directed edges for the mindmap view. Excludes memories
   * whose kind is `unc` (internal plumbing) from both endpoints. Edges aggregate
   * duplicate (from, to) rows via COUNT(*) so the client can encode boldness.
   */
  graph: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      const nodes = await ctx.db
        .select({
          id: memories.id,
          seq: memories.seq,
          description: memories.description,
          kindId: memories.kindId,
          kindName: memoryKinds.name,
          readOnly: memories.readOnly,
        })
        .from(memories)
        .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
        .where(
          and(
            eq(memories.projectId, input.projectId),
            ne(memoryKinds.name, UNC_KIND_NAME),
            isNull(memories.migratedToRuleAt),
          ),
        )
        .orderBy(asc(memories.seq));

      const nodeIds = new Set(nodes.map((n) => n.id));

      const allEdges = await ctx.db
        .select({
          from: memoryConnections.fromMemory,
          to: memoryConnections.toMemory,
          count: sql<number>`count(*)::int`.as("count"),
        })
        .from(memoryConnections)
        .innerJoin(memories, eq(memories.id, memoryConnections.fromMemory))
        .where(eq(memories.projectId, input.projectId))
        .groupBy(memoryConnections.fromMemory, memoryConnections.toMemory);

      // Drop edges touching excluded (unc) memories on either side.
      const edges = allEdges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));

      return { nodes, edges };
    }),

  get: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select(MEMORY_DETAIL_COLUMNS)
        .from(memories)
        .where(eq(memories.id, input.id))
        .limit(1);
      const row = rows[0];
      if (row?.projectId !== input.projectId) {
        return null;
      }
      return row;
    }),

  /**
   * Batched seq → description lookup for the chat transcript. Returns
   * descriptions for the given seqs WITHOUT a kind filter, so `unc`-kind
   * system memories (which agents read) are included. Used to label memory
   * tool-call rows with `#<id> <description>` instead of a generic link.
   */
  descriptionsBySeqs: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        seqs: z.array(z.number().int().positive()).max(500),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (input.seqs.length === 0) return [];
      return ctx.db
        .select({ seq: memories.seq, description: memories.description })
        .from(memories)
        .where(and(eq(memories.projectId, input.projectId), inArray(memories.seq, input.seqs)));
    }),

  getBySeq: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        // Storable range: `memories.seq` is a Postgres `integer` (see task.ts).
        seq: z.number().int().positive().max(MAX_PG_INTEGER),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select(MEMORY_DETAIL_COLUMNS)
        .from(memories)
        .where(and(eq(memories.projectId, input.projectId), eq(memories.seq, input.seq)))
        .limit(1);
      return rows[0] ?? null;
    }),

  /**
   * A staged memory version as an agent reads it: the stage head's fields,
   * conflict marker content while conflicted, disclosure visibility. Any
   * status, so a settled stage still previews what it staged.
   */
  getStage: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), stageId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [stage] = await ctx.db
        .select({
          stageId: memoryStages.id,
          seq: memoryStages.seq,
          op: memoryStages.op,
          status: memoryStages.status,
          description: memoryStages.description,
          content: sql<string>`CASE WHEN ${memoryStages.status} = 'conflict' THEN coalesce(${memoryStages.conflict}->>'markerContent', ${memoryStages.content}) ELSE ${memoryStages.content} END`,
          kindId: memoryStages.kindId,
          visibility: stageDisclosureVisibility(),
          updatedAt: memoryStages.updatedAt,
        })
        .from(memoryStages)
        .where(and(eq(memoryStages.id, input.stageId), eq(memoryStages.projectId, input.projectId)))
        .limit(1);
      return stage ?? null;
    }),

  /**
   * Chat-transcript companion to the MCP `memory_search` tool — returns the
   * exact result set an agent of `agentId` would see right now. Shares the
   * filter + ranking implementation with the MCP tool via
   * `searchMemoriesForRole`. The only divergence is "unknown kind": the MCP
   * tool throws to surface agent typos; here we return an empty set so the
   * UI degrades gracefully.
   */
  searchAsAgent: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        agentId: z.number().int().positive(),
        kind: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional().default(20),
        skip: z.number().int().min(0).optional().default(0),
        // The drawer uses the project's `search_mode`. Keep these inputs so
        // the engine's method/scope axes stay reachable from the API.
        embeddingSearch: z.boolean().optional(),
        searchChunks: z.boolean().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      // Resolve the agent's role kind via tasks + workflows. Only return rows
      // that belong to this project.
      const agentRows = await ctx.db
        .select({
          roleId: agents.roleId,
          taskId: tasks.id,
          taskKind: tasks.kind,
          taskGoalTaskId: tasks.goalTaskId,
          taskProjectId: tasks.projectId,
          coordinatorRoleId: workflows.coordinatorRoleId,
          isValidator: roles.isValidator,
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .leftJoin(workflows, eq(workflows.id, tasks.workflowId))
        .leftJoin(roles, eq(roles.id, agents.roleId))
        .where(eq(agents.id, input.agentId))
        .limit(1);
      const agentRow = agentRows[0];
      if (agentRow?.taskProjectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
      }

      const isManager = await loadAgentManagerAuthority(ctx.db, input.agentId);
      const isCoordinator =
        !isManager &&
        agentRow.coordinatorRoleId !== null &&
        agentRow.coordinatorRoleId === agentRow.roleId;
      const roleKind: "manager" | "coordinator" | "worker" | "validator" = isManager
        ? "manager"
        : isCoordinator
          ? "coordinator"
          : agentRow.isValidator
            ? "validator"
            : "worker";

      let kindId: string | undefined;
      if (input.kind) {
        const kindRows = await ctx.db
          .select({ id: memoryKinds.id })
          .from(memoryKinds)
          .where(and(eq(memoryKinds.projectId, input.projectId), eq(memoryKinds.name, input.kind)))
          .limit(1);
        if (!kindRows[0]) return { memories: [] };
        kindId = kindRows[0].id;
      }

      const projRows = await ctx.db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const settings = resolveMemorySettings(projRows[0]?.memorySettings);

      // The drawer sends no override, so it uses the project's mode (default "rrf").
      const mode =
        input.embeddingSearch !== undefined
          ? input.embeddingSearch
            ? "embedding"
            : "lexical"
          : settings.search_mode;

      const validatorScope =
        roleKind === "validator"
          ? await validatorMemoryScope(ctx.db, {
              projectId: input.projectId,
              agentId: input.agentId,
              taskId: agentRow.taskId,
            })
          : null;
      const rows = await searchMemoriesForRole(ctx.db, {
        projectId: input.projectId,
        roleKind,
        ...(validatorScope ? { visibilityMask: validatorScope.visibilityMask } : {}),
        kindId,
        query: input.query,
        limit: input.limit,
        skip: input.skip,
        mode,
        rrfWeights: settings.search_rrfWeights,
        rrfK: settings.search_rrfK,
        rrfFloor: settings.search_resolvedRrfFloor,
        searchChunks: input.searchChunks,
        epsilon: settings.search_resolvedEpsilon ?? DEFAULT_TIE_BREAK_EPSILON,
        floor: settings.search_resolvedFloor ?? null,
        visibleStageOwnerIds: isManager
          ? []
          : (validatorScope?.ownerTaskIds ??
            (await memoryVisibleOwnerTaskIds(ctx.db, input.projectId, agentRow.taskId))),
      });

      return {
        memories: rows.map((m) => ({
          id: m.seq,
          description: m.description,
          kindName: m.kindName,
          matchedChunk: m.matchedChunk,
          staged: m.staged,
          stageId: m.stageId,
        })),
      };
    }),

  create: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        description: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^\r\n]*$/, "Memory description must be one line"),
        kindId: z.string().min(1),
        content: z.string().min(1),
        readOnly: z.boolean().optional(),
        visibility: z
          .number()
          .int()
          .refine(isValidVisibility, "invalid memory visibility bitmask")
          .optional(),
        createdByAgentId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([
        { field: "content", markdown: normalizeMarkdown(input.content) },
      ]);

      // Validate kindId belongs to project
      const kindRows = await ctx.db
        .select()
        .from(memoryKinds)
        .where(and(eq(memoryKinds.id, input.kindId), eq(memoryKinds.projectId, input.projectId)))
        .limit(1);
      const kindRow = kindRows[0];
      if (!kindRow) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid memory kind" });
      }
      const content = normalizeMarkdown(input.content);
      if (hasMemoryConflictMarkers(content) || hasMemoryConflictMarkers(input.description))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Resolve memory conflict markers before saving",
        });
      if (kindRow.name !== UNC_KIND_NAME && content.length > MEMORY_CONTENT_MAX_DEFAULT) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Memory content exceeds ${String(MEMORY_CONTENT_MAX_DEFAULT)} characters. Remove prose and narration, leave facts, split it into smaller atomic memories if it still doesn't fit.`,
        });
      }

      const visibility = input.visibility ?? MEMORY_VISIBILITY_ALL;

      const id = ulid();
      const now = new Date();
      const readOnly = input.readOnly ?? false;
      if (readOnly && kindRow.name !== UNC_KIND_NAME) {
        throw new TRPCError({ code: "BAD_REQUEST", message: GLOBAL_READ_ONLY_MEMORY_ERROR });
      }

      // Load per-project settings so chunking and embedding use the project's
      // configured model and chunk knobs. Done before inference (cheap SELECT).
      const [projSettingsRow] = await ctx.db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const settings = resolveMemorySettings(projSettingsRow?.memorySettings);

      const index = await computeMemoryIndexSafe(
        {
          content,
          description: input.description,
          kindName: kindRow.name,
          readOnly,
        },
        settings,
        { projectId: input.projectId, memoryId: id },
      );
      let newSeq = 0;
      await mapReferenceWriteError(() =>
        withDbRetry(() =>
          ctx.db.transaction(async (tx) => {
            const [sync] = await writeAndSyncConnections(
              tx,
              [
                {
                  fromMemoryId: id,
                  projectId: input.projectId,
                  content,
                  source: { kind: "new", seq: "next" },
                },
              ],
              async (allocatedSeqs) => {
                const allocatedSeq = allocatedSeqs.get(id);
                if (allocatedSeq === undefined) throw new Error("memory seq was not allocated");
                newSeq = allocatedSeq;
                await tx.insert(memories).values({
                  id,
                  projectId: input.projectId,
                  seq: newSeq,
                  description: input.description,
                  kindId: input.kindId,
                  content,
                  readOnly,
                  visibility,
                  createdByAgentId: input.createdByAgentId ?? null,
                  createdAt: now,
                  updatedAt: now,
                });
              },
              {
                // Lock project policy before source/target rows and the leaf seq counter.
                lockProjectScope: async () => {
                  await lockNormalTaskCreation(tx, input.projectId);
                },
              },
            );
            if (!sync) throw new Error("memory reference sync returned no result");
            if (sync.missing.length > 0) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Unknown memory references: ${sync.missing.map((s) => `memory://${String(s)}`).join(", ")}.`,
              });
            }
            if (index) {
              await applyMemoryIndex(tx, id, index);
            }
            await tx.insert(memoryChangelog).values({
              id: ulid(),
              memoryId: id,
              projectId: input.projectId,
              seq: newSeq,
              status: "applied",
              action: "memory-created",
              rationale: "Memory created in project settings",
              diff: {
                type: "memory",
                description: { old: null, new: input.description },
                content: { old: null, new: content },
              },
            });
          }),
        ),
      );
      if (index) await armMemoryGraphWork(ctx.db, input.projectId);
      const relatedSuggestions = await relatedSuggestionsForWrite(ctx.db, {
        indexApplied: index !== null,
        projectId: input.projectId,
        memoryId: id,
        seq: newSeq,
        priorContent: "",
        settings,
        userId: ctx.session.user.id,
        expectedSource: {
          id,
          projectId: input.projectId,
          seq: newSeq,
          visibility,
          readOnly,
          migratedToRuleAt: null,
          kindId: input.kindId,
          kindName: kindRow.name,
          description: input.description,
          content,
          updatedAt: now,
        },
      });
      const out = await ctx.db.select().from(memories).where(eq(memories.id, id)).limit(1);
      const created = out[0];
      if (!created) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Memory not found after create",
        });
      }
      await publishProjectChanged(ctx.db, input.projectId);
      return { ...created, relatedSuggestions };
    }),

  update: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        id: z.string().min(1),
        description: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^\r\n]*$/, "Memory description must be one line")
          .optional(),
        content: z.string().min(1).optional(),
        readOnly: z.boolean().optional(),
        visibility: z
          .number()
          .int()
          .refine(isValidVisibility, "invalid memory visibility bitmask")
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([
        {
          field: "content",
          markdown: input.content === undefined ? undefined : normalizeMarkdown(input.content),
        },
      ]);
      const rows = await ctx.db
        .select({
          id: memories.id,
          projectId: memories.projectId,
          seq: memories.seq,
          kindId: memories.kindId,
          kindName: memoryKinds.name,
          description: memories.description,
          content: memories.content,
          readOnly: memories.readOnly,
          visibility: memories.visibility,
          migratedToRuleAt: memories.migratedToRuleAt,
          updatedAt: memories.updatedAt,
        })
        .from(memories)
        .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
        .where(eq(memories.id, input.id))
        .limit(1);
      const row = rows[0];
      if (row?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Memory not found" });
      }
      if (isArchivedRuleSource(row)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: ARCHIVED_RULE_SOURCE_MODIFY_ERROR });
      }
      if (input.readOnly === true && !row.readOnly && row.kindName !== UNC_KIND_NAME) {
        throw new TRPCError({ code: "BAD_REQUEST", message: GLOBAL_READ_ONLY_MEMORY_ERROR });
      }

      const content = input.content !== undefined ? normalizeMarkdown(input.content) : undefined;
      if (
        hasMemoryConflictMarkers(content ?? row.content) ||
        hasMemoryConflictMarkers(input.description ?? row.description)
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Resolve memory conflict markers before saving",
        });
      if (
        content !== undefined &&
        row.kindName !== UNC_KIND_NAME &&
        content.length > MEMORY_CONTENT_MAX_DEFAULT
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Memory content exceeds ${String(MEMORY_CONTENT_MAX_DEFAULT)} characters. Remove prose and narration, leave facts, split it into smaller atomic memories if it still doesn't fit.`,
        });
      }
      if (
        input.description === undefined &&
        content === undefined &&
        input.readOnly === undefined &&
        input.visibility === undefined
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No fields to update" });
      }
      const updatedAt = new Date();
      const patch: Partial<typeof memories.$inferInsert> = {
        updatedAt,
      };
      if (input.description !== undefined) {
        patch.description = input.description;
      }
      if (content !== undefined) {
        patch.content = content;
      }
      if (input.readOnly !== undefined) {
        patch.readOnly = input.readOnly;
      }
      if (input.visibility !== undefined) {
        patch.visibility = input.visibility;
      }

      // Re-index when content, description, OR read-only changed (a read-only
      // toggle flips indexability, so chunks must be rebuilt or cleared). Computed
      // before the tx; `null` ⇒ embed failure ⇒ skip (leave the prior index).
      const reindexNeeded =
        content !== undefined || input.description !== undefined || input.readOnly !== undefined;
      const effectiveReadOnly = input.readOnly ?? row.readOnly;

      // Load per-project settings (chunk knobs + embed model) before inference.
      const [projSettingsRowUpdate] = await ctx.db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const settingsUpdate = resolveMemorySettings(projSettingsRowUpdate?.memorySettings);

      const index = reindexNeeded
        ? await computeMemoryIndexSafe(
            {
              content: content ?? row.content,
              description: input.description ?? row.description,
              kindName: row.kindName,
              readOnly: effectiveReadOnly,
            },
            settingsUpdate,
            { projectId: input.projectId, memoryId: input.id },
          )
        : null;

      await mapReferenceWriteError(() =>
        withDbRetry(() =>
          ctx.db.transaction(async (tx) => {
            let priorDescription: string | undefined = row.description;
            if (content !== undefined) {
              const [sync] = await writeAndSyncConnections(
                tx,
                [
                  {
                    fromMemoryId: input.id,
                    projectId: input.projectId,
                    content,
                    source: {
                      kind: "existing",
                      expected: row,
                      authorizeLocked: async (source) => {
                        const [membership] = await tx
                          .select({ userId: members.userId })
                          .from(projects)
                          .innerJoin(
                            members,
                            and(
                              eq(members.organizationId, projects.accountId),
                              eq(members.userId, ctx.session.user.id),
                            ),
                          )
                          .where(eq(projects.id, input.projectId))
                          .limit(1);
                        if (!membership) {
                          throw new TRPCError({ code: "NOT_FOUND", message: "Memory not found" });
                        }
                        if (isArchivedRuleSource(source)) {
                          throw new TRPCError({
                            code: "BAD_REQUEST",
                            message: ARCHIVED_RULE_SOURCE_MODIFY_ERROR,
                          });
                        }
                      },
                    },
                  },
                ],
                async () => {
                  await tx
                    .update(memories)
                    .set({ ...patch, version: sql`${memories.version} + 1` })
                    .where(eq(memories.id, input.id));
                },
              );
              if (!sync) throw new Error("memory reference sync returned no result");
              if (sync.missing.length > 0) {
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `Unknown memory references: ${sync.missing.map((s) => `memory://${String(s)}`).join(", ")}.`,
                });
              }
            } else {
              const [locked] = await tx
                .select({ description: memories.description })
                .from(memories)
                .where(eq(memories.id, input.id))
                .for("update");
              priorDescription = locked?.description;
              await tx
                .update(memories)
                .set({ ...patch, version: sql`${memories.version} + 1` })
                .where(eq(memories.id, input.id));
            }
            if (input.description !== undefined && input.description !== priorDescription)
              collectProjectMemoryPublication(tx, input.projectId);
            if (index) {
              await applyMemoryIndex(tx, input.id, index);
            }
            await tx.insert(memoryChangelog).values({
              id: ulid(),
              memoryId: row.id,
              projectId: input.projectId,
              seq: row.seq,
              status: "applied",
              action: "memory-updated",
              rationale: "Memory updated in project settings",
              diff: {
                type: "memory",
                ...(input.description !== undefined
                  ? { description: { old: row.description, new: input.description } }
                  : {}),
                ...(content !== undefined ? { content: { old: row.content, new: content } } : {}),
              },
            });
          }),
        ),
      );
      if (index) await armMemoryGraphWork(ctx.db, input.projectId);
      const relatedSuggestions = await relatedSuggestionsForWrite(ctx.db, {
        indexApplied: index !== null,
        projectId: input.projectId,
        memoryId: input.id,
        seq: row.seq,
        priorContent: row.content,
        settings: settingsUpdate,
        userId: ctx.session.user.id,
        expectedSource: {
          id: row.id,
          projectId: row.projectId,
          seq: row.seq,
          visibility: input.visibility ?? row.visibility,
          readOnly: input.readOnly ?? row.readOnly,
          migratedToRuleAt: row.migratedToRuleAt,
          kindId: row.kindId,
          kindName: row.kindName,
          description: input.description ?? row.description,
          content: content ?? row.content,
          updatedAt,
        },
      });
      const out = await ctx.db.select().from(memories).where(eq(memories.id, input.id)).limit(1);
      const updatedRow = out[0];
      if (!updatedRow) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Memory not found after update",
        });
      }
      await publishProjectChanged(ctx.db, input.projectId);
      return { ...updatedRow, relatedSuggestions };
    }),

  delete: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db.select().from(memories).where(eq(memories.id, input.id)).limit(1);
      const row = rows[0];
      if (row?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Memory not found" });
      }
      if (isArchivedRuleSource(row)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: ARCHIVED_RULE_SOURCE_DELETE_ERROR });
      }

      await ctx.db.transaction(async (tx) => {
        const [locked] = await tx
          .select()
          .from(memories)
          .where(eq(memories.id, input.id))
          .for("update")
          .limit(1);
        if (!locked || locked.projectId !== input.projectId)
          throw new TRPCError({ code: "NOT_FOUND", message: "Memory not found" });
        if (isArchivedRuleSource(locked))
          throw new TRPCError({ code: "BAD_REQUEST", message: ARCHIVED_RULE_SOURCE_DELETE_ERROR });
        const referencing = await tx
          .selectDistinct({ seq: memories.seq })
          .from(memoryConnections)
          .innerJoin(memories, eq(memories.id, memoryConnections.fromMemory))
          .where(eq(memoryConnections.toMemory, input.id));
        if (referencing.length > 0) {
          const ids = referencing.map((r) => String(r.seq)).join(", ");
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Cannot delete memory ${String(row.seq)}: still referenced by memories [${ids}]. Edit those memories to remove the references first.`,
          });
        }

        await tx.insert(memoryChangelog).values({
          id: ulid(),
          memoryId: row.id,
          projectId: input.projectId,
          seq: row.seq,
          status: "applied",
          action: "memory-deleted",
          rationale: "Memory deleted in project settings",
          diff: {
            type: "memory",
            description: { old: locked.description, new: null },
            content: { old: locked.content, new: null },
            visibility: locked.visibility,
          },
        });

        await recordMemoryGraphChunkRemoval(tx, input.projectId, [input.id]);
        await tx.delete(memories).where(eq(memories.id, input.id));
        collectProjectMemoryPublication(tx, input.projectId);
      });
      await armMemoryGraphWork(ctx.db, input.projectId);
      await publishProjectChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  /* ——— Kinds ——— */

  kinds: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.select().from(memoryKinds).where(eq(memoryKinds.projectId, input.projectId));
    }),

  createKind: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        name: memoryKindNameSchema,
        description: memoryKindDescriptionSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.name === UNC_KIND_NAME) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "'unc' is a reserved kind, managed automatically at project creation.",
        });
      }
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const id = ulid();
      try {
        await ctx.db.insert(memoryKinds).values({
          id,
          projectId: input.projectId,
          name: input.name,
          description: input.description,
        });
      } catch (err) {
        if (err instanceof Error && isUniqueViolation(err)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `A memory kind named '${input.name}' already exists in this project.`,
          });
        }
        throw err;
      }
      const out = await ctx.db.select().from(memoryKinds).where(eq(memoryKinds.id, id)).limit(1);
      await publishProjectChanged(ctx.db, input.projectId);
      return out[0];
    }),

  updateKind: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        id: z.string().min(1),
        description: memoryKindDescriptionSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select()
        .from(memoryKinds)
        .where(eq(memoryKinds.id, input.id))
        .limit(1);
      if (rows[0]?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Kind not found" });
      }
      await ctx.db
        .update(memoryKinds)
        .set({ description: input.description })
        .where(eq(memoryKinds.id, input.id));
      const out = await ctx.db
        .select()
        .from(memoryKinds)
        .where(eq(memoryKinds.id, input.id))
        .limit(1);
      return out[0];
    }),

  deleteKind: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select()
        .from(memoryKinds)
        .where(eq(memoryKinds.id, input.id))
        .limit(1);
      if (rows[0]?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Kind not found" });
      }
      if (rows[0].name === UNC_KIND_NAME) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "'unc' is a reserved kind and cannot be deleted.",
        });
      }
      try {
        await ctx.db.delete(memoryKinds).where(eq(memoryKinds.id, input.id));
      } catch {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Cannot delete kind — memories still reference it. Delete or reassign those memories first.",
        });
      }
      await publishProjectChanged(ctx.db, input.projectId);
      return { ok: true as const };
    }),

  /* ——— Embedding / concept / settings ——— */

  /**
   * Return the project's resolved memory settings (DB-stored merged with defaults).
   */
  getSettings: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [row] = await ctx.db
        .select({
          memorySettings: projects.memorySettings,
          embeddingSearch: projects.memoryEmbeddingSearch,
        })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      return {
        ...resolveMemorySettings(row?.memorySettings),
        embeddingSearch: row?.embeddingSearch ?? false,
      };
    }),

  /**
   * Deep-merge a settings patch into the stored project settings. Clears
   * `indexedWith` when index-affecting settings (model/chunk) change, signalling
   * that a reindex is needed.
   */
  updateSettings: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        related: z
          .object({
            threshold: z.number().min(0.5).max(0.99).optional(),
            maxSuggestions: z.number().int().min(1).max(20).optional(),
            // The UI uses the PageRank default; `cosine` is API-only.
            ranker: z.enum(["cosine", "pagerank"]).optional(),
          })
          .optional(),
        concepts: z
          .object({
            resolution: z.number().min(0.1).max(5).optional(),
            knnK: z.number().int().min(2).max(30).optional(),
            edgeMin: z.number().min(0.5).max(0.99).optional(),
            seed: z.number().int().min(0).optional(),
          })
          .optional(),
        chunk: z
          .object({
            minWords: z.number().int().min(1).max(20).optional(),
            skipKinds: z.array(z.string()).max(MAX_INPUT_IDS).optional(),
            blacklist: z
              .array(z.string())
              .max(MAX_INPUT_IDS)
              .transform((xs) => [...new Set(xs.map((s) => s.trim()).filter(Boolean))])
              .optional(),
          })
          .optional(),
        embed: z
          .object({
            model: z.enum(ALLOWED_EMBED_MODELS).optional(),
          })
          .optional(),
        searchMaxResults: z.number().int().min(1).max(100).optional(),
        searchFloorPercentile: z.number().int().min(1).max(99).optional(),
        searchMode: z.enum(["rrf", "embedding", "lexical"]).optional(),
        searchRrfWeights: z
          .object({
            title: z.number().min(0).max(5).optional(),
            chunkLexical: z.number().min(0).max(5).optional(),
            embedding: z.number().min(0).max(5).optional(),
          })
          .optional(),
        searchRrfK: z.number().int().min(1).max(200).optional(),
        embeddingSearch: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [row] = await ctx.db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const current = resolveMemorySettings(row?.memorySettings);

      // Floor-percentile change: invalidates the cached floor (different percentile
      // of the same background pool) but does not require a reindex.
      const floorPercentileChanged =
        input.searchFloorPercentile !== undefined &&
        input.searchFloorPercentile !== current.search_floorPercentile;

      // RRF weight/k changes: invalidate the cached RRF floor (if one were stored)
      // but do not require a reindex — these are pure query-time parameters.
      const rrfWeightsChanged =
        input.searchRrfWeights !== undefined &&
        ((input.searchRrfWeights.title !== undefined &&
          input.searchRrfWeights.title !== current.search_rrfWeights.title) ||
          (input.searchRrfWeights.chunkLexical !== undefined &&
            input.searchRrfWeights.chunkLexical !== current.search_rrfWeights.chunkLexical) ||
          (input.searchRrfWeights.embedding !== undefined &&
            input.searchRrfWeights.embedding !== current.search_rrfWeights.embedding));
      const rrfKChanged =
        input.searchRrfK !== undefined && input.searchRrfK !== current.search_rrfK;

      // Index-affecting: only flag as changed when the value actually differs —
      // avoids falsely clearing indexedWith when the user "saves" without edits.
      const skipKindsChanged =
        input.chunk?.skipKinds !== undefined &&
        JSON.stringify([...input.chunk.skipKinds].sort()) !==
          JSON.stringify([...current.chunk.skipKinds].sort());
      const blacklistChanged =
        input.chunk?.blacklist !== undefined &&
        JSON.stringify([...input.chunk.blacklist].sort()) !==
          JSON.stringify([...current.chunk.blacklist].sort());
      const indexAffected =
        (input.embed?.model !== undefined && input.embed.model !== current.embed.model) ||
        (input.chunk?.minWords !== undefined && input.chunk.minWords !== current.chunk.minWords) ||
        skipKindsChanged ||
        blacklistChanged;

      const updated: MemorySettings = {
        related: {
          threshold: input.related?.threshold ?? current.related.threshold,
          maxSuggestions: input.related?.maxSuggestions ?? current.related.maxSuggestions,
          ranker: input.related?.ranker ?? current.related.ranker,
        },
        concepts: {
          resolution: input.concepts?.resolution ?? current.concepts.resolution,
          knnK: input.concepts?.knnK ?? current.concepts.knnK,
          edgeMin: input.concepts?.edgeMin ?? current.concepts.edgeMin,
          seed: input.concepts?.seed ?? current.concepts.seed,
        },
        chunk: {
          minWords: input.chunk?.minWords ?? current.chunk.minWords,
          skipKinds: input.chunk?.skipKinds ?? current.chunk.skipKinds,
          blacklist: input.chunk?.blacklist ?? current.chunk.blacklist,
        },
        embed: {
          model: input.embed?.model ?? current.embed.model,
        },
        // Clear indexedWith to signal that a reindex is needed.
        indexedWith: indexAffected ? null : current.indexedWith,
        // The cached tie-break ε is derived from the embeddings; an index-affecting
        // change invalidates it (recomputed on the next reindex, ε₀ until then).
        search_resolvedEpsilon: indexAffected ? null : current.search_resolvedEpsilon,
        // Query-time cap — not index-affecting, so it never clears indexedWith/ε.
        search_maxResults: input.searchMaxResults ?? current.search_maxResults,
        search_floorPercentile: input.searchFloorPercentile ?? current.search_floorPercentile,
        // The floor cache derives from embeddings + percentile; either invalidates
        // it. Recomputed on the next reindex; no floor applied until then.
        search_resolvedFloor:
          indexAffected || floorPercentileChanged ? null : current.search_resolvedFloor,
        // RRF knobs — query-time only, not index-affecting.
        search_mode: input.searchMode ?? current.search_mode,
        search_rrfWeights: {
          title: input.searchRrfWeights?.title ?? current.search_rrfWeights.title,
          chunkLexical:
            input.searchRrfWeights?.chunkLexical ?? current.search_rrfWeights.chunkLexical,
          embedding: input.searchRrfWeights?.embedding ?? current.search_rrfWeights.embedding,
        },
        search_rrfK: input.searchRrfK ?? current.search_rrfK,
        // Cached RRF floor reserved for future calibration; invalidate when weights/k change.
        search_resolvedRrfFloor:
          indexAffected || floorPercentileChanged || rrfWeightsChanged || rrfKChanged
            ? null
            : current.search_resolvedRrfFloor,
      };

      await ctx.db
        .update(projects)
        .set({
          memorySettings: updated,
          memoryEmbeddingSearch: input.embeddingSearch,
        })
        .where(eq(projects.id, input.projectId));
      return { ...updated, embeddingSearch: input.embeddingSearch ?? false };
    }),

  /**
   * Corpus observability stats: pairwise cosine distribution + nearest-neighbour
   * distribution + suggested threshold (NN median) + yield preview.
   */
  embeddingStats: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        /** Preview yield at a specific cosine threshold (defaults to suggestedThreshold). */
        threshold: z.number().min(0).max(1).optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      const [projRow] = await ctx.db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const settings = resolveMemorySettings(projRow?.memorySettings);

      // Load all chunk vectors for the project (indexed memories only).
      const rows = await ctx.db
        .select({
          memoryId: memories.id,
          memorySeq: memories.seq,
          kindName: memoryKinds.name,
          vector: memoryChunks.vector,
        })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
        .where(and(eq(memories.projectId, input.projectId), isNull(memories.migratedToRuleAt)));

      if (rows.length === 0) return null;

      // Build StatsInput: deduplicated memories + aligned chunks/vectors.
      const seenMemories = new Map<string, string>(); // memoryId → kindName
      for (const r of rows) seenMemories.set(r.memoryId, r.kindName);

      const statsInput = {
        memories: [...seenMemories.values()].map((kindName) => ({ kindName })),
        chunks: rows.map((r) => ({ memorySeq: r.memorySeq })),
        vectors: rows.map((r) => r.vector),
      };

      const base = computeStats(statsInput);
      // The configured threshold is a direct cosine now — no percentile resolution.
      const resolvedThreshold = settings.related.threshold;
      const previewThreshold = input.threshold ?? resolvedThreshold;
      const yieldResult = thresholdYield(statsInput, previewThreshold);

      return { ...base, yield: yieldResult, resolvedThreshold };
    }),

  /**
   * Re-embedding freshness AND coverage for a project's memory index, surfaced in
   * the embedding settings UI.
   *
   * `lastEmbeddedAt` = the newest `memory_chunks.created_at` — chunks are
   * re-indexed via delete + insert, so the max created_at is when re-embedding
   * last ran. It catches a TOTAL outage (vs. the 2026-06-13 one where every write
   * skipped re-embedding) but nothing less: a single incremental re-embed on any
   * memory refreshes it, so a corpus that is only partly indexed still reports a
   * recent timestamp.
   *
   * `unindexedMemoryCount` is what catches that case — indexable memories
   * (kind != 'unc', not read-only) with no `description_embedding`. Those are
   * invisible to the embedding leg of `memory_search` and effectively unreachable,
   * and only a full Reindex fixes them: nothing sweeps them up in the background.
   * A non-zero count means the corpus is silently short of what agents can find.
   */
  embeddingStatus: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [row] = await ctx.db
        .select({
          lastEmbeddedAt: max(memoryChunks.createdAt),
          chunkCount: count(memoryChunks.id),
          indexedMemoryCount: countDistinct(memoryChunks.memoryId),
        })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(and(eq(memories.projectId, input.projectId), isNull(memories.migratedToRuleAt)));
      // Coverage: how much of the indexable corpus the embedding index actually
      // covers. Same indexable predicate as `isIndexable` / reindexProject.
      // "Unindexed" mirrors the embedding leg's own eligibility filter in
      // `rankMemoriesByRrf` (embedding OR at least one chunk vector) — a memory
      // failing it contributes to no embedding rank at all and, with a title-only
      // lexical score capped at `w_title/(k+1)`, cannot reach a result page.
      const [cov] = await ctx.db
        .select({
          indexable: count(memories.id),
          unindexed: sql<number>`count(*) FILTER (
            WHERE ${memories.descriptionEmbedding} IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM ${memoryChunks} mc WHERE mc.memory_id = ${memories.id}
              )
          )::int`,
        })
        .from(memories)
        .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
        .where(
          and(
            eq(memories.projectId, input.projectId),
            isNull(memories.migratedToRuleAt),
            eq(memories.readOnly, false),
            ne(memoryKinds.name, UNC_KIND_NAME),
          ),
        );

      return {
        lastEmbeddedAt: row?.lastEmbeddedAt ?? null,
        chunkCount: row?.chunkCount ?? 0,
        indexedMemoryCount: row?.indexedMemoryCount ?? 0,
        indexableMemoryCount: cov?.indexable ?? 0,
        unindexedMemoryCount: cov?.unindexed ?? 0,
      };
    }),

  /**
   * Build the concept graph for a project: kNN graph + Louvain communities.
   * Returns communities (labels + sizes) + nodes + edges for the graph view.
   * CPU-bound; should be called on user demand only (not on every page load).
   */
  concepts: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      const [projRow] = await ctx.db
        .select({ memorySettings: projects.memorySettings })
        .from(projects)
        .where(eq(projects.id, input.projectId))
        .limit(1);
      const settings = resolveMemorySettings(projRow?.memorySettings);

      const rows = await ctx.db
        .select({
          memorySeq: memories.seq,
          memoryDescription: memories.description,
          chunkIndex: memoryChunks.chunkIndex,
          text: memoryChunks.text,
          vector: memoryChunks.vector,
        })
        .from(memoryChunks)
        .innerJoin(memories, eq(memories.id, memoryChunks.memoryId))
        .where(and(eq(memories.projectId, input.projectId), isNull(memories.migratedToRuleAt)))
        .orderBy(asc(memories.seq), asc(memoryChunks.chunkIndex));

      if (rows.length === 0) {
        return {
          communities: [],
          nodes: [],
          edges: [],
          communityEdges: [],
          isolated: 0,
          total: 0,
          stats: conceptStats({
            communities: [],
            nodes: [],
            edges: [],
            communityEdges: [],
            isolated: 0,
            total: 0,
          }),
          descriptionBySeq: {},
        };
      }

      const index = {
        chunks: rows.map((r) => ({
          memorySeq: r.memorySeq,
          chunkIndex: r.chunkIndex,
          text: r.text,
        })),
        vectors: rows.map((r) => r.vector),
      };

      // Build descriptionBySeq from the chunks
      const descriptionBySeq: Record<number, string> = {};
      for (const r of rows) {
        descriptionBySeq[r.memorySeq] = r.memoryDescription;
      }

      const result = buildConcepts(index, settings.concepts, settings.chunk.blacklist);
      return { ...result, stats: conceptStats(result), descriptionBySeq };
    }),

  /**
   * Reindex ONE batch of the project's memories, cursored by `seq`. The UI calls
   * this in a loop (passing back `nextSeq`) until `done` so a large corpus is
   * reindexed incrementally — each batch commits its own progress and no single
   * request runs long enough to time out. Only when the final batch lands do we
   * record what settings the index was built with, so the UI can surface a
   * "reindex needed" badge when settings later drift from `indexedWith`.
   */
  reindex: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        afterSeq: z.number().int().nonnegative().nullish(),
        batchSize: z.number().int().min(1).max(200).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const result = await reindexProjectBatch(ctx.db, input.projectId, {
        afterSeq: input.afterSeq ?? null,
        batchSize: input.batchSize,
      });

      // Only once the whole corpus is consistent: build the materialized kNN
      // graph and record the config the index reflects (drift badge). An abandoned
      // run leaves `indexedWith` untouched, so the badge keeps saying "reindex
      // needed" and the next run repairs the half-state.
      if (result.done) {
        // Capture the pending revision before reading the rebuild corpus.
        const claim = await readChunkGraphClaim(ctx.db, input.projectId);
        // A full reindex rewrites every chunk row, leaving the planner's stats for
        // `memory_chunks` stale; without usable stats the rebuild picks a sort over
        // the nested loop (19.1 s vs 1.2 s under PGlite). `memories` matters too —
        // the lateral's plan hinges on the row estimate for `project_id`, and an
        // unanalyzed `memories` makes the planner guess ~1 row and drop the HNSW
        // index for a bitmap+sort. Outside any transaction.
        await ctx.db.execute(sql`ANALYZE memory_chunks`);
        await ctx.db.execute(sql`ANALYZE memories`);
        // Build the complete chunk graph for non-write PageRank consumers.
        await buildChunkNeighborGraph(ctx.db, input.projectId);
        // Clear only the revision included in this rebuild.
        await clearChunkGraphRefresh(ctx.db, input.projectId, { claim });

        const [projRow] = await ctx.db
          .select({ memorySettings: projects.memorySettings })
          .from(projects)
          .where(eq(projects.id, input.projectId))
          .limit(1);
        const settings = resolveMemorySettings(projRow?.memorySettings);
        const updated: MemorySettings = {
          ...settings,
          indexedWith: {
            minWords: settings.chunk.minWords,
            skipKinds: settings.chunk.skipKinds,
            blacklist: settings.chunk.blacklist,
            model: settings.embed.model,
          },
        };
        await ctx.db
          .update(projects)
          .set({ memorySettings: updated })
          .where(eq(projects.id, input.projectId));

        // Resolve + cache the description tie-break ε and relevance floor from
        // the now-consistent corpus (same proxy-query pass; no model calls).
        // Separate write so the resolver reads the just-written settings;
        // reindex is a rare path.
        await persistSearchCalibration(ctx.db, input.projectId);
      }

      return result;
    }),

  /** The sidebar's view of `taskChanges`: same rows, titles and order, no bodies. */
  taskChangeSummaries: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertTaskMemoryReadable(ctx.db, ctx.session.user.id, input);
      const changes = await ctx.db
        .select({
          id: memoryStages.id,
          seq: memoryStages.seq,
          op: memoryStages.op,
          status: memoryStages.status,
          description: memoryStages.description,
          baseDescription: memoryStages.baseDescription,
          appliedDescription: memoryStages.appliedDescription,
          updatedAt: memoryStages.updatedAt,
        })
        .from(memoryStages)
        .where(taskStageConditions(input))
        .orderBy(desc(memoryStages.updatedAt), desc(memoryStages.id));
      const effects = await loadTaskMemoryEffects(ctx.db, input.taskId);
      const owners = await memoryVisibleOwnerTaskIds(ctx.db, input.projectId, input.taskId);
      const directRows = await ctx.db
        .select({
          id: memoryChangelog.id,
          seq: memoryChangelog.seq,
          action: memoryChangelog.action,
          createdAt: memoryChangelog.createdAt,
          description: sql<{
            old: string | null;
            new: string | null;
          } | null>`${memoryChangelog.diff} -> 'description'`,
        })
        .from(memoryChangelog)
        .where(taskDirectChangeConditions(input, owners));
      const entries: TaskMemoryChangeSummary[] = changes.map((change) => ({
        source: "stage",
        id: `stage:${change.id}`,
        seq: change.seq,
        op: change.op,
        status: change.status,
        title: stageChangeTitle(change),
        updatedAt: change.updatedAt,
      }));
      for (const row of directRows) {
        if (row.seq === null) continue;
        entries.push({
          source: "changelog",
          id: `changelog:${row.id}`,
          seq: row.seq,
          op: directChangeOp(row.action),
          status: "applied",
          title: row.description?.new ?? row.description?.old ?? "",
          updatedAt: row.createdAt,
        });
      }
      await titleUntitledChanges(ctx.db, input.projectId, owners, entries);
      return {
        changes: sortTaskMemoryChanges(entries),
        managerRepairRequired: managerRepairRequired(effects),
      };
    }),

  taskChanges: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertTaskMemoryReadable(ctx.db, ctx.session.user.id, input);
      const changes = await ctx.db
        .select({
          id: memoryStages.id,
          ownerTaskId: memoryStages.ownerTaskId,
          seq: memoryStages.seq,
          cycle: memoryStages.cycle,
          op: memoryStages.op,
          status: memoryStages.status,
          revision: memoryStages.revision,
          description: memoryStages.description,
          content: memoryStages.content,
          kindId: memoryStages.kindId,
          visibility: memoryStages.visibility,
          baseDescription: memoryStages.baseDescription,
          baseContent: memoryStages.baseContent,
          baseKindId: memoryStages.baseKindId,
          baseVisibility: memoryStages.baseVisibility,
          appliedBaseDescription: memoryStages.appliedBaseDescription,
          appliedBaseContent: memoryStages.appliedBaseContent,
          appliedBaseKindId: memoryStages.appliedBaseKindId,
          appliedBaseVisibility: memoryStages.appliedBaseVisibility,
          appliedDescription: memoryStages.appliedDescription,
          appliedContent: memoryStages.appliedContent,
          appliedKindId: memoryStages.appliedKindId,
          appliedVisibility: memoryStages.appliedVisibility,
          appliedVersion: memoryStages.appliedVersion,
          conflict: memoryStages.conflict,
          settleReason: memoryStages.settleReason,
          settledAt: memoryStages.settledAt,
          updatedAt: memoryStages.updatedAt,
        })
        .from(memoryStages)
        .where(taskStageConditions(input))
        .orderBy(desc(memoryStages.updatedAt), desc(memoryStages.id));
      const kinds = await ctx.db
        .select({ id: memoryKinds.id, name: memoryKinds.name })
        .from(memoryKinds)
        .where(eq(memoryKinds.projectId, input.projectId));
      const names = new Map(kinds.map((kind) => [kind.id, kind.name]));
      const contributions =
        changes.length === 0
          ? []
          : await ctx.db
              .selectDistinct({
                stageId: memoryStageContributions.goalStageId,
                taskId: tasks.id,
                number: tasks.number,
                title: tasks.title,
              })
              .from(memoryStageContributions)
              .innerJoin(tasks, eq(tasks.id, memoryStageContributions.originTaskId))
              .where(
                and(
                  inArray(
                    memoryStageContributions.goalStageId,
                    changes.map((change) => change.id),
                  ),
                  eq(tasks.projectId, input.projectId),
                ),
              )
              .orderBy(asc(tasks.number));
      const effects = await loadTaskMemoryEffects(ctx.db, input.taskId);
      const matchesHead = (head: { stageId: string; revision: number }) =>
        changes.some(
          (change) =>
            change.id === head.stageId &&
            change.status === "conflict" &&
            change.revision === head.revision,
        );
      const repairMatches = (payload: typeof taskEffects.$inferSelect.payload) => {
        const parsed = repairCoordinatorPayloadSchema.safeParse(payload);
        return (
          parsed.success &&
          parsed.data.projectId === input.projectId &&
          parsed.data.notice.heads.some(matchesHead)
        );
      };
      const prerequisites = await ctx.db
        .select({
          materialization: pendingAgentInputs.materialization,
          incarnationId: agents.turnIncarnationId,
          executionGeneration: agents.executionGeneration,
        })
        .from(pendingAgentInputs)
        .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId))
        .where(
          and(
            eq(pendingAgentInputs.taskId, input.taskId),
            sql`${pendingAgentInputs.materialization} IS NOT NULL`,
          ),
        );
      const waitingForRuntime =
        effects.some(
          (effect) =>
            (effect.kind === "memory_repair_coordinator" &&
              effect.state !== "dead" &&
              repairMatches(effect.payload)) ||
            (effect.kind === "terminal_memory_repair" &&
              effect.state !== "dead" &&
              effect.lastError !== null &&
              (() => {
                const parsed = terminalMemoryRepairPayloadSchema.safeParse(effect.payload);
                return (
                  parsed.success &&
                  parsed.data.projectId === input.projectId &&
                  parsed.data.heads.some(matchesHead)
                );
              })()),
        ) ||
        prerequisites.some(
          ({ materialization, incarnationId, executionGeneration }) =>
            materialization &&
            materialization.heads.some(matchesHead) &&
            (materialization.status === "materializing" ||
              materialization.incarnationId !== incarnationId ||
              materialization.executionGeneration !== executionGeneration),
        );
      const applicationPayload = z.object({
        memory: z.object({
          ownerTaskId: z.string(),
          manifest: z.array(z.object({ stageId: z.string(), revision: z.number() })),
        }),
      });
      const applying = effects.some((effect) => {
        if (effect.kind !== "result_document_apply" || effect.state === "dead") return false;
        const parsed = applicationPayload.safeParse(effect.payload);
        return (
          parsed.success &&
          parsed.data.memory.ownerTaskId === input.taskId &&
          parsed.data.memory.manifest.length > 0
        );
      });
      const owners = await memoryVisibleOwnerTaskIds(ctx.db, input.projectId, input.taskId);
      const directRows = await ctx.db
        .select()
        .from(memoryChangelog)
        .where(taskDirectChangeConditions(input, owners));
      const directChanges: DirectMemoryChange[] = directRows.flatMap((row) => {
        if (row.seq === null) return [];
        const before: MemoryChangeFields = {};
        const after: MemoryChangeFields = {};
        for (const field of ["description", "content", "kind"] as const) {
          const pair = row.diff?.[field];
          if (pair) {
            before[field] = pair.old;
            after[field] = pair.new;
          }
        }
        return [
          {
            source: "changelog",
            id: `changelog:${row.id}`,
            changelogId: row.id,
            seq: row.seq,
            op: directChangeOp(row.action),
            status: "applied",
            title: after.description ?? before.description ?? "",
            updatedAt: row.createdAt,
            before,
            after,
          },
        ];
      });
      const entries: TaskMemoryChange[] = changes.map((change) => ({
        ...change,
        source: "stage",
        stageId: change.id,
        id: `stage:${change.id}`,
        title: stageChangeTitle(change),
        kindName: names.get(change.kindId) ?? "Deleted kind",
        conflictCurrentKindName: change.conflict?.current
          ? (names.get(change.conflict.current.kindId) ?? "Deleted kind")
          : null,
        baseKindName: change.baseKindId ? (names.get(change.baseKindId) ?? "Deleted kind") : null,
        appliedBaseKindName: change.appliedBaseKindId
          ? (names.get(change.appliedBaseKindId) ?? "Deleted kind")
          : null,
        appliedKindName: change.appliedKindId
          ? (names.get(change.appliedKindId) ?? "Deleted kind")
          : null,
        origins: contributions.filter((origin) => origin.stageId === change.id),
      }));
      entries.push(...directChanges);
      await titleUntitledChanges(ctx.db, input.projectId, owners, entries);
      return {
        waitingForRuntime,
        changes: sortTaskMemoryChanges(entries),
        applying,
        managerRepairRequired: managerRepairRequired(effects),
      };
    }),

  /* ——— Changelog ——— */

  changelog: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          memoryId: z.string().min(1).optional(),
          seq: z.number().int().positive().optional(),
          taskId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(100).optional().default(20),
        })
        .refine(
          (input) => input.memoryId !== undefined || input.seq !== undefined,
          "A memory id or seq is required",
        ),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

      let owners: string[] = [];
      if (input.taskId) {
        const [task] = await ctx.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)));
        if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
        owners = await memoryVisibleOwnerTaskIds(ctx.db, input.projectId, task.id);
      }
      return ctx.db
        .select()
        .from(memoryChangelog)
        .where(
          and(
            input.seq !== undefined
              ? eq(memoryChangelog.seq, input.seq)
              : eq(memoryChangelog.memoryId, input.memoryId ?? ""),
            eq(memoryChangelog.projectId, input.projectId),
            or(
              isNull(memoryChangelog.stagedGoalTaskId),
              inArray(memoryChangelog.stagedGoalTaskId, owners.length ? owners : [""]),
            ),
          ),
        )
        .orderBy(desc(memoryChangelog.createdAt))
        .limit(input.limit);
    }),
});
