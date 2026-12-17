import { and, desc, eq, gt, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  agents,
  memories,
  memoryChangelog,
  projects,
  roles,
  tasks,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { stageDisclosureVisibility } from "@/server/engine/memory/conflict-access";
import { memoryVisibilityMask } from "@/server/engine/memory/search";
import { soloTaskSql } from "@/server/engine/solo-task";

/**
 * A changelog row's audience includes `visibilityBit`: the staged proposal's
 * disclosure, else the live memory's visibility, else the visibility a delete
 * recorded in its diff. The query must left-join `memories` on `memoryId`.
 */
export function changelogVisibleTo(visibilityBit: number): SQL {
  return sql`(coalesce((SELECT ${stageDisclosureVisibility("history_stage")} FROM memory_stages history_stage WHERE history_stage.id = ${memoryChangelog.stageId}), ${memories.visibility}, (${memoryChangelog.diff}->>'visibility')::int, 4) & ${visibilityBit}) <> 0`;
}

export type ChangelogRowWithSeq = Pick<
  typeof memoryChangelog.$inferSelect,
  "memoryId" | "action" | "diff" | "rationale" | "status" | "projectId" | "seq"
> & {
  memorySeq: number | null;
};

/**
 * Collapse changelog rows into human-readable summary lines.
 * - Created+deleted in same set → transient, skip
 * - Created+updated → single "created" line with update count
 */
export function summarizeChangelog(
  rows: ChangelogRowWithSeq[],
  /** Render each memory id-only with this note instead of its description and rationale. */
  hidden?: string,
): {
  memoryLines: string[];
} {
  const memoryEntries = rows.filter((c) => c.diff?.type === "memory" && c.status !== "discarded");

  const byMemory = new Map<string, ChangelogRowWithSeq[]>();
  for (const c of memoryEntries) {
    const key =
      c.projectId !== null && c.seq !== null ? `${c.projectId}:${String(c.seq)}` : c.memoryId;
    if (key === null) continue;
    const list = byMemory.get(key) ?? [];
    list.push(c);
    byMemory.set(key, list);
  }

  const memoryLines: string[] = [];
  for (const entries of byMemory.values()) {
    const actions = entries.map((e) => e.action);
    if (actions.includes("memory-created") && actions.includes("memory-deleted")) {
      continue;
    }
    const seq = entries.find((e) => e.memorySeq != null)?.memorySeq;
    const idLabel = seq != null ? String(seq) : "?";
    const statusLabel = entries.some((entry) => entry.status === "pending") ? "staged" : "applied";
    if (hidden) {
      const action = actions.includes("memory-deleted")
        ? "deleted"
        : actions.includes("memory-created")
          ? "created"
          : "updated";
      memoryLines.push(`- [${idLabel}] [${statusLabel}] ${action}: ${hidden}`);
      continue;
    }
    if (actions.includes("memory-deleted")) {
      const del = entries.find((e) => e.action === "memory-deleted");
      const desc = del?.diff?.type === "memory" ? del.diff.description?.old : null;
      memoryLines.push(`- [${idLabel}] [${statusLabel}] deleted${desc ? `: ${desc}` : ""}`);
      continue;
    }
    if (actions.includes("memory-created")) {
      const create = entries.find((e) => e.action === "memory-created");
      const desc = create?.diff?.type === "memory" ? create.diff.description?.new : null;
      const updateCount = entries.filter((e) => e.action === "memory-updated").length;
      const suffix = updateCount > 0 ? ` (updated ${String(updateCount)}x after)` : "";
      memoryLines.push(
        `- [${idLabel}] [${statusLabel}] created${desc ? `: ${desc}` : ""}${suffix}`,
      );
      continue;
    }
    // Collapse all updates of this memory into one line: union of changed
    // fields, with every distinct rationale listed beneath (sub-bullets when
    // there is more than one). Avoids the same memory appearing N times.
    const fieldSet = new Set<string>();
    const rationales: string[] = [];
    for (const c of entries) {
      if (c.diff?.type === "memory") {
        for (const k of ["description", "content", "kind"] as const) {
          if (c.diff[k] != null) fieldSet.add(k);
        }
      }
      const r = c.rationale.trim();
      if (r && !rationales.includes(r)) rationales.push(r);
    }
    const changedFields = (["description", "content", "kind"] as const)
      .filter((k) => fieldSet.has(k))
      .join(", ");
    if (rationales.length <= 1) {
      const why = rationales[0] ? `: ${rationales[0]}` : "";
      memoryLines.push(`- [${idLabel}] [${statusLabel}] updated (${changedFields})${why}`);
    } else {
      memoryLines.push(`- [${idLabel}] [${statusLabel}] updated (${changedFields}):`);
      for (const r of rationales) memoryLines.push(`    - ${r}`);
    }
  }

  return { memoryLines };
}

/** A completed pass a task-owned validator finished in a settled round. */
export interface ReviewedMemoryPass {
  validationId: string;
  number: number;
  createdAt: Date;
}

export interface PendingValidationMemoryChanges {
  lines: string[];
  /** Newest counted changelog row, for idempotent re-verification commands. */
  newestChangelogId: string | null;
  /** The newest such Result pass: only Result passes review memory, so its start bounds the listed changes. */
  cutoff: ReviewedMemoryPass | null;
  /** The newest such pass of any kind: it supplies the memory re-verification reviewer. */
  reviewer: ReviewedMemoryPass | null;
}

const NONE: PendingValidationMemoryChanges = {
  lines: [],
  newestChangelogId: null,
  cutoff: null,
  reviewer: null,
};

/**
 * Memory changes a solo task's validator has not reviewed yet: the task's
 * changes by non-validator agents newer than the start of the last completed
 * Result pass a task-owned validator finished in a settled round, whoever
 * requested it, or all of them before any. A solo task has no coordinator
 * reviewing another agent's memory, so its validator takes that role on
 * Result passes. Empty outside solo tasks and memory-enabled projects.
 */
export async function loadPendingValidationMemoryChanges(
  db: AppDb | Tx,
  taskId: string,
): Promise<PendingValidationMemoryChanges> {
  const [task] = await db
    .select({
      workflowId: tasks.workflowId,
      memoryEnabled: projects.memoryEnabled,
      solo: soloTaskSql(tasks.id),
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task?.memoryEnabled || task.workflowId === null) return NONE;
  if (!task.solo) return NONE;

  const newestReviewedPass = async (resultOnly: boolean) => {
    const [pass] = await db
      .select({
        validationId: validations.id,
        number: validations.number,
        createdAt: validations.createdAt,
      })
      .from(validations)
      .innerJoin(validationRounds, eq(validationRounds.id, validations.roundId))
      // Only the task's own validators review its memory, whoever requested the
      // pass: a goalie-requested pass on that validator lists the changes too.
      // A goal-owned pass does not.
      .innerJoin(
        agents,
        and(eq(agents.id, validations.validatorAgentId), eq(agents.taskId, validations.taskId)),
      )
      .where(
        and(
          eq(validations.taskId, taskId),
          eq(validations.status, "completed"),
          eq(validationRounds.status, "settled"),
          resultOnly ? eq(validations.kind, "result") : undefined,
        ),
      )
      .orderBy(desc(validations.createdAt), desc(validations.id))
      .limit(1);
    return pass ?? null;
  };
  // Sequential: `db` may be a transaction, which runs one query at a time.
  const cutoff = await newestReviewedPass(true);
  const reviewer = await newestReviewedPass(false);

  const rows = await db
    .select({
      id: memoryChangelog.id,
      memoryId: memoryChangelog.memoryId,
      action: memoryChangelog.action,
      diff: memoryChangelog.diff,
      rationale: memoryChangelog.rationale,
      status: memoryChangelog.status,
      projectId: memoryChangelog.projectId,
      seq: memoryChangelog.seq,
      createdAt: memoryChangelog.createdAt,
      memorySeq: sql<number | null>`coalesce(${memoryChangelog.seq}, ${memories.seq})`,
      visible: sql<boolean>`${changelogVisibleTo(memoryVisibilityMask("validator", true))}`,
    })
    .from(memoryChangelog)
    .innerJoin(agents, eq(agents.id, memoryChangelog.agentId))
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .leftJoin(memories, eq(memories.id, memoryChangelog.memoryId))
    .where(
      and(
        eq(memoryChangelog.taskId, taskId),
        eq(roles.isValidator, false),
        cutoff ? gt(memoryChangelog.createdAt, cutoff.createdAt) : undefined,
      ),
    )
    .orderBy(memoryChangelog.createdAt, memoryChangelog.id);
  // A change outside the validator's audience is still listed, id-only, so no
  // change drops out of review silently and nothing about it is disclosed.
  const lines = [
    ...summarizeChangelog(rows.filter((row) => row.visible)).memoryLines,
    ...summarizeChangelog(
      rows.filter((row) => !row.visible),
      "not visible to validators",
    ).memoryLines,
  ];
  if (lines.length === 0) return { ...NONE, cutoff, reviewer };
  return { lines, newestChangelogId: rows.at(-1)?.id ?? null, cutoff, reviewer };
}
