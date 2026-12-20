import {
  discoverHumanTextReferencesInTransaction,
  lockHumanTextReferenceAuthorityInTransaction,
  lockHumanTextReferenceOwnersInTransaction,
  registerHumanTextReferenceParticipantsInTransaction,
  type PreparedHumanTextReferences,
  type HumanTextReferenceInput,
} from "@/server/engine/human-text-attachments";
import type { RoutingAuthorityFence } from "@/server/integrations/routing/access-fence";
import { lockDocumentBindingAuthorities } from "@/server/integrations/provider-sync-storage";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import {
  resolveDocumentGoalContextFromTask,
  lockDocumentMemberProjects,
} from "@/server/engine/goal-document-staging";
import {
  isRootCollabTask,
  lockRootCollabTaskRows,
  parentFirstTaskOrder,
  rootCollabTaskSql,
} from "@/server/task-state/task-batch-locks";
import {
  NormalWorkPreparationChangedError,
  withNormalWorkProviderPrefix,
} from "@/server/db/normal-work-authority";
import type { ResultDocumentPublicationAdmission } from "./document-publication";
import {
  prepareResultPublicationAuthority,
  prelockResultPublicationAuthority,
  prelockResultPublicationParticipants,
  recheckResultPublicationParticipants,
  resultPublicationAuthorityFences,
} from "./publication-authority";
import {
  ValidationCancellationConflictError,
  ResultReviewPreparationStaleError,
} from "../validation-cancellation-errors";
import { describeDbError } from "@/server/db/error";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  documentBindings,
  resultItems,
  projects,
  resultAttempts,
  taskStates,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  currentResultValidationCancellationRequest,
  currentResultValidationRoundQuery,
  prelockValidationCancellationOwners,
  readResultInvalidationOwners,
  readValidationCancellationOwnerHints,
  type ReadValidationCancellationOwnerHints,
  readCurrentResultValidationCancellationRequest,
  type ResultInvalidationOwners,
  type ValidationCancellationPrelock,
} from "@/server/engine/validation-rounds";
import {
  RESULT_ACCEPTED_VALIDATION_CANCEL_REASON,
  RESULT_CHANGES_VALIDATION_CANCEL_REASON,
} from "@/server/engine/validation-cancellation-events";

/** Public entry points retry discovery only after the entire transaction rolled back. */
export async function retryResultReviewPreparation<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (
        !(
          error instanceof ValidationCancellationConflictError ||
          error instanceof NormalWorkPreparationChangedError
        ) ||
        attempt >= 2
      )
        throw error;
    }
  }
}

export interface PrepareResultReviewTransactionInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  decision: "accept" | "changes_requested";
  publicationAdmission?: ResultDocumentPublicationAdmission;
  actorUserId?: string;
  /** Original text from a verified human, not a rendered review delivery. */
  humanFeedback?: Omit<HumanTextReferenceInput, "taskId">;
}

/** Read-only discovery; safe before the press dispatcher's authority fences. */
export async function prepareResultReviewTransaction(
  db: AppDb | Tx,
  input: PrepareResultReviewTransactionInput,
) {
  const projectOwners =
    input.decision === "accept" &&
    input.actorUserId !== undefined &&
    input.publicationAdmission === undefined;
  const round = projectOwners
    ? currentResultValidationRoundQuery(db, input.taskId).as("review_round")
    : null;
  const query = db
    .select({
      ...(round
        ? {
            currentRound: {
              roundId: round.roundId,
              resultId: round.resultId,
              attemptId: round.attemptId,
            },
          }
        : {}),
      bindingAuthorityIds: sql<string[]>`ARRAY(
        SELECT ${documentBindings.id} FROM ${resultItems}
        JOIN ${documentBindings} ON ${documentBindings.documentId} = ${resultItems.documentId}
        WHERE ${resultItems.attemptId} = ${input.attemptId}
        ORDER BY ${documentBindings.id}
      )`,
      parentTaskId: tasks.parentTaskId,
      id: tasks.id,
      kind: tasks.kind,
      relatedTaskId: tasks.relatedTaskId,
      goalTaskId: tasks.goalTaskId,
      cycle: resultAttempts.cycle,
      projectId: tasks.projectId,
      accountId: projects.accountId,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      resultAttempts,
      and(
        eq(resultAttempts.id, input.attemptId),
        eq(resultAttempts.resultId, input.resultId),
        eq(resultAttempts.taskId, tasks.id),
      ),
    );
  const [task] = await (round ? query.leftJoinLateral(round, sql`true`) : query)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  const cancellationInput = {
    taskId: input.taskId,
    reason:
      input.decision === "accept"
        ? RESULT_ACCEPTED_VALIDATION_CANCEL_REASON
        : RESULT_CHANGES_VALIDATION_CANCEL_REASON,
    ...(input.decision === "accept"
      ? { findingClosedReason: "accepted" as const }
      : { policy: "result_changes_exact_round" as const }),
  };
  const cancellationRequest = round
    ? currentResultValidationCancellationRequest(cancellationInput, task?.currentRound)
    : await readCurrentResultValidationCancellationRequest(db, cancellationInput);
  const documentGoal = task ? await resolveDocumentGoalContextFromTask(db, task) : null;
  const parentTaskIds = [
    ...new Set(
      [task?.parentTaskId, task?.relatedTaskId, task?.goalTaskId, documentGoal?.goalTaskId].filter(
        (id): id is string => id != null && id !== input.taskId,
      ),
    ),
  ].sort();
  const parentCancellationRequests = [];
  const ownerTaskIds = new Set<string>(parentTaskIds);
  const validatorAgentIds = new Set<number>();
  const validatorRuntimeIds = new Set<string>();
  const addOwners = (owners: ResultInvalidationOwners) => {
    for (const id of owners.ownerTaskIds) ownerTaskIds.add(id);
    for (const id of owners.validatorAgentIds) validatorAgentIds.add(id);
    for (const id of owners.runtimeIds) validatorRuntimeIds.add(id);
  };
  // An accept witness selects the invalidation owners; a changes witness reads its own.
  const ownOwners = await readResultInvalidationOwners(
    db,
    input.taskId,
    input.decision === "accept" ? cancellationRequest : undefined,
    task ? (task.goalTaskId ?? null) : undefined,
    { projectOwners },
  );
  addOwners(ownOwners);
  const ownCancellationHints =
    cancellationRequest && input.decision === "changes_requested"
      ? {
          request: cancellationRequest,
          owners: await readValidationCancellationOwnerHints(db, cancellationRequest),
        }
      : ownOwners.hints;
  for (const id of ownCancellationHints?.owners.prefixTaskIds ?? []) ownerTaskIds.add(id);
  for (const taskId of parentTaskIds) {
    const request = await readCurrentResultValidationCancellationRequest(db, {
      taskId,
      reason: "Validation cancelled because the submitted Result became stale.",
    });
    if (request) parentCancellationRequests.push(request);
    const parentOwners = await readResultInvalidationOwners(db, taskId, request);
    addOwners(parentOwners);
  }
  // Only root collabs precede the goal prefix. Structurally owned collabs
  // lock with the other children; related-only collabs are roots.
  const otherTaskIds = [...ownerTaskIds].filter((id) => id !== input.taskId);
  const collabTaskIds = [
    ...(task && isRootCollabTask(task) ? [input.taskId] : []),
    ...(otherTaskIds.length === 0
      ? []
      : (
          await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(inArray(tasks.id, otherTaskIds), rootCollabTaskSql()))
        ).map((row) => row.id)),
  ].sort();
  const prepared = {
    actorUserId: input.actorUserId ?? input.publicationAdmission?.actorUserId,
    projectId: task?.projectId,
    accountId: task?.accountId,
    documentGoal,
    publicationAdmission: input.publicationAdmission,
    publicationPreparation: input.publicationAdmission
      ? await prepareResultPublicationAuthority(db, input.publicationAdmission)
      : null,
    taskId: input.taskId,
    bindingAuthorityIds: task?.bindingAuthorityIds ?? [],
    goalTaskId: task?.goalTaskId ?? null,
    parentTaskId: task?.parentTaskId ?? null,
    resultId: input.resultId,
    attemptId: input.attemptId,
    decision: input.decision,
    cycle: task?.cycle ?? undefined,
    parentTaskIds,
    parentCancellationRequests,
    cancellationRequest,
    ownerTaskIds: [...ownerTaskIds].sort(),
    collabTaskIds,
    validatorAgentIds: [...validatorAgentIds].sort((a, b) => a - b),
    validatorRuntimeIds: [...validatorRuntimeIds].sort(),
  };
  if (input.humanFeedback?.markdown.trim()) {
    if ("$client" in db) throw new Error("Result feedback requires its writer transaction");
    if (
      input.decision !== "changes_requested" ||
      (prepared.actorUserId && prepared.actorUserId !== input.humanFeedback.userId)
    )
      throw new ResultReviewPreparationStaleError(
        "Result feedback author conflicts with the review",
      );
    reviewReferences.set(
      prepared,
      await discoverHumanTextReferencesInTransaction(db, {
        ...input.humanFeedback,
        taskId: input.taskId,
      }),
    );
  }
  if (cancellationRequest && ownCancellationHints?.request === cancellationRequest)
    preparedCancellationHints.set(prepared, ownCancellationHints);
  return prepared;
}

/**
 * The owner hints discovery read for the prepared cancellation request. Kept
 * out of the prepared value so the post-lock recheck compares owners only.
 */
const reviewReferences = new WeakMap<object, PreparedHumanTextReferences>();
const reviewBindingAuthorityHeld = new WeakMap<object, Tx>();

/** Register extra reference projects before the routing provider fence is consumed. */
export async function prelockResultReviewReferenceParticipants(
  tx: Tx,
  prepared: PreparedResultReviewTransaction,
): Promise<void> {
  const refs = reviewReferences.get(prepared);
  if (refs) await registerHumanTextReferenceParticipantsInTransaction(tx, refs);
}

const preparedCancellationHints = new WeakMap<object, ReadValidationCancellationOwnerHints>();

export type PreparedResultReviewTransaction = Awaited<
  ReturnType<typeof prepareResultReviewTransaction>
>;
export interface ResultReviewTransactionPrelocks {
  prepared: PreparedResultReviewTransaction;
  cancellationPrelock: ValidationCancellationPrelock | null;
}
const heldReviewPrelocks = new WeakMap<Tx, ResultReviewTransactionPrelocks>();
const currentDocumentGoalPrelocks = new WeakMap<Tx, ResultReviewTransactionPrelocks>();

/** Available only after discovery was rechecked under this transaction's final task lock. */
export function currentResultReviewDocumentGoal(tx: Tx, taskId: string) {
  const held = currentDocumentGoalPrelocks.get(tx);
  return held?.prepared.taskId === taskId ? { context: held.prepared.documentGoal } : undefined;
}

/** Locks only. Call before task/delivery/action locks, in the same transaction. */
export async function prelockResultReviewTransaction(
  rawTx: Tx,
  input: PreparedResultReviewTransaction,
  options: { noWait?: boolean } = {},
): Promise<void> {
  const humanRefs = reviewReferences.get(input);
  if (humanRefs && reviewBindingAuthorityHeld.get(input) !== rawTx)
    await prelockResultReviewReferenceParticipants(rawTx, input);
  if (input.publicationPreparation)
    await prelockResultPublicationParticipants(rawTx, input.publicationPreparation);
  await withNormalWorkProviderPrefix(rawTx, async () => {
    if (reviewBindingAuthorityHeld.get(input) !== rawTx)
      await lockDocumentBindingAuthorities(rawTx, input.bindingAuthorityIds);
    if (humanRefs) await lockHumanTextReferenceAuthorityInTransaction(rawTx, humanRefs);
    if (input.publicationPreparation) {
      await prelockResultPublicationAuthority(rawTx, input.publicationPreparation);
    } else if (input.actorUserId && input.projectId) {
      await lockDocumentMemberProjects(
        rawTx,
        [input.projectId],
        input.actorUserId,
        undefined,
        input.accountId ? [input.accountId] : undefined,
      );
    }
  });
  // Discovery ran once before these locks; the review body rechecks it under
  // the final task lock (`assertResultReviewTransactionPrelocksCurrent`).
  const heldTaskIds = humanRefs ? [input.taskId, ...input.ownerTaskIds] : undefined;
  if (humanRefs && heldTaskIds)
    await lockHumanTextReferenceOwnersInTransaction(rawTx, humanRefs, heldTaskIds);
  await lockRootCollabTaskRows(rawTx, input.collabTaskIds, options);
  for (const request of input.parentCancellationRequests) {
    await prelockValidationCancellationOwners(rawTx, request, { ...options, heldTaskIds });
  }
  await acquireGoalChildEntry(rawTx, input.taskId, input.parentTaskId, null, options);
  const otherParentTaskIds = input.parentTaskIds.filter((id) => id !== input.parentTaskId);
  if (otherParentTaskIds.length) {
    await rawTx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, otherParentTaskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK, options.noWait ? { noWait: true } : undefined);
    await rawTx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(inArray(taskStates.taskId, otherParentTaskIds))
      .orderBy(taskStates.taskId)
      .for("update", options.noWait ? { noWait: true } : undefined);
  }
  const cancellationPrelock = input.cancellationRequest
    ? await prelockValidationCancellationOwners(rawTx, input.cancellationRequest, {
        ...options,
        hints: preparedCancellationHints.get(input),
        heldTaskIds,
      })
    : null;
  if (input.publicationPreparation?.participants) {
    try {
      await rawTx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.taskId))
        .for(TASK_ROW_LOCK, options.noWait ? { noWait: true } : undefined);
    } catch (error) {
      if (options.noWait && describeDbError(error)?.code === "55P03")
        throw new NormalWorkPreparationChangedError();
      throw error;
    }
    await recheckResultPublicationParticipants(rawTx, input.publicationPreparation);
  }
  const { publicationPreparation } = input;
  const copied = structuredClone({ ...input, publicationPreparation: null });
  const publicationIdentity = publicationPreparation
    ? (({ participants, ...identity }) => ({
        ...structuredClone(identity),
        ...(participants ? { participants } : {}),
      }))(publicationPreparation)
    : null;
  heldReviewPrelocks.set(rawTx, {
    prepared: { ...copied, publicationPreparation: publicationIdentity },
    cancellationPrelock,
  });
}

/** Reuse only this transaction's exact review prefix, never a caller-forged proof. */
export function resultReviewTransactionPrelocks(
  tx: Tx,
  input: PrepareResultReviewTransactionInput,
): ResultReviewTransactionPrelocks | undefined {
  const held = heldReviewPrelocks.get(tx);
  if (!held || held.prepared.taskId !== input.taskId) return undefined;
  if (
    held.prepared.resultId !== input.resultId ||
    held.prepared.attemptId !== input.attemptId ||
    held.prepared.decision !== input.decision ||
    (held.prepared.actorUserId !== undefined &&
      input.actorUserId !== undefined &&
      held.prepared.actorUserId !== input.actorUserId) ||
    JSON.stringify(held.prepared.publicationAdmission) !==
      JSON.stringify(input.publicationAdmission)
  ) {
    throw new ResultReviewPreparationStaleError(
      "Result review prelock belongs to another decision",
    );
  }
  return held;
}

/** Re-read mutable discovery under the final task lock; a changed prefix retries. */
export async function assertResultReviewTransactionPrelocksCurrent(
  tx: Tx,
  held: ResultReviewTransactionPrelocks,
): Promise<void> {
  const current = await prepareResultReviewTransaction(tx, held.prepared);
  if (JSON.stringify(current) !== JSON.stringify(held.prepared)) {
    const changed = (Object.keys(current) as (keyof PreparedResultReviewTransaction)[])
      .filter((field) => JSON.stringify(current[field]) !== JSON.stringify(held.prepared[field]))
      .map((field) => field.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`));
    throw new ResultReviewPreparationStaleError(
      `Result attempt ${held.prepared.attemptId} changed while its review was being locked (${changed.join(", ") || "field order"}); retry`,
    );
  }
  currentDocumentGoalPrelocks.set(tx, held);
}

/** Public capability preparation must contribute these before its prelock callback. */
export async function resultReviewTransactionAuthorityFences(
  db: AppDb | Tx,
  prepared: PreparedResultReviewTransaction,
  options: { updateInstallationIds?: readonly string[] } = {},
) {
  const fences: RoutingAuthorityFence[] = prepared.publicationPreparation
    ? await resultPublicationAuthorityFences(db, prepared.publicationPreparation)
    : [];
  const humanRefs = reviewReferences.get(prepared);
  const updateInstallationIds = [...new Set(options.updateInstallationIds ?? [])].sort();
  if (humanRefs || updateInstallationIds.length) {
    fences.push({
      leading: true,
      identity: {
        authorityKind: "result_review_bindings",
        lockOwner: JSON.stringify([prepared.bindingAuthorityIds, updateInstallationIds]),
        projectId: prepared.projectId ?? "",
      },
      async acquire(tx) {
        // The routing destination can take UPDATE on an installation of its own.
        // Lock it in the same order and final mode as the reviewed document bindings.
        await lockDocumentBindingAuthorities(tx, prepared.bindingAuthorityIds, {
          updateInstallationIds,
        });
        if (humanRefs) await lockHumanTextReferenceAuthorityInTransaction(tx, humanRefs);
        reviewBindingAuthorityHeld.set(prepared, tx);
      },
    });
  }
  return fences;
}
