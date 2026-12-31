import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import type { MemoryReadLedger, SaveReflectionGate } from "@/server/engine/memory/agent-guards";
import { isManagerKind } from "@/lib/manager-task";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import { hasManagerAuthority } from "@/lib/manager-authority";
import * as invalidationModule from "@/server/engine/results/invalidation";
import { stageDisclosureVisibility } from "@/server/engine/memory/conflict-access";
import { changelogVisibleTo } from "@/server/engine/memory/changelog-lines";
import { parseUncRef } from "@/lib/unc-ref";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { suggestStagedMemoryWrite } from "@/server/engine/memory/stage-advice";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import {
  collectMemoryChangesPublication,
  collectProjectMemoryPublication,
} from "@/server/engine/memory/stage-publication";
import {
  effectiveMemoryInbound,
  findEffectiveMemory,
  writeStagedMemory,
} from "@/server/engine/memory/stage-store";
import type {
  MemoryWriteOperation,
  StagedMemoryWriteInput,
} from "@/server/engine/memory/stage-store";
import {
  isStagingSession,
  memoryVisibleOwnerTaskIds,
  MemoryRoutingChangedError,
  resolveMemoryWriteDestination,
} from "@/server/engine/memory/stage-context";
import {
  assertNoMemoryConflictMarkers,
  memoryVersionSchema,
  sharedMemoryVersion,
} from "@/server/engine/memory/write-guards";
import {
  armMemoryGraphWork,
  recordMemoryGraphChunkRemoval,
} from "@/server/scheduler/due-work-producers";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import type { FrozenResultInvalidationPostcommitCollector } from "@/server/engine/results/invalidation";
import * as z from "zod";
import type { AppDb } from "@/server/db/client";
import {
  memories,
  memoryChangelog,
  memoryStages,
  memoryConnections,
  memoryChunks,
  memoryKinds,
  MEMORY_AUDIENCE_NAMES,
  projects,
  tasks,
  taskStates,
  visibilityFromAudiences,
  MEMORY_CONTENT_MAX_DEFAULT,
  MEMORY_EMBEDDING_DIM,
  MEMORY_VISIBILITY_ALL,
  type MemoryAudience,
  type MemoryChangelogDiff,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { assertMarkdownDiagrams } from "@/server/diagrams/mermaid-check";
import { appendTaskEvent } from "@/server/engine/events";
import {
  embeddingConfig,
  DEFAULT_TIE_BREAK_EPSILON,
} from "@/server/engine/memory/embedding/config";
import {
  memoryIndexGenerationMatchesSettings,
  memoryWriteSettingsDigest,
  resolveMemorySettings,
} from "@/server/engine/memory/embedding/settings";
import type { MemorySearchResultHit, MemorySettings } from "@/server/db/json-types";
import {
  applyMemoryIndex,
  computeMemoryIndexSafe,
  priorChunkTextSet,
  type ComputedIndex,
  type MemoryIndexSource,
} from "@/server/engine/memory/embedding/incremental";
import {
  recaptureRelatedReadSet,
  suggestRelatedForWrite,
  type RelatedReadSet,
  type SuggestRelatedForWriteInput,
} from "@/server/engine/memory/embedding/related";
import { withDbRetry } from "@/server/db/retry";
import {
  MemoryReferenceSourceChangedError,
  MemoryReferenceSourceNotFoundError,
  writeAndSyncConnections,
  type MemoryReferenceSourceSnapshot,
} from "@/server/engine/memory/references";
import { memoryVisibilityMask, searchMemoriesForRole } from "@/server/engine/memory/search";
import { assertNoTaskRefs } from "@/server/engine/memory/task-refs";
import {
  agentFilePathInputSchema,
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import {
  listLinkedProjectsWithMemoryState,
  listMemoryEnabledLinkedProjects,
  MemoryReadScopeError,
  resolveMemoryReadProject,
  resolveMemoryReadProjects,
} from "@/server/engine/memory/read-scope";
import { UNC_KIND_NAME } from "@/server/engine/prompts/unc";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  plainText,
  okJson,
  errText,
  withMcpMeta,
  type RunMemoryMutationTool,
  type RunMutationTool,
  type RunTool,
  type ToolRegistrar,
  unfencedMemoryMutationRunner,
  unfencedPhasedMutationRunner,
  type RunPhasedMutationTool,
  unfencedMutationRunner,
} from "../register-tools";
import {
  ARCHIVED_RULE_SOURCE_DELETE_ERROR,
  ARCHIVED_RULE_SOURCE_MODIFY_ERROR,
  isArchivedRuleSource,
} from "@/lib/agent-rules";

type MemoryWarning = "no_references";

/**
 * Agent-facing related suggestion. Deliberately omits the internal `sim` field:
 * on the default pagerank ranker `sim` is PageRank *mass* (a corpus-size-dependent
 * fraction, not a cosine), which is meaningless to the agent and misreads as a
 * "very low similarity". The result ordering already encodes "most related first",
 * and agents act on the `region` text — so only `{ id, region }` is surfaced
 * (`id` is the memory id, never the internal `seq` wording).
 */
interface AgentRelatedSuggestion {
  id: number;
  region: string;
}

interface MemoryWriteSuggestionPlan {
  indexApplied: boolean;
  settingsDigest: string;
  projectId: string;
  memoryId: string;
  seq: number;
  priorContent: string;
  visibilityBit: number;
  isManager: boolean;
  sessionTaskId: string;
  expectedSource: MemoryReferenceSourceSnapshot;
}

interface MemoryAdviceTaskFact {
  id: string;
  projectId: string;
  kind: string;
  goalTaskId: string | null;
  updatedAt: Date;
}

interface MemoryAdviceChunkFact {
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

interface MemoryAdviceConnectionFact {
  id: string;
  fromMemory: string;
  toMemory: string;
  targetSeq: number;
  label: string | null;
  position: number;
  createdAt: Date;
}

interface MemoryAdviceSnapshot {
  sessionTask: MemoryAdviceTaskFact;
  source: MemoryReferenceSourceSnapshot;
  settings: MemorySettings;
  settingsDigest: string;
  indexedWith: string;
  descriptionVector: number[] | null;
  sourceChunks: MemoryAdviceChunkFact[];
  outgoing: MemoryAdviceConnectionFact[];
}

interface CommittedMemoryWrite<B extends object> {
  base: B;
  versionToken: string;
  warnings: readonly MemoryWarning[] | undefined;
  suggestion: MemoryWriteSuggestionPlan;
}

/**
 * Assemble a write-tool result: the base payload (`{ id }` / `{ ok: true }`)
 * plus the optional `warnings` and related-region `suggestions` arrays, each
 * omitted when empty — same structured-result/union shape the agents already
 * handle for `no_references`. Silence (no `suggestions` key) is correct when
 * nothing clears the threshold.
 */
function writeResult<B extends object>(
  base: B,
  warnings: readonly MemoryWarning[] | undefined,
  suggestions: AgentRelatedSuggestion[],
): B & { warnings?: readonly MemoryWarning[]; suggestions?: AgentRelatedSuggestion[] } {
  return {
    ...base,
    ...(warnings ? { warnings } : {}),
    ...(suggestions.length > 0 ? { suggestions } : {}),
  };
}

/**
 * Shared post-write suggestion step. It reloads the committed source chunks,
 * derives changed regions from those persisted vectors, and fences ranking with
 * exact reads before and after it. Any drift returns silence. Advice runs after
 * commit and never changes the write's atomicity.
 */
async function computeWriteSuggestions(
  db: AppDb,
  opts: MemoryWriteSuggestionPlan,
): Promise<AgentRelatedSuggestion[]> {
  if (!opts.indexApplied) return [];
  const before = await captureMemoryAdviceSnapshot(db, opts);
  if (before?.settingsDigest !== opts.settingsDigest) return [];
  if (!memoryIndexGenerationMatchesSettings(before.settings)) return [];
  if (before.sourceChunks.some((chunk) => chunk.vector.length !== MEMORY_EMBEDDING_DIM)) {
    return [];
  }
  const priorCfg = { ...embeddingConfig.chunk, ...before.settings.chunk };
  const priorTexts = priorChunkTextSet(opts.priorContent, priorCfg);
  const queryVecs = before.sourceChunks
    .filter((chunk) => !priorTexts.has(chunk.text))
    .map((chunk) => chunk.vector);
  if (before.descriptionVector) queryVecs.push(before.descriptionVector);
  if (queryVecs.length === 0) return [];
  const excludeSeqs = new Set(before.outgoing.map((edge) => edge.targetSeq));
  const rankingInput: SuggestRelatedForWriteInput = {
    ranker: before.settings.related.ranker ?? embeddingConfig.related.ranker,
    projectId: opts.projectId,
    selfMemoryId: opts.memoryId,
    querySeq: opts.seq,
    queryVecs,
    threshold: before.settings.related.threshold,
    maxSuggestions: before.settings.related.maxSuggestions,
    knnK: before.settings.concepts.knnK,
    edgeMin: before.settings.concepts.edgeMin,
    visibilityBit: opts.visibilityBit,
    excludeSeqs,
  };
  const ranking = await suggestRelatedForWrite(db, rankingInput);
  const after = await captureMemoryAdviceSnapshot(db, opts);
  if (after === null || !sameMemoryAdviceSnapshot(before, after)) return [];
  const currentReadSet = await recaptureRelatedReadSet(db, rankingInput, ranking.readSet);
  const finalSnapshot = await captureMemoryAdviceSnapshot(db, opts);
  if (
    finalSnapshot === null ||
    !sameMemoryAdviceSnapshot(before, finalSnapshot) ||
    !sameRelatedReadSet(ranking.readSet, currentReadSet) ||
    !suggestionsRemainAuthorized(ranking.suggestions, currentReadSet, opts)
  ) {
    return [];
  }
  // Strip the internal cosine score — the agent sees only memory id + region.
  return ranking.suggestions.map((suggestion) => ({
    id: suggestion.memorySeq,
    region: suggestion.region,
  }));
}

/**
 * The `mem` client reads plain text, which hides the written seq from the
 * McpToolCall event, so the memory ref travels as event metadata instead.
 */
function memClientWriteText(version: string, result: object, seq: number | null) {
  const text = plainText(`version: ${version}\n\n${JSON.stringify(result)}`);
  return seq === null ? text : withMcpMeta(text, { entityRef: { kind: "memory", memoryId: seq } });
}

function memoryWritePostCommit<B extends object>(isMemClient: boolean) {
  return {
    advise: async (rootDb: AppDb, committed: CommittedMemoryWrite<B>) => {
      if (committed.suggestion.indexApplied)
        await armMemoryGraphWork(rootDb, committed.suggestion.projectId);
      return computeWriteSuggestions(rootDb, committed.suggestion);
    },
    present: (committed: CommittedMemoryWrite<B>, advice: AgentRelatedSuggestion[] | null) => {
      const result = writeResult(committed.base, committed.warnings, advice ?? []);
      return isMemClient
        ? memClientWriteText(
            committed.versionToken,
            result,
            "id" in result && typeof result.id === "number" ? result.id : null,
          )
        : result;
    },
  };
}

/** Direct `save_memory` commit outcome when the reflection gate claimed this call. */
const SAVE_REFLECTION = { saveReflection: true } as const;
type SaveReflectionOutcome = typeof SAVE_REFLECTION;
const SAVE_REFLECTION_MESSAGE =
  "First memory write paused for reflection: does this actually deserve to be recorded as durable project knowledge? " +
  "Memories are for timeless, reusable facts — not task notes, obvious code, or one-off details. " +
  "If it genuinely does, run the exact same save again to record it.";

/** Presents a committed reflection claim as the refusal; everything else as a write. */
function saveMemoryPostCommit<B extends object>(isMemClient: boolean) {
  const write = memoryWritePostCommit<B>(isMemClient);
  return {
    advise: async (
      rootDb: AppDb,
      committed: CommittedMemoryWrite<B> | SaveReflectionOutcome,
    ): Promise<AgentRelatedSuggestion[]> =>
      "saveReflection" in committed ? [] : write.advise(rootDb, committed),
    present: (
      committed: CommittedMemoryWrite<B> | SaveReflectionOutcome,
      advice: AgentRelatedSuggestion[] | null,
    ) => {
      if ("saveReflection" in committed) throw new McpToolError(SAVE_REFLECTION_MESSAGE);
      return write.present(committed, advice);
    },
  };
}

/**
 * Exact outgoing `memory_connections` rows plus target seqs. The seqs exclude a
 * write's own references from advice; the full rows fence concurrent edge drift.
 */
async function loadOutgoingReferenceFacts(
  db: AppDb,
  fromMemoryId: string,
): Promise<MemoryAdviceConnectionFact[]> {
  return db
    .select({
      id: memoryConnections.id,
      fromMemory: memoryConnections.fromMemory,
      toMemory: memoryConnections.toMemory,
      targetSeq: memories.seq,
      label: memoryConnections.label,
      position: memoryConnections.position,
      createdAt: memoryConnections.createdAt,
    })
    .from(memoryConnections)
    .innerJoin(memories, eq(memories.id, memoryConnections.toMemory))
    .where(eq(memoryConnections.fromMemory, fromMemoryId))
    .orderBy(memoryConnections.position, memoryConnections.toMemory, memoryConnections.id);
}

/**
 * Returns the warnings array or `undefined` when none apply. Description-term
 * overlap is enforced as a hard `McpToolError` upstream, so it never appears
 * here — only `no_references` remains as a non-fatal signal.
 */
function buildWarnings(opts: { noRefs: boolean }): readonly MemoryWarning[] | undefined {
  const warnings: MemoryWarning[] = [];
  if (opts.noRefs) warnings.push("no_references");
  return warnings.length > 0 ? warnings : undefined;
}

async function resolveMemoryToolReadProjects(
  db: AppDb,
  session: ResolvedMcpSession,
  requestedSlug?: string,
) {
  const scope = {
    hostProjectId: session.projectId,
    accountId: session.accountId,
    projectedProjectId: session.scopeProjectId,
  };
  try {
    return requestedSlug === undefined
      ? await resolveMemoryReadProjects(db, scope)
      : [await resolveMemoryReadProject(db, { ...scope, requestedSlug })];
  } catch (error) {
    if (error instanceof MemoryReadScopeError) throw new McpToolError(error.message);
    throw error;
  }
}

async function enforceMemoryEnabled(
  db: AppDb,
  session: ResolvedMcpSession,
  reads: { id: string; slug: string; projected: boolean }[],
  options: { allowDisabledHost?: boolean } = {},
): Promise<{ id: string; slug: string; projected: boolean }[]> {
  const rows = await db
    .select({ id: projects.id, memoryEnabled: projects.memoryEnabled })
    .from(projects)
    .where(
      inArray(
        projects.id,
        reads.map((read) => read.id),
      ),
    );
  const enabledById = new Map(rows.map((row) => [row.id, row.memoryEnabled]));
  const isDisabled = (id: string) =>
    !(options.allowDisabledHost && id === session.projectId) && enabledById.get(id) === false;
  const primary = reads[0];
  if (primary && isDisabled(primary.id)) {
    if (primary.id === session.projectId) {
      const linked = await listMemoryEnabledLinkedProjects(db, session.projectId);
      const hint =
        linked.length > 0
          ? ` Read a linked project instead: ${linked
              .map((project) => `project "${project.slug}"`)
              .join(", ")} (\`mem --project <slug>\` from the CLI).`
          : "";
      throw new McpToolError(`Memory is off for this project.${hint}`);
    }
    throw new McpToolError(`Memory is off for project "${primary.slug}".`);
  }
  return reads.filter((read, index) => index === 0 || !isDisabled(read.id));
}

function assertMemoryWritable(session: ResolvedMcpSession): void {
  if (!session.memoryEnabled) {
    throw new McpToolError(
      "Memory is off for this project. Turn it on in Project Settings to save, update, patch, or delete memories.",
    );
  }
}

function assertOneLineMemoryDescription(description: string): void {
  if (/[\r\n]/.test(description)) {
    throw new McpToolError("Memory description must be one line");
  }
}

function contentCapError(resulting: number, stored?: number): McpToolError {
  const over = resulting - MEMORY_CONTENT_MAX_DEFAULT;
  const headroom =
    stored === undefined
      ? ""
      : ` (stored: ${String(stored)} chars, ${String(MEMORY_CONTENT_MAX_DEFAULT - stored)} of headroom)`;
  return new McpToolError(
    `Memory content would be ${String(resulting)} chars, ${String(over)} over the ${String(MEMORY_CONTENT_MAX_DEFAULT)} limit${headroom}. Remove prose and narration, leave facts, split it into smaller atomic memories if it still doesn't fit.`,
  );
}

function memoryConflictError(seq: number): McpToolError {
  return new McpToolError(
    `Memory ${String(seq)} changed since you read it. Re-read it and re-apply your edit. Nothing was written.`,
  );
}

async function mapMemoryReferenceSourceError<T>(seq: number, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof MemoryReferenceSourceNotFoundError) {
      throw new McpToolError("memory not found");
    }
    if (error instanceof MemoryReferenceSourceChangedError) {
      throw memoryConflictError(seq);
    }
    throw error;
  }
}

type ResolvedMemoryBySeq = Omit<
  typeof memories.$inferSelect,
  "descriptionVec" | "descriptionEmbedding"
> & { kindName: string; versionToken?: string };

type MemoryTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export const MEMORY_WRITE_SETTINGS_CHANGED_ERROR =
  "Memory settings changed while preparing this write. Retry the memory write.";

interface SaveMemoryPreparation {
  memoryId: string;
  indexSource: MemoryIndexSource;
  settings: MemorySettings;
  settingsDigest: string;
  index: ComputedIndex | null;
}

interface UpdateMemoryPreparation {
  row: ResolvedMemoryBySeq | null;
  indexSource: MemoryIndexSource | null;
  settings: MemorySettings | null;
  settingsDigest: string | null;
  index: ComputedIndex | null;
}

interface PatchMemoryPreparation extends UpdateMemoryPreparation {
  occurrences: number;
}

async function findMemoryBySeq(
  db: AppDb,
  projectId: string,
  seq: number,
  visibilityBit: number,
): Promise<ResolvedMemoryBySeq | undefined> {
  const rows = await db
    .select({
      id: memories.id,
      projectId: memories.projectId,
      seq: memories.seq,
      description: memories.description,
      kindId: memories.kindId,
      content: memories.content,
      version: memories.version,
      readOnly: memories.readOnly,
      visibility: memories.visibility,
      createdByAgentId: memories.createdByAgentId,
      createdAt: memories.createdAt,
      updatedAt: memories.updatedAt,
      migratedToRuleAt: memories.migratedToRuleAt,
      kindName: memoryKinds.name,
    })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(
      and(
        eq(memories.projectId, projectId),
        eq(memories.seq, seq),
        sql`(${memories.visibility} & ${visibilityBit}) <> 0`,
      ),
    )
    .limit(1);
  return rows[0];
}

async function resolveMemoryBySeq(
  db: AppDb,
  projectId: string,
  seq: number,
  visibilityBit: number,
): Promise<ResolvedMemoryBySeq> {
  const row = await findMemoryBySeq(db, projectId, seq, visibilityBit);
  if (!row) throw new McpToolError("memory not found");
  return row;
}

async function resolveKindByName(db: AppDb, projectId: string, kindName: string): Promise<string> {
  const rows = await db
    .select({ id: memoryKinds.id })
    .from(memoryKinds)
    .where(and(eq(memoryKinds.projectId, projectId), eq(memoryKinds.name, kindName)))
    .limit(1);
  if (!rows[0]) throw new McpToolError(`memory kind "${kindName}" not found`);
  return rows[0].id;
}

async function loadMemorySettings(db: AppDb, projectId: string): Promise<MemorySettings> {
  const [row] = await db
    .select({ memorySettings: projects.memorySettings })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return resolveMemorySettings(row?.memorySettings);
}

function sameSuggestionDate(left: Date | null, right: Date | null): boolean {
  return left === null || right === null ? left === right : left.getTime() === right.getTime();
}

function suggestionSourceMatches(
  current: MemoryReferenceSourceSnapshot,
  expected: MemoryReferenceSourceSnapshot,
): boolean {
  return (
    current.id === expected.id &&
    current.projectId === expected.projectId &&
    current.seq === expected.seq &&
    current.visibility === expected.visibility &&
    current.readOnly === expected.readOnly &&
    sameSuggestionDate(current.migratedToRuleAt, expected.migratedToRuleAt) &&
    current.kindId === expected.kindId &&
    current.kindName === expected.kindName &&
    current.description === expected.description &&
    current.content === expected.content &&
    current.updatedAt.getTime() === expected.updatedAt.getTime()
  );
}

function sameMemoryAdviceFact<T>(left: T, right: T): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameRelatedReadSet(left: RelatedReadSet, right: RelatedReadSet): boolean {
  return sameMemoryAdviceFact(left, right);
}

function sameMemoryAdviceSnapshot(
  left: MemoryAdviceSnapshot,
  right: MemoryAdviceSnapshot,
): boolean {
  return (
    left.settingsDigest === right.settingsDigest &&
    left.indexedWith === right.indexedWith &&
    sameMemoryAdviceFact(left.descriptionVector, right.descriptionVector) &&
    suggestionSourceMatches(left.source, right.source) &&
    sameMemoryAdviceFact(left.sessionTask, right.sessionTask) &&
    sameMemoryAdviceFact(left.sourceChunks, right.sourceChunks) &&
    sameMemoryAdviceFact(left.outgoing, right.outgoing)
  );
}

function suggestionsRemainAuthorized(
  suggestions: readonly { memorySeq: number }[],
  readSet: RelatedReadSet,
  plan: MemoryWriteSuggestionPlan,
): boolean {
  if (readSet.eligibleChunks.some((chunk) => chunk.vector.length !== MEMORY_EMBEDDING_DIM)) {
    return false;
  }
  const candidateBySeq = new Map(readSet.candidates.map((candidate) => [candidate.seq, candidate]));
  return suggestions.every((suggestion) => {
    const candidate = candidateBySeq.get(suggestion.memorySeq);
    return (
      candidate?.projectId === plan.projectId &&
      candidate.migratedToRuleAt === null &&
      (candidate.visibility & plan.visibilityBit) !== 0
    );
  });
}

async function captureMemoryAdviceSnapshot(
  db: AppDb,
  plan: MemoryWriteSuggestionPlan,
): Promise<MemoryAdviceSnapshot | null> {
  const [sessionTask] = await db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      kind: tasks.kind,
      goalTaskId: tasks.goalTaskId,
      updatedAt: tasks.updatedAt,
    })
    .from(tasks)
    .where(and(eq(tasks.id, plan.sessionTaskId), eq(tasks.projectId, plan.projectId)))
    .limit(1);
  if (sessionTask === undefined) return null;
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
        eq(memories.id, plan.memoryId),
        eq(memories.projectId, plan.projectId),
        eq(memories.seq, plan.seq),
      ),
    )
    .limit(1);
  if (source === undefined || !suggestionSourceMatches(source, plan.expectedSource)) {
    return null;
  }
  if ((source.visibility & plan.visibilityBit) === 0) return null;
  const settings = await loadMemorySettings(db, plan.projectId);
  const settingsDigest = memoryWriteSettingsDigest(settings);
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
    .where(eq(memoryChunks.memoryId, plan.memoryId))
    .orderBy(memoryChunks.chunkIndex, memoryChunks.id);
  const outgoing = await loadOutgoingReferenceFacts(db, plan.memoryId);
  const [indexedSource] = await db
    .select({ vector: memories.descriptionEmbedding })
    .from(memories)
    .where(eq(memories.id, plan.memoryId));
  return {
    sessionTask,
    source,
    settings,
    settingsDigest,
    indexedWith: JSON.stringify(settings.indexedWith),
    descriptionVector: indexedSource?.vector ?? null,
    sourceChunks: sourceChunks.map((chunk) => ({
      ...chunk,
      vector: [...chunk.vector],
    })),
    outgoing,
  };
}

/**
 * Memory writes lock the project NO KEY UPDATE in the normal-work batch, the
 * mode `lockAndValidateMemoryWriteSettings` re-locks it in. A FOR SHARE batch
 * upgraded there would deadlock two writers of one project.
 */
const MEMORY_WRITE_PROJECT_LOCK = { projectRowLock: "no key update" } as const;

/**
 * Project lock for `writeAndSyncConnections`: taken before any task or memory
 * row, so runtime and client-MCP memory writes
 * share the project-first order of quota policy and the runtime memory fence.
 */
function memoryWriteProjectScopeLock(
  tx: MemoryTx,
  projectId: string,
  expectedDigest: string,
): () => Promise<void> {
  return async () => {
    await lockAndValidateMemoryWriteSettings(tx, projectId, expectedDigest);
  };
}

/**
 * NO KEY UPDATE serializes memory writes against settings writers and other
 * memory writes, and lets FK KEY SHARE checks (counter and serial rechecks,
 * task and event inserts) pass.
 */
export async function lockAndValidateMemoryWriteSettings(
  tx: MemoryTx,
  projectId: string,
  expectedDigest: string,
): Promise<MemorySettings> {
  const [row] = await tx
    .select({ memorySettings: projects.memorySettings })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("no key update")
    .limit(1);
  if (row === undefined) {
    throw new McpToolError(MEMORY_WRITE_SETTINGS_CHANGED_ERROR);
  }
  const settings = resolveMemorySettings(row.memorySettings);
  if (memoryWriteSettingsDigest(settings) !== expectedDigest) {
    throw new McpToolError(MEMORY_WRITE_SETTINGS_CHANGED_ERROR);
  }
  return settings;
}

/**
 * Write one memory transcript artifact from a handler that may already own its
 * transaction.
 *
 * Every runtime-authenticated MCP session takes the mutation fence, which runs
 * these handlers inside `db.transaction`. `insertArtifact` then sees a
 * caller-owned transaction and requires an ownership reservation, so take one:
 * the fence already holds this task's row, and the reservation claims the
 * project card cursor and the artifact serial. The nested `transaction` call is
 * a savepoint under the fence and a real transaction on the root handle, which
 * is what the `mem` CLI over a PAT and the direct-registration tests use.
 */
async function insertMemoryArtifact(
  db: AppDb,
  session: ResolvedMcpSession,
  resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector,
  values: Parameters<typeof insertArtifact>[1],
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockNormalTaskCreation(tx, session.projectId);
    const reservation = await reserveArtifactInsert(tx, {
      projectId: session.projectId,
      taskId: session.taskId,
    });
    await insertArtifact(tx, values, { reservation, resultInvalidationPostcommit });
  });
}

/**
 * Run one memory tool and flush the frozen-Result invalidation its transcript
 * artifact may have committed. The artifact insert owns a transaction, so it can
 * only hand that work back through the collector. A failed tool rolled its
 * transaction back and flushes nothing.
 */
async function withMemoryArtifactInvalidationFlush(
  db: AppDb,
  run: (
    resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector,
  ) => Promise<Awaited<ReturnType<RunTool>>>,
): Promise<Awaited<ReturnType<RunTool>>> {
  const resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector = [];
  const result = await run(resultInvalidationPostcommit);
  if (!("isError" in result) && resultInvalidationPostcommit.length > 0) {
    await invalidationModule.flushFrozenResultInvalidationPostcommit(
      db,
      resultInvalidationPostcommit,
    );
  }
  return result;
}

export function registerMemoryTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  /** Worker get-before-write evidence; production passes `agentMemoryReadLedger`. */
  loadedMemoryIds: MemoryReadLedger = new Set<string>(),
  /**
   * First-`save_memory` reflection gate (`agentSaveReflectionGate`). When
   * omitted the gate is inert — direct test callers stay unaffected unless
   * they opt in.
   */
  saveReflected?: SaveReflectionGate,
  isMemClient = false,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
  runMemoryMutationTool: RunMemoryMutationTool = unfencedMemoryMutationRunner(db, runTool),
  runPhasedMutationTool: RunPhasedMutationTool = unfencedPhasedMutationRunner(db, runTool),
): void {
  const isManager = hasManagerAuthority(session);
  const isCoordinator = session.role === "coordinator";
  const roleKind: "manager" | "coordinator" | "worker" | "validator" = isManager
    ? "manager"
    : isCoordinator
      ? "coordinator"
      : session.isValidator
        ? "validator"
        : "worker";
  // Visibility mask for the calling agent type. The DB-level invariant guarantees
  // every memory has the manager bit set, so manager queries always pass the
  // visibility filter — no special-case branch needed in code. A validator
  // reads with its task's audience.
  const visibilityBit =
    session.memoryVisibilityMask ?? memoryVisibilityMask(roleKind, session.solo);
  if (isManager) {
    server.registerTool(
      "repair_memory_conflict",
      {
        description:
          "Repair an original task-owned restricted memory conflict as its authorized project manager. List the conflicts, get each memory, then resolve with the returned exact stage and destination versions and the merged content. This cannot widen visibility. Do not create a Result or merge for this repair; the original repair owner publishes or resumes its Result flow.",
        inputSchema: {
          action: z.enum(["list", "get", "resolve"]),
          task: z.string(),
          memory: z.number().int().positive().optional(),
          stage_version: z.string().optional(),
          destination_version: z.string().optional(),
          content: z.string().optional(),
          description: z.string().optional(),
        },
      },
      async (input) =>
        runPhasedMutationTool("repair_memory_conflict", input, async (db) => {
          // Preparation stays socket-free; writeStagedMemory owns the commit's runtime-generation fence.
          if (!hasManagerAuthority(session))
            throw new McpToolError(
              `Memory conflict repair requires a manager session (role: ${session.role}, task kind: ${session.taskKind})`,
            );
          if (!(await loadAgentManagerAuthority(db, session.agentId)))
            throw new McpToolError("Memory conflict repair requires current manager authority");
          const ref = parseUncRef(input.task);
          if (ref?.kind !== "task" || ref.projectSlug !== session.projectSlug)
            throw new McpToolError("Task not found");
          const [owner] = await db
            .select({ id: tasks.id, kind: tasks.kind, cycle: taskStates.cycle })
            .from(tasks)
            .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
            .where(and(eq(tasks.projectId, session.projectId), eq(tasks.number, ref.taskNumber)))
            .limit(1);
          if (!owner || isManagerKind(owner)) throw new McpToolError("Task not found");
          const owners = await memoryVisibleOwnerTaskIds(db, session.projectId, owner.id);
          if (input.action === "list") {
            const heads = await db
              .select({
                seq: memoryStages.seq,
                version: sql<string>`'s' || ${memoryStages.id} || '.' || ${memoryStages.revision}`,
              })
              .from(memoryStages)
              .where(
                and(
                  eq(memoryStages.projectId, session.projectId),
                  eq(memoryStages.ownerTaskId, owner.id),
                  eq(memoryStages.status, "conflict"),
                ),
              );
            return { heads };
          }
          if (!input.memory) throw new McpToolError("memory is required");
          const head = await findEffectiveMemory(
            db,
            session.projectId,
            input.memory,
            owners,
            visibilityBit,
          );
          if (!head?.conflict || head.stageId === null)
            throw new McpToolError("Memory conflict not found");
          const current = await findEffectiveMemory(
            db,
            session.projectId,
            input.memory,
            owners.filter((id) => id !== owner.id),
            visibilityBit,
          );
          if (input.action === "get")
            return withMcpMeta(
              {
                memory: input.memory,
                stage_version: head.versionToken,
                destination_version: current?.versionToken ?? "none",
                content: head.content,
                description: head.description,
                current: current
                  ? {
                      content: current.content,
                      description: current.description,
                      visibility: current.visibility,
                    }
                  : null,
              },
              {
                rowTarget: {
                  name: head.description,
                  memory: { seq: input.memory, stageId: head.stageId },
                },
              },
            );
          if (!input.stage_version || !input.destination_version || input.content === undefined)
            throw new McpToolError(
              "resolve requires stage_version, destination_version and content",
            );
          const repaired = await writeStagedMemory(
            db,
            session,
            {
              kind: "stage",
              ownerTaskId: owner.id,
              goalTaskId: owners[1] ?? (owner.kind === "goal" ? owner.id : null),
              cycle: owner.cycle,
              visibleOwnerTaskIds: owners,
            },
            "update_memory",
            {
              id: input.memory,
              version: input.stage_version,
              content: input.content,
              description: input.description ?? current?.description ?? head.description,
              rationale: "Manager resolved restricted task memory",
            },
            visibilityBit,
            loadedMemoryIds,
            { stageVersion: input.stage_version, destinationVersion: input.destination_version },
          );
          return withMcpMeta(
            { ok: repaired.ok, version: repaired.version, id: repaired.id },
            // The writer may keep the destination's description over the requested one.
            {
              rowTarget: {
                name: repaired.description,
                memory: { seq: repaired.id, stageId: repaired.stageId },
              },
            },
          );
        }),
    );
  }
  const stageOwners = async () =>
    isStagingSession(session)
      ? (session.memoryStageOwnerTaskIds ??
        (await memoryVisibleOwnerTaskIds(db, session.projectId, session.taskId)))
      : [];
  const routeMemoryWrite = async (
    operation: MemoryWriteOperation,
    input: StagedMemoryWriteInput,
    direct: () => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>,
  ) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let destination;
      try {
        destination = await resolveMemoryWriteDestination(db, session);
      } catch (error) {
        if (error instanceof McpToolError)
          return errText(error.message, session.presentation ?? "text");
        throw error;
      }
      if (destination.kind === "shared") {
        const result = await direct();
        if (
          result.isError &&
          result.content.some((part) =>
            part.text.includes("Memory write destination changed; retry"),
          )
        )
          continue;
        return result;
      }
      const routing = { changed: false };
      const result = await withMemoryArtifactInvalidationFlush(db, (collector) =>
        runTool(operation, input, async () => {
          try {
            assertMemoryWritable(session);
            // The claim mutates the agent row, so it runs under the runtime
            // mutation fence: a superseded generation cannot consume it.
            if (
              operation === "save_memory" &&
              saveReflected !== undefined &&
              !saveReflected.passed(session.agentId) &&
              (await withRuntimeMcpMutationFence(db, session, "save_memory", (tx) =>
                saveReflected.claim(session.agentId, tx),
              ))
            ) {
              throw new McpToolError(
                "First memory write paused for reflection: does this deserve to be recorded as durable project knowledge? Re-issue the save after reviewing it.",
              );
            }
            const committed = await writeStagedMemory(
              db,
              session,
              destination,
              operation,
              input,
              visibilityBit,
              loadedMemoryIds,
            );
            const artifactType =
              operation === "save_memory"
                ? "memory-created"
                : operation === "delete_memory"
                  ? "memory-deleted"
                  : "memory-updated";
            const artifactId = ulid();
            await insertMemoryArtifact(db, session, collector, {
              id: artifactId,
              taskId: session.taskId,
              agentId: session.agentId,
              type: artifactType,
              title: committed.description,
              refData: {
                memory_seq: committed.id,
                changelog_id: committed.changelogId,
                stage_id: committed.stageId,
              },
            });
            await appendTaskEvent(db, {
              taskId: session.taskId,
              agentId: session.agentId,
              eventType: "ArtifactCreated",
              source: "system",
              payload: {
                type: "ArtifactCreated",
                artifactType,
                artifactId,
                title: committed.description,
                memorySeq: committed.id,
              },
            });
            let suggestions: AgentRelatedSuggestion[] = [];
            try {
              suggestions = await suggestStagedMemoryWrite(
                db,
                session,
                destination,
                committed,
                visibilityBit,
              );
            } catch (error) {
              console.error("[memory] staged advice failed", error);
            }
            const payload =
              operation === "save_memory"
                ? {
                    id: committed.id,
                    ...(session.scopeProjectId != null
                      ? { ref: `${session.projectSlug}#${String(committed.id)}` }
                      : {}),
                    warnings: committed.warnings,
                    ...(suggestions.length > 0 ? { suggestions } : {}),
                  }
                : {
                    ok: true,
                    warnings: committed.warnings,
                    ...(suggestions.length > 0 ? { suggestions } : {}),
                  };
            return isMemClient
              ? memClientWriteText(committed.version, payload, committed.id)
              : payload;
          } catch (error) {
            if (error instanceof MemoryRoutingChangedError) {
              routing.changed = true;
              return {};
            }
            throw error;
          }
        }),
      );
      if (!routing.changed) return result;
    }
    return errText("Memory write destination changed; retry", session.presentation ?? "text");
  };
  const authorizeLockedExistingMemory = (source: MemoryReferenceSourceSnapshot): void => {
    if ((source.visibility & visibilityBit) === 0) throw new McpToolError("memory not found");
    if (isArchivedRuleSource(source)) throw new McpToolError(ARCHIVED_RULE_SOURCE_MODIFY_ERROR);
    if (source.kindName === UNC_KIND_NAME && !isManager)
      throw new McpToolError("Only the manager can modify unc-kind memories");
    if (source.readOnly && !isManager) throw new McpToolError("This memory is immutable");
  };

  const readProjects = (requestedSlug?: string) =>
    resolveMemoryToolReadProjects(db, session, requestedSlug);
  const resolveReadMemory = async (
    reads: { id: string; slug: string; projected: boolean }[],
    seq: number,
  ) => {
    for (const read of reads) {
      try {
        const staged =
          !read.projected && isStagingSession(session)
            ? await findEffectiveMemory(db, read.id, seq, await stageOwners(), visibilityBit)
            : undefined;
        if (!read.projected && isStagingSession(session)) {
          if (!staged) throw new McpToolError("memory not found");
          return { read, row: staged };
        }
        const row = await resolveMemoryBySeq(db, read.id, seq, visibilityBit);
        return { read, row };
      } catch (error) {
        if (!(error instanceof McpToolError) || error.message !== "memory not found") throw error;
      }
    }
    throw new McpToolError("memory not found");
  };

  /** The page as returned, with each hit flagged when it is the caller's staged overlay. */
  server.registerTool(
    "memory_search",
    {
      description:
        "Find memories by kind and/or full-text query over description (space = any term matches, web-search syntax: quoted phrases, OR, -exclude). Returns up to `limit` results; without `limit`, the project's search_maxResults setting applies.",
      inputSchema: {
        kind: z.string().optional().describe("Kind to filter by"),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Linked project slug for this read-only query"),
        query: z
          .string()
          .optional()
          .describe(
            'Full-text query. Space = OR (any term matches); ranking favors more matches. For AND require-all semantics, use uppercase AND between terms. Also supports quoted phrases, uppercase OR, and -exclude. Examples: audit log tracing; alpha AND beta; "audit log" -test',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max results to return (default: the project's search_maxResults setting)"),
        skip: z
          .number()
          .int()
          .min(0)
          .max(1_000)
          .optional()
          .default(0)
          .describe("Number of results to skip (max 1000)"),
      },
    },
    async (input) =>
      runTool("memory_search", input, async () => {
        const reads = await enforceMemoryEnabled(db, session, await readProjects(input.project));
        // MCP schema validation supplies the default; retaining this fallback
        // also keeps direct/internal callers on the pre-union contract.
        const skip = (input as { skip?: number }).skip ?? 0;
        const kindName = input.kind;
        const kindIds = kindName
          ? await Promise.all(
              reads.map(
                async (read) =>
                  (
                    await db
                      .select({ id: memoryKinds.id })
                      .from(memoryKinds)
                      .where(
                        and(eq(memoryKinds.projectId, read.id), eq(memoryKinds.name, kindName)),
                      )
                      .limit(1)
                  )[0]?.id,
              ),
            )
          : reads.map(() => undefined);
        if (kindName && kindIds.every((id) => id === undefined)) {
          throw new McpToolError(`memory kind "${kindName}" not found`);
        }
        const readSettings = await Promise.all(
          reads.map(async (read) => {
            const projRows = await db
              .select({ memorySettings: projects.memorySettings })
              .from(projects)
              .where(eq(projects.id, read.id))
              .limit(1);
            return { read, settings: resolveMemorySettings(projRows[0]?.memorySettings) };
          }),
        );
        // An omitted limit falls back to the read project's search_maxResults.
        // A target→host union is read on behalf of the host-owned agent, so the
        // host's setting supplies its default.
        const defaultRead =
          reads.length === 1
            ? readSettings[0]
            : readSettings.find(({ read }) => read.id === session.projectId);
        if (defaultRead === undefined) {
          throw new McpToolError("host memory project not found");
        }
        const limit = input.limit ?? defaultRead.settings.search_maxResults;
        const perProjectResults = await Promise.all(
          readSettings.map(async ({ read, settings }, index) => {
            const kindId = kindIds[index];
            if (kindName && kindId === undefined) return [];
            const rows = await searchMemoriesForRole(db, {
              projectId: read.id,
              roleKind,
              visibilityMask: visibilityBit,
              kindId,
              query: input.query,
              // Preserve the efficient DB-level offset for ordinary/explicit
              // single-project reads. The bounded fetch window is needed only to
              // compose the projected target→host union in deterministic order.
              limit: reads.length === 1 ? limit : skip + limit,
              skip: reads.length === 1 ? skip : 0,
              mode: settings.search_mode,
              epsilon: settings.search_resolvedEpsilon ?? DEFAULT_TIE_BREAK_EPSILON,
              floor: settings.search_resolvedFloor ?? null,
              rrfFloor: settings.search_resolvedRrfFloor ?? null,
              rrfWeights: settings.search_rrfWeights,
              rrfK: settings.search_rrfK,
              visibleStageOwnerIds: read.projected ? [] : await stageOwners(),
            });
            return rows.map((row) => ({ ...row, read }));
          }),
        );
        const flattenedRows = perProjectResults.flat();
        const rows = reads.length === 1 ? flattenedRows : flattenedRows.slice(skip, skip + limit);
        const qualifyRefs = session.scopeProjectId != null || input.project != null;

        // A page read from anything but the host alone records each hit's
        // project, so the transcript row shows exactly this page.
        const hostOnly = reads.length === 1 && reads[0]?.id === session.projectId;
        const resultHits: MemorySearchResultHit[] | undefined = hostOnly
          ? undefined
          : rows.map((row) => ({
              projectId: row.read.id,
              seq: row.seq,
              description: row.description,
              staged: row.staged,
            }));

        const resultHitStageIds =
          resultHits && rows.some((row) => row.stageId !== null)
            ? rows.map((row) => row.stageId)
            : undefined;

        // Surface rank-ordered seqs on the McpToolCall event so the dreaming
        // phase can mine zero-result searches (resultSeqs.length === 0) and
        // ask the agent to improve descriptions for memories that should have
        // matched.
        return withMcpMeta(
          {
            memories: rows.map((m) => ({
              id: m.seq,
              ...(qualifyRefs
                ? {
                    project: m.read.slug,
                    ref: `${m.read.slug}#${String(m.seq)}`,
                  }
                : {}),
              description: m.description,
              kind: m.kindName,
              // Present only on embedding-mode chunk-driven hits — the matched
              // chunk's original-span text, so the match reason isn't invisible.
              ...(m.matchedChunk !== null ? { matchedChunk: m.matchedChunk } : {}),
            })),
          },
          {
            resultSeqs: rows.map((m) => m.seq),
            memoryProjectIds: reads.map((r) => r.id),
            ...(resultHits ? { resultHits } : {}),
            ...(resultHitStageIds ? { resultHitStageIds } : {}),
          },
        );
      }),
  );

  server.registerTool(
    "get_memory",
    {
      description: "Fetch a memory's full content, kind, and description by id.",
      inputSchema: {
        id: z.number().int().positive(),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Linked project slug for this read-only lookup"),
      },
    },
    async (input) =>
      runTool("get_memory", input, async () => {
        if (session.scopeProjectId != null && input.project == null) {
          throw new McpToolError("Projected memory references must include a project namespace");
        }
        const reads = await enforceMemoryEnabled(db, session, await readProjects(input.project));
        const { read, row } = await resolveReadMemory(reads, input.id);

        // Track loaded memory for worker access control
        loadedMemoryIds.add(row.id);

        // Inbound links: seqs of memories whose content references THIS memory
        // (`memory_connections.to_memory = row.id`). Visibility-filtered so a
        // caller never sees a seq it could not itself `get_memory`, and ordered
        // ascending for deterministic output.
        const inbound =
          !read.projected && isStagingSession(session)
            ? (
                await effectiveMemoryInbound(
                  db as never as MemoryTx,
                  read.id,
                  row.seq,
                  await stageOwners(),
                  visibilityBit,
                )
              ).map((seq) => ({ seq }))
            : await db
                .selectDistinct({ seq: memories.seq })
                .from(memoryConnections)
                .innerJoin(memories, eq(memories.id, memoryConnections.fromMemory))
                .where(
                  and(
                    eq(memoryConnections.toMemory, row.id),
                    eq(memories.projectId, read.id),
                    sql`(${memories.visibility} & ${visibilityBit}) <> 0`,
                  ),
                )
                .orderBy(memories.seq);
        const linkedBy = inbound.length > 0 ? inbound.map((r) => String(r.seq)).join(", ") : "NONE";

        // Return as plain text (not JSON) so that real newlines in content are
        // preserved. JSON-encoding turns them into \n escape sequences, which
        // agents sometimes transcribe literally when composing update_memory calls.
        // `linked_by` is always present (CSV of inbound-linking seqs, or NONE) so
        // the reverse edge of the connection graph is visible from the memory.
        const projectLines =
          session.scopeProjectId != null || input.project != null
            ? `project: ${read.slug}\nref: ${read.slug}#${String(row.seq)}\n`
            : "";
        const archiveLines = isArchivedRuleSource(row)
          ? "archived_rule_source: true\nnote: This immutable source is retained for memory:// references; its active prompt rule is managed in project Rules.\n"
          : "";
        // `chars:` replaces the `mem get … | wc -c` dance agents were doing to
        // work out how much room a memory has left before the cap. `unc` is
        // uncapped, so quoting a limit there would be a lie.
        const charsLine =
          row.kindName === UNC_KIND_NAME
            ? ""
            : `\nchars: ${String(row.content.length)}/${String(MEMORY_CONTENT_MAX_DEFAULT)}`;
        // `mem` only: it records the version, attaches it to the next write, and
        // strips this line before printing. See `isMemClient`.
        const versionLine = isMemClient
          ? `\nversion: ${row.versionToken ?? String(row.version)}`
          : "";
        return withMcpMeta(
          plainText(
            `${projectLines}${archiveLines}id: ${String(row.seq)}\nkind: ${row.kindName}\ndescription: ${row.description}\nlinked_by: ${linkedBy}${versionLine}${charsLine}\n\n${row.content}`,
          ),
          { readMemoryId: row.id, memoryProjectIds: [read.id] },
        );
      }),
  );

  // The `visibility` parameter exists in the schema only for managers — workers
  // and coordinators never see it in their tool list, which keeps it out of
  // their context.
  const memoryContentInputSchema = z
    .string()
    .min(1)
    .describe(
      `Memory content, in markdown. ≤${String(MEMORY_CONTENT_MAX_DEFAULT)} chars; keep memories atomic — prefer to compact existing memories, split larger knowledge into multiple linked memories otherwise; must not reference a specific task number (e.g. "task 12", "task_12", "#12").`,
    );
  const saveMemoryInputShape = {
    description: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]*$/, "Memory description must be one line")
      .describe(
        'One-line summary of what this memory contains. ≤200 chars; must not reference a specific task number (e.g. "task 12", "task_12", "#12").',
      ),
    kind: z.string().min(1).describe("Kind name (must exist)"),
    content: memoryContentInputSchema,
  };
  const saveMemoryVisibilitySchema = z
    .array(z.enum(MEMORY_AUDIENCE_NAMES))
    .optional()
    .describe(
      "Non-manager audiences that can see this memory (the manager always can). Any of 'worker', 'coordinator', 'validator'. Omit or pass all three for the default (visible to everyone).",
    );
  const saveMemoryInputSchema =
    session.source === "runtime"
      ? isManager
        ? z
            .strictObject({
              ...saveMemoryInputShape,
              visibility: saveMemoryVisibilitySchema,
              content: memoryContentInputSchema.optional(),
              content_path: agentFilePathInputSchema.optional(),
            })
            .refine(
              (input) => hasExactlyOneInput(input.content, input.content_path),
              "Exactly one of content or content_path is required",
            )
        : z
            .strictObject({
              ...saveMemoryInputShape,
              content: memoryContentInputSchema.optional(),
              content_path: agentFilePathInputSchema.optional(),
            })
            .refine(
              (input) => hasExactlyOneInput(input.content, input.content_path),
              "Exactly one of content or content_path is required",
            )
      : isManager
        ? z.strictObject({
            ...saveMemoryInputShape,
            visibility: saveMemoryVisibilitySchema,
          })
        : z.strictObject(saveMemoryInputShape);

  server.registerTool(
    "save_memory",
    {
      description:
        "Create a new memory. Write references to other memories inline in content with [text](memory://N) or bare memory://N — connections are derived automatically.",
      inputSchema: saveMemoryInputSchema,
    },
    async (rawInput: {
      description: string;
      kind: string;
      content?: string;
      content_path?: string;
      visibility?: MemoryAudience[];
    }) => {
      const input = {
        ...rawInput,
        content: requireInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
      };
      return routeMemoryWrite("save_memory", input, () =>
        withMemoryArtifactInvalidationFlush(db, (resultInvalidationPostcommit) =>
          runMemoryMutationTool(
            "save_memory",
            input,
            async (prepareDb): Promise<{ value: SaveMemoryPreparation }> => {
              assertMemoryWritable(session);
              assertNoMemoryConflictMarkers(input.content);
              assertNoMemoryConflictMarkers(input.description);
              const memoryId = ulid();
              const settings = await loadMemorySettings(prepareDb, session.projectId);
              const settingsDigest = memoryWriteSettingsDigest(settings);
              const indexSource: MemoryIndexSource = {
                content: input.content,
                description: input.description,
                kindName: input.kind,
                readOnly: false,
              };
              const index = await computeMemoryIndexSafe(indexSource, settings, {
                projectId: session.projectId,
                memoryId,
              });
              return { value: { memoryId, indexSource, settings, settingsDigest, index } };
            },
            async (db, prepared) => {
              // First-write reflection gate: the first save_memory from a runtime
              // agent (worker/coordinator/validator) is rejected once to force a
              // "does this deserve to be recorded?" pause. Manager and client_mcp
              // (PAT) sessions are exempt. Re-issuing the identical call saves.
              // The claim commits with this fenced transaction; the refusal is
              // presented after commit (`saveMemoryPostCommit`).
              if (
                saveReflected !== undefined &&
                !isManager &&
                session.source !== "client_mcp" &&
                (await saveReflected.claim(session.agentId, db))
              ) {
                return SAVE_REFLECTION;
              }

              const visAudiences = isManager
                ? (input as { visibility?: MemoryAudience[] }).visibility
                : undefined;
              if (input.kind === UNC_KIND_NAME && !isManager) {
                throw new McpToolError("Only the manager can create unc-kind memories");
              }
              if (
                input.kind !== UNC_KIND_NAME &&
                input.content.length > MEMORY_CONTENT_MAX_DEFAULT
              ) {
                throw contentCapError(input.content.length);
              }

              const visibility =
                visAudiences !== undefined
                  ? visibilityFromAudiences(visAudiences)
                  : MEMORY_VISIBILITY_ALL;

              assertOneLineMemoryDescription(input.description);

              assertNoTaskRefs([
                { field: "description", value: input.description },
                { field: "content", value: input.content },
              ]);

              const kindId = await resolveKindByName(db, session.projectId, input.kind);
              const { memoryId, settingsDigest, index } = prepared;
              const now = new Date();
              const changelogId = ulid();
              let newSeq = 0;
              let missing: number[] = [];
              let refCount = 0;

              await withDbRetry(() =>
                db.transaction(async (tx) => {
                  await lockNormalTaskCreation(tx, session.projectId, MEMORY_WRITE_PROJECT_LOCK);
                  const [sync] = await writeAndSyncConnections(
                    tx,
                    [
                      {
                        fromMemoryId: memoryId,
                        projectId: session.projectId,
                        content: input.content,
                        source: { kind: "new", seq: "next" },
                      },
                    ],
                    async (allocatedSeqs) => {
                      const allocatedSeq = allocatedSeqs.get(memoryId);
                      if (allocatedSeq === undefined)
                        throw new Error("memory seq was not allocated");
                      newSeq = allocatedSeq;
                      await tx.insert(memories).values({
                        id: memoryId,
                        projectId: session.projectId,
                        seq: newSeq,
                        description: input.description,
                        kindId,
                        content: input.content,
                        visibility,
                        createdByAgentId: session.agentId,
                        createdAt: now,
                        updatedAt: now,
                      });
                    },
                    {
                      lockProjectScope: memoryWriteProjectScopeLock(
                        tx,
                        session.projectId,
                        settingsDigest,
                      ),
                    },
                  );
                  if (!sync) throw new Error("memory reference sync returned no result");
                  if (sync.missing.length > 0) {
                    missing = sync.missing;
                    throw new McpToolError(
                      `Unknown memory references: ${sync.missing.map((s) => `memory://${String(s)}`).join(", ")}. Verify these memory ids exist in this project.`,
                    );
                  }
                  refCount = sync.count;

                  await tx.insert(memoryChangelog).values({
                    id: changelogId,
                    memoryId,
                    projectId: session.projectId,
                    seq: newSeq,
                    taskId: session.taskId,
                    agentId: session.agentId,
                    action: "memory-created",
                    diff: {
                      type: "memory",
                      description: { old: null, new: input.description },
                      kind: { old: null, new: input.kind },
                      content: { old: null, new: input.content },
                    },
                    rationale: "new memory",
                    createdAt: now,
                  });
                  // The task sidebar lists direct writes next to its staged changes.
                  collectMemoryChangesPublication(tx, session.projectId, [session.taskId]);

                  if (index) {
                    await applyMemoryIndex(tx, memoryId, index);
                  }
                }),
              );

              if (missing.length > 0) {
                // already thrown inside the transaction; unreachable
                throw new McpToolError("unknown memory references");
              }
              if (!isManager) {
                const memoryCreatedArtifactId = ulid();
                await insertMemoryArtifact(db, session, resultInvalidationPostcommit, {
                  id: memoryCreatedArtifactId,
                  taskId: session.taskId,
                  agentId: session.agentId,
                  type: "memory-created",
                  title: input.description,
                  refData: { memory_seq: newSeq, changelog_id: changelogId },
                });
                await appendTaskEvent(db, {
                  taskId: session.taskId,
                  agentId: session.agentId,
                  eventType: "ArtifactCreated",
                  source: "system",
                  payload: {
                    type: "ArtifactCreated",
                    artifactType: "memory-created",
                    title: input.description,
                    artifactId: memoryCreatedArtifactId,
                    memorySeq: newSeq,
                  },
                });
              }

              const warnings = buildWarnings({ noRefs: refCount === 0 });
              return {
                versionToken: "1",
                base: {
                  id: newSeq,
                  ...(session.scopeProjectId != null
                    ? { ref: `${session.projectSlug}#${String(newSeq)}` }
                    : {}),
                },
                warnings,
                suggestion: {
                  indexApplied: index !== null,
                  settingsDigest,
                  projectId: session.projectId,
                  memoryId,
                  seq: newSeq,
                  priorContent: "",
                  visibilityBit,
                  isManager,
                  sessionTaskId: session.taskId,
                  expectedSource: {
                    id: memoryId,
                    projectId: session.projectId,
                    seq: newSeq,
                    visibility,
                    readOnly: false,
                    migratedToRuleAt: null,
                    kindId,
                    kindName: input.kind,
                    description: input.description,
                    content: input.content,
                    updatedAt: now,
                  },
                },
              } satisfies CommittedMemoryWrite<{ id: number; ref?: string }>;
            },
            saveMemoryPostCommit<{ id: number; ref?: string }>(isMemClient),
          ),
        ),
      );
    },
  );

  // Same conditional pattern as save_memory: visibility appears in the schema
  // only for managers.
  const updateMemoryInputShape = {
    id: z.number().int().positive(),
    description: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]*$/, "Memory description must be one line")
      .optional()
      .describe(
        'One-line summary of what this memory contains. ≤200 chars; must not reference a specific task number (e.g. "task 12", "task_12", "#12").',
      ),
    content: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Memory content, in markdown format. ≤${String(MEMORY_CONTENT_MAX_DEFAULT)} chars; keep memories atomic — prefer to compact existing memories, split larger knowledge into multiple linked memories otherwise; must not reference a specific task number (e.g. "task 12", "task_12", "#12").`,
      ),
    version: memoryVersionSchema
      .optional()
      .describe(
        "Base version this edit was composed against, from the read that produced it. Supplied automatically by the `mem` CLI; omit it and the write is unconditional. A stale value is rejected and nothing is written.",
      ),
    rationale: z.string().min(1).max(500).describe("Why this change is being made"),
  };
  const updateMemoryVisibilitySchema = z
    .array(z.enum(MEMORY_AUDIENCE_NAMES))
    .optional()
    .describe(
      "Non-manager audiences that can see this memory (the manager always can). Any of 'worker', 'coordinator', 'validator'. Pass all three to make it visible to everyone.",
    );
  const updateMemoryInputSchema =
    session.source === "runtime"
      ? isManager
        ? z
            .strictObject({
              ...updateMemoryInputShape,
              visibility: updateMemoryVisibilitySchema,
              content_path: agentFilePathInputSchema.optional(),
            })
            .refine(
              (input) => hasAtMostOneInput(input.content, input.content_path),
              "content and content_path are mutually exclusive",
            )
        : z
            .strictObject({
              ...updateMemoryInputShape,
              content_path: agentFilePathInputSchema.optional(),
            })
            .refine(
              (input) => hasAtMostOneInput(input.content, input.content_path),
              "content and content_path are mutually exclusive",
            )
      : isManager
        ? z.strictObject({
            ...updateMemoryInputShape,
            visibility: updateMemoryVisibilitySchema,
          })
        : z.strictObject(updateMemoryInputShape);

  server.registerTool(
    "update_memory",
    {
      description: isCoordinator
        ? "Update a memory. Write references inline in content with [text](memory://N) or bare memory://N."
        : "Update a memory, memories must be read prior to modifications. Write references inline in content with [text](memory://N) or bare memory://N.",
      inputSchema: updateMemoryInputSchema,
    },
    async (rawInput: {
      id: number;
      description?: string;
      content?: string;
      content_path?: string;
      version?: string | number;
      rationale: string;
      visibility?: MemoryAudience[];
    }) => {
      const input = {
        ...rawInput,
        content: optionalInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
      };
      return routeMemoryWrite("update_memory", input, () =>
        withMemoryArtifactInvalidationFlush(db, (resultInvalidationPostcommit) =>
          runMemoryMutationTool(
            "update_memory",
            input,
            async (prepareDb): Promise<{ value: UpdateMemoryPreparation }> => {
              assertMemoryWritable(session);
              const row = await findMemoryBySeq(
                prepareDb,
                session.projectId,
                input.id,
                visibilityBit,
              );
              if (row === undefined) {
                return {
                  value: {
                    row: null,
                    indexSource: null,
                    settings: null,
                    settingsDigest: null,
                    index: null,
                  },
                };
              }
              const settings = await loadMemorySettings(prepareDb, session.projectId);
              const settingsDigest = memoryWriteSettingsDigest(settings);
              const reindexNeeded = input.content !== undefined || input.description !== undefined;
              assertNoMemoryConflictMarkers(input.content ?? row.content);
              assertNoMemoryConflictMarkers(input.description ?? row.description);
              const indexSource: MemoryIndexSource = {
                content: input.content ?? row.content,
                description: input.description ?? row.description,
                kindName: row.kindName,
                readOnly: row.readOnly,
                migratedToRuleAt: row.migratedToRuleAt,
              };
              const index = reindexNeeded
                ? await computeMemoryIndexSafe(indexSource, settings, {
                    projectId: session.projectId,
                    memoryId: row.id,
                  })
                : null;
              return { value: { row, indexSource, settings, settingsDigest, index } };
            },
            async (db, prepared) => {
              const visAudiences = isManager
                ? (input as { visibility?: MemoryAudience[] }).visibility
                : undefined;
              if (
                prepared.row === null ||
                prepared.indexSource === null ||
                prepared.settings === null ||
                prepared.settingsDigest === null
              ) {
                throw new McpToolError("memory not found");
              }
              const { row, settingsDigest, index } = prepared;

              if (isArchivedRuleSource(row)) {
                throw new McpToolError(ARCHIVED_RULE_SOURCE_MODIFY_ERROR);
              }

              if (input.description !== undefined)
                assertOneLineMemoryDescription(input.description);

              // unc kind guard — check before worker loaded-memory guard so the
              // error is precise for non-manager callers trying to edit unc memories.
              if (row.kindName === UNC_KIND_NAME && !isManager) {
                throw new McpToolError("Only the manager can update unc-kind memories");
              }

              if (
                input.content !== undefined &&
                row.kindName !== UNC_KIND_NAME &&
                input.content.length > MEMORY_CONTENT_MAX_DEFAULT
              ) {
                throw contentCapError(input.content.length, row.content.length);
              }

              // Worker access control: must have loaded via get_memory
              if (!isManager && !isCoordinator) {
                if (!(await loadedMemoryIds.has(row.id, db))) {
                  throw new McpToolError("you must call get_memory first before updating a memory");
                }
              }

              if (
                input.description === undefined &&
                input.content === undefined &&
                visAudiences === undefined
              ) {
                throw new McpToolError("no fields to update");
              }

              // Reject task-number references in any field the caller is supplying.
              assertNoTaskRefs([
                ...(input.description !== undefined
                  ? [{ field: "description", value: input.description }]
                  : []),
                ...(input.content !== undefined
                  ? [{ field: "content", value: input.content }]
                  : []),
              ]);

              const now = new Date();
              const changelogId = ulid();
              let committedVersion = row.version;
              const diff: MemoryChangelogDiff & { type: "memory" } = { type: "memory" };
              const patch: Partial<typeof memories.$inferInsert> = { updatedAt: now };

              if (input.description !== undefined) {
                diff.description = { old: row.description, new: input.description };
                patch.description = input.description;
              }
              if (input.content !== undefined) {
                diff.content = { old: row.content, new: input.content };
                patch.content = input.content;
              }
              const updatedVisibility =
                visAudiences !== undefined ? visibilityFromAudiences(visAudiences) : row.visibility;
              if (visAudiences !== undefined) {
                patch.visibility = updatedVisibility;
              }

              let refCount = 0;

              await mapMemoryReferenceSourceError(row.seq, () =>
                withDbRetry(() =>
                  db.transaction(async (tx) => {
                    await lockNormalTaskCreation(tx, session.projectId, MEMORY_WRITE_PROJECT_LOCK);
                    if (input.content !== undefined) {
                      const [sync] = await writeAndSyncConnections(
                        tx,
                        [
                          {
                            fromMemoryId: row.id,
                            projectId: session.projectId,
                            content: input.content,
                            source: {
                              kind: "existing",
                              expected: row,
                              authorizeLocked: authorizeLockedExistingMemory,
                            },
                          },
                        ],
                        async () => {
                          const bumped = await tx
                            .update(memories)
                            .set({ ...patch, version: sql`${memories.version} + 1` })
                            .where(
                              input.version === undefined
                                ? eq(memories.id, row.id)
                                : and(
                                    eq(memories.id, row.id),
                                    eq(memories.version, sharedMemoryVersion(input.version) ?? -1),
                                  ),
                            )
                            .returning();
                          if (bumped.length === 0) throw memoryConflictError(row.seq);
                          committedVersion = bumped[0]?.version ?? row.version + 1;
                        },
                        {
                          lockProjectScope: memoryWriteProjectScopeLock(
                            tx,
                            session.projectId,
                            settingsDigest,
                          ),
                        },
                      );
                      if (!sync) throw new Error("memory reference sync returned no result");
                      if (sync.missing.length > 0) {
                        throw new McpToolError(
                          `Unknown memory references: ${sync.missing.map((s) => `memory://${String(s)}`).join(", ")}. Verify these memory ids exist in this project.`,
                        );
                      }
                      refCount = sync.count;
                    } else {
                      await writeAndSyncConnections(
                        tx,
                        [
                          {
                            fromMemoryId: row.id,
                            projectId: session.projectId,
                            content: row.content,
                            source: {
                              kind: "existing",
                              expected: row,
                              authorizeLocked: authorizeLockedExistingMemory,
                            },
                          },
                        ],
                        async () => {
                          const bumped = await tx
                            .update(memories)
                            .set({ ...patch, version: sql`${memories.version} + 1` })
                            .where(
                              input.version === undefined
                                ? eq(memories.id, row.id)
                                : and(
                                    eq(memories.id, row.id),
                                    eq(memories.version, sharedMemoryVersion(input.version) ?? -1),
                                  ),
                            )
                            .returning();
                          if (bumped.length === 0) throw memoryConflictError(row.seq);
                          committedVersion = bumped[0]?.version ?? row.version + 1;
                        },
                        {
                          skipConnectionSync: true,
                          lockProjectScope: memoryWriteProjectScopeLock(
                            tx,
                            session.projectId,
                            settingsDigest,
                          ),
                        },
                      );
                    }

                    if (index) {
                      await applyMemoryIndex(tx, row.id, index);
                    }

                    await tx.insert(memoryChangelog).values({
                      id: changelogId,
                      memoryId: row.id,
                      projectId: session.projectId,
                      seq: row.seq,
                      taskId: session.taskId,
                      agentId: session.agentId,
                      action: "memory-updated",
                      diff,
                      rationale: input.rationale,
                      createdAt: now,
                    });
                    collectMemoryChangesPublication(tx, session.projectId, [session.taskId]);
                    if (input.description !== undefined && input.description !== row.description)
                      collectProjectMemoryPublication(tx, session.projectId);
                  }),
                ),
              );
              if (!isManager) {
                const updatedDesc = input.description ?? row.description;
                const memoryUpdatedArtifactId = ulid();
                await insertMemoryArtifact(db, session, resultInvalidationPostcommit, {
                  id: memoryUpdatedArtifactId,
                  taskId: session.taskId,
                  agentId: session.agentId,
                  type: "memory-updated",
                  title: updatedDesc,
                  refData: {
                    memory_seq: row.seq,
                    changelog_id: changelogId,
                  },
                });
                await appendTaskEvent(db, {
                  taskId: session.taskId,
                  agentId: session.agentId,
                  eventType: "ArtifactCreated",
                  source: "system",
                  payload: {
                    type: "ArtifactCreated",
                    artifactType: "memory-updated",
                    title: updatedDesc,
                    artifactId: memoryUpdatedArtifactId,
                  },
                });
              }

              const warnings = buildWarnings({
                noRefs: input.content !== undefined && refCount === 0,
              });
              return {
                versionToken: String(committedVersion),
                base: { ok: true as const },
                warnings,
                suggestion: {
                  indexApplied: index !== null,
                  settingsDigest,
                  projectId: session.projectId,
                  memoryId: row.id,
                  seq: row.seq,
                  priorContent: row.content,
                  visibilityBit,
                  isManager,
                  sessionTaskId: session.taskId,
                  expectedSource: {
                    ...row,
                    description: input.description ?? row.description,
                    content: input.content ?? row.content,
                    visibility: updatedVisibility,
                    updatedAt: now,
                  },
                },
              } satisfies CommittedMemoryWrite<{ ok: true }>;
            },
            memoryWritePostCommit(isMemClient),
          ),
        ),
      );
    },
  );

  server.registerTool(
    "patch_memory",
    {
      description:
        "Token-efficient region edit of a memory: replace a single literal occurrence of old_string with new_string (Edit-tool semantics)" +
        (isCoordinator || isManager ? "" : "; the memory must be read with get_memory first") +
        ". old_string must match exactly once — fails if absent or ambiguous. This is a literal region replace only — there is no append/insert; to add content use update_memory. References in the result are re-derived; related-region suggestions are returned inline.",
      inputSchema: {
        id: z.number().int().positive(),
        old_string: z
          .string()
          .min(1)
          .describe(
            "Exact literal text to replace, copied from the current content. Must occur exactly once — add surrounding context to disambiguate if it repeats.",
          ),
        new_string: z
          .string()
          .describe(
            "Replacement text for the matched region (may be empty to delete the region). Not an append — only the matched old_string is affected.",
          ),
        version: memoryVersionSchema
          .optional()
          .describe(
            "Base version this edit was composed against, from the read that produced it. Supplied automatically by the `mem` CLI; omit it and the write is unconditional. A stale value is rejected and nothing is written.",
          ),
        rationale: z.string().min(1).max(500).describe("Why this change is being made"),
      },
    },
    async (input) =>
      routeMemoryWrite("patch_memory", input, () =>
        withMemoryArtifactInvalidationFlush(db, (resultInvalidationPostcommit) =>
          runMemoryMutationTool(
            "patch_memory",
            input,
            async (prepareDb): Promise<{ value: PatchMemoryPreparation }> => {
              assertMemoryWritable(session);
              const row = await findMemoryBySeq(
                prepareDb,
                session.projectId,
                input.id,
                visibilityBit,
              );
              if (row === undefined) {
                return {
                  value: {
                    row: null,
                    indexSource: null,
                    settings: null,
                    settingsDigest: null,
                    index: null,
                    occurrences: 0,
                  },
                };
              }
              const occurrences = row.content.split(input.old_string).length - 1;
              const newContent =
                occurrences === 1
                  ? row.content.replace(input.old_string, input.new_string)
                  : row.content;
              const settings = await loadMemorySettings(prepareDb, session.projectId);
              const settingsDigest = memoryWriteSettingsDigest(settings);
              assertNoMemoryConflictMarkers(newContent);
              assertNoMemoryConflictMarkers(row.description);
              if (occurrences === 1)
                await assertMarkdownDiagrams(
                  [{ field: "content", markdown: newContent }],
                  (message) => new McpToolError(message),
                );
              const indexSource: MemoryIndexSource = {
                content: newContent,
                description: row.description,
                kindName: row.kindName,
                readOnly: row.readOnly,
                migratedToRuleAt: row.migratedToRuleAt,
              };
              const index =
                occurrences === 1
                  ? await computeMemoryIndexSafe(indexSource, settings, {
                      projectId: session.projectId,
                      memoryId: row.id,
                    })
                  : null;
              return {
                value: { row, indexSource, settings, settingsDigest, index, occurrences },
              };
            },
            async (db, prepared) => {
              if (
                prepared.row === null ||
                prepared.indexSource === null ||
                prepared.settings === null ||
                prepared.settingsDigest === null
              ) {
                throw new McpToolError("memory not found");
              }
              const { row, settingsDigest, index, occurrences } = prepared;
              const newContent = prepared.indexSource.content;
              if (isArchivedRuleSource(row)) {
                throw new McpToolError(ARCHIVED_RULE_SOURCE_MODIFY_ERROR);
              }

              // unc kind guard — same precedence as update_memory.
              if (row.kindName === UNC_KIND_NAME && !isManager) {
                throw new McpToolError("Only the manager can update unc-kind memories");
              }

              // Worker access control: must have loaded via get_memory.
              if (!isManager && !isCoordinator && !(await loadedMemoryIds.has(row.id, db))) {
                throw new McpToolError("you must call get_memory first before updating a memory");
              }

              // Literal single-occurrence match (Edit-tool semantics). Fail fast.
              if (occurrences === 0) {
                throw new McpToolError(
                  "old_string was not found in the memory content. It must match the existing text exactly.",
                );
              }
              if (occurrences > 1) {
                throw new McpToolError(
                  `old_string is ambiguous — it matches ${String(occurrences)} times. Add surrounding context so it matches exactly once.`,
                );
              }
              if (
                row.kindName !== UNC_KIND_NAME &&
                newContent.length > MEMORY_CONTENT_MAX_DEFAULT
              ) {
                throw contentCapError(newContent.length, row.content.length);
              }

              assertNoTaskRefs([{ field: "content", value: newContent }]);

              const now = new Date();
              const changelogId = ulid();
              let committedVersion = row.version;
              let refCount = 0;

              await mapMemoryReferenceSourceError(row.seq, () =>
                withDbRetry(() =>
                  db.transaction(async (tx) => {
                    await lockNormalTaskCreation(tx, session.projectId, MEMORY_WRITE_PROJECT_LOCK);
                    const [sync] = await writeAndSyncConnections(
                      tx,
                      [
                        {
                          fromMemoryId: row.id,
                          projectId: session.projectId,
                          content: newContent,
                          source: {
                            kind: "existing",
                            expected: row,
                            authorizeLocked: authorizeLockedExistingMemory,
                          },
                        },
                      ],
                      async () => {
                        const bumped = await tx
                          .update(memories)
                          .set({
                            content: newContent,
                            updatedAt: now,
                            version: sql`${memories.version} + 1`,
                          })
                          .where(
                            input.version === undefined
                              ? eq(memories.id, row.id)
                              : and(
                                  eq(memories.id, row.id),
                                  eq(memories.version, sharedMemoryVersion(input.version) ?? -1),
                                ),
                          )
                          .returning();
                        if (bumped.length === 0) throw memoryConflictError(row.seq);
                        committedVersion = bumped[0]?.version ?? row.version + 1;
                      },
                      {
                        lockProjectScope: memoryWriteProjectScopeLock(
                          tx,
                          session.projectId,
                          settingsDigest,
                        ),
                      },
                    );
                    if (!sync) throw new Error("memory reference sync returned no result");
                    if (sync.missing.length > 0) {
                      throw new McpToolError(
                        `Unknown memory references: ${sync.missing.map((s) => `memory://${String(s)}`).join(", ")}. Verify these memory ids exist in this project.`,
                      );
                    }
                    refCount = sync.count;

                    if (index) {
                      await applyMemoryIndex(tx, row.id, index);
                    }

                    await tx.insert(memoryChangelog).values({
                      id: changelogId,
                      memoryId: row.id,
                      projectId: session.projectId,
                      seq: row.seq,
                      taskId: session.taskId,
                      agentId: session.agentId,
                      action: "memory-updated",
                      diff: {
                        type: "memory",
                        content: { old: row.content, new: newContent },
                      },
                      rationale: input.rationale,
                      createdAt: now,
                    });
                    collectMemoryChangesPublication(tx, session.projectId, [session.taskId]);
                  }),
                ),
              );
              if (!isManager) {
                const memoryUpdatedArtifactId = ulid();
                await insertMemoryArtifact(db, session, resultInvalidationPostcommit, {
                  id: memoryUpdatedArtifactId,
                  taskId: session.taskId,
                  agentId: session.agentId,
                  type: "memory-updated",
                  title: row.description,
                  refData: {
                    memory_seq: row.seq,
                    changelog_id: changelogId,
                  },
                });
                await appendTaskEvent(db, {
                  taskId: session.taskId,
                  agentId: session.agentId,
                  eventType: "ArtifactCreated",
                  source: "system",
                  payload: {
                    type: "ArtifactCreated",
                    artifactType: "memory-updated",
                    title: row.description,
                    artifactId: memoryUpdatedArtifactId,
                  },
                });
              }

              const warnings = buildWarnings({ noRefs: refCount === 0 });
              return {
                versionToken: String(committedVersion),
                base: { ok: true as const },
                warnings,
                suggestion: {
                  indexApplied: index !== null,
                  settingsDigest,
                  projectId: session.projectId,
                  memoryId: row.id,
                  seq: row.seq,
                  priorContent: row.content,
                  visibilityBit,
                  isManager,
                  sessionTaskId: session.taskId,
                  expectedSource: {
                    ...row,
                    content: newContent,
                    updatedAt: now,
                  },
                },
              } satisfies CommittedMemoryWrite<{ ok: true }>;
            },
            memoryWritePostCommit(isMemClient),
          ),
        ),
      ),
  );

  server.registerTool(
    "delete_memory",
    {
      description:
        "Delete a memory" +
        (isCoordinator || isManager ? "" : ", a memory must be read prior to deletion") +
        ". Fails if any other memory references this one in its content; edit those memories to remove the references first.",
      inputSchema: { id: z.number().int().positive(), version: memoryVersionSchema.optional() },
    },
    async (input) =>
      routeMemoryWrite("delete_memory", input, () =>
        withMemoryArtifactInvalidationFlush(db, (resultInvalidationPostcommit) =>
          runMutationTool(
            "delete_memory",
            input,
            async (db) => {
              assertMemoryWritable(session);
              const row = await resolveMemoryBySeq(db, session.projectId, input.id, visibilityBit);

              if (isArchivedRuleSource(row)) {
                throw new McpToolError(ARCHIVED_RULE_SOURCE_DELETE_ERROR);
              }

              // unc kind guard — check first.
              if (row.kindName === UNC_KIND_NAME && !isManager) {
                throw new McpToolError("Only the manager can delete unc-kind memories");
              }

              // Worker access control: must have loaded via get_memory
              if (!isManager && !isCoordinator) {
                if (!(await loadedMemoryIds.has(row.id, db))) {
                  throw new McpToolError("you must call get_memory first before deleting a memory");
                }
              }

              const changelogId = ulid();
              let deletedVersion = row.version;
              await db.transaction(async (tx) => {
                await lockNormalTaskCreation(tx, session.projectId);
                const route = await resolveMemoryWriteDestination(tx as never as AppDb, session);
                if (route.kind !== "shared") throw new MemoryRoutingChangedError();
                const [locked] = await tx
                  .select()
                  .from(memories)
                  .where(eq(memories.id, row.id))
                  .for("update")
                  .limit(1);
                if (
                  !locked ||
                  locked.projectId !== session.projectId ||
                  (locked.visibility & visibilityBit) === 0
                )
                  throw new McpToolError("memory not found");
                if (isArchivedRuleSource(locked))
                  throw new McpToolError(ARCHIVED_RULE_SOURCE_DELETE_ERROR);
                if (locked.readOnly && !isManager)
                  throw new McpToolError("This memory is immutable");
                if (input.version !== undefined && String(locked.version) !== input.version)
                  throw memoryConflictError(row.seq);
                deletedVersion = locked.version;
                // Reverse-reference check: block if other memories point at this one.
                const referencing = await tx
                  .selectDistinct({ seq: memories.seq })
                  .from(memoryConnections)
                  .innerJoin(memories, eq(memories.id, memoryConnections.fromMemory))
                  .where(eq(memoryConnections.toMemory, row.id));
                if (referencing.length > 0) {
                  const ids = referencing.map((r) => String(r.seq)).join(", ");
                  throw new McpToolError(
                    `Cannot delete memory ${String(row.seq)}: still referenced by memories [${ids}]. Edit those memories to remove the references first.`,
                  );
                }

                // Log before delete so we capture the memoryId
                await tx.insert(memoryChangelog).values({
                  id: changelogId,
                  memoryId: row.id,
                  projectId: session.projectId,
                  seq: row.seq,
                  taskId: session.taskId,
                  agentId: session.agentId,
                  action: "memory-deleted",
                  diff: {
                    type: "memory",
                    description: { old: row.description, new: null },
                    content: { old: row.content, new: null },
                    visibility: locked.visibility,
                  },
                  rationale: "memory deleted",
                  createdAt: new Date(),
                });
                collectMemoryChangesPublication(tx, session.projectId, [session.taskId]);
                collectProjectMemoryPublication(tx, session.projectId);

                await recordMemoryGraphChunkRemoval(tx, session.projectId, [row.id]);
                await tx.delete(memories).where(eq(memories.id, row.id));
                collectPostcommitPublication(tx, `memory-graph:${session.projectId}`, (rootDb) =>
                  armMemoryGraphWork(rootDb, session.projectId),
                );
              });

              // Surface the removal in the task chat + right sidebar (mirrors the
              // memory-created path). Gated to non-manager sessions: managers operate
              // outside a task context, so there's no transcript to attach to.
              if (!isManager) {
                const memoryDeletedArtifactId = ulid();
                await insertMemoryArtifact(db, session, resultInvalidationPostcommit, {
                  id: memoryDeletedArtifactId,
                  taskId: session.taskId,
                  agentId: session.agentId,
                  type: "memory-deleted",
                  title: row.description,
                  refData: { memory_seq: row.seq, changelog_id: changelogId },
                });
                await appendTaskEvent(db, {
                  taskId: session.taskId,
                  agentId: session.agentId,
                  eventType: "ArtifactCreated",
                  source: "system",
                  payload: {
                    type: "ArtifactCreated",
                    artifactType: "memory-deleted",
                    title: row.description,
                    artifactId: memoryDeletedArtifactId,
                    memorySeq: row.seq,
                  },
                });
              }

              return isMemClient
                ? plainText(`version: ${String(deletedVersion)}\n\n${JSON.stringify({ ok: true })}`)
                : { ok: true as const };
            },
            // The body's project lock re-locks this one; the fence takes the session task next.
            { beforeTaskLock: (tx) => lockNormalTaskCreation(tx, session.projectId) },
          ),
        ),
      ),
  );

  registerMemoryKindsTool(server, db, session, runTool);
}

/** Managers may inspect the host taxonomy even when memory content access is off. */
export function registerMemoryKindsTool(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
): void {
  server.registerTool(
    "list_memory_kinds",
    {
      description: "List all memory kinds for the project.",
      inputSchema: {
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Linked project slug for this read-only query"),
      },
    },
    async (input) =>
      runTool("list_memory_kinds", input, async () => {
        const reads = await enforceMemoryEnabled(
          db,
          session,
          await resolveMemoryToolReadProjects(db, session, input.project),
          { allowDisabledHost: hasManagerAuthority(session) },
        );
        const qualifyKinds = session.scopeProjectId != null || input.project != null;
        const rows = (
          await Promise.all(
            reads.map(async (read) => {
              const projectKinds = await db
                .select()
                .from(memoryKinds)
                .where(eq(memoryKinds.projectId, read.id));
              return projectKinds.map((kind) => ({ ...kind, read }));
            }),
          )
        ).flat();
        return {
          kinds: rows.map((k) => ({
            name: k.name,
            description: k.description,
            ...(qualifyKinds ? { project: k.read.slug } : {}),
          })),
        };
      }),
  );
}

/**
 * Registers `list_memory_projects` — "which projects can I read memories from?".
 *
 * Registered SEPARATELY from `registerMemoryTools`, and with NO memory gate.
 * That registrar only runs when `memoryEnabled || memoryLinkedProjectAvailable`,
 * which would leave this tool missing on a project with memory off and no
 * memory-enabled links — the single state where an agent most needs to be told
 * what it can reach, and where `mem projects` would otherwise answer with an
 * unknown-tool error instead of "this project: memory off".
 *
 * Safe to register unconditionally: it reads the session's OWN project and its
 * OWN outgoing links, both of which the session could already infer.
 */
export function registerMemoryProjectsTool(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
): void {
  server.registerTool(
    "list_memory_projects",
    {
      description:
        "List the projects whose memories this session can read: this project and every directly linked project, each with whether its memory is on.",
      inputSchema: {},
    },
    async () =>
      runTool("list_memory_projects", {}, async () => {
        const [host] = await db
          .select({ slug: projects.slug, memoryEnabled: projects.memoryEnabled })
          .from(projects)
          .where(eq(projects.id, session.projectId))
          .limit(1);
        const linked = await listLinkedProjectsWithMemoryState(db, session.projectId);
        return {
          projects: [
            ...(host
              ? [{ slug: host.slug, host: true, memory: host.memoryEnabled ? "on" : "off" }]
              : []),
            ...linked.map((p) => ({
              slug: p.slug,
              host: false,
              memory: p.memoryEnabled ? "on" : "off",
            })),
          ],
        };
      }),
  );
}

/**
 * Registers the `memory_changelog` tool. Split out from `registerMemoryTools`
 * because its audience is role-based (manager, coordinator, validator) and
 * independent of the `mem` proxy client: the coordinator keeps interactive
 * changelog access on its normal MCP connection even though its memory CRUD
 * tools moved to the shell-native `mem` CLI, and a validator reviews memory
 * changes through it. Workers never have it.
 */
export function registerMemoryChangelogTool(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
): void {
  const roleKind: "manager" | "coordinator" | "worker" | "validator" = hasManagerAuthority(session)
    ? "manager"
    : session.role === "coordinator"
      ? "coordinator"
      : session.isValidator
        ? "validator"
        : "worker";
  const visibilityBit =
    session.memoryVisibilityMask ?? memoryVisibilityMask(roleKind, session.solo);
  const readProjects = async (requestedSlug?: string) => {
    try {
      if (requestedSlug != null)
        return [
          await resolveMemoryReadProject(db, {
            hostProjectId: session.projectId,
            accountId: session.accountId,
            projectedProjectId: session.scopeProjectId,
            requestedSlug,
          }),
        ];
      return await resolveMemoryReadProjects(db, {
        hostProjectId: session.projectId,
        accountId: session.accountId,
        projectedProjectId: session.scopeProjectId,
      });
    } catch (error) {
      if (error instanceof MemoryReadScopeError) throw new McpToolError(error.message);
      throw error;
    }
  };

  server.registerTool(
    "memory_changelog",
    {
      description:
        "View memory create/update/delete history. When memoryId is provided, shows changes for that memory. " +
        "When omitted, shows all changes made during the current task.",
      inputSchema: {
        memoryId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Omit for all changes in current task"),
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Linked project slug for this read-only lookup"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(20)
          .describe("Max entries to return"),
      },
    },
    async (input: { memoryId?: number; project?: string; limit: number }) =>
      runTool("memory_changelog", input, async () => {
        if (session.scopeProjectId != null && input.memoryId != null && input.project == null) {
          throw new McpToolError("Projected memory references must include a project namespace");
        }
        const reads = await enforceMemoryEnabled(db, session, await readProjects(input.project));
        const firstRead = reads[0];
        if (firstRead == null) throw new McpToolError("memory project not found");
        let selectedRead = reads.find((read) => read.id === session.projectId) ?? firstRead;
        const owners = isStagingSession(session)
          ? (session.memoryStageOwnerTaskIds ??
            (await memoryVisibleOwnerTaskIds(db, session.projectId, session.taskId)))
          : [];
        let condition;
        if (input.memoryId != null) {
          let found = false;
          for (const read of reads) {
            const visible = read.projected ? [] : owners;
            const row = await findEffectiveMemory(
              db,
              read.id,
              input.memoryId,
              visible,
              visibilityBit,
            );
            const [deletedHead] =
              row === undefined && visible.length > 0
                ? await db
                    .select({
                      id: memoryStages.id,
                      visibility: stageDisclosureVisibility(),
                      op: memoryStages.op,
                    })
                    .from(memoryStages)
                    .where(
                      and(
                        eq(memoryStages.projectId, read.id),
                        eq(memoryStages.seq, input.memoryId),
                        inArray(memoryStages.ownerTaskId, visible),
                        inArray(memoryStages.status, ["pending", "conflict"]),
                      ),
                    )
                    .orderBy(
                      sql`array_position(ARRAY[${sql.join(
                        visible.map((id) => sql`${id}::text`),
                        sql`, `,
                      )}]::text[], ${memoryStages.ownerTaskId})`,
                    )
                    .limit(1)
                : [];
            if (
              row !== undefined ||
              (deletedHead?.op === "delete" && (deletedHead.visibility & visibilityBit) !== 0)
            ) {
              selectedRead = read;
              found = true;
              break;
            }
          }
          if (!found) throw new McpToolError("memory not found");
          condition = and(
            sql`coalesce(${memoryChangelog.projectId}, ${memories.projectId}) = ${selectedRead.id}`,
            sql`coalesce(${memoryChangelog.seq}, ${memories.seq}) = ${input.memoryId}`,
          );
        } else {
          condition = eq(memoryChangelog.taskId, session.taskId);
        }
        const visibleEvents = or(
          and(
            eq(memoryChangelog.status, "applied"),
            or(
              isNull(memoryChangelog.stagedGoalTaskId),
              inArray(memoryChangelog.stagedGoalTaskId, owners.length ? owners : [""]),
            ),
          ),
          and(
            eq(memoryChangelog.status, "pending"),
            sql`${memoryChangelog.stageId} IN (SELECT id FROM memory_stages WHERE owner_task_id IN ${owners.length > 0 ? owners : [""]} AND status IN ('pending', 'conflict'))`,
          ),
        );
        const entries = await db
          .select({
            action: memoryChangelog.action,
            status: memoryChangelog.status,
            diff: memoryChangelog.diff,
            rationale: memoryChangelog.rationale,
            memorySeq: sql<number | null>`coalesce(${memoryChangelog.seq}, ${memories.seq})`,
            memoryProjectId: sql<
              string | null
            >`coalesce(${memoryChangelog.projectId}, ${memories.projectId})`,
          })
          .from(memoryChangelog)
          .leftJoin(memories, eq(memoryChangelog.memoryId, memories.id))
          .where(and(condition, visibleEvents, changelogVisibleTo(visibilityBit)))
          .orderBy(desc(memoryChangelog.createdAt))
          .limit(input.limit);

        // A memory-specific read is attributed to the project it was found in;
        // the task-wide listing falls back to the host in the journal.
        const reply = (text: string) =>
          input.memoryId == null
            ? plainText(text)
            : withMcpMeta(plainText(text), { memoryProjectIds: [selectedRead.id] });
        if (entries.length === 0) return reply("no changelog entries");

        // Return as plain text (not JSON) so multi-line `old_content` /
        // `new_content` markdown bodies keep real newlines. The entry
        // separator is `========` (non-markdown) so a literal `---`
        // horizontal rule inside the raw content cannot be confused with
        // an entry boundary. `new_content` is rendered last so a consumer
        // can extract it as "everything from `new_content:\n` through the
        // next `\n========\n` or end-of-string".
        return reply(
          entries
            .map((entry) =>
              formatMemoryChangelogEntry({
                ...entry,
                projectSlug:
                  session.scopeProjectId != null || input.project != null
                    ? entry.memoryProjectId === selectedRead.id
                      ? selectedRead.slug
                      : session.projectSlug
                    : undefined,
              }),
            )
            .join("\n========\n"),
        );
      }),
  );
}

function formatMemoryChangelogEntry(e: {
  action: string;
  status: string;
  diff: MemoryChangelogDiff | null;
  rationale: string;
  memorySeq: number | null;
  projectSlug?: string;
}): string {
  const lines: string[] = [
    ...(e.projectSlug ? [`project: ${e.projectSlug}`] : []),
    `memory_id: ${e.memorySeq === null ? "null" : String(e.memorySeq)}`,
    `action: ${e.action}`,
    `status: ${e.status}`,
    `rationale: ${e.rationale}`,
  ];
  const diff = e.diff;
  if (!diff) {
    lines.push("diff: (none)");
    return lines.join("\n");
  }
  lines.push("diff:");
  if (diff.description) {
    lines.push(
      `  description: ${formatFieldChangeArrow(diff.description.old, diff.description.new)}`,
    );
  }
  if (diff.kind) {
    lines.push(`  kind: ${formatFieldChangeArrow(diff.kind.old, diff.kind.new)}`);
  }
  if (diff.content) {
    const { old: oldContent, new: newContent } = diff.content;
    if (oldContent !== null) {
      lines.push(`  old_content:\n${oldContent}`);
      if (newContent !== null) {
        // blank line between the two content blocks for readability
        lines.push("");
      }
    }
    if (newContent !== null) {
      lines.push(`  new_content:\n${newContent}`);
    }
  }
  return lines.join("\n");
}

function formatFieldChangeArrow(oldVal: string | null, newVal: string | null): string {
  return `${oldVal ?? "null"} → ${newVal ?? "null"}`;
}
