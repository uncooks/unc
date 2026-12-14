import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/server/task-state/tx";
import {
  memories,
  memoryStages,
  resultAttempts,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { canDiscloseMemoryStage } from "../memory/conflict-access";
import type { MemoryConflictHead } from "../memory/conflict-materialization";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { loadRecordedResultDocumentRepair } from "./document-repair";
import { repositoryMergeSatisfactionSchema } from "./repository-merge-satisfaction-schema";
import { managerResolvedMemoryHeadsSchema } from "./memory-repair-continuation-schema";

const postmergePayloadSchema = z
  .object({
    projectId: z.string(),
    taskId: z.string(),
    resultId: z.string(),
    attemptId: z.string(),
    repositoryMerge: repositoryMergeSatisfactionSchema,
    managerResolvedMemoryHeads: managerResolvedMemoryHeadsSchema.optional(),
  })
  .loose();

/** Caller holds the task lock. Only its exact recorded, closed-cycle Result repair is mutable. */
export async function loadPostmergeMemoryRepairOwner(
  tx: Tx,
  input: { taskId: string; projectId: string; stageId: string; revision: number },
) {
  const [owner] = await tx
    .select({
      projectId: tasks.projectId,
      archived: tasks.errorArchivedAt,
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      cycle: taskStates.cycle,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, input.taskId));
  if (
    !owner ||
    owner.projectId !== input.projectId ||
    owner.archived !== null ||
    owner.phase !== "closed" ||
    owner.outcome !== "success"
  )
    return null;
  const effects = await tx
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
        eq(taskEffects.originCycle, owner.cycle),
        inArray(taskEffects.state, ["pending", "leased"]),
      ),
    );
  for (const effect of effects) {
    const parsed = postmergePayloadSchema.safeParse(effect.payload);
    if (!parsed.success) continue;
    const payload = parsed.data;
    if (
      payload.taskId !== input.taskId ||
      payload.projectId !== input.projectId ||
      payload.attemptId !== effect.target
    )
      continue;
    const [attempt] = await tx
      .select({
        state: resultAttempts.state,
        resultState: taskResults.state,
        current: taskResults.currentAttemptId,
      })
      .from(resultAttempts)
      .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
      .where(
        and(
          eq(resultAttempts.id, payload.attemptId),
          eq(resultAttempts.taskId, input.taskId),
          eq(resultAttempts.resultId, payload.resultId),
        ),
      );
    if (
      attempt?.state !== "submitted" ||
      attempt.resultState !== "open" ||
      attempt.current !== payload.attemptId
    )
      continue;
    const repair = await loadRecordedResultDocumentRepair(tx, {
      taskId: input.taskId,
      attemptId: payload.attemptId,
    });
    if (
      repair?.payload.repairKind !== "post_merge" ||
      repair.payload.resultId !== payload.resultId ||
      repair.payload.mergeCommitSha !== payload.repositoryMerge.mergeCommitSha ||
      !repair.payload.memoryHeads?.some(
        (head) => head.stageId === input.stageId && head.revision === input.revision,
      )
    )
      continue;
    return { effect, payload };
  }
  return null;
}

export async function rearmPostmergeMemoryRepairAfterResolution(
  tx: Tx,
  owner: NonNullable<Awaited<ReturnType<typeof loadPostmergeMemoryRepairOwner>>>,
  head: MemoryConflictHead,
) {
  await rearmEffect(tx, owner.effect.id, {
    predicate: inArray(taskEffects.state, ["pending", "leased"]),
    changes: {
      payload: {
        ...owner.payload,
        managerResolvedMemoryHeads: [
          ...(owner.payload.managerResolvedMemoryHeads ?? []).filter(
            (prior) => prior.stageId !== head.stageId,
          ),
          head,
        ],
      },
      lastError: null,
      attemptState: null,
      ...effectRetryReset,
    },
  });
}

/** Lock current destinations through the caller's reopen transaction; never trust a snapshot's audience. */
export async function postmergeMemoryRepairGate(
  tx: Tx,
  heads: readonly MemoryConflictHead[],
  resolved: readonly MemoryConflictHead[] = [],
): Promise<{ blocked: boolean; unresolved: MemoryConflictHead[]; managerContinuation: boolean }> {
  const rows = await tx
    .select({
      id: memoryStages.id,
      revision: memoryStages.revision,
      seq: memoryStages.seq,
      status: memoryStages.status,
      memoryId: memoryStages.memoryId,
    })
    .from(memoryStages)
    .where(
      inArray(
        memoryStages.id,
        heads.map((head) => head.stageId),
      ),
    )
    .orderBy(asc(memoryStages.id))
    .for("share");
  const ids = rows.flatMap((row) => (row.memoryId ? [row.memoryId] : []));
  if (ids.length)
    await tx
      .select({ id: memories.id })
      .from(memories)
      .where(inArray(memories.id, ids))
      .orderBy(asc(memories.id))
      .for("share");
  const unresolved: MemoryConflictHead[] = [];
  for (const head of heads) {
    const row = rows.find((row) => row.id === head.stageId && row.seq === head.seq);
    if (!row) return { blocked: true, unresolved: [], managerContinuation: false };
    if (
      resolved.some(
        (clean) =>
          clean.stageId === row.id && clean.seq === row.seq && clean.revision === row.revision,
      ) &&
      row.status === "pending"
    )
      continue;
    if (
      row.status !== "conflict" ||
      row.revision !== head.revision ||
      !(await canDiscloseMemoryStage(tx, row.id, 2))
    )
      return { blocked: true, unresolved: [], managerContinuation: false };
    unresolved.push(head);
  }
  return { blocked: false, unresolved, managerContinuation: unresolved.length === 0 };
}
