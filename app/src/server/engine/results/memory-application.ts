import {
  prelockCollabParentAcceptance,
  authorizeCollabParentPublication,
} from "./collab-parent-authority";
import {
  beginResultDocumentExecution,
  STALE_RESULT_DOCUMENT_APPLICATION_MESSAGE,
  consumeResultDocumentExecutionProof,
  type ResultDocumentExecutionProof,
} from "./document-application-owner";
import { assertResultRepositoryMergeSatisfactionForAttemptInTransaction } from "./provider-document-application";
import {
  assertGoalChildBranchFence,
  requestGoalChildResultChanges,
  requestResultChangesAs,
  type ResultReviewRepairOwner,
} from "./review";

import {
  handOffRestrictedMemoryRepair as conflictAccessHandOffRestrictedMemoryRepair,
  stageDisclosureVisibility,
} from "../memory/conflict-access";

import { rearmEffect } from "@/server/task-state/effects/rearm";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { dbNowPlus } from "@/server/db/sql-clock";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import {
  ProjectDeletionStartedError,
  lockNormalTaskCreation,
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
} from "@/server/db/normal-work-authority";
import { armMemoryRetentionAfterPinRelease } from "@/server/engine/memory/stage-retention";
import {
  provisionRepairCoordinator,
  armRepairCoordinatorObligation,
} from "@/server/engine/memory/repair-coordinator";
import { lockGoalOwnerPrefix } from "@/server/engine/goal-child-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { isPostmergeRepairAttempt, recordResultDocumentRepairOpened } from "./document-repair";
import { createHash } from "node:crypto";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import {
  agents,
  memories,
  memoryStages,
  projects,
  resultAttempts,
  resultMemberMergeCommands,
  taskEffects,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { lockActiveEffectLeaseForCommit, completeEffect } from "@/server/task-state/effects/lease";
import { memoryVisibleOwnerTaskIds } from "@/server/engine/memory/stage-context";
import {
  analyzeTaskMemoryHeads,
  publishTaskMemoryHeads,
  recordMemoryConflicts,
  LeaseLostError,
  memoryApplicationLeaseInterval,
  StageDriftError,
  type ConflictedHead,
} from "@/server/engine/memory/stage-apply";
import {
  formatMemoryConflictMessage,
  formatResultMemoryConflictsBlocked,
} from "@/server/engine/messages/memory-conflicts";
import { armMemoryConflictMaterialize } from "@/server/engine/memory/conflict-materialization";
import { McpToolError } from "@/server/engine/mcp-tool-error";

import type { ResultMemoryApplication } from "./memory-application-schema";

/** Called under the handoff task lock, which also fences staged writers. */
export async function freezeResultMemoryApplication(
  tx: Tx,
  taskId: string,
): Promise<ResultMemoryApplication> {
  const [task] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  if (!task) throw new StageDriftError();
  const owners = await memoryVisibleOwnerTaskIds(tx as never as AppDb, task.projectId, taskId);
  const heads = await tx
    .select({ stageId: memoryStages.id, revision: memoryStages.revision })
    .from(memoryStages)
    .where(
      and(
        eq(memoryStages.ownerTaskId, taskId),
        inArray(memoryStages.status, ["pending", "conflict"]),
      ),
    )
    .orderBy(memoryStages.id);
  return {
    ownerTaskId: taskId,
    destination: owners[1] ? { goalTaskId: owners[1] } : "shared",
    manifest: heads,
  };
}
export async function assertNoMemoryConflicts(db: AppDb | Tx, taskId: string): Promise<void> {
  const heads = await db
    .select({ seq: memoryStages.seq })
    .from(memoryStages)
    .where(and(eq(memoryStages.ownerTaskId, taskId), eq(memoryStages.status, "conflict")))
    .orderBy(memoryStages.seq);
  if (heads.length)
    throw new McpToolError(formatResultMemoryConflictsBlocked(heads.map((h) => h.seq)));
}
/** Renew only a live lease: an expired token cannot be revived by analysis. */
export function resultMemoryLease(db: AppDb, effect: TaskEffectRow) {
  const token = effect.leaseToken;
  if (!token) throw new LeaseLostError();
  return {
    renew: async (tx?: Tx) => {
      const rows = await (tx ?? db)
        .update(taskEffects)
        .set({
          leaseExpiresAt: sql`date_trunc('milliseconds', clock_timestamp() + ${memoryApplicationLeaseInterval()})`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(taskEffects.id, effect.id),
            eq(taskEffects.state, "leased"),
            eq(taskEffects.leaseToken, token),
            gt(taskEffects.leaseExpiresAt, sql`clock_timestamp()`),
          ),
        )
        .returning({ id: taskEffects.id });
      if (rows.length !== 1) throw new LeaseLostError();
    },
  };
}
export async function assertResultMemoryOwner(
  tx: Tx,
  effect: TaskEffectRow,
  input: {
    taskId: string;
    projectId?: string;
    resultId: string;
    attemptId: string;
    acceptance?: import("./review").AcceptResultAttemptInput;
    repositoryMerge?: import("./repository-merge-satisfaction").ResultRepositoryMergeSatisfaction;
  },
  options: { holdOwnerRows?: boolean } = {},
): Promise<void> {
  const ownerQuery = tx
    .select({
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      cycle: taskStates.cycle,
      current: taskResults.currentAttemptId,
      state: taskResults.state,
      attempt: resultAttempts.state,
    })
    .from(taskStates)
    .innerJoin(
      taskResults,
      and(eq(taskResults.taskId, taskStates.taskId), eq(taskResults.id, input.resultId)),
    )
    .innerJoin(
      resultAttempts,
      and(eq(resultAttempts.id, input.attemptId), eq(resultAttempts.resultId, taskResults.id)),
    )
    .where(eq(taskStates.taskId, input.taskId));
  // Held rows keep this proof valid through the caller's commit without a final recheck.
  const [owner] = options.holdOwnerRows
    ? await ownerQuery.for("share", { of: [taskResults, resultAttempts] })
    : await ownerQuery;
  if (
    !owner ||
    owner.cycle !== effect.originCycle ||
    owner.current !== input.attemptId ||
    owner.state !== "open" ||
    owner.attempt !== "submitted" ||
    (owner.phase !== "assess" &&
      !(input.repositoryMerge && owner.phase === "closed" && owner.outcome === "success"))
  )
    throw new StageDriftError();
  const evidence = input.acceptance?.goalAcceptance;
  if (evidence) {
    const [child] = await tx
      .select({ goalTaskId: tasks.goalTaskId, relatedTaskId: tasks.relatedTaskId })
      .from(tasks)
      .where(eq(tasks.id, input.taskId));
    const [parent] = await tx
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, evidence.goalTaskId));
    if (
      !parent ||
      parent.phase === "closed" ||
      child?.goalTaskId !== evidence.goalTaskId ||
      child.relatedTaskId !== evidence.goalTaskId
    )
      throw new StageDriftError();
    await assertGoalChildBranchFence(tx, {
      taskId: input.taskId,
      attemptId: input.attemptId,
      evidence,
    });
  }
  if (input.repositoryMerge && input.projectId) {
    await assertResultRepositoryMergeSatisfactionForAttemptInTransaction(tx, {
      projectId: input.projectId,
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      satisfaction: input.repositoryMerge,
    });
  }
  if (
    !effect.leaseToken ||
    (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken: effect.leaseToken }))
      .outcome !== "applied"
  )
    throw new LeaseLostError();
}

export async function runResultMemoryApplication(
  db: AppDb,
  effect: TaskEffectRow,
  input: import("./provider-document-application").ResultProviderDocumentApplicationEffectPayload,
  options: { executionProof?: ResultDocumentExecutionProof } = {},
): Promise<
  | { outcome: "settled" }
  | { outcome: "retry_scheduled" }
  | { outcome: "retryable"; error: string }
  | { outcome: "compensated"; error: string }
  | null
> {
  const executionProof = options.executionProof ?? (await beginResultDocumentExecution(db, effect));
  if (executionProof && "outcome" in executionProof)
    return { outcome: "compensated", error: STALE_RESULT_DOCUMENT_APPLICATION_MESSAGE };
  if (executionProof) consumeResultDocumentExecutionProof(executionProof, effect, "memory");
  const memory = input.memory;
  if (!memory || memory.manifest.length === 0) return null;
  if (memory.ownerTaskId !== input.taskId) throw new StageDriftError();
  try {
    const lease = resultMemoryLease(db, effect);
    // Analysis renews the lease before its first read.
    const analysis = await analyzeTaskMemoryHeads(db, { ...memory, lease });
    if (analysis.conflicts.length)
      return await repairResultMemoryConflicts(db, effect, input, analysis.conflicts);
    const published = await publishTaskMemoryHeads(db, {
      ...memory,
      accepted: analysis.accepted,
      noops: analysis.noops,
      lease,
      beforeTaskLock: async (tx) => {
        if (input.acceptance?.parentAcceptance) {
          await prelockCollabParentAcceptance(tx, input.taskId, input.acceptance.parentAcceptance);
          await authorizeCollabParentPublication(
            tx,
            input.taskId,
            input.acceptance.parentAcceptance,
          );
        }
      },
      assertOwner: (tx) => assertResultMemoryOwner(tx, effect, input, { holdOwnerRows: true }),
    });
    if (published.status === "conflict")
      return await repairResultMemoryConflicts(db, effect, input, published.conflicts);
    return null;
  } catch (error) {
    if (
      error instanceof ProjectDeletionStartedError ||
      error instanceof AccountDeletionStartedError
    )
      return { outcome: "compensated", error: error.code };
    throw error;
  }
}

export async function repairResultMemoryConflicts(
  db: AppDb,
  effect: TaskEffectRow,
  input: {
    taskId: string;
    projectId: string;
    resultId: string;
    attemptId: string;
    acceptance?: import("./review").AcceptResultAttemptInput;
    repositoryMerge?: import("./repository-merge-satisfaction").ResultRepositoryMergeSatisfaction;
    premergeCommandId?: string;
  },
  conflicts: ConflictedHead[],
): Promise<
  { outcome: "settled" } | { outcome: "retry_scheduled" } | { outcome: "retryable"; error: string }
> {
  const [task] = await db
    .select({ slug: projects.slug, goalTaskId: tasks.goalTaskId, kind: tasks.kind })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId));
  if (!task) throw new StageDriftError();
  const [attempt] = await db
    .select({ coordinator: resultAttempts.coordinatorAgentId })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, input.attemptId));
  const leaseToken = effect.leaseToken;
  if (!leaseToken) throw new LeaseLostError();
  const { effectKind, id: effectId } = effect;
  if (effectKind !== "result_document_apply" && effectKind !== "result_member_merge")
    throw new StageDriftError();
  const repairOwner: ResultReviewRepairOwner =
    effectKind === "result_document_apply"
      ? { effectKind, effectId, leaseToken, reason: "memory_conflict" }
      : { effectKind, effectId, leaseToken };
  const [recipient] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
  const restricted =
    conflicts.some(
      (c) => c.snapshot.current != null && (c.snapshot.current.visibility & 2) === 0,
    ) || !(await coordinatorMayDiscloseConflicts(db, conflicts));
  await resultMemoryRepairHooks.afterDisclosureDecision?.();
  const provisioned = restricted
    ? { kind: "unavailable" as const, reason: "Manager repair required" }
    : recipient
      ? { kind: "agent" as const, agentId: recipient.id }
      : await db.transaction(async (tx) => {
          await prelockResultMemoryOwner(tx, input.taskId);
          return provisionRepairCoordinator(tx, {
            projectId: input.projectId,
            taskId: input.taskId,
          });
        });
  const recipientAgentId = provisioned.kind === "agent" ? provisioned.agentId : undefined;
  // A post-merge repair replacement carries the merged attempt's satisfaction
  // but is accepted in its open cycle, so its conflicts repair in that cycle.
  const closedCycle =
    input.repositoryMerge !== undefined && !(await isPostmergeRepairAttempt(db, input));
  const variant = closedCycle
    ? "postmerge"
    : task.goalTaskId
      ? "goal_child"
      : task.kind === "goal"
        ? "goal"
        : attempt?.coordinator === null
          ? "completion"
          : "task";
  const seqs = conflicts.map((c) => ({
    seq: c.seq,
    categories: c.snapshot.categories,
    path: `$UNC_AGENT_DIR/${task.slug}/mem/${c.seq}.md`,
    ...(!restricted && c.snapshot.current
      ? { currentDescription: c.snapshot.current.description }
      : {}),
    ...(c.snapshot.proposed ? { proposedDescription: c.snapshot.proposed.description } : {}),
  }));
  const feedback = restricted
    ? "Manager repair required. Open the project manager chat and ask it to run repair_memory_conflict for this task. The original task retains the memory repair; no restricted content is sent to its coordinator."
    : formatMemoryConflictMessage(variant, { seqs });
  const digest = createHash("sha256")
    .update(JSON.stringify(conflicts.map((c) => [c.stageId, c.expectedRevision, c.snapshot])))
    .digest("hex");
  if (closedCycle) {
    await db.transaction(async (tx) => {
      await prelockResultMemoryOwner(tx, input.taskId);
      await assertResultMemoryOwner(tx, effect, input);
      const recorded = await recordMemoryConflicts(tx, {
        ownerTaskId: input.taskId,
        conflicts: conflicts.map((c) => ({
          stageId: c.stageId,
          expectedRevision: c.expectedRevision,
          snapshot: c.snapshot,
        })),
      });
      if (restricted) {
        await conflictAccessHandOffRestrictedMemoryRepair(tx, input.taskId);
      }
      await recordResultDocumentRepairOpened(tx, {
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        proposalRef: `memory://${conflicts[0]?.seq}`,
        reason: feedback,
        repairKind: "post_merge",
        confirmedProposalIds: [],
        unresolvedProposalIds: [],
        mergeCommitSha: input.repositoryMerge?.mergeCommitSha ?? null,
        memoryHeads: recorded.heads.map(({ stageId, revision, seq }) => ({
          stageId,
          revision,
          seq,
        })),
        memoryMessage: feedback,
      });
      await assertResultMemoryOwner(tx, effect, input);
      // The recorded repair, not the provider failure budget, owns the next leased pass.
      await rearmEffect(tx, effect.id, {
        availableAt: dbNowPlus(sql`interval '30 seconds'`),
        predicate: eq(taskEffects.leaseToken, leaseToken),
        changes: {
          lastError: restricted ? "Manager repair required" : "Post-merge memory repair pending",
          attemptState: null,
          ...effectRetryReset,
        },
      });
    });
    return { outcome: "retry_scheduled" };
  }

  const beforeWrite = async (tx: Tx) => {
    if (input.premergeCommandId) {
      const [command] = await tx
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, input.premergeCommandId))
        .for("update");
      if (
        !command ||
        command.taskId !== input.taskId ||
        command.attemptId !== input.attemptId ||
        command.state !== "pending" ||
        command.providerMutationState !== "not_started"
      )
        throw new StageDriftError();
    }
    await assertResultMemoryOwner(tx, effect, input);
    // The feedback discloses the staged and destination descriptions. Coordinator
    // access revoked since the decision retries into the manager-only path.
    if (!restricted && !(await coordinatorMayDiscloseConflicts(tx, conflicts, { lock: true })))
      throw new StageDriftError();
  };
  const onQueued = async (tx: Tx, pendingInputId: string | null) => {
    const recorded = await recordMemoryConflicts(tx, {
      ownerTaskId: input.taskId,
      conflicts: conflicts.map((c) => ({
        stageId: c.stageId,
        expectedRevision: c.expectedRevision,
        snapshot: c.snapshot,
      })),
    });
    if (restricted) {
      await conflictAccessHandOffRestrictedMemoryRepair(tx, input.taskId);
    }
    if (pendingInputId !== null && recipientAgentId !== undefined) {
      await armMemoryConflictMaterialize(tx, {
        taskId: input.taskId,
        pendingInputId,
        recipientAgentId,
        heads: recorded.heads,
      });
    }
    await armRepairCoordinatorObligation(tx, {
      projectId: input.projectId,
      taskId: input.taskId,
      notice: {
        variant,
        seqs,
        heads: recorded.heads.map(({ stageId, revision, seq }) => ({ stageId, revision, seq })),
        resultAttemptId: input.attemptId,
        ...(pendingInputId !== null && recipientAgentId !== undefined
          ? { noticeBacked: true as const }
          : {}),
      },
    });
    if (
      (await lockActiveEffectLeaseForCommit(tx, { id: effect.id, leaseToken })).outcome !==
      "applied"
    )
      throw new LeaseLostError();
    if ((await completeEffect(tx, { id: effect.id, leaseToken })).outcome !== "applied")
      throw new LeaseLostError();
    await armMemoryRetentionAfterPinRelease(tx, input.taskId);
  };
  const categories = new Set(conflicts.flatMap(({ snapshot }) => snapshot.categories));
  const labels = new Set(
    Array.from(categories, (category) => {
      switch (category) {
        case "destination_deleted":
          return "deleted";
        case "destination_immutable":
          return "read only";
        case "delete_referenced":
          return "still referenced";
        case "missing_reference":
          return "missing references";
        case "size_limit":
          return "too large";
        default:
          return "changed elsewhere";
      }
    }),
  );
  const memoryRepairReason = `Merge not attempted: ${conflicts.length} staged memory ${conflicts.length === 1 ? "change needs" : "changes need"} repair${labels.size ? ` (${Array.from(labels).join(", ")})` : ""}`;
  const commandId = `result-memory-conflict:${input.attemptId}:${digest}`;
  if (task.goalTaskId && recipientAgentId !== undefined) {
    const [goalie] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.taskId, task.goalTaskId), eq(agents.wireName, "coordinator")))
      .limit(1);
    if (!goalie) throw new McpToolError("memory repair goalie is unavailable");
    await requestGoalChildResultChanges(db, {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      goalTaskId: task.goalTaskId,
      goalieAgentId: goalie.id,
      targetCoordinatorAgentId: recipientAgentId,
      goalieProcess: {
        executionGeneration: goalie.executionGeneration,
        spawnIncarnationId: goalie.turnIncarnationId,
      },
      feedback,
      commandId,
      repairOwner,
      beforeWrite,
      onQueued,
    });
  } else {
    await requestResultChangesAs(
      db,
      {
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        actor: { kind: "system", ingress: "effect_callback" },
        feedback,
        commandId,
      },
      {
        repairOwner,
        mergeFailureReason: memoryRepairReason,
        recipientAgentId,
        allowNoRecipient: true,
        ...(restricted ? { feedback: "none" as const } : {}),
        beforeWrite,
        onQueued,
      },
    );
  }
  return { outcome: "settled" };
}

export const resultMemoryRepairHooks: { afterDisclosureDecision?: () => Promise<void> } = {};

/**
 * Whether the coordinator may read every conflicted stage under the stage
 * disclosure rule. `lock` share-locks the destinations, fencing visibility
 * changes until commit; the stage rows are fenced by their revision.
 */
async function coordinatorMayDiscloseConflicts(
  db: AppDb | Tx,
  conflicts: readonly ConflictedHead[],
  options: { lock?: true } = {},
): Promise<boolean> {
  const stageIds = conflicts.map((c) => c.stageId);
  if (options.lock)
    await db
      .select({ id: memories.id })
      .from(memoryStages)
      .innerJoin(memories, eq(memories.id, memoryStages.memoryId))
      .where(inArray(memoryStages.id, stageIds))
      .orderBy(memories.id)
      .for("share", { of: [memories] });
  const stages = await db
    .select({ visibility: stageDisclosureVisibility() })
    .from(memoryStages)
    .where(inArray(memoryStages.id, stageIds));
  return (
    stages.length === new Set(stageIds).size &&
    stages.every((stage) => (stage.visibility & 2) !== 0)
  );
}

export async function prelockResultMemoryOwner(
  tx: Tx,
  taskId: string,
  options: { memberMergePreflight?: true } = {},
): Promise<void> {
  const [relation]: { projectId: string; accountId?: string | null }[] =
    options.memberMergePreflight
      ? await tx
          .select({ projectId: tasks.projectId, accountId: projects.accountId })
          .from(tasks)
          .leftJoin(projects, eq(projects.id, tasks.projectId))
          .where(eq(tasks.id, taskId))
      : await tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId));
  if (!relation) throw new StageDriftError();
  if (options.memberMergePreflight) {
    // The locked project read still checks that we hold its current account.
    await lockNormalWorkAccounts(tx, {
      accountIds: relation.accountId ? [relation.accountId] : [],
    });
    await lockNormalWorkProjects(tx, [relation.projectId]);
  } else {
    await lockNormalTaskCreation(tx, relation.projectId);
  }
  const owners = await memoryVisibleOwnerTaskIds(tx as never as AppDb, relation.projectId, taskId);
  if (owners[1]) await lockGoalOwnerPrefix(tx, { goalTaskId: owners[1], ownerTaskId: taskId });
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
  await tx
    .select({ taskId: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, taskId))
    .for("update");
}
