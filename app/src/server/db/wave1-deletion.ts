import { activeTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { deleteUnretainedWireframes } from "@/server/engine/retention/wireframes";
import { createHash } from "node:crypto";
import { goalPrivateDocumentProposalsSql } from "@/server/db/goal-document-provenance";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { armTaskDataRetention } from "@/server/scheduler/due-work-producers";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  notInArray,
  not,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { armObservationInvalidationIntent } from "@/server/engine/results/input-invalidation-intents";
import {
  detachDocumentBindings,
  documentBindingPinsDocumentSql,
} from "@/server/integrations/provider-binding-detach";
import { requestCanvasSyncForTasks } from "@/server/integrations/slack/canvas-sync-requests";
import {
  canvasImportRequests,
  canvasSyncRequests,
  documentBindingWork,
  documentBindings,
  documentObservations,
  accountIntegrations,
  agents,
  analyticsArchivedDocuments,
  documentProposals,
  goalDocumentHeads,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  projectIntegrations,
  projects,
  resultAttempts,
  resultAttemptPublications,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  resultAttemptMemberApprovals,
  providerEventReceipts,
  goalChildBranchHeads,
  resultValidationLinks,
  taskAttachments,
  wireframes,
  taskResults,
  taskEffects,
  validationFindings,
  validationRounds,
  taskRetentionClaims,
  taskCardChanges,
  tasks,
  validations,
  slackCanvasBindingState,
} from "@/server/db/schema";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export class ResultCardDrainError extends Error {
  constructor(readonly cardIds: readonly string[]) {
    super("Slack Result cards are still in flight");
    this.name = "ResultCardDrainError";
  }
}

/**
 * Deletion's first owners, in the one order every deletion path uses:
 * installation, binding, project. `lockProjectArtifactDeletion` takes them
 * before its task rows, and `beginResultCardDeletion` takes them in its
 * own earlier transaction, so two concurrent project deletions queue instead of
 * crossing.
 */
export async function lockProjectDeletionGraph(tx: Tx, projectIds: string[]) {
  const bindingKeys = await tx
    .select({ accountIntegrationId: projectIntegrations.accountIntegrationId })
    .from(projectIntegrations)
    .where(inArray(projectIntegrations.projectId, projectIds));
  const installationIds = [
    ...new Set(bindingKeys.map((binding) => binding.accountIntegrationId)),
  ].sort();
  if (installationIds.length > 0) {
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(inArray(accountIntegrations.id, installationIds))
      .orderBy(asc(accountIntegrations.id))
      .for("update");
  }
  await tx
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(inArray(projectIntegrations.projectId, projectIds))
    .orderBy(asc(projectIntegrations.id))
    .for("update");
  return tx
    .select({ id: projects.id, flags: projects.flags })
    .from(projects)
    .where(inArray(projects.id, projectIds))
    .orderBy(asc(projects.id))
    .for("update");
}

/**
 * Fence new Result card work before deletion starts any external teardown.
 * Only a durable deletion claim may `takeOver` a fence another attempt left
 * behind: the deletion clock never clears, so that fence has no other owner.
 */
export async function beginResultCardDeletion(
  db: AppDb,
  projectIds: string[],
  options: Readonly<{ takeOver?: boolean }> = {},
): Promise<string | null> {
  if (projectIds.length === 0) return null;
  const token = ulid();
  await db.transaction(async (tx) => {
    const projectRows = await lockProjectDeletionGraph(tx, projectIds);
    if (
      !options.takeOver &&
      projectRows.some((project) => project.flags?.providerReportDeletionToken)
    ) {
      throw new ResultCardDrainError([]);
    }
    await tx
      .update(projects)
      .set({
        flags: sql`COALESCE(${projects.flags}, '{}'::jsonb) || jsonb_build_object('providerReportDeletionToken', ${token}::text)`,
      })
      .where(inArray(projects.id, projectIds));
  });
  return token;
}

/** Remove the transient Result card fence when deletion leaves a project alive. */
export async function clearResultCardDeletionFence(
  db: AppDb,
  projectIds: string[],
  token: string | null,
): Promise<void> {
  if (projectIds.length === 0 || token === null) return;
  await db
    .update(projects)
    .set({
      flags: sql`COALESCE(${projects.flags}, '{}'::jsonb) - 'providerReportDeletionToken'`,
    })
    .where(
      and(
        inArray(projects.id, projectIds),
        sql`${projects.flags}->>'providerReportDeletionToken' = ${token}`,
      ),
    );
}

/**
 * Clear the observation pointers of the deleted projects' bindings. The old
 * pointers are read under the bindings' row locks and each clear arms its
 * intent through the shared helper. A binding with no document cannot own an
 * intent; the Results that froze its observations went with that document.
 * Deletion removes the projects' attempts and documents later in the same
 * transaction, and the intents cascade with them.
 */
export async function clearProjectObservationPointers(tx: Tx, projectIds: string[]): Promise<void> {
  if (projectIds.length === 0) return;
  const pointed = await tx
    .select({
      id: documentBindings.id,
      projectId: documentBindings.projectId,
      documentId: documentBindings.documentId,
      currentObservationId: documentBindings.currentObservationId,
    })
    .from(documentBindings)
    .where(
      and(
        inArray(documentBindings.projectId, projectIds),
        isNotNull(documentBindings.currentObservationId),
      ),
    )
    .orderBy(asc(documentBindings.id))
    .for("update");
  await tx
    .update(documentBindings)
    .set({ currentObservationId: null })
    .where(inArray(documentBindings.projectId, projectIds));
  for (const binding of pointed) {
    if (binding.documentId === null) continue;
    await armObservationInvalidationIntent(tx, {
      projectId: binding.projectId,
      documentId: binding.documentId,
      bindingId: binding.id,
      change: { kind: "clear", clearedObservationId: binding.currentObservationId },
    });
  }
}

interface TaskAttachmentReleaseScope {
  taskIds?: readonly string[];
  projectIds?: readonly string[];
}

export interface TaskAttachmentRelease {
  /** Surviving source projects and task projects which need normal authority fences. */
  projectIds: string[];
  /** Surviving tasks to lock before deletion starts and rearm when their references release. */
  rearmTaskIds: string[];
  /** Includes source-owned identities and targets of live outgoing citations. */
  wireframeIds: string[];
  /** Durable documents, including backing documents of released observations. */
  documentIds: string[];
  observationIds: string[];
}

const sortedIds = (ids: Iterable<string>) => [...new Set(ids)].sort();

function outgoingAttachmentScope(scope: TaskAttachmentReleaseScope) {
  return or(
    inArray(taskAttachments.taskId, scope.taskIds ?? []),
    inArray(taskAttachments.taskProjectId, scope.projectIds ?? []),
  );
}

/** Root discovery: repeat under the deletion owner fence before applying the release. */
export async function captureTaskAttachmentRelease(
  tx: Tx,
  scope: TaskAttachmentReleaseScope,
): Promise<TaskAttachmentRelease> {
  const deletingTasks = new Set(scope.taskIds ?? []);
  const deletingProjects = new Set(scope.projectIds ?? []);
  const projectIds = [...deletingProjects];
  const outgoing = await tx
    .selectDistinct({
      projectId: taskAttachments.sourceProjectId,
      sourceTaskId: taskAttachments.retentionSourceTaskId,
      wireframeId: taskAttachments.wireframeId,
      documentId: taskAttachments.documentId,
      observationDocumentId: taskAttachments.observationDocumentId,
      observationId: taskAttachments.observationId,
    })
    .from(taskAttachments)
    .where(
      and(
        outgoingAttachmentScope(scope),
        activeTaskAttachmentSql(taskAttachments),
        notInArray(taskAttachments.sourceProjectId, projectIds),
      ),
    );
  const ownedWireframes =
    deletingTasks.size > 0
      ? await tx
          .select({ id: wireframes.id, projectId: wireframes.projectId })
          .from(wireframes)
          .where(
            and(
              inArray(wireframes.sourceTaskId, [...deletingTasks]),
              notInArray(wireframes.projectId, projectIds),
            ),
          )
      : [];
  const releasedTaskIds = outgoing.flatMap(({ sourceTaskId }) =>
    sourceTaskId !== null && !deletingTasks.has(sourceTaskId) ? [sourceTaskId] : [],
  );
  if (projectIds.length > 0) {
    // Preserve wakes for foreign recipients of deleted documents and provider receipts.
    const incoming = await tx
      .selectDistinct({ id: taskAttachments.taskId })
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.kind, "document"),
          activeTaskAttachmentSql(taskAttachments),
          inArray(taskAttachments.sourceProjectId, projectIds),
          notInArray(taskAttachments.taskProjectId, projectIds),
        ),
      );
    const receipts = await tx
      .selectDistinct({ id: integrationActionReceipts.taskId })
      .from(integrationActionReceipts)
      .where(
        or(
          inArray(integrationActionReceipts.projectId, projectIds),
          inArray(integrationActionReceipts.actingTaskProjectId, projectIds),
        ),
      );
    releasedTaskIds.push(...incoming.map(({ id }) => id));
    for (const { id } of receipts) if (id !== null) releasedTaskIds.push(id);
  }
  const rearm =
    releasedTaskIds.length > 0
      ? await tx
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .where(
            and(
              inArray(tasks.id, sortedIds(releasedTaskIds)),
              notInArray(tasks.id, [...deletingTasks]),
              notInArray(tasks.projectId, projectIds),
            ),
          )
      : [];
  return {
    projectIds: sortedIds([
      ...outgoing.map(({ projectId }) => projectId),
      ...ownedWireframes.map(({ projectId }) => projectId),
      ...rearm.map(({ projectId }) => projectId),
    ]),
    rearmTaskIds: sortedIds(rearm.map(({ id }) => id)),
    wireframeIds: sortedIds([
      ...outgoing.flatMap(({ wireframeId }) => (wireframeId === null ? [] : [wireframeId])),
      ...ownedWireframes.map(({ id }) => id),
    ]),
    documentIds: sortedIds(
      outgoing.flatMap(({ documentId, observationDocumentId }) => {
        const id = documentId ?? observationDocumentId;
        return id === null ? [] : [id];
      }),
    ),
    observationIds: sortedIds(
      outgoing.flatMap(({ observationId }) => (observationId === null ? [] : [observationId])),
    ),
  };
}

/** After rechecking captured IDs under root fences, release before cascading exact targets. */
export async function applyTaskAttachmentRelease(
  tx: Tx,
  scope: TaskAttachmentReleaseScope,
  release: TaskAttachmentRelease,
  now?: Date,
): Promise<void> {
  await tx
    .delete(taskAttachments)
    .where(
      or(
        outgoingAttachmentScope(scope),
        inArray(taskAttachments.sourceProjectId, scope.projectIds ?? []),
      ),
    );
  await deleteUnretainedWireframes(tx, {
    wireframeIds: release.wireframeIds,
    deletingTaskIds: scope.taskIds ?? [],
  });
  for (const id of release.rearmTaskIds)
    await armTaskDataRetention(tx, id, { taskAlreadyLocked: true, now });
}

/** Remove the additive Result and document/provider graph before a project cascade. */
export async function preDeleteWave1ProjectData(
  tx: Tx,
  projectIds: string[],
  preparedRelease?: TaskAttachmentRelease,
): Promise<void> {
  if (projectIds.length === 0) return;
  // Canvas sync requests have no foreign keys, so nothing cascades them.
  await tx.delete(canvasSyncRequests).where(inArray(canvasSyncRequests.projectId, projectIds));
  await tx.delete(canvasImportRequests).where(inArray(canvasImportRequests.projectId, projectIds));
  // The doomed tasks stop being Canvas destinations here: their attachments
  // and refs go below. Documents of surviving projects that they own, source
  // or attach reconcile access after this commits. The insert locks nothing.
  const doomedTasks = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.projectId, projectIds));
  await requestCanvasSyncForTasks(
    tx,
    doomedTasks.map((task) => task.id),
    { excludeProjectIds: projectIds },
  );

  await lockProjectDeletionGraph(tx, projectIds);
  const scope = { projectIds };
  const release = preparedRelease ?? (await captureTaskAttachmentRelease(tx, scope));
  if (!preparedRelease && release.wireframeIds.length > 0)
    throw new Error("Foreign wireframe retention requires prepared project deletion owners");
  if (!preparedRelease && release.rearmTaskIds.length > 0) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, release.rearmTaskIds))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK, { noWait: true });
  }
  await applyTaskAttachmentRelease(tx, scope, release);

  await tx
    .update(taskResults)
    .set({ currentAttemptId: null })
    .where(inArray(taskResults.projectId, projectIds));
  // The replacement link is a NO ACTION fence. Clear it before attempts are
  // removed; any future Result-pruning path must do the same before deleting
  // an attempt that may still be named by a replacement task.
  await tx
    .update(tasks)
    .set({ replacementSourceAttemptId: null })
    .where(inArray(tasks.projectId, projectIds));
  await clearProjectObservationPointers(tx, projectIds);
  await tx
    .delete(resultValidationLinks)
    .where(inArray(resultValidationLinks.projectId, projectIds));
  const projectValidationIds = tx
    .select({ id: validations.id })
    .from(validations)
    .innerJoin(tasks, eq(tasks.id, validations.taskId))
    .where(inArray(tasks.projectId, projectIds));
  const projectTaskIds = tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.projectId, projectIds));
  const projectValidationRoundIds = tx
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .innerJoin(tasks, eq(tasks.id, validationRounds.taskId))
    .where(inArray(tasks.projectId, projectIds));
  await tx
    .delete(validationFindings)
    .where(inArray(validationFindings.validationId, projectValidationIds));
  await tx.delete(validations).where(inArray(validations.id, projectValidationIds));
  await tx.delete(validationRounds).where(inArray(validationRounds.id, projectValidationRoundIds));
  await tx.delete(taskRetentionClaims).where(inArray(taskRetentionClaims.taskId, projectTaskIds));
  await tx
    .delete(resultMemberMergeCommands)
    .where(inArray(resultMemberMergeCommands.projectId, projectIds));
  await tx
    .update(taskEffects)
    .set({ resultDocumentReviewId: null })
    .where(
      inArray(
        taskEffects.resultDocumentReviewId,
        tx
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(inArray(resultReviews.projectId, projectIds)),
      ),
    );
  await tx
    .delete(resultAttemptMemberApprovals)
    .where(
      or(
        inArray(resultAttemptMemberApprovals.projectId, projectIds),
        inArray(resultAttemptMemberApprovals.parentTaskId, projectTaskIds),
      ),
    );
  await tx.delete(resultReviews).where(inArray(resultReviews.projectId, projectIds));
  await tx
    .delete(providerEventReceipts)
    .where(inArray(providerEventReceipts.projectId, projectIds));
  await tx
    .delete(resultAttemptPublications)
    .where(inArray(resultAttemptPublications.projectId, projectIds));
  await tx.delete(goalChildBranchHeads).where(inArray(goalChildBranchHeads.projectId, projectIds));
  await tx.delete(resultItems).where(inArray(resultItems.projectId, projectIds));
  await tx.delete(resultAttempts).where(inArray(resultAttempts.projectId, projectIds));
  await tx.delete(taskResults).where(inArray(taskResults.projectId, projectIds));

  // Binding work and Slack Canvas state cascade from their binding. Deleting
  // them first keeps the pre-delete order explicit: work, Slack state,
  // receipts, bindings.
  await tx.delete(documentBindingWork).where(inArray(documentBindingWork.projectId, projectIds));
  await tx
    .delete(slackCanvasBindingState)
    .where(inArray(slackCanvasBindingState.projectId, projectIds));
  await tx
    .delete(integrationActionReceiptSteps)
    .where(inArray(integrationActionReceiptSteps.projectId, projectIds));
  await tx
    .delete(integrationActionReceipts)
    .where(
      or(
        inArray(integrationActionReceipts.projectId, projectIds),
        inArray(integrationActionReceipts.actingTaskProjectId, projectIds),
      ),
    );
  await tx
    .delete(goalDocumentHeads)
    .where(
      or(
        inArray(goalDocumentHeads.documentProjectId, projectIds),
        inArray(
          goalDocumentHeads.goalTaskId,
          tx.select({ id: tasks.id }).from(tasks).where(inArray(tasks.projectId, projectIds)),
        ),
        inArray(
          goalDocumentHeads.proposalId,
          tx
            .select({ id: documentProposals.id })
            .from(documentProposals)
            .where(inArray(documentProposals.taskProjectId, projectIds)),
        ),
      ),
    );
  await tx
    .delete(documentProposals)
    .where(
      or(
        inArray(documentProposals.documentProjectId, projectIds),
        inArray(documentProposals.taskProjectId, projectIds),
      ),
    );
  await tx.delete(documentObservations).where(inArray(documentObservations.projectId, projectIds));
  await tx.delete(documentBindings).where(inArray(documentBindings.projectId, projectIds));
  // `documents_project_kind_fkey` is RESTRICT and both `documents` and
  // `document_kinds` cascade from the same project row, so leaving documents to
  // the cascade means racing the kinds out from under them. Deleted here, after
  // the bindings that RESTRICT against documents in turn.
  await tx.delete(documents).where(inArray(documents.projectId, projectIds));
  // No project FK by design: card writers lock their task before appending to
  // this journal, so an implicit project lock here would invert deletion's
  // project-before-task order.
  await tx.delete(taskCardChanges).where(inArray(taskCardChanges.projectId, projectIds));
}

/** Live-work pins apply to every member of a Result-linked retention group. */
export function wave1TaskRetentionUnpinnedSql(taskId: SQLWrapper): SQL {
  return sql`
    NOT EXISTS (SELECT 1 FROM memory_stages WHERE owner_task_id = ${taskId} AND status IN ('pending', 'conflict'))
    AND NOT EXISTS (SELECT 1 FROM task_effects WHERE task_id = ${taskId}
      AND effect_kind IN ('memory_stage_publish_direct', 'result_document_apply', 'memory_conflict_materialize', 'memory_repair_coordinator', 'terminal_memory_repair')
      AND state IN ('pending', 'leased', 'ambiguous'))
    AND NOT EXISTS (SELECT 1 FROM integration_action_receipts WHERE task_id = ${taskId})
    AND NOT EXISTS (SELECT 1 FROM pending_agent_inputs WHERE source_child_task_id = ${taskId})
    AND NOT EXISTS (SELECT 1 FROM pending_agent_inputs WHERE task_id = ${taskId}
      AND materialization IS NOT NULL)
  `;
}

/** Erase private snapshots before retention removes their authorization provenance. */
async function purgeGoalPrivateProposalsForRetention(tx: Tx, taskIds: string[]): Promise<void> {
  if (taskIds.length === 0) return;
  const privateRows = await tx.execute<{ proposal_id: string; document_id: string }>(
    goalPrivateDocumentProposalsSql({ goalTaskIds: taskIds }),
  );
  if (privateRows.rows.length === 0) return;
  const documentIds = [...new Set(privateRows.rows.map((row) => row.document_id))].sort();
  // Match document deletion's binding-before-document fence, then fence immutable snapshots.
  await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(inArray(documentBindings.documentId, documentIds))
    .orderBy(asc(documentBindings.id))
    .for("update");
  await tx
    .select({ id: documents.id })
    .from(documents)
    .where(inArray(documents.id, documentIds))
    .orderBy(asc(documents.id))
    .for("update");
  const proposalIds = [...new Set(privateRows.rows.map((row) => row.proposal_id))].sort();
  await tx
    .select({ id: documentProposals.id })
    .from(documentProposals)
    .where(inArray(documentProposals.id, proposalIds))
    .orderBy(asc(documentProposals.id))
    .for("update");

  // Surviving published/ordinary lineage and other goals may retain RESTRICT references.
  // Preserve those identities and their ancestors, but never their private content/metadata.
  const protectedRows = await tx.execute<{ id: string }>(sql`
    WITH RECURSIVE protected AS (
      SELECT p.id, p.base_proposal_id, p.parent_proposal_id, p.root_proposal_id
      FROM document_proposals p
      WHERE ${inArray(sql`p.id`, proposalIds)} AND (
        EXISTS (SELECT 1 FROM document_proposals r
          WHERE NOT (${inArray(sql`r.id`, proposalIds)})
            AND p.id IN (r.base_proposal_id, r.parent_proposal_id, r.root_proposal_id))
        OR EXISTS (SELECT 1 FROM goal_document_heads h
          WHERE h.proposal_id = p.id AND NOT (${inArray(sql`h.goal_task_id`, taskIds)}))
      )
      UNION
      SELECT p.id, p.base_proposal_id, p.parent_proposal_id, p.root_proposal_id
      FROM document_proposals p JOIN protected r
        ON p.id IN (r.base_proposal_id, r.parent_proposal_id, r.root_proposal_id)
      WHERE ${inArray(sql`p.id`, proposalIds)}
    ) SELECT id FROM protected
  `);
  const protectedIds = new Set(protectedRows.rows.map((row) => row.id));
  if (protectedIds.size > 0) {
    await tx
      .update(documentProposals)
      .set({
        title: "[retained document proposal removed]",
        kind: null,
        canonicalMarkdown: "",
        contentHash: createHash("sha256").update("").digest("hex"),
        rationale: "",
        createdByAgentWireName: "retention",
      })
      .where(inArray(documentProposals.id, [...protectedIds]));
  }
  await tx.delete(goalDocumentHeads).where(inArray(goalDocumentHeads.goalTaskId, taskIds));
  const deletingIds = proposalIds.filter((id) => !protectedIds.has(id));
  if (deletingIds.length > 0) {
    await tx.delete(documentProposals).where(inArray(documentProposals.id, deletingIds));
  }
}

/** Caller holds the complete group's task, Result and attempt fences and has checked provider work. */
export async function preDeleteTaskRetentionResults(tx: Tx, taskIds: string[]) {
  await purgeGoalPrivateProposalsForRetention(tx, taskIds);
  await tx.delete(goalDocumentHeads).where(inArray(goalDocumentHeads.goalTaskId, taskIds));
  await tx
    .update(taskResults)
    .set({ currentAttemptId: null })
    .where(inArray(taskResults.taskId, taskIds));
  await tx
    .update(tasks)
    .set({ replacementSourceAttemptId: null })
    .where(and(inArray(tasks.id, taskIds), isNotNull(tasks.replacementSourceAttemptId)));
  const attempts = tx
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .where(inArray(resultAttempts.taskId, taskIds));
  await tx
    .delete(resultMemberMergeCommands)
    .where(inArray(resultMemberMergeCommands.taskId, taskIds));
  // Consume the unlink before RESTRICT checks the review delete, in one round trip.
  await tx.execute(sql`
    WITH unlinked_document_reviews AS (
      UPDATE ${taskEffects} SET result_document_review_id = NULL
      WHERE ${inArray(
        taskEffects.resultDocumentReviewId,
        tx
          .select({ id: resultReviews.id })
          .from(resultReviews)
          .where(inArray(resultReviews.taskId, taskIds)),
      )}
      RETURNING id
    )
    DELETE FROM ${resultReviews}
    WHERE ${inArray(resultReviews.taskId, taskIds)}
      AND (SELECT count(*) FROM unlinked_document_reviews) >= 0
  `);
  await tx
    .delete(resultValidationLinks)
    .where(
      or(
        inArray(resultValidationLinks.taskId, taskIds),
        inArray(resultValidationLinks.validationTaskId, taskIds),
      ),
    );
  await tx.delete(providerEventReceipts).where(inArray(providerEventReceipts.taskId, taskIds));
  await tx
    .delete(resultAttemptPublications)
    .where(inArray(resultAttemptPublications.taskId, taskIds));
  const validationIds = tx
    .select({ id: validations.id })
    .from(validations)
    .where(inArray(validations.taskId, taskIds));
  await tx
    .delete(validationFindings)
    .where(inArray(validationFindings.validationId, validationIds));
  const removedValidations = await tx.execute<{ task_id: string; status: string }>(sql`
    DELETE FROM ${validations}
    WHERE ${inArray(validations.taskId, taskIds)}
    RETURNING task_id, status
  `);
  const validatedTaskIds = new Set<string>();
  for (const validation of removedValidations.rows) {
    if (validation.status === "completed") validatedTaskIds.add(validation.task_id);
  }
  await tx.delete(validationRounds).where(inArray(validationRounds.taskId, taskIds));
  // The coordinator FK is RESTRICT and must be removed before the agents task cascade.
  await tx.delete(goalChildBranchHeads).where(inArray(goalChildBranchHeads.taskId, taskIds));
  // Cross-member accepted-Result references must disappear before any Result parent.
  await tx.delete(resultItems).where(inArray(resultItems.attemptId, attempts));
  await tx
    .delete(resultAttemptMemberApprovals)
    .where(
      or(
        inArray(resultAttemptMemberApprovals.taskId, taskIds),
        inArray(resultAttemptMemberApprovals.parentTaskId, taskIds),
      ),
    );
  await tx.delete(resultAttempts).where(inArray(resultAttempts.taskId, taskIds));
  await tx.delete(taskResults).where(inArray(taskResults.taskId, taskIds));
  return { validatedTaskIds };
}

/** Recheck the retention fence before runtime and upload cleanup starts. */
export async function hasWave1TaskRetentionPin(db: AppDb, taskId: string): Promise<boolean> {
  const result = await db.execute<{ unpinned: boolean }>(sql`
    SELECT (${wave1TaskRetentionUnpinnedSql(sql`${taskId}`)}) AS unpinned
  `);
  return result.rows[0]?.unpinned !== true;
}

/**
 * A proposal pins its document only while it belongs to a live task. Retention
 * nulls `task_id` on an expiring task's proposals, and a group deletion passes
 * its members as `deletingTaskIds` so their proposals stop pinning too.
 */
export function documentProposalPinsSql(
  proposalTaskId: SQL | typeof documentProposals.taskId,
  deletingTaskIds: readonly string[] = [],
): SQL {
  if (deletingTaskIds.length === 0) return sql`${proposalTaskId} IS NOT NULL`;
  return sql`(${proposalTaskId} IS NOT NULL AND ${proposalTaskId} NOT IN (${sql.join(
    deletingTaskIds.map((id) => sql`${id}`),
    sql`, `,
  )}))`;
}

/**
 * Remove a document's proposal history before the document row: goal heads
 * and proposals hold RESTRICT foreign keys to the document, its revisions and
 * each other. The caller has decided nothing pins the document.
 */
export async function deleteDocumentProposalHistory(tx: Tx, documentId: string): Promise<void> {
  await tx.delete(goalDocumentHeads).where(eq(goalDocumentHeads.documentId, documentId));
  await tx.delete(documentProposals).where(eq(documentProposals.documentId, documentId));
}

/**
 * Delete a document no live task owns, after its bindings were detached:
 * revoked attachments plus those `attachmentScope` selects, its proposal
 * history, and the row itself. A live document keeps its analytics fact.
 * Records no changelog, like task retention.
 */
export async function purgeUnownedDocumentRows(
  tx: Tx,
  document: { id: string; state: string },
  attachmentScope?: SQL,
): Promise<void> {
  await tx
    .delete(taskAttachments)
    .where(
      and(
        eq(taskAttachments.kind, "document"),
        eq(taskAttachments.documentId, document.id),
        or(not(activeTaskAttachmentSql(taskAttachments)), attachmentScope),
      ),
    );
  await deleteDocumentProposalHistory(tx, document.id);
  if (document.state === "live") {
    await tx.execute(sql`
      INSERT INTO ${analyticsArchivedDocuments} (document_id, project_id, created_at)
      SELECT ${documents.id}, ${documents.projectId}, ${documents.createdAt}
      FROM ${documents}
      WHERE ${documents.id} = ${document.id}
      ON CONFLICT (document_id) DO NOTHING
    `);
  }
  await tx.delete(documents).where(eq(documents.id, document.id));
}

/**
 * Delete ordinary native task documents and detach durable documents from an expiring source.
 * Attachments and proposals held by `deletingTaskIds` go with their tasks, so they never pin a
 * document; a deleted document takes its proposal history along.
 */
export async function prepareTaskDocumentsForRetention(
  tx: Tx,
  input: { projectId: string; taskId: string; deletingTaskIds?: readonly string[] },
): Promise<void> {
  const deletingTaskIds = [...new Set([input.taskId, ...(input.deletingTaskIds ?? [])])].sort();
  const deletingAttachment = inArray(taskAttachments.taskId, deletingTaskIds);
  const proposalRows = await tx
    .select({
      id: documentProposals.id,
      documentId: documentProposals.documentId,
      createdByAgentId: documentProposals.createdByAgentId,
    })
    .from(documentProposals)
    .where(eq(documentProposals.taskId, input.taskId))
    .orderBy(documentProposals.id)
    .for("update");
  const deletingAgents = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.taskId, input.taskId));
  const deletingAgentIds = new Set(deletingAgents.map((agent) => agent.id));
  for (const proposal of proposalRows) {
    await tx
      .update(documentProposals)
      .set({
        taskId: null,
        ...(proposal.createdByAgentId !== null && deletingAgentIds.has(proposal.createdByAgentId)
          ? { createdByAgentId: null }
          : {}),
      })
      .where(eq(documentProposals.id, proposal.id));
  }
  const proposalDocumentIds = [...new Set(proposalRows.map((proposal) => proposal.documentId))];
  const candidates = or(
    eq(documents.sourceTaskId, input.taskId),
    eq(documents.taskId, input.taskId),
    ...(proposalDocumentIds.length > 0 ? [inArray(documents.id, proposalDocumentIds)] : []),
  );
  // Bindings lock before their documents, the same order as document deletion.
  // A proposal can target another project's document: its bindings live there.
  const candidateIds = await tx
    .select({ id: documents.id, projectId: documents.projectId })
    .from(documents)
    .where(candidates);
  if (candidateIds.length > 0) {
    await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(
        and(
          inArray(documentBindings.projectId, [
            ...new Set(candidateIds.map((row) => row.projectId)),
          ]),
          inArray(
            documentBindings.documentId,
            candidateIds.map((row) => row.id),
          ),
        ),
      )
      .orderBy(asc(documentBindings.id))
      .for("update");
  }
  const rows = await tx
    .select({
      id: documents.id,
      projectId: documents.projectId,
      state: documents.state,
      taskId: documents.taskId,
      sourceTaskId: documents.sourceTaskId,
      placement: documents.placement,
      retentionState: documents.retentionState,
      version: documents.version,
    })
    .from(documents)
    .where(candidates)
    .orderBy(documents.id)
    .for("update");

  for (const document of rows) {
    const pins = await tx.execute<{ pinned: boolean }>(sql`
      SELECT (
        EXISTS (
          SELECT 1 FROM ${taskAttachments}
          WHERE (
            ${taskAttachments.documentId} = ${document.id}
            OR ${taskAttachments.observationDocumentId} = ${document.id}
          )
            AND ${activeTaskAttachmentSql(taskAttachments)}
            AND NOT ${deletingAttachment}
        )
        OR EXISTS (
          SELECT 1 FROM ${documentBindings}
          WHERE ${documentBindings.documentId} = ${document.id} AND ${documentBindingPinsDocumentSql()}
        )
        OR EXISTS (
          SELECT 1 FROM ${resultItems} i
          WHERE i.document_id = ${document.id}
        )
        OR EXISTS (
          SELECT 1 FROM ${documentProposals} p
          WHERE p.document_id = ${document.id}
            AND ${documentProposalPinsSql(sql`p.task_id`, deletingTaskIds)}
        )
      ) AS pinned
    `);
    const pinned = document.retentionState === "pinned" || pins.rows[0]?.pinned === true;
    // Only the placement task's retention deletes a document; a document
    // another live task places loses just its source link.
    const owned = document.taskId === input.taskId || document.taskId === null;
    if (document.placement === "task" && owned && !pinned) {
      await detachDocumentBindings(tx, {
        projectId: document.projectId,
        documentId: document.id,
        targetVersion: document.version ?? 0,
        abandon: true,
      });
      await purgeUnownedDocumentRows(tx, document, deletingAttachment);
      continue;
    }
    if (document.taskId !== input.taskId && document.sourceTaskId !== input.taskId) {
      continue;
    }
    await tx
      .update(documents)
      .set({
        ...(document.taskId === input.taskId ? { taskId: null } : {}),
        ...(document.sourceTaskId === input.taskId ? { sourceTaskId: null } : {}),
      })
      .where(sql`${documents.id} = ${document.id}`);
  }
}
