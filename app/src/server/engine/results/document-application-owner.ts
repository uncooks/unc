import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  accounts,
  documentProposals,
  members,
  projects,
  taskResults,
  memoryStages,
  integrationActionReceipts,
  resultAttempts,
  resultReviews,
  type ResultReviewAbandonmentCode,
  resultMemberMergeCommands,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { effectRetryReset } from "@/server/task-state/effects/retry-state";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { prepareExpiredExternalEffectAdmission } from "@/server/task-state/effects/external";
import { taskStateDbNow } from "@/server/task-state/time";
import { appendUserResultDecision } from "./user-decisions";
import { LeaseLostError } from "@/server/engine/memory/stage-apply";
import { settleEffectOwnerMutations } from "@/server/task-state/effects/settlement";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { armResultAcceptOutcomeNotice } from "@/server/engine/result-accept-outcome-notice";
import { loadRecordedResultDocumentRepair } from "./document-repair";
import { repositoryMergeSatisfactionSchema } from "./repository-merge-satisfaction-schema";

const postmergeApplicationIdentity = z.object({
  taskId: z.string(),
  resultId: z.string(),
  attemptId: z.string(),
  repositoryMerge: repositoryMergeSatisfactionSchema,
});

export const STALE_RESULT_DOCUMENT_APPLICATION_MESSAGE =
  "Result document application no longer owns a submitted attempt";

/** NULL belongs to legacy journals and cannot certify absence of execution. */
export function documentApplicationOwnsAttempt(effect: TaskEffectRow): boolean {
  if (
    effect.resultDocumentExecutionState === "released" ||
    effect.resultDocumentExecutionState === "settled"
  )
    return false;
  return effect.resultDocumentExecutionState !== null || effect.state !== "succeeded";
}

export async function lockDocumentApplicationTask(tx: Tx, taskId: string): Promise<void> {
  await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
}

export async function loadDocumentApplicationOwner(
  db: AppDb | Tx,
  taskId: string,
  attemptId: string,
) {
  return (await loadDocumentApplicationOwnership(db, taskId, attemptId)).owner;
}

/** One generation snapshot; a writer holds the task before consuming the next generation. */
export async function loadDocumentApplicationOwnership(
  db: AppDb | Tx,
  taskId: string,
  attemptId: string,
) {
  const effects = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, taskId),
        eq(taskEffects.target, attemptId),
        eq(taskEffects.effectKind, "result_document_apply"),
      ),
    )
    .orderBy(
      desc(taskEffects.resultDocumentGeneration),
      desc(taskEffects.createdAt),
      desc(taskEffects.id),
    );
  let latestGeneration: number | null = null;
  for (const effect of effects) {
    if (documentApplicationOwnsAttempt(effect)) return { owner: effect };
    if (effect.resultDocumentExecutionState === null && effect.state === "succeeded") {
      const [accepted] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attemptId));
      if (accepted?.state !== "accepted") return { owner: effect };
    }
    const generation = effect.resultDocumentGeneration;
    if (generation !== null && (latestGeneration === null || generation > latestGeneration))
      latestGeneration = generation;
  }
  return { owner: null, nextGeneration: (latestGeneration ?? 0) + 1 };
}

const executionProofBrand = Symbol("ResultDocumentExecutionProof");
export interface ResultDocumentExecutionProof {
  readonly [executionProofBrand]: true;
}
const executionProofs = new WeakMap<
  ResultDocumentExecutionProof,
  {
    effectId: string;
    leaseToken: string;
    generation: number | null;
    remaining: Set<"memory" | "documents">;
  }
>();

/** Each executor may consume the committed fence once, only for its exact leased generation. */
export function consumeResultDocumentExecutionProof(
  proof: ResultDocumentExecutionProof,
  effect: TaskEffectRow,
  scope: "memory" | "documents",
): void {
  const owner = executionProofs.get(proof);
  if (
    !owner ||
    owner.effectId !== effect.id ||
    owner.leaseToken !== effect.leaseToken ||
    owner.generation !== effect.resultDocumentGeneration ||
    !owner.remaining.delete(scope)
  )
    throw new LeaseLostError();
}

/** Commit before execution; one task-prefix lock and exact-lease owner CAS create the proof. */
export async function beginResultDocumentExecution(
  db: AppDb,
  effect: TaskEffectRow,
): Promise<ResultDocumentExecutionProof | { outcome: "stale" } | undefined> {
  if (effect.effectKind !== "result_document_apply") return undefined;
  const leaseToken = effect.leaseToken;
  if (!leaseToken) throw new LeaseLostError();
  const boundary = productionTaskEntityMutationBoundary(db);
  const executionStarted = await boundary.settle(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, effect.taskId, async (tx) => {
        const liveOwner = and(
          eq(taskEffects.id, effect.id),
          eq(taskEffects.taskId, effect.taskId),
          eq(taskEffects.target, effect.target),
          eq(taskEffects.effectKind, "result_document_apply"),
          eq(taskEffects.state, "leased"),
          eq(taskEffects.leaseToken, leaseToken),
          sql`${taskEffects.leaseExpiresAt} > clock_timestamp()`,
          sql`${taskEffects.resultDocumentGeneration} IS NOT DISTINCT FROM ${effect.resultDocumentGeneration}`,
          sql`${taskEffects.resultDocumentExecutionState} IS DISTINCT FROM 'released' AND ${taskEffects.resultDocumentExecutionState} IS DISTINCT FROM 'settled'`,
          sql`NOT EXISTS (SELECT 1 FROM task_effects other WHERE other.task_id = ${effect.taskId} AND other.target = ${effect.target} AND other.effect_kind = 'result_document_apply' AND other.id <> ${effect.id}
        AND (other.result_document_execution_state IN ('not_started', 'started') OR (other.result_document_execution_state IS NULL AND (other.state <> 'succeeded' OR EXISTS (SELECT 1 FROM result_attempts attempt WHERE attempt.id = other.target AND attempt.state <> 'accepted')))))`,
        );
        // Started and legacy unknown generations retain their receipt-reconciliation authority.
        // Repository-only settlement can own the attempt without a pending acceptance review.
        const startable = sql`
          ${taskEffects.resultDocumentExecutionState} IS DISTINCT FROM 'not_started'
          OR (
            EXISTS (
              SELECT 1 FROM result_attempts attempt
              JOIN task_results result ON result.id = attempt.result_id AND result.task_id = attempt.task_id
              WHERE attempt.id = ${taskEffects.target} AND attempt.task_id = ${taskEffects.taskId}
                AND attempt.state = 'submitted' AND result.current_attempt_id = attempt.id
                AND result.state = 'open'
            )
            AND (
              (${taskEffects.resultDocumentReviewId} IS NULL
                AND NOT (${taskEffects.payload} ? 'acceptance' OR ${taskEffects.payload} ? 'serverCompletion'))
              OR EXISTS (
                SELECT 1 FROM result_reviews review
                WHERE review.id = ${taskEffects.resultDocumentReviewId}
                  AND review.task_id = ${taskEffects.taskId}
                  AND review.attempt_id = ${taskEffects.target} AND review.state = 'pending'
              )
            )
          )`;
        const [started] = await tx
          .update(taskEffects)
          .set({
            resultDocumentExecutionState: "started",
            resultDocumentExecutionStartedAt: sql`coalesce(${taskEffects.resultDocumentExecutionStartedAt}, clock_timestamp())`,
          })
          .where(and(liveOwner, startable))
          .returning({ id: taskEffects.id });
        if (started) return { value: true, sources: [] };
        // Diagnose a failed CAS only while this same generation still owns the live lease.
        const [stale] = await tx
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(and(liveOwner, sql`NOT (${startable})`))
          .limit(1);
        if (!stale) throw new LeaseLostError();
        return { value: false, sources: [] };
      }),
    ),
    [effect.taskId],
  );
  if (!executionStarted) return { outcome: "stale" };
  const proof: ResultDocumentExecutionProof = Object.freeze({
    [executionProofBrand]: true as const,
  });
  executionProofs.set(proof, {
    effectId: effect.id,
    leaseToken,
    generation: effect.resultDocumentGeneration,
    remaining: new Set(["memory", "documents"]),
  });
  return proof;
}

const documentReleaseMergeReason = {
  converted_to_changes_requested: "Merge cancelled: changes were requested",
  result_cancelled: "Merge cancelled: this Result was cancelled",
  result_invalidated: "Merge cancelled: this Result is no longer current",
  parent_deleted: "Merge cancelled: the parent task was deleted",
  document_application_owner_dead:
    "Merge not attempted: document application stopped before it finished. Retry acceptance",
  "linked parent unavailable": "Merge not attempted: the linked parent task is unavailable",
  "Result document application effect is malformed":
    "Merge not attempted: the document application request is invalid",
  "Result document application repository ownership conflicts":
    "Merge not attempted: the document application does not match the repository",
  "Result document application effect has no settlement command":
    "Merge not attempted: the document application has no completion command",
  "server-owned application identity conflicts":
    "Merge not attempted: the document application no longer matches this task",
  "Result document application effect has no acceptance request hash":
    "Merge not attempted: the document application could not verify the acceptance request",
  "Result document application acceptance identity conflicts":
    "Merge not attempted: the document application belongs to a different acceptance",
} satisfies Record<ResultReviewAbandonmentCode, string>;

export function documentReleaseMergeFailureReason(code: ResultReviewAbandonmentCode): string {
  return documentReleaseMergeReason[code];
}

/** The task and effect are already held by the settlement owner transaction. */
export async function releaseUnstartedResultDocumentApplication(
  tx: Tx,
  effect: TaskEffectRow,
  code: ResultReviewAbandonmentCode,
): Promise<boolean> {
  const [current] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, effect.id))
    .for("update");
  if (
    current?.resultDocumentExecutionState !== "not_started" ||
    current.resultDocumentExecutionStartedAt !== null
  )
    return false;
  if (current.effectKind === "result_document_apply") {
    const application = postmergeApplicationIdentity.safeParse(current.payload);
    if (
      application.success &&
      application.data.taskId === current.taskId &&
      application.data.attemptId === current.target
    ) {
      const repair = await loadRecordedResultDocumentRepair(tx, {
        taskId: current.taskId,
        attemptId: current.target,
        applicationEffectId: current.id,
        applicationGeneration: current.resultDocumentGeneration ?? 0,
      });
      if (
        repair?.payload.repairKind === "post_merge" &&
        repair.payload.resultId === application.data.resultId &&
        repair.payload.mergeCommitSha === application.data.repositoryMerge.mergeCommitSha
      )
        return false;
    }
  }
  // A contradictory receipt or settled proposal denies release even if a corrupt marker says otherwise.
  const [receipt] = await tx
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.taskId, current.taskId),
        sql`(${integrationActionReceipts.idempotencyKey} LIKE ${`result-document-apply:${current.target}:%`} OR ${integrationActionReceipts.idempotencyKey} LIKE ${`result-goal-document-apply:${current.target}:%`})`,
      ),
    )
    .limit(1);
  const [applied] = await tx
    .select({ id: documentProposals.id })
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.taskId, current.taskId),
        eq(documentProposals.state, "applied"),
        sql`EXISTS (SELECT 1 FROM result_items i WHERE i.attempt_id = ${current.target} AND i.document_proposal_id = ${documentProposals.id})`,
      ),
    )
    .limit(1);
  const [publishedMemory] = await tx
    .select({ id: memoryStages.id })
    .from(memoryStages)
    .where(
      and(
        eq(memoryStages.ownerTaskId, current.taskId),
        eq(memoryStages.status, "applied"),
        sql`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${JSON.stringify(current.payload)}::jsonb->'memory'->'manifest') = 'array' THEN ${JSON.stringify(current.payload)}::jsonb->'memory'->'manifest' ELSE '[]'::jsonb END) item WHERE item->>'stageId' = ${memoryStages.id})`,
      ),
    )
    .limit(1);
  if (receipt || applied || publishedMemory) return false;
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Exact task/effect settlement owns this release CAS and declares all changed sources below.
  await tx
    .update(taskEffects)
    .set({
      resultDocumentExecutionState: "released",
      state: "dead",
      leaseToken: null,
      leaseExpiresAt: null,
      lastError: code,
      updatedAt: await taskStateDbNow(tx),
    })
    .where(eq(taskEffects.id, current.id));
  if (current.resultDocumentReviewId) {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The release holds the task and exact linked review; source declaration follows the atomic refusal.
    const [abandoned] = await tx
      .update(resultReviews)
      .set({ state: "abandoned", abandonmentCode: code, abandonedAt: await taskStateDbNow(tx) })
      .where(
        and(
          eq(resultReviews.id, current.resultDocumentReviewId),
          eq(resultReviews.taskId, current.taskId),
          eq(resultReviews.attemptId, current.target),
          eq(resultReviews.state, "pending"),
        ),
      )
      .returning({ id: resultReviews.id });
    if (abandoned)
      await armResultAcceptOutcomeNotice(tx, {
        applyEffectId: current.id,
        status: "acceptance_not_applied",
      });
  }
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Task-first release abandons only unsent commands and declares the command source below.
  const abandonedMerges = await tx
    .update(resultMemberMergeCommands)
    .set({
      state: "abandoned",
      claimToken: null,
      claimExpiresAt: null,
      providerCallDeadlineAt: null,
      takeoverReadyAt: null,
      lastErrorCode: "document_application_not_started",
      lastErrorAt: await taskStateDbNow(tx),
    })
    .where(
      and(
        eq(resultMemberMergeCommands.taskId, current.taskId),
        eq(resultMemberMergeCommands.attemptId, current.target),
        eq(resultMemberMergeCommands.state, "pending"),
        eq(resultMemberMergeCommands.providerMutationState, "not_started"),
      ),
    )
    .returning();
  for (const command of abandonedMerges)
    await appendUserResultDecision(tx, current.taskId, {
      userId: command.actorUserId,
      commandId: command.commandId,
      resultId: command.resultId,
      attemptId: command.attemptId,
      decision: "merge_failed",
      reason: documentReleaseMergeFailureReason(code),
    });
  await declareTaskEntitySources(tx, current.taskId, [
    "task_effects",
    "result_reviews",
    ...(abandonedMerges.length ? ["result_member_merge_commands" as const] : []),
  ]);
  return true;
}

/** Started/unknown work retains its original generation and receipt identities. */
export async function recoverResultDocumentApplication(
  tx: Tx,
  effect: TaskEffectRow,
  now: Date,
  options: { resumeNow?: boolean } = {},
): Promise<void> {
  if (
    await releaseUnstartedResultDocumentApplication(tx, effect, "document_application_owner_dead")
  )
    return;
  const [current] = await tx.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
  if (!current || ["released", "settled"].includes(current.resultDocumentExecutionState ?? ""))
    return;
  const [authority] = await tx
    .select({
      projectDeletion: projects.canvasDeletionStartedAt,
      flags: projects.flags,
      accountDeletion: accounts.deletionStartedAt,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(eq(tasks.id, current.taskId));
  if (
    !authority ||
    authority.projectDeletion ||
    authority.accountDeletion ||
    authority.flags?.providerReportDeletionToken
  )
    return;
  const admission = await prepareExpiredExternalEffectAdmission(tx, current, now);
  if (admission?.blocked) {
    await productionTaskEntityMutationBoundary().mutateInTransaction(
      tx,
      effect.taskId,
      async (tx) => {
        await tx
          .update(taskEffects)
          .set({ availableAt: new Date(now.getTime() + 86_400_000) })
          .where(eq(taskEffects.id, current.id));
        return { value: undefined, sources: [] };
      },
    );
    return;
  }
  const availableAt = new Date(
    Math.max(
      now.getTime() + (options.resumeNow ? 0 : 86_400_000),
      current.availableAt.getTime(),
      current.retryNotBefore?.getTime() ?? 0,
    ),
  );
  await productionTaskEntityMutationBoundary().mutateInTransaction(
    tx,
    effect.taskId,
    async (tx) => {
      await tx
        .update(taskEffects)
        .set({ ...effectRetryReset })
        .where(eq(taskEffects.id, current.id));
      return { value: undefined, sources: [] };
    },
  );
  await rearmEffect(tx, current.id, {
    reset: false,
    availableAt,
    changes: { lastError: "application_reconcile_required" },
  });
}

/** Parent detachment admits receipt reconciliation for these exact started generations. */
export async function wakeDetachedParentDocumentApplications(
  tx: Tx,
  taskId: string,
  abandonedReviewIds: string[],
): Promise<void> {
  if (!abandonedReviewIds.length) return;
  const candidates = and(
    eq(taskEffects.taskId, taskId),
    eq(taskEffects.effectKind, "result_document_apply"),
    eq(taskEffects.resultDocumentExecutionState, "started"),
    inArray(taskEffects.resultDocumentReviewId, abandonedReviewIds),
    inArray(taskEffects.state, ["pending", "dead"]),
  );
  const effects = await tx
    .select({ id: taskEffects.id, retryGaveUpAt: taskEffects.retryGaveUpAt })
    .from(taskEffects)
    .where(candidates)
    .orderBy(asc(taskEffects.id))
    .for("update");
  for (const effect of effects) {
    if (effect.retryGaveUpAt) {
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Caller holds the surviving task owner; reset the locked effect's exhausted retry episode.
      await tx.update(taskEffects).set(effectRetryReset).where(eq(taskEffects.id, effect.id));
    }
    await rearmEffect(tx, effect.id, { clearRetryGate: true, predicate: candidates });
  }
}

/** A recovery request is not a new review; the frozen acceptance retains its command identity. */
export async function requestResultDocumentApplicationRecovery(
  tx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    actorUserId?: string;
    projectId?: string;
  },
  options: { terminalOnly?: boolean; now?: Date } = {},
): Promise<TaskEffectRow | null> {
  await lockDocumentApplicationTask(tx, input.taskId);
  const owner = await loadDocumentApplicationOwner(tx, input.taskId, input.attemptId);
  if (!owner) return null;
  const [eligible] = await tx
    .select({ projectId: tasks.projectId })
    .from(resultAttempts)
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .innerJoin(tasks, eq(tasks.id, resultAttempts.taskId))
    .where(
      and(
        eq(resultAttempts.id, input.attemptId),
        eq(resultAttempts.taskId, input.taskId),
        eq(resultAttempts.resultId, input.resultId),
        eq(resultAttempts.state, "submitted"),
        eq(taskResults.state, "open"),
        eq(taskResults.currentAttemptId, input.attemptId),
        input.projectId ? eq(tasks.projectId, input.projectId) : undefined,
      ),
    )
    .limit(1);
  if (!eligible) return null;
  if (input.actorUserId) {
    const [membership] = await tx
      .select({ id: members.id })
      .from(projects)
      .innerJoin(
        members,
        and(eq(members.organizationId, projects.accountId), eq(members.userId, input.actorUserId)),
      )
      .where(eq(projects.id, eligible.projectId))
      .for("share", { of: members })
      .limit(1);
    if (!membership) throw new McpToolError("project membership is no longer active");
  }
  const [current] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, owner.id))
    .for("update");
  if (!current) return null;
  if (current.state !== "dead" && current.state !== "succeeded")
    return options.terminalOnly ? null : current;
  await recoverResultDocumentApplication(tx, current, await dueWorkTime(tx, options.now), {
    resumeNow: true,
  });
  const [recovered] = await tx.select().from(taskEffects).where(eq(taskEffects.id, current.id));
  if (!recovered || ["released", "settled"].includes(recovered.resultDocumentExecutionState ?? ""))
    return null;
  await declareTaskEntitySources(tx, input.taskId, ["task_effects"]);
  return recovered;
}

/** Bounded orphan-owner recovery shares the DB-only generic effect recovery cadence. */
export function retainedDocumentApplicationCandidatesQuery(db: AppDb, now: Date, limit: number) {
  const attempt = db
    .select({ resultId: resultAttempts.resultId })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.id, taskEffects.target),
        eq(resultAttempts.taskId, taskEffects.taskId),
        eq(resultAttempts.state, "submitted"),
        sql`(SELECT true FROM ${taskResults}
          WHERE ${taskResults.id} = ${resultAttempts.resultId}
            AND ${taskResults.projectId} = ${resultAttempts.projectId}
            AND (SELECT ${taskResults.state} = 'open'
              AND ${taskResults.currentAttemptId} = ${resultAttempts.id}) IS TRUE
          LIMIT 1) IS TRUE`,
        sql`(SELECT true FROM ${projects}
          WHERE ${projects.id} = ${resultAttempts.projectId}
            AND ${projects.canvasDeletionStartedAt} IS NULL
            AND ${projects.flags}->>'providerReportDeletionToken' IS NULL
            AND (SELECT true FROM ${accounts} WHERE ${accounts.id} = ${projects.accountId}
              AND ${accounts.deletionStartedAt} IS NULL LIMIT 1) IS TRUE
          LIMIT 1) IS TRUE`,
      ),
    )
    .limit(1)
    .as("attempt");
  return db
    .select({ effect: taskEffects, resultId: attempt.resultId })
    .from(taskEffects)
    .innerJoinLateral(attempt, sql`true`)
    .where(
      and(
        sql`${taskEffects.effectKind} = 'result_document_apply'`,
        sql`${taskEffects.state} IN ('dead', 'succeeded')`,
        sql`${taskEffects.resultDocumentExecutionState} IS DISTINCT FROM 'released' AND ${taskEffects.resultDocumentExecutionState} IS DISTINCT FROM 'settled'`,
        sql`${taskEffects.availableAt} <= ${now}::timestamptz`,
        sql`greatest(${taskEffects.availableAt}, ${taskEffects.retryNotBefore}) <= ${now}::timestamptz`,
      ),
    )
    .orderBy(asc(taskEffects.availableAt), asc(taskEffects.id))
    .limit(limit);
}

export async function sweepRetainedResultDocumentApplications(
  db: AppDb,
  options: { limit?: number; now?: Date; signal?: AbortSignal } = {},
): Promise<{ inspected: number; rearmed: number }> {
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit <= 0)
    throw new RangeError("expired effect sweep limit must be a positive integer");
  const now = await dueWorkTime(db, options.now);
  options.signal?.throwIfAborted();
  const candidates = await retainedDocumentApplicationCandidatesQuery(db, now, limit);
  options.signal?.throwIfAborted();
  const resultIds = new Map(candidates.map(({ effect, resultId }) => [effect.id, resultId]));
  const mutations = await settleEffectOwnerMutations(
    db,
    candidates.map(({ effect }) => effect),
    async (tx, candidate) => {
      const resultId = resultIds.get(candidate.id);
      if (!resultId) return { outcome: "lost_lease" };
      const owner = await loadDocumentApplicationOwner(tx, candidate.taskId, candidate.target);
      if (owner?.id !== candidate.id) return { outcome: "lost_lease" };
      const recovered = await requestResultDocumentApplicationRecovery(
        tx,
        {
          taskId: candidate.taskId,
          attemptId: candidate.target,
          resultId,
        },
        { terminalOnly: true, now },
      );
      const [after] = recovered
        ? [recovered]
        : await tx.select().from(taskEffects).where(eq(taskEffects.id, candidate.id));
      return {
        outcome:
          recovered || after?.resultDocumentExecutionState === "released"
            ? "applied"
            : "lost_lease",
        effect: after,
      };
    },
  );
  return {
    inspected: candidates.length,
    rearmed: mutations.filter((row) => row.outcome === "applied" && row.effect?.state === "pending")
      .length,
  };
}
