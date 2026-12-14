import type { MemoryReadLedger } from "@/server/engine/memory/agent-guards";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { rearmResultMemoryRepairAfterManagerResolution } from "./repair-coordinator";
import {
  loadPostmergeMemoryRepairOwner,
  rearmPostmergeMemoryRepairAfterResolution,
} from "../results/memory-repair-continuation";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import { stageDisclosureVisibility } from "./conflict-access";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import {
  assertMemoryConflictResolutionReady,
  retractObsoleteMemoryConflictNotices,
} from "./conflict-materialization";
import {
  MEMORY_APPLICATION_IN_PROGRESS,
  MEMORY_CONFLICT_DESCRIPTION_REQUIRED,
  MEMORY_CONFLICT_IMMUTABLE,
} from "@/server/engine/messages";
import { collectMemoryChangesPublication } from "./stage-publication";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  memories,
  memoryChangelog,
  memoryKinds,
  memoryStageChunks,
  memoryStageContributions,
  memoryStages,
  taskEffects,
  projects,
  taskStates,
  tasks,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import type { MemoryStageConflict, MemoryStageReference } from "@/server/db/schema";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { assertMarkdownDiagrams } from "@/server/diagrams/mermaid-check";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  lockGoalChildParentRows,
  lockRootCollabBeforeGoalPrefix,
} from "@/server/engine/goal-child-locks";
import { computeMemoryIndexSafe } from "./embedding/incremental";
import { memoryWriteSettingsDigest, resolveMemorySettings } from "./embedding/settings";
import { parseReferences } from "./references";
import { assertNoTaskRefs } from "./task-refs";
import { allocateMemorySeq } from "./seq";
import { assertNoMemoryConflictMarkers, memoryVersionSchema } from "./write-guards";
import {
  hasActiveTaskApplication,
  isStagingSession,
  MemoryRoutingChangedError,
  resolveMemoryWriteDestination,
  sameMemoryDestination,
} from "./stage-context";
import type { MemoryWriteDestination } from "./stage-context";
import { withRuntimeMcpStagedMemoryMutationFence } from "@/server/mcp/mutation-authority";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export interface EffectiveMemory {
  id: string;
  projectId: string;
  seq: number;
  description: string;
  content: string;
  kindId: string;
  kindName: string;
  visibility: number;
  readOnly: boolean;
  migratedToRuleAt: Date | null;
  version: number;
  createdByAgentId: number | null;
  createdAt: Date;
  updatedAt: Date;
  versionToken: string;
  stageId: string | null;
  stageRevision: number | null;
  conflict?: MemoryStageConflict | null;
}

interface EffectiveStageRow {
  stage: typeof memoryStages.$inferSelect;
  kindName: string;
  disclosureVisibility: number;
}

function effectiveStageMemory(
  projectId: string,
  head: EffectiveStageRow,
  visibilityBit: number,
): EffectiveMemory | undefined {
  const stage = head.stage;
  if (
    (stage.op === "delete" && stage.status === "pending") ||
    (head.disclosureVisibility & visibilityBit) === 0
  )
    return undefined;
  return {
    id: stage.memoryId ?? stage.id,
    projectId,
    seq: stage.seq,
    description: stage.description,
    content:
      stage.status === "conflict"
        ? (stage.conflict?.markerContent ?? stage.content)
        : stage.content,
    kindId: stage.kindId,
    kindName: head.kindName,
    visibility: stage.visibility,
    readOnly: false,
    migratedToRuleAt: null,
    version: stage.revision,
    createdByAgentId: null,
    createdAt: stage.createdAt,
    updatedAt: stage.updatedAt,
    conflict: stage.conflict,
    stageId: stage.id,
    stageRevision: stage.revision,
    versionToken: `s${stage.id}.${String(stage.revision)}`,
  };
}

const effectiveMemoryColumns = {
  id: memories.id,
  projectId: memories.projectId,
  seq: memories.seq,
  description: memories.description,
  content: memories.content,
  kindId: memories.kindId,
  kindName: memoryKinds.name,
  visibility: memories.visibility,
  readOnly: memories.readOnly,
  migratedToRuleAt: memories.migratedToRuleAt,
  version: memories.version,
  createdByAgentId: memories.createdByAgentId,
  createdAt: memories.createdAt,
  updatedAt: memories.updatedAt,
};

function ownerPosition(owners: readonly string[]) {
  return sql`array_position(ARRAY[${sql.join(
    owners.map((id) => sql`${id}::text`),
    sql`, `,
  )}]::text[], ${memoryStages.ownerTaskId})`;
}

export async function findEffectiveMemory(
  db: AppDb,
  projectId: string,
  seq: number,
  owners: readonly string[],
  visibilityBit: number,
): Promise<EffectiveMemory | undefined> {
  if (owners.length > 0) {
    const [head] = await db
      .select({
        stage: memoryStages,
        kindName: memoryKinds.name,
        disclosureVisibility: stageDisclosureVisibility(),
      })
      .from(memoryStages)
      .innerJoin(memoryKinds, eq(memoryKinds.id, memoryStages.kindId))
      .where(
        and(
          eq(memoryStages.projectId, projectId),
          eq(memoryStages.seq, seq),
          inArray(memoryStages.ownerTaskId, [...owners]),
          inArray(memoryStages.status, ["pending", "conflict"]),
        ),
      )
      .orderBy(ownerPosition(owners))
      .limit(1);
    if (head) return effectiveStageMemory(projectId, head, visibilityBit);
  }
  const [row] = await db
    .select(effectiveMemoryColumns)
    .from(memories)
    .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
    .where(
      and(
        eq(memories.projectId, projectId),
        eq(memories.seq, seq),
        sql`(${memories.visibility} & ${visibilityBit}) <> 0`,
      ),
    )
    .limit(1);
  return row
    ? { ...row, stageId: null, stageRevision: null, versionToken: String(row.version) }
    : undefined;
}

export interface EffectiveMemoryLookup {
  /** Effective memory per seq; absent when hidden, deleted by a pending stage, or missing. */
  memories: Map<number, EffectiveMemory>;
  /** The winning active stage head per seq among `owners`. */
  heads: Map<number, typeof memoryStages.$inferSelect>;
}

/** Set-based `findEffectiveMemory`: one stage-head read for owners, one memories read for the rest. */
export async function findEffectiveMemories(
  db: AppDb,
  projectId: string,
  seqs: readonly number[],
  owners: readonly string[],
  visibilityBit: number,
): Promise<EffectiveMemoryLookup> {
  const wanted = [...new Set(seqs)].sort((a, b) => a - b);
  const result: EffectiveMemoryLookup = { memories: new Map(), heads: new Map() };
  if (wanted.length === 0) return result;
  if (owners.length > 0) {
    const heads = await db
      .selectDistinctOn([memoryStages.seq], {
        stage: memoryStages,
        kindName: memoryKinds.name,
        disclosureVisibility: stageDisclosureVisibility(),
      })
      .from(memoryStages)
      .innerJoin(memoryKinds, eq(memoryKinds.id, memoryStages.kindId))
      .where(
        and(
          eq(memoryStages.projectId, projectId),
          inArray(memoryStages.seq, wanted),
          inArray(memoryStages.ownerTaskId, [...owners]),
          inArray(memoryStages.status, ["pending", "conflict"]),
        ),
      )
      .orderBy(memoryStages.seq, ownerPosition(owners));
    for (const head of heads) {
      result.heads.set(head.stage.seq, head.stage);
      const memory = effectiveStageMemory(projectId, head, visibilityBit);
      if (memory) result.memories.set(head.stage.seq, memory);
    }
  }
  const unresolved = wanted.filter((seq) => !result.heads.has(seq));
  if (unresolved.length === 0) return result;
  const rows = await db
    .select(effectiveMemoryColumns)
    .from(memories)
    .innerJoin(memoryKinds, eq(memories.kindId, memoryKinds.id))
    .where(
      and(
        eq(memories.projectId, projectId),
        inArray(memories.seq, unresolved),
        sql`(${memories.visibility} & ${visibilityBit}) <> 0`,
      ),
    );
  for (const row of rows)
    result.memories.set(row.seq, {
      ...row,
      stageId: null,
      stageRevision: null,
      versionToken: String(row.version),
    });
  return result;
}

export interface StagedMemoryWriteInput {
  id?: number;
  description?: string;
  content?: string;
  kind?: string;
  old_string?: string;
  new_string?: string;
  version?: string | number;
  rationale?: string;
}
export type MemoryWriteOperation =
  | "save_memory"
  | "update_memory"
  | "patch_memory"
  | "delete_memory";

export async function lockMemoryStageOwnerGroups(
  db: AppDbOrTx,
  session: ResolvedMcpSession,
  destination: MemoryWriteDestination,
): Promise<void> {
  const goal = destination.goalTaskId;
  if (goal !== null && goal !== session.taskId) {
    if (session.taskKind === "collab") await lockRootCollabBeforeGoalPrefix(db, session.taskId);
    const [goalie] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, goal), eq(agents.wireName, "coordinator")))
      .limit(1);
    await lockGoalChildParentRows(db, { goalTaskId: goal, goalieAgentId: goalie?.id ?? null });
  }
}

function validateBody(description: string, content: string, allowLargeContent = false): void {
  assertNoMemoryConflictMarkers(content);
  assertNoMemoryConflictMarkers(description);
  if (!description || description.length > 200 || /[\r\n]/.test(description))
    throw new McpToolError("Memory description must be one line of 1–200 characters");
  if (!content || (!allowLargeContent && content.length > 4096))
    throw new McpToolError("Memory content must contain 1–4096 characters");
  assertNoTaskRefs([
    { field: "description", value: description },
    { field: "content", value: content },
  ]);
}

export async function effectiveMemoryInbound(
  tx: Tx,
  projectId: string,
  seq: number,
  owners: readonly string[],
  visibilityBit?: number,
): Promise<number[]> {
  const ownerArray = sql`ARRAY[${sql.join(
    owners.map((id) => sql`${id}::text`),
    sql`, `,
  )}]::text[]`;
  const result = await tx.execute<{ seq: number }>(sql`
    WITH heads AS (SELECT DISTINCT ON (seq) * FROM memory_stages
      WHERE project_id = ${projectId} AND owner_task_id = ANY(${ownerArray}) AND status IN ('pending', 'conflict')
      ORDER BY seq, array_position(${ownerArray}, owner_task_id))
    SELECT DISTINCT source.seq FROM memory_connections c JOIN memories target ON target.id = c.to_memory
      JOIN memories source ON source.id = c.from_memory
      WHERE target.project_id = ${projectId} AND target.seq = ${seq}
        AND ${visibilityBit === undefined ? sql`true` : sql`(source.visibility & ${visibilityBit}) <> 0`}
        AND NOT EXISTS (SELECT 1 FROM heads h WHERE h.seq = source.seq)
    UNION SELECT DISTINCT h.seq FROM heads h, jsonb_array_elements(h.references) r
      WHERE h.op <> 'delete' AND (r->>'seq')::int = ${seq}
        AND ${visibilityBit === undefined ? sql`true` : sql`(h.visibility & ${visibilityBit}) <> 0`}
  `);
  return result.rows.map((row) => row.seq);
}

/** Deterministic barriers for the real staged writer; production leaves them unset. */
export const stageWriteHooks: {
  afterPrepare?: () => Promise<void>;
  beforeCommit?: () => Promise<void>;
} = {};

/** Prepares only the changed memory; the transaction writes stage-local derived rows. */
export async function writeStagedMemory(
  db: AppDb,
  session: ResolvedMcpSession,
  destination: MemoryWriteDestination,
  operation: MemoryWriteOperation,
  input: StagedMemoryWriteInput,
  visibilityBit: number,
  loadedMemoryIds: MemoryReadLedger,
  managerRepair?: { stageVersion: string; destinationVersion: string },
) {
  const managerAuthority = managerRepair !== undefined && hasManagerAuthority(session);
  if (
    (managerRepair && !managerAuthority) ||
    (!managerAuthority && !isStagingSession(session)) ||
    destination.ownerTaskId === null
  )
    throw new MemoryRoutingChangedError();
  const ownerTaskId = destination.ownerTaskId;
  const source =
    operation === "save_memory"
      ? undefined
      : await findEffectiveMemory(
          db,
          session.projectId,
          input.id ?? 0,
          destination.visibleOwnerTaskIds,
          visibilityBit,
        );
  if (operation !== "save_memory" && !source) throw new McpToolError("memory not found");
  if (
    source &&
    !managerAuthority &&
    session.role !== "coordinator" &&
    !(await loadedMemoryIds.has(source.id, db))
  )
    throw new McpToolError("you must call get_memory first before updating a memory");
  if (
    input.version !== undefined &&
    source?.versionToken !== memoryVersionSchema.parse(input.version)
  )
    throw new McpToolError("Memory changed; re-read it before writing");
  if (source?.conflict && source.stageId !== null) {
    if (input.version === undefined)
      throw new McpToolError("Memory changed; re-read it before writing");
    if (!managerAuthority)
      await assertMemoryConflictResolutionReady(
        db,
        source.stageId,
        source.stageRevision ?? source.version,
      );
    if (
      operation !== "delete_memory" &&
      source.conflict.categories.includes("description") &&
      !source.conflict.categories.includes("destination_immutable") &&
      input.description === undefined
    )
      throw new McpToolError(MEMORY_CONFLICT_DESCRIPTION_REQUIRED);
  }
  let content = input.content ?? source?.content ?? "";
  if (operation === "patch_memory") {
    const old = input.old_string ?? "";
    const occurrences = old.length === 0 ? 0 : content.split(old).length - 1;
    if (occurrences !== 1)
      throw new McpToolError(
        occurrences === 0
          ? "old_string was not found in the memory content"
          : "old_string is ambiguous",
      );
    content = content.replace(old, input.new_string ?? "");
    // The tool gate sees only the fragment; the patched body is checked here.
    await assertMarkdownDiagrams(
      [{ field: "content", markdown: content }],
      (message) => new McpToolError(message),
    );
  }
  let description = input.description ?? source?.description ?? "";
  const repairDestination = managerAuthority
    ? await findEffectiveMemory(
        db,
        session.projectId,
        input.id ?? 0,
        destination.visibleOwnerTaskIds.filter((id) => id !== ownerTaskId),
        visibilityBit,
      )
    : undefined;
  if (
    managerAuthority &&
    (!source?.conflict ||
      source.versionToken !== managerRepair.stageVersion ||
      (repairDestination?.versionToken ?? "none") !== managerRepair.destinationVersion)
  )
    throw new McpToolError("Memory conflict or destination changed; reload it");
  const currentConflict = managerAuthority
    ? repairDestination
      ? {
          description: repairDestination.description,
          content: repairDestination.content,
          kindId: repairDestination.kindId,
          visibility: repairDestination.visibility,
          version: repairDestination.versionToken,
          readOnly: repairDestination.readOnly,
          migratedToRuleAt: repairDestination.migratedToRuleAt?.toISOString() ?? null,
        }
      : null
    : source?.conflict?.current;
  const immutableConflict = source?.conflict?.categories.includes("destination_immutable") === true;
  if (immutableConflict && currentConflict) {
    if (operation === "delete_memory" || content !== currentConflict.content)
      throw new McpToolError(MEMORY_CONFLICT_IMMUTABLE);
    description = currentConflict.description;
  }
  const matchesConflictDestination =
    currentConflict != null &&
    operation !== "delete_memory" &&
    description === currentConflict.description &&
    content === currentConflict.content;
  if (
    source &&
    (source.readOnly || source.kindName === "unc" || source.migratedToRuleAt !== null) &&
    !matchesConflictDestination
  )
    throw new McpToolError(
      source.kindName === "unc"
        ? "Only the manager can modify unc-kind memories"
        : "This memory is immutable",
    );
  if (
    currentConflict &&
    (currentConflict.readOnly || currentConflict.migratedToRuleAt != null) &&
    !matchesConflictDestination
  )
    throw new McpToolError(MEMORY_CONFLICT_IMMUTABLE);
  const effectiveKindId = managerAuthority
    ? (currentConflict?.kindId ?? source?.conflict?.current?.kindId ?? source?.kindId)
    : currentConflict &&
        (matchesConflictDestination ||
          source?.conflict?.categories.includes("kind") ||
          source?.kindId === source?.conflict?.base?.kindId)
      ? currentConflict.kindId
      : source?.kindId;
  const effectiveVisibility = managerAuthority
    ? (currentConflict?.visibility ?? source?.conflict?.current?.visibility ?? source?.visibility)
    : currentConflict &&
        (matchesConflictDestination ||
          source?.conflict?.categories.includes("visibility") ||
          source?.visibility === source?.conflict?.base?.visibility)
      ? currentConflict.visibility
      : source?.visibility;
  const [kind] = source
    ? await db
        .select({ id: memoryKinds.id, name: memoryKinds.name })
        .from(memoryKinds)
        .where(eq(memoryKinds.id, effectiveKindId ?? source.kindId))
        .limit(1)
    : await db
        .select({ id: memoryKinds.id, name: memoryKinds.name })
        .from(memoryKinds)
        .where(
          and(eq(memoryKinds.projectId, session.projectId), eq(memoryKinds.name, input.kind ?? "")),
        )
        .limit(1);
  if (!kind) throw new McpToolError("Unknown memory kind");
  if (kind.name === "unc" && !matchesConflictDestination)
    throw new McpToolError("Only the manager can create unc-kind memories");
  if (
    operation === "update_memory" &&
    input.description === undefined &&
    input.content === undefined
  )
    throw new McpToolError("no fields to update");
  if (operation !== "delete_memory") validateBody(description, content, matchesConflictDestination);
  const references: MemoryStageReference[] =
    operation === "delete_memory"
      ? []
      : parseReferences(content).map((ref) => ({
          seq: ref.toSeq,
          label: ref.label,
          position: ref.position,
        }));
  const [project] = await db
    .select({ settings: projects.memorySettings, enabled: projects.memoryEnabled })
    .from(projects)
    .where(eq(projects.id, session.projectId));
  if (!project?.enabled) throw new McpToolError("Memory is disabled for this project");
  const settings = resolveMemorySettings(project.settings);
  const index =
    operation === "delete_memory"
      ? null
      : await computeMemoryIndexSafe(
          { content, description, kindName: kind.name, readOnly: false },
          settings,
          { projectId: session.projectId },
        );
  const settingsDigest = memoryWriteSettingsDigest(settings);
  await stageWriteHooks.afterPrepare?.();
  const committed = await withRuntimeMcpStagedMemoryMutationFence(
    db,
    session,
    async (fencedDb) =>
      fencedDb.transaction(async (tx) => {
        if (managerAuthority) await lockNormalTaskCreation(tx, session.projectId);
        await lockMemoryStageOwnerGroups(tx, session, destination);
        if (managerAuthority) {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, ownerTaskId))
            .for(TASK_ROW_LOCK);
          const [owner] = await tx
            .select({
              projectId: tasks.projectId,
              archived: tasks.errorArchivedAt,
              outcome: taskStates.outcome,
            })
            .from(tasks)
            .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
            .where(eq(tasks.id, ownerTaskId));
          if (
            !owner ||
            owner.projectId !== session.projectId ||
            owner.archived !== null ||
            owner.outcome === "abandoned"
          )
            throw new McpToolError("Memory repair owner is unavailable");
        }
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, session.taskId))
          .for(TASK_ROW_LOCK);
        if (managerAuthority) {
          if (!(await loadAgentManagerAuthority(tx, session.agentId)))
            throw new McpToolError("Manager authority required");
        }
        const [sessionState] = await tx
          .select({ id: taskStates.taskId, cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, session.taskId))
          .for("update");
        const [enabledProject] = await tx
          .select({ enabled: projects.memoryEnabled, settings: projects.memorySettings })
          .from(projects)
          .where(eq(projects.id, session.projectId));
        if (!enabledProject?.enabled) throw new McpToolError("Memory is disabled for this project");
        if (
          managerAuthority &&
          memoryWriteSettingsDigest(resolveMemorySettings(enabledProject.settings)) !==
            settingsDigest
        )
          throw new McpToolError("Memory settings changed; retry the repair");
        const currentDestination = await resolveMemoryWriteDestination(
          tx as never as AppDb,
          session,
        );
        if (!managerAuthority && !sameMemoryDestination(destination, currentDestination))
          throw new MemoryRoutingChangedError();
        const postmergeRepair =
          managerAuthority && source?.stageId
            ? await loadPostmergeMemoryRepairOwner(tx, {
                taskId: ownerTaskId,
                projectId: session.projectId,
                stageId: source.stageId,
                revision: source.stageRevision ?? source.version,
              })
            : null;
        if (await hasActiveTaskApplication(tx, ownerTaskId, postmergeRepair?.effect.id))
          throw new McpToolError(MEMORY_APPLICATION_IN_PROGRESS);
        const [head] =
          source === undefined
            ? []
            : await tx
                .select()
                .from(memoryStages)
                .where(
                  and(
                    eq(memoryStages.ownerTaskId, ownerTaskId),
                    eq(memoryStages.projectId, session.projectId),
                    eq(memoryStages.seq, source.seq),
                    inArray(memoryStages.status, ["pending", "conflict"]),
                  ),
                )
                .orderBy(memoryStages.id)
                .for("update")
                .limit(1);
        if (!managerAuthority && head?.status === "conflict")
          await assertMemoryConflictResolutionReady(tx, head.id, head.revision);
        if (source) {
          const current = await findEffectiveMemory(
            tx as never as AppDb,
            session.projectId,
            source.seq,
            destination.visibleOwnerTaskIds,
            visibilityBit,
          );
          if (
            current?.versionToken !== source.versionToken ||
            current.content !== source.content ||
            current.description !== source.description
          )
            throw new McpToolError("Memory changed while preparing; re-read it before writing");
        }
        if (managerAuthority) {
          const freshDestination = await findEffectiveMemory(
            tx as never as AppDb,
            session.projectId,
            input.id ?? 0,
            destination.visibleOwnerTaskIds.filter((id) => id !== ownerTaskId),
            visibilityBit,
          );
          if (
            (freshDestination?.versionToken ?? "none") !== managerRepair.destinationVersion ||
            head?.status !== "conflict"
          )
            throw new McpToolError("Memory conflict or destination changed; reload it");
          if (freshDestination?.stageId)
            await tx
              .select({ id: memoryStages.id })
              .from(memoryStages)
              .where(eq(memoryStages.id, freshDestination.stageId))
              .for("share");
          else if (freshDestination)
            await tx
              .select({ id: memories.id })
              .from(memories)
              .where(eq(memories.id, freshDestination.id))
              .for("share");
          const lockedDestination = await findEffectiveMemory(
            tx as never as AppDb,
            session.projectId,
            input.id ?? 0,
            destination.visibleOwnerTaskIds.filter((id) => id !== ownerTaskId),
            visibilityBit,
          );
          if ((lockedDestination?.versionToken ?? "none") !== managerRepair.destinationVersion)
            throw new McpToolError("Memory destination changed; reload it");
        }
        const referenceSeqs = [...new Set(references.map((ref) => ref.seq))];
        const { memories: referenceTargets } = await findEffectiveMemories(
          tx as never as AppDb,
          session.projectId,
          referenceSeqs,
          destination.visibleOwnerTaskIds,
          visibilityBit,
        );
        const targets = [];
        for (const seq of referenceSeqs) {
          if (seq === source?.seq) throw new McpToolError("Memory cannot reference itself");
          const target = referenceTargets.get(seq);
          if (!target)
            throw new McpToolError(
              `Memory reference ${String(seq)} does not exist in this task's effective view`,
            );
          if (target.stageId === null) targets.push(target.id);
        }
        if (targets.length > 0) {
          const locked = await tx
            .select({ id: memories.id })
            .from(memories)
            .where(inArray(memories.id, targets.sort()))
            .orderBy(memories.id)
            .for("key share");
          if (locked.length !== targets.length)
            throw new McpToolError("A referenced memory was deleted; retry");
        }
        if (operation === "delete_memory" && source) {
          const inbound = await effectiveMemoryInbound(
            tx,
            session.projectId,
            source.seq,
            destination.visibleOwnerTaskIds,
          );
          if (inbound.length > 0)
            throw new McpToolError(
              `Cannot delete memory ${String(source.seq)}: still referenced by memories [${inbound.join(", ")}]`,
            );
        }
        const stageId = head?.id ?? ulid();
        const seq = source?.seq ?? (await allocateMemorySeq(tx, session.projectId));
        const revision = (head?.revision ?? 0) + 1;
        const now = new Date();
        const values = {
          description,
          content,
          kindId: kind.id,
          visibility: effectiveVisibility ?? MEMORY_VISIBILITY_ALL,
          references,
          status: "pending" as const,
          conflict: null,
          revision,
          updatedAt: now,
          op:
            operation === "delete_memory"
              ? ("delete" as const)
              : head?.op === "create" ||
                  source === undefined ||
                  (source.stageId !== null && source.id === source.stageId)
                ? ("create" as const)
                : ("update" as const),
          descriptionEmbedding: index?.descriptionVector ?? null,
          indexDigest: index ? settingsDigest : null,
        };
        const currentBase = managerAuthority
          ? currentConflict
          : head?.status === "conflict"
            ? head.conflict?.current
            : undefined;
        const baseToken = currentBase?.version.match(/^s([0-9A-Za-z]+)\.(\d+)$/);
        const rebased =
          head?.status === "conflict"
            ? {
                baseKind:
                  currentBase == null
                    ? ("none" as const)
                    : baseToken
                      ? ("stage" as const)
                      : ("shared" as const),
                baseStageId: baseToken?.[1] ?? null,
                baseRevision: baseToken ? Number(baseToken[2]) : null,
                baseVersion: currentBase && !baseToken ? Number(currentBase.version) : null,
                baseDescription: currentBase?.description ?? null,
                baseContent: currentBase?.content ?? null,
                baseKindId: currentBase?.kindId ?? null,
                baseVisibility: currentBase?.visibility ?? null,
                op:
                  operation === "delete_memory"
                    ? ("delete" as const)
                    : currentBase == null
                      ? ("create" as const)
                      : ("update" as const),
              }
            : {};
        if (head)
          await tx
            .update(memoryStages)
            .set({ ...values, ...rebased })
            .where(and(eq(memoryStages.id, head.id), eq(memoryStages.revision, head.revision)));
        else
          await tx.insert(memoryStages).values({
            ...values,
            id: stageId,
            projectId: session.projectId,
            ownerTaskId,
            cycle: destination.cycle,
            seq,
            memoryId: source && source.id !== source.stageId ? source.id : null,
            baseKind: source === undefined ? "none" : source.stageId !== null ? "stage" : "shared",
            baseStageId: source?.stageId,
            baseRevision: source?.stageRevision,
            baseVersion: source?.stageId === null ? source.version : null,
            baseDescription: source?.description,
            baseContent: source?.content,
            baseKindId: source?.kindId,
            baseVisibility: source?.visibility,
          });
        await tx.delete(memoryStageChunks).where(eq(memoryStageChunks.stageId, stageId));
        if (index && index.chunks.length > 0)
          await tx
            .insert(memoryStageChunks)
            .values(index.chunks.map((chunk) => ({ ...chunk, id: ulid(), stageId })));
        const changelogId = ulid();
        await tx.insert(memoryChangelog).values({
          id: changelogId,
          projectId: session.projectId,
          seq,
          stageId,
          stagedGoalTaskId:
            destination.goalTaskId ?? (session.taskKind === "goal" ? ownerTaskId : null),
          status: "pending",
          memoryId: source && source.id !== source.stageId ? source.id : null,
          taskId: managerAuthority ? ownerTaskId : session.taskId,
          agentId: session.agentId,
          action:
            operation === "save_memory"
              ? "memory-created"
              : operation === "delete_memory"
                ? "memory-deleted"
                : "memory-updated",
          rationale:
            input.rationale ??
            (operation === "delete_memory" ? "memory deleted" : "memory created"),
          diff: {
            type: "memory",
            description: {
              old: source?.description ?? null,
              new: operation === "delete_memory" ? null : description,
            },
            content: {
              old: source?.content ?? null,
              new: operation === "delete_memory" ? null : content,
            },
          },
        });
        if (!managerAuthority && ownerTaskId !== session.taskId) {
          const originStageId = ulid();
          await tx.insert(memoryStages).values({
            ...values,
            id: originStageId,
            projectId: session.projectId,
            ownerTaskId: session.taskId,
            cycle: sessionState?.cycle ?? destination.cycle,
            seq,
            baseKind: "stage",
            appliedBaseDescription: source?.description ?? null,
            appliedBaseContent: source?.content ?? null,
            appliedBaseKindId: source?.kindId ?? null,
            appliedBaseVisibility: source?.visibility ?? null,
            baseStageId: stageId,
            baseRevision: revision,
            status: "applied",
            appliedDescription: description,
            appliedContent: content,
            appliedKindId: kind.id,
            appliedVisibility: values.visibility,
            appliedVersion: `s${stageId}.${String(revision)}`,
            settleReason: "late_goal_contribution",
            settledAt: now,
          });
          await tx
            .insert(memoryStageContributions)
            .values({ goalStageId: stageId, originStageId, originTaskId: session.taskId });
        }
        collectMemoryChangesPublication(tx, session.projectId, [ownerTaskId, session.taskId]);
        await stageWriteHooks.beforeCommit?.();
        if (head?.status === "conflict") {
          if (managerAuthority) {
            await retractObsoleteMemoryConflictNotices(tx, ownerTaskId);
            if (postmergeRepair)
              await rearmPostmergeMemoryRepairAfterResolution(tx, postmergeRepair, {
                stageId,
                revision,
                seq,
              });

            await rearmResultMemoryRepairAfterManagerResolution(tx, {
              taskId: ownerTaskId,
              stageId,
              priorRevision: head.revision,
              revision,
            });
          }
          const repairs = await tx
            .select({ id: taskEffects.id })
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, ownerTaskId),
                eq(taskEffects.effectKind, "terminal_memory_repair"),
                eq(taskEffects.state, "pending"),
              ),
            );
          for (const repair of repairs)
            await rearmEffect(tx, repair.id, {
              predicate: eq(taskEffects.state, "pending"),
              changes: { retryNotBefore: null },
            });
        }
        return {
          priorContent: source?.content ?? "",
          id: seq,
          ok: true,
          version: `s${stageId}.${String(revision)}`,
          stageId,
          changelogId,
          description,
          operation,
          warnings:
            references.length === 0 && operation !== "delete_memory"
              ? ["no_references"]
              : undefined,
        };
      }),
    async (tx) => {
      if (managerAuthority) await lockNormalTaskCreation(tx as Tx, session.projectId);
      await lockMemoryStageOwnerGroups(tx, session, destination);
      if (managerAuthority)
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, ownerTaskId))
          .for(TASK_ROW_LOCK);
    },
  );
  return committed;
}
