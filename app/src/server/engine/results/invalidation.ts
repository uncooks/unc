import { settlePendingAcceptanceOnAttemptExit } from "@/server/engine/result-accept-outcome-notice";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import { ulid } from "ulid";
import { formatResultInvalidatedMessage } from "@/server/engine/messages";
import { insertPendingAgentInput, type EventRow } from "@/server/engine/pending-input-insert";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  documentBindings,
  documentObservations,
  documentProposals,
  documents,
  integrationActionReceipts,
  resultAttempts,
  resultItems,
  taskResults,
  taskStates,
  tasks,
  validations,
  type ArtifactType,
} from "@/server/db/schema";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import {
  cancelTaskCardMutation,
  lockTaskCardMutation,
  recordTaskCardUpsert,
  type ReservedTaskCardMutation,
} from "@/server/task-state/card-publication";
import {
  applyLockedValidationCancellation,
  discoverAndLockValidationCancellation,
  prelockValidationCancellationOwners,
  readCurrentResultValidationCancellationRequest,
  type LockedValidationCancellation,
} from "@/server/engine/validation-rounds";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import {
  armSpawnForQueuedInputInTransaction,
  ordinarySpawnFromQueuedInputRoute,
  publishAndDispatchArmedSpawns,
  type ArmedAgentSpawnRepair,
} from "@/server/engine/spawn-repair";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import type { Tx } from "@/server/task-state/tx";
import { notReconcileRecordedArtifact } from "@/server/artifacts/reconcile-recorded";
import type { TaskSlice } from "@/server/engine/task-views";
import { lockResultInputRows } from "@/server/engine/results/items";
import { loadFrozenLinkedChildSource } from "@/server/engine/results/linked-child-projection";
import { resultDocumentApplicationActionIdPatterns } from "@/server/engine/results/goal-document-publication-schema";
import { publishValidationCancellationOwnerTasks } from "@/server/engine/validation-cancellation-publication";

export interface FrozenResultInvalidationPostcommit {
  taskId: string;
  coordinatorAgentId: number | null;
  coordinatorExecutionGeneration: number | null;
  /** The spawn owner armed with the notice when the coordinator had no process. */
  armedSpawn: ArmedAgentSpawnRepair | null;
  /** The notice's transcript row, published by the flush below. */
  systemInput: EventRow | null;
  slices: readonly TaskSlice[];
  validationOwnerTaskIds: readonly string[];
}

export type FrozenResultInvalidationPostcommitCollector = FrozenResultInvalidationPostcommit[];

export async function flushFrozenResultInvalidationPostcommit(
  db: AppDb,
  work: readonly FrozenResultInvalidationPostcommit[],
): Promise<void> {
  const byTask = new Map<
    string,
    FrozenResultInvalidationPostcommit & {
      slices: TaskSlice[];
      armedSpawns: ArmedAgentSpawnRepair[];
    }
  >();
  for (const item of work) {
    const current = byTask.get(item.taskId);
    byTask.set(item.taskId, {
      ...item,
      slices: [...new Set([...(current?.slices ?? []), ...item.slices])],
      armedSpawns: [...(current?.armedSpawns ?? []), ...(item.armedSpawn ? [item.armedSpawn] : [])],
    });
  }
  for (const item of work) {
    if (item.systemInput) await publishInsertedTaskEvent(db, item.systemInput);
  }
  for (const item of byTask.values()) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: item.taskId,
      signals: [{ tag: "taskChanged" }, { tag: "taskStateChanged" }, { tag: "validationChanged" }],
      slices: item.slices,
    });
    await publishAndDispatchArmedSpawns(db, item.armedSpawns);
    if (item.coordinatorAgentId !== null && item.coordinatorExecutionGeneration !== null) {
      await requestPendingInputDrain(db, item.coordinatorAgentId, { kind: "dispatch" });
    }
  }
  await publishValidationCancellationOwnerTasks(
    db,
    work.flatMap((item) => item.validationOwnerTaskIds),
    [...byTask.keys()],
  );
}

/**
 * Artifact types whose arrival cannot stale a frozen attempt.
 *
 * A `pr` artifact is written and rewritten by provider webhooks for the head the
 * attempt already froze. Memory changes remain staged independently of Result
 * items, so every `mem save` must preserve the Result under review.
 *
 * A pushed branch is not a Result item, yet it still invalidates: it is work
 * landing on the branch after the freeze.
 */
const NON_INVALIDATING_ARTIFACT_TYPES: ArtifactType[] = [
  "pr",
  "memory-created",
  "memory-updated",
  "memory-deleted",
];

/** Why a submitted Result's frozen inputs no longer hold; the clause follows "because". */
export const FROZEN_INPUT_CHANGE_REASONS = {
  documentSourceUnavailable: "an included document source is unavailable",
  newerDocumentRevision: "an included document has a newer revision",
  staleObservation: "an included provider observation is no longer current",
  newerArtifact: "the task has a newer artifact",
  newerChild: "the task has a newer direct child",
  newerProviderAction: "the task has a newer confirmed provider action",
  newerDocumentProposal: "the task has a newer document proposal",
} as const;

export interface FrozenInputChange {
  itemId?: string;
  reason: (typeof FROZEN_INPUT_CHANGE_REASONS)[keyof typeof FROZEN_INPUT_CHANGE_REASONS];
}

/**
 * Cursors a caller's own committed work advanced. A frozen document or
 * observation item counts as unchanged when its current cursor is one of
 * these ids, and a confirmed receipt listed here is not a newer action.
 */
export interface FrozenInputChangeExclusions {
  excludedRevisionIds?: readonly string[];
  excludedObservationIds?: readonly string[];
  excludedReceiptIds?: readonly string[];
}

/** The attempt's items in gate order, for callers that pass them to both gate steps. */
export function loadFrozenResultItems(
  tx: Tx,
  attemptId: string,
): Promise<(typeof resultItems.$inferSelect)[]> {
  return tx
    .select()
    .from(resultItems)
    .where(eq(resultItems.attemptId, attemptId))
    .orderBy(asc(resultItems.position), asc(resultItems.id));
}

/**
 * The children whose newer tasks stale an attempt: same-project
 * related tasks, plus collab children in linked projects, which Result item
 * discovery collects through `parent_task_id`.
 */
function directChildOfAttemptTask(attempt: { projectId: string; taskId: string }) {
  return or(
    and(eq(tasks.projectId, attempt.projectId), eq(tasks.relatedTaskId, attempt.taskId)),
    eq(tasks.parentTaskId, attempt.taskId),
  );
}

/**
 * `frozenItems` are the attempt's items the caller read in this transaction
 * before {@link lockFrozenResultInputCursors}. A document or observation that
 * disappeared since then reads as an unavailable source, as a nulled item
 * reference does.
 */
export async function findFrozenInputChange(
  tx: Tx,
  attempt: typeof resultAttempts.$inferSelect,
  exclusions: FrozenInputChangeExclusions = {},
  frozenItems?: readonly (typeof resultItems.$inferSelect)[],
): Promise<FrozenInputChange | null> {
  const excludedRevisionIds = new Set(exclusions.excludedRevisionIds ?? []);
  const excludedObservationIds = new Set(exclusions.excludedObservationIds ?? []);
  const items = frozenItems ?? (await loadFrozenResultItems(tx, attempt.id));

  // Every included revision and observation cursor, in one read.
  const revisionDocumentIds = [
    ...new Set(
      items.flatMap((item) =>
        item.registeredType === "document_revision" &&
        item.documentId !== null &&
        item.documentRevisionId !== null
          ? [item.documentId]
          : [],
      ),
    ),
  ];
  const observationIds = [
    ...new Set(
      items.flatMap((item) =>
        item.registeredType === "provider_observation" &&
        item.documentId !== null &&
        item.providerObservationId !== null
          ? [item.providerObservationId]
          : [],
      ),
    ),
  ];
  const revisionCursors = new Map<string, { revisionId: string | null; live: boolean }>();
  const observationCursors = new Map<string, string | null>();
  if (revisionDocumentIds.length > 0 || observationIds.length > 0) {
    const revisionRows = tx
      .select({
        kind: sql<string>`'revision'`.as("kind"),
        documentId: documents.id,
        observationId: sql<string | null>`NULL::text`.as("observation_id"),
        cursorId: documents.currentRevisionId,
        live: sql<boolean>`${documents.state} = 'live'`.as("live"),
      })
      .from(documents)
      .where(
        revisionDocumentIds.length > 0 ? inArray(documents.id, revisionDocumentIds) : sql`false`,
      );
    const observationRows = tx
      .select({
        kind: sql<string>`'observation'`.as("kind"),
        documentId: documentObservations.documentId,
        observationId: sql<string | null>`${documentObservations.id}`.as("observation_id"),
        cursorId: documentBindings.currentObservationId,
        live: sql<boolean>`true`.as("live"),
      })
      .from(documentObservations)
      .leftJoin(
        documentBindings,
        and(
          eq(documentBindings.projectId, documentObservations.projectId),
          eq(documentBindings.id, documentObservations.bindingId),
        ),
      )
      .where(
        observationIds.length > 0 ? inArray(documentObservations.id, observationIds) : sql`false`,
      );
    for (const row of await revisionRows.unionAll(observationRows)) {
      if (row.kind === "revision") {
        revisionCursors.set(row.documentId, { revisionId: row.cursorId, live: row.live });
      } else if (row.observationId !== null) {
        observationCursors.set(`${row.documentId}:${row.observationId}`, row.cursorId);
      }
    }
  }

  for (const item of items) {
    if (
      item.registeredType === "document_revision" &&
      (item.documentId === null || item.documentRevisionId === null)
    ) {
      return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.documentSourceUnavailable };
    }
    if (
      item.registeredType === "document_proposal" &&
      (item.documentId === null || item.documentProposalId === null)
    ) {
      return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.documentSourceUnavailable };
    }
    if (
      item.registeredType === "provider_observation" &&
      (item.documentId === null || item.providerObservationId === null)
    ) {
      return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.documentSourceUnavailable };
    }
    if (item.registeredType === "document_revision") {
      const documentId = item.documentId;
      const revisionId = item.documentRevisionId;
      if (documentId === null || revisionId === null) continue;
      const document = revisionCursors.get(documentId);
      if (!document)
        return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.documentSourceUnavailable };
      const currentRevisionId = document.live ? document.revisionId : null;
      if (
        currentRevisionId !== revisionId &&
        !(currentRevisionId && excludedRevisionIds.has(currentRevisionId))
      ) {
        return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.newerDocumentRevision };
      }
    }
    if (item.registeredType === "provider_observation") {
      const documentId = item.documentId;
      const observationId = item.providerObservationId;
      if (documentId === null || observationId === null) continue;
      const key = `${documentId}:${observationId}`;
      if (!observationCursors.has(key))
        return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.documentSourceUnavailable };
      const currentObservationId = observationCursors.get(key) ?? null;
      if (
        currentObservationId !== observationId &&
        !(currentObservationId && excludedObservationIds.has(currentObservationId))
      ) {
        return { itemId: item.id, reason: FROZEN_INPUT_CHANGE_REASONS.staleObservation };
      }
    }
  }

  // A repository Result's deliverable IS the branch ref, and
  // `invalidateCurrentRepositoryResult` owns that ref. Nothing else the agent
  // produces while the attempt sits under review touches what was frozen: a
  // screenshot, a `present_file` snippet, a diff, a worker's commit on its own
  // branch. Scanning artifacts for those attempts killed Results over evidence
  // the reviewer never even reads.
  //
  // A goal child keeps the scan. Its Result is the child's whole package as
  // the goalie reviews it, so work landing after the freeze — a worker
  // finishing late, most of all — genuinely overtakes it. Every other attempt
  // keeps it too: for them an artifact is not incidental, it is the kind of
  // thing the Result is made of.
  //
  // An artifact authored by a validator of this exact attempt is review
  // evidence about what the attempt froze, so it never stales the attempt.
  // A validator attaches its repro files right before it reports, and counting
  // them would cancel every round just before its findings land.
  const repositoryPrimary = items.some(
    (item) => item.role === "primary" && item.registeredType === "repository_snapshot",
  );
  // Every stale-input comparison reads `submitted_at` in SQL: the decoded
  // attempt row carries only milliseconds, and an input committed in the same
  // millisecond but before submission must not stale the attempt.
  const submittedAt = sql`(SELECT ${resultAttempts.submittedAt} FROM ${resultAttempts} WHERE ${resultAttempts.id} = ${attempt.id})`;
  const frozenArtifactIds = items.flatMap((item) => (item.artifactId ? [item.artifactId] : []));
  const newArtifact = tx
    .select({ id: artifacts.id })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, attempt.taskId),
        notInArray(artifacts.type, NON_INVALIDATING_ARTIFACT_TYPES),
        gt(artifacts.createdAt, submittedAt),
        notReconcileRecordedArtifact(),
        frozenArtifactIds.length > 0 ? notInArray(artifacts.id, frozenArtifactIds) : undefined,
        or(
          isNull(artifacts.agentId),
          notInArray(
            artifacts.agentId,
            tx
              .select({ agentId: validations.validatorAgentId })
              .from(validations)
              .where(
                and(eq(validations.attemptId, attempt.id), isNotNull(validations.validatorAgentId)),
              ),
          ),
        ),
      ),
    );

  // A linked child's item points `direct_task_id` at this task and freezes the
  // child in display metadata.
  const linkedSources = items.flatMap((item) => {
    const source = loadFrozenLinkedChildSource(item.displayMetadata);
    return source ? [source] : [];
  });
  const frozenTaskIds = [
    ...items.flatMap((item) => (item.directTaskId ? [item.directTaskId] : [])),
    ...linkedSources.map((source) => source.childTaskId),
  ];
  const newTask = tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        directChildOfAttemptTask(attempt),
        gt(tasks.createdAt, submittedAt),
        frozenTaskIds.length > 0 ? notInArray(tasks.id, frozenTaskIds) : undefined,
      ),
    );

  const frozenReceiptIds = [
    ...items.flatMap((item) => (item.actionReceiptId ? [item.actionReceiptId] : [])),
    ...(exclusions.excludedReceiptIds ?? []),
  ];
  const newReceipt = tx
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectId, attempt.projectId),
        eq(integrationActionReceipts.actingTaskProjectId, attempt.projectId),
        eq(integrationActionReceipts.taskId, attempt.taskId),
        eq(integrationActionReceipts.state, "confirmed"),
        isNotNull(integrationActionReceipts.confirmedAt),
        gt(integrationActionReceipts.confirmedAt, submittedAt),
        frozenReceiptIds.length > 0
          ? notInArray(integrationActionReceipts.id, frozenReceiptIds)
          : undefined,
        // The attempt's own document application confirms these while its
        // accept settles. They write what the attempt froze, so they never
        // stale it, whichever check runs before the accept commits.
        ...resultDocumentApplicationActionIdPatterns(attempt.id).map((pattern) =>
          notLike(integrationActionReceipts.idempotencyKey, pattern),
        ),
      ),
    );
  // One statement, checked in the order the reasons rank.
  const [newer] = await tx
    .select({
      artifact: repositoryPrimary ? sql<boolean>`false` : sql<boolean>`exists (${newArtifact})`,
      task: sql<boolean>`exists (${newTask})`,
      receipt: sql<boolean>`exists (${newReceipt})`,
    })
    .from(sql`(SELECT 1) AS frozen_input_gate`);
  if (newer?.artifact) return { reason: FROZEN_INPUT_CHANGE_REASONS.newerArtifact };
  if (newer?.task) return { reason: FROZEN_INPUT_CHANGE_REASONS.newerChild };
  return newer?.receipt ? { reason: FROZEN_INPUT_CHANGE_REASONS.newerProviderAction } : null;
}

/**
 * A proposal created or updated in the caller's transaction stales the
 * submitted attempt of the same task cycle. The row is new, so no Result item
 * can reference it yet.
 */
async function findNewDocumentProposalChange(
  tx: Tx,
  attempt: typeof resultAttempts.$inferSelect,
  proposalId: string,
): Promise<FrozenInputChange | null> {
  const [proposal] = await tx
    .select({ id: documentProposals.id })
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.id, proposalId),
        eq(documentProposals.taskId, attempt.taskId),
        eq(documentProposals.taskCycle, attempt.cycle),
      ),
    )
    .limit(1);
  return proposal ? { reason: FROZEN_INPUT_CHANGE_REASONS.newerDocumentProposal } : null;
}

/** Invalidate the current exact attempt if one of its frozen relational inputs advanced. */
export async function invalidateChangedFrozenResultInputs(
  db: AppDb | Tx,
  input: {
    taskId: string;
    /** Automatic quiescence is deferred; producer evidence remains recordable. */
    automaticQuiescence?: boolean;
    attemptId?: string;
    /** A producer advancing one of its own frozen inputs excludes only that exact attempt. */
    excludedAttemptId?: string;
    /** A same-task producer can share its already-locked card owner. */
    cardReservation?: ReservedTaskCardMutation;
    /** The owning transaction flushes this work after commit. */
    postcommit?: FrozenResultInvalidationPostcommitCollector;
    /** Producer-owned TaskViews slices committed with the invalidation. */
    postcommitSlices?: readonly TaskSlice[];
    /** A document proposal the caller's transaction just created for this task. */
    newDocumentProposalId?: string;
  },
): Promise<boolean> {
  const [identity] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!identity) return false;
  if (
    input.cardReservation &&
    (input.cardReservation.taskId !== input.taskId ||
      input.cardReservation.projectId !== identity.projectId)
  ) {
    throw new Error("frozen Result invalidation card reservation does not match its task");
  }

  const run = async (tx: Tx) => {
    let noticeEvent: EventRow | null = null;
    const cancellationRequest = await readCurrentResultValidationCancellationRequest(tx, {
      taskId: input.taskId,
      reason: "Validation cancelled because the submitted Result became stale.",
    });
    const cancellationPrelock = cancellationRequest
      ? await prelockValidationCancellationOwners(tx, cancellationRequest)
      : null;
    let validationCancellation: LockedValidationCancellation | null = null;
    let validationOwnerTaskIds: string[] = [];
    const card =
      input.cardReservation ??
      (await lockTaskCardMutation(tx, {
        projectId: identity.projectId,
        taskId: input.taskId,
        writerKind: "result",
      }));
    const ownsCard = input.cardReservation === undefined;
    const [state] = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .for("update")
      .limit(1);
    if (
      input.automaticQuiescence &&
      (await readTaskExecutionPaused(tx, { taskId: input.taskId }))
    ) {
      if (ownsCard) await cancelTaskCardMutation(tx, card);
      return null;
    }
    const [current] = await tx
      .select({ result: taskResults, attempt: resultAttempts })
      .from(taskResults)
      .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
      .where(and(eq(taskResults.taskId, input.taskId), eq(taskResults.state, "open")))
      .for("update")
      .limit(1);
    if (!state || current?.attempt.state !== "submitted") {
      if (ownsCard) await cancelTaskCardMutation(tx, card);
      return null;
    }
    if (current.attempt.id === input.excludedAttemptId) {
      if (ownsCard) await cancelTaskCardMutation(tx, card);
      return null;
    }
    if (input.attemptId !== undefined && current.attempt.id !== input.attemptId) {
      if (ownsCard) await cancelTaskCardMutation(tx, card);
      return null;
    }
    const ownerIds = await readLifecycleOwnerIds(tx, input.taskId, state.cycle);
    const change =
      (input.newDocumentProposalId === undefined
        ? null
        : await findNewDocumentProposalChange(tx, current.attempt, input.newDocumentProposalId)) ??
      (await findFrozenInputChange(tx, current.attempt));
    if (!change) {
      if (ownsCard) await cancelTaskCardMutation(tx, card);
      return null;
    }
    const [coordinator] = await tx
      .select()
      .from(agents)
      .where(
        and(
          eq(agents.taskId, input.taskId),
          eq(agents.wireName, "coordinator"),
          current.attempt.coordinatorAgentId !== null
            ? eq(agents.id, current.attempt.coordinatorAgentId)
            : undefined,
        ),
      )
      .for("update")
      .limit(1);
    const lifecycle = await appendAndProjectTaskLifecycle(tx, {
      taskId: input.taskId,
      dedupeKey: `result-input-invalidated:${current.attempt.id}`,
      previousLifecycleEventId: state.lastLifecycleEventId,
      source: "system",
      payload: {
        type: "ResultInvalidated",
        cycle: current.attempt.cycle,
        resultId: current.result.id,
        attemptId: current.attempt.id,
        ...(change.itemId ? { itemId: change.itemId } : {}),
      },
      lockOwners: async (ownerTx) => {
        if (
          cancellationRequest &&
          cancellationPrelock &&
          cancellationRequest.target.kind === "result" &&
          cancellationRequest.target.attemptId === current.attempt.id
        ) {
          validationCancellation = await discoverAndLockValidationCancellation(
            ownerTx,
            cancellationRequest,
            cancellationPrelock,
          );
          validationOwnerTaskIds = validationCancellation.validatorAgents.map(
            (agent) => agent.taskId,
          );
        }
        return {
          ...ownerIds,
          currentResultId: current.result.id,
          currentResultAttemptId: current.attempt.id,
        };
      },
      onApplied: async (ownerTx, event) => {
        const changed = await ownerTx
          .update(resultAttempts)
          .set({ state: "invalidated", updatedAt: new Date() })
          .where(
            and(eq(resultAttempts.id, current.attempt.id), eq(resultAttempts.state, "submitted")),
          )
          .returning({ id: resultAttempts.id });
        if (changed.length !== 1) return { value: false, taskViewsChanged: false };
        await settlePendingAcceptanceOnAttemptExit(ownerTx, {
          attemptId: current.attempt.id,
          code: "result_invalidated",
        });
        if (validationCancellation) {
          await applyLockedValidationCancellation(ownerTx, validationCancellation);
        }
        if (coordinator) {
          const queued = await insertPendingAgentInput(
            ownerTx,
            {
              id: ulid(),
              taskId: input.taskId,
              targetAgentId: coordinator.id,
              payload: formatResultInvalidatedMessage(change.reason),
              kind: "result_invalidated_notice",
              refId: `result-invalidated:${current.attempt.id}`,
              triggeringEventId: event.id,
              notificationId: `result-invalidated:${current.attempt.id}`,
            },
            // `event` is the `ResultInvalidated` lifecycle fact, which replay and
            // hub fanout both skip — it is not a transcript row. The postcommit
            // flush publishes the notice, off the committing caller's path.
            { emit: { kind: "result_invalidated_notice", publication: "caller" } },
            { ignoreConflict: true },
          );
          noticeEvent = queued.event ?? null;
        }
        return { value: true, taskViewsChanged: true };
      },
    });
    if (!lifecycle.applied || lifecycle.appliedResult !== true) {
      if (ownsCard) await cancelTaskCardMutation(tx, card);
      return null;
    }
    // The notice above may target a coordinator with no process; its spawn
    // owner commits with the notice. Armed after the lifecycle append and
    // before the card record so this writer allocates one card cursor.
    const armedSpawn = coordinator
      ? ordinarySpawnFromQueuedInputRoute(
          await armSpawnForQueuedInputInTransaction(tx, { agent: coordinator }),
        )
      : null;
    if (ownsCard) await recordTaskCardUpsert(tx, card);
    return {
      taskId: input.taskId,
      coordinatorAgentId: coordinator?.id ?? null,
      coordinatorExecutionGeneration: coordinator?.executionGeneration ?? null,
      armedSpawn,
      systemInput: noticeEvent,
      slices: input.postcommitSlices ?? [],
      validationOwnerTaskIds,
    };
  };
  const committed = "$client" in db ? await db.transaction(run) : await run(db);
  if (!committed) return false;
  if ("$client" in db) {
    await flushFrozenResultInvalidationPostcommit(db, [committed]);
  } else if (input.postcommit) {
    input.postcommit.push(committed);
  } else {
    throw new Error("transactional Result invalidation requires a postcommit collector");
  }
  return true;
}

type FrozenCursorItem = Pick<
  typeof resultItems.$inferSelect,
  "registeredType" | "documentId" | "providerObservationId"
>;

async function frozenObservationBindingIds(
  db: AppDb | Tx,
  items: readonly FrozenCursorItem[],
): Promise<string[]> {
  const observationIds = items.flatMap((item) =>
    item.registeredType === "provider_observation" && item.providerObservationId !== null
      ? [item.providerObservationId]
      : [],
  );
  if (observationIds.length === 0) return [];
  const rows = await db
    .selectDistinct({ bindingId: documentObservations.bindingId })
    .from(documentObservations)
    .where(inArray(documentObservations.id, observationIds));
  return rows.map((row) => row.bindingId);
}

/**
 * The bindings whose provider authorities {@link lockFrozenResultInputCursors}
 * takes for `items`: observed bindings plus every binding of a proposed
 * document. Discovery only, for callers that must take those authorities
 * before their task row.
 */
export async function frozenResultInputBindingIds(
  db: AppDb | Tx,
  items: readonly FrozenCursorItem[],
): Promise<string[]> {
  const ids = new Set(await frozenObservationBindingIds(db, items));
  const proposed = [
    ...new Set(
      items.flatMap((item) =>
        item.registeredType === "document_proposal" && item.documentId !== null
          ? [item.documentId]
          : [],
      ),
    ),
  ];
  if (proposed.length > 0) {
    const attached = await db
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(inArray(documentBindings.documentId, proposed));
    for (const row of attached) ids.add(row.id);
  }
  return [...ids].sort();
}

/**
 * Serialize an acceptance with every frozen input its gate reads. Runs after
 * the accepting task row is held and before `findFrozenInputChange`. The order
 * is task -> bindings -> documents -> receipts: `lockResultInputRows` takes
 * bindings and documents in the order document and provider writers use.
 * Receipts come last: a task's receipt is `ambiguous` or `confirmed`, and its
 * confirmation updates the receipt row after the binding and document locks of
 * the provider write it confirms.
 *
 * Documents that carry a `document_proposal` item are locked FOR UPDATE, with
 * their attached bindings, because acceptance applies those proposals later
 * in the same transaction. Every other input is locked FOR SHARE, so a writer
 * that commits a change waits for this acceptance, and a change committed
 * first is what the gate reads.
 */
export async function lockFrozenResultInputCursors(
  tx: Tx,
  attemptId: string,
  known?: {
    items: readonly Pick<
      typeof resultItems.$inferSelect,
      "registeredType" | "documentId" | "providerObservationId"
    >[];
    attempt: { projectId: string; taskId: string };
    assertDiscoveredBindings?: (ids: ReadonlySet<string>) => void;
  },
): Promise<void> {
  const items =
    known?.items ??
    (await tx
      .select({
        registeredType: resultItems.registeredType,
        documentId: resultItems.documentId,
        providerObservationId: resultItems.providerObservationId,
      })
      .from(resultItems)
      .where(eq(resultItems.attemptId, attemptId)));

  const documentModes = new Map<string, "update" | "share">();
  for (const item of items) {
    if (item.documentId === null) continue;
    const mode = item.registeredType === "document_proposal" ? "update" : "share";
    if (documentModes.get(item.documentId) !== "update") documentModes.set(item.documentId, mode);
  }
  await lockResultInputRows(tx, {
    bindingIds: await frozenObservationBindingIds(tx, items),
    documentModes,
    assertDiscoveredBindings: known?.assertDiscoveredBindings,
  });

  const [attempt] = known
    ? [known.attempt]
    : await tx
        .select({ projectId: resultAttempts.projectId, taskId: resultAttempts.taskId })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, attemptId))
        .limit(1);
  if (!attempt) return;
  await tx
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectId, attempt.projectId),
        eq(integrationActionReceipts.actingTaskProjectId, attempt.projectId),
        eq(integrationActionReceipts.taskId, attempt.taskId),
        eq(integrationActionReceipts.state, "ambiguous"),
      ),
    )
    .orderBy(asc(integrationActionReceipts.id))
    .for("share");
}
