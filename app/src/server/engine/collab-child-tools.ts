import { taskRepositoryMode } from "@/server/git/task-repository";
import { getTransactionParent } from "@/server/db/transaction-scope";
import { lockDocumentBindingAuthorities } from "@/server/integrations/provider-sync-storage";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
} from "./results/review-locks";
import { readValidationCancellationOwnerHints } from "./validation-rounds";
import { validateWireframeReferencesInTransaction } from "./wireframe-ref-ingress";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { goalOwnedDescendantsSql } from "./goal-ownership";
import { hasExactTerminalCommandReplay } from "@/server/task-state/terminal-writers";
import { projectRepoSelection, codeDeliverableNotReady, supportsTaskDeliverable } from "./repo";
import { childAdmissionMarker } from "./handoff-event";
import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import {
  withoutUntrustedNotice,
  hasUntrustedSpan,
  UNTRUSTED_NOTICE,
} from "@/server/engine/messages/untrusted-input";
import { archiveFailedTaskClosure } from "./archive-failure";
import {
  findFindingRecipient,
  findingDecisionMarkdown,
  recordGoalieFindingDecision,
  prelockCollabFindingDecisionAuthorities,
} from "./goalie-finding-decision";
import {
  events,
  findingDecisions,
  resultReviews,
  validations,
  validationFindings,
  plans,
  projects,
  resultAttempts,
  taskPlanCycleClaims,
  taskResults,
  tasks,
  resultItems,
  taskChildAdmissions,
  taskStates,
  workflows,
} from "@/server/db/schema";
import { and, eq, sql, asc, inArray, isNull, ne, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { formatTaskRef, parseUncRef } from "@/lib/unc-ref";
import { McpToolError } from "./mcp-tool-error";
import { resolveCanonicalRefTaskOwner, parseCanonicalReadRef } from "./canonical-ref-owner";
import { resolveDirectChild, lockParentCommandAuthority } from "./parent-authority";
import { loadChildAdmission, insertChildAdmission } from "./child-admissions";
import {
  HandoffRefusal,
  lockHandoffAuthority,
  resolveHandoffPrincipal,
  readLinkedChildStructure,
} from "./handoff-authority";
import { prelockCollabParentAcceptance } from "./results/collab-parent-authority";
import {
  authorizeCollabParentCommand,
  prelockCollabParentReview,
  type CollabParentAcceptance,
} from "./results/parent-acceptance";
import { acceptResultAttempt, requestResultChangesAs } from "./results/review";
import { goalChildReviewBudget } from "./results/goal-review-budget";
import { recordPlanApproval, recordPlanRejection, planDecisionRoundWitness } from "./plan";
import { readTaskLifecycleState } from "./task-lifecycle-state";
import { claimTaskCloseTransition } from "./close-transition";
import {
  withTerminalLeaseNotificationTransaction,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { loadGoalCompletionBlockers } from "./goal-blockers";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { publishPostCommitTaskMutation } from "./user-signals";
import { sha256Hex } from "./results/hash";
import { deliverOrQueueToAgent, deliveryReport, requestPendingInputDrain } from "./delivery";
import { getCoordinatorAgentForTask } from "./coordinator";
import { taskStateStatusLabel } from "@/lib/task-state/dashboard";
import { resolveTaskState } from "@/server/task-state/resolve";
import { insertArtifact, reserveArtifactInsert } from "./artifacts";
import {
  flushFrozenResultInvalidationPostcommit,
  type FrozenResultInvalidationPostcommitCollector,
} from "./results/invalidation";
import { alias } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import {
  applyParentAgentTaskRefsInTransaction,
  discoverParentAgentTaskRefsInTransaction,
  lockParentAgentTaskRefsInTransaction,
  parentAgentTaskCitationsChanged,
  publishParentAgentDocumentGrants,
  validateParentAgentTaskRefsInTransaction,
  type ParentAgentDocumentGrants,
  type PreparedParentAgentTaskRefs,
} from "./parent-agent-document-refs";
import { ownerAnswerText } from "./findings";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  projectAccessSql,
} from "@/server/db/normal-work-authority";
import {
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
  lockTaskRefAttachmentResourcesInTransaction,
} from "./task-ref-attachments";
import { createTaskWithLifecycle, setCreatedTaskRouting } from "@/server/task-state/create";
import { taskCreationPolicy, withTaskExecutionPolicy, type TaskProduct } from "@/lib/task-policy";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { slugifyHandle } from "@/lib/slugify-handle";
import { isEligibleUncUser } from "@/server/integrations/routing/eligibility";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "./serials";
import { lockWorkflowForKind, resolveGeneralTaskKindForWorkflow } from "./workflow-kind";
import { resolveTaskRuntimeCandidates } from "./runtime-pinning";
import { resolveTaskRoleConfigs } from "./initiator-runtime";
import { assessRuntimeDispatchability, lockRuntimeForRouting } from "./runtime-dispatchability";
import { requestArmedChildStart, requestRoutedTaskStart } from "./routed-task-start-request";
import { preferredValidationEffort } from "./preferred-validation-effort";
import { resolveChildWorkflowPolicy } from "./goal-child-workflows";
import { resolveHasValidator } from "./task-views";
import { buildGoalChildFindingPacket } from "./goal-child-finding-packet";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";

async function resolveCollabChildTarget(
  db: AppDb | Tx,
  session: ResolvedMcpSession,
  value: string,
  authorityOnly = false,
  discoveryOnly = false,
) {
  const ref = parseUncRef(value);
  if (!ref || !["task", "resultAttempt", "planRevision", "validationFinding"].includes(ref.kind))
    throw new McpToolError("expected a child task, Result attempt or Plan revision ref");
  const owner = await resolveCanonicalRefTaskOwner(db, ref, session.accountId);
  if (!owner?.taskId || owner.taskNumber === null) throw new McpToolError("child ref unavailable");
  const child = await resolveDirectChild(
    db,
    session,
    formatTaskRef(ref.projectSlug, owner.taskNumber),
    { authorityOnly, discoveryOnly: discoveryOnly || ref.kind === "validationFinding" },
  );
  const admission = await loadChildAdmission(db, child.id);
  const authority: CollabParentAcceptance = {
    kind: "collab_parent",
    parentTaskId: session.taskId,
    admissionId: admission?.id ?? null,
    actorAgentId: session.agentId,
  };
  if (ref.kind === "resultAttempt") {
    const [row] = await db
      .select({ resultId: taskResults.id, attemptId: resultAttempts.id })
      .from(taskResults)
      .innerJoin(resultAttempts, eq(resultAttempts.resultId, taskResults.id))
      .where(
        and(
          eq(taskResults.taskId, child.id),
          eq(taskResults.number, ref.resultSequence),
          eq(resultAttempts.attemptNumber, ref.attempt),
        ),
      )
      .limit(1);
    if (!row) throw new McpToolError("child Result attempt unavailable");
    return { kind: "result" as const, child, authority, ...row };
  }
  if (ref.kind === "planRevision") {
    const [row] = await db
      .select({ planId: plans.id })
      .from(plans)
      .innerJoin(
        taskPlanCycleClaims,
        and(
          eq(taskPlanCycleClaims.taskId, plans.taskId),
          eq(taskPlanCycleClaims.cycle, plans.cycle),
        ),
      )
      .where(
        and(
          eq(plans.taskId, child.id),
          eq(taskPlanCycleClaims.number, ref.planSequence),
          eq(plans.revision, ref.revision),
        ),
      )
      .limit(1);
    if (!row) throw new McpToolError("child Plan revision unavailable");
    return { kind: "plan" as const, child, authority, ...row };
  }
  if (ref.kind === "validationFinding") {
    const [finding] = await db
      .select({ findingId: validationFindings.id })
      .from(validationFindings)
      .innerJoin(validations, eq(validations.id, validationFindings.validationId))
      .where(
        and(
          eq(validations.taskId, child.id),
          eq(validations.number, ref.validationSequence),
          eq(validationFindings.position, ref.findingPosition - 1),
        ),
      )
      .limit(1);
    if (!finding) throw new McpToolError("child finding unavailable");
    return { kind: "finding" as const, child, authority, ...finding };
  }
  return { kind: "task" as const, child, authority };
}

/**
 * What a collab tool sends its child, for the registration prefix: `text` for
 * `request_changes`, the decision fields for `finding_decision`.
 */
export type CollabChildToolText =
  | { kind: "text"; text: string }
  | {
      kind: "finding_decision";
      decision: "answer" | "reject";
      option?: number;
      answer?: string;
      comment?: string;
    };

type CollabChildTarget = Awaited<ReturnType<typeof resolveCollabChildTarget>>;
const collabTextPrefixes = new WeakMap<Tx, Map<string, PreparedParentAgentTaskRefs | null>>();

function followupNotificationId(target: CollabChildTarget, commandId: string): string {
  const identity = `collab-child-assignment:${commandId}`;
  return target.authority.admissionId
    ? childAdmissionMarker(target.authority.admissionId, identity).dedupeKey
    : identity;
}

function followupTranscriptKey(target: CollabChildTarget, commandId: string): string {
  const pendingId = followupNotificationId(target, commandId);
  return target.authority.admissionId
    ? childAdmissionMarker(target.authority.admissionId, `input:${pendingId}`).dedupeKey
    : pendingId;
}

async function collabFollowupAlreadyDelivered(
  tx: Tx,
  target: CollabChildTarget,
  commandId: string,
): Promise<boolean> {
  const [event] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, target.child.id),
        eq(events.dedupeKey, followupTranscriptKey(target, commandId)),
      ),
    )
    .limit(1);
  return event !== undefined;
}

/** Collect the exact receiver and review owners before taking any task lock. */
async function prepareCollabChildToolRefs(
  tx: Tx,
  session: ResolvedMcpSession,
  target: CollabChildTarget,
  text: CollabChildToolText,
  commandId: string,
): Promise<PreparedParentAgentTaskRefs | undefined> {
  const key = `${session.taskId}:${commandId}`;
  for (let holder: Tx | undefined = tx; holder; holder = getTransactionParent(holder)) {
    const held = collabTextPrefixes.get(holder)?.get(key);
    if (held !== undefined) return held ?? undefined;
  }
  if (session.childParent !== "collab") return undefined;
  let prepared: PreparedParentAgentTaskRefs | undefined;
  let review: Awaited<ReturnType<typeof prepareResultReviewTransaction>> | undefined;
  if (target.kind === "finding" && text.kind === "finding_decision") {
    const [existing] = await tx
      .select({ id: findingDecisions.id })
      .from(findingDecisions)
      .where(
        and(
          eq(findingDecisions.commandScopeTaskId, target.child.id),
          eq(findingDecisions.commandId, commandId),
        ),
      )
      .limit(1);
    if (!existing) {
      const recipient = await findFindingRecipient(tx, target.findingId);
      if (!recipient) throw new McpToolError("finding recipient unavailable");
      const answer =
        text.decision === "answer"
          ? await ownerAnswerText(tx, target.findingId, {
              option: text.option,
              answer: text.answer,
            })
          : undefined;
      prepared = await discoverParentAgentTaskRefsInTransaction(tx, {
        session,
        destinationProjectId: recipient.projectId,
        taskId: recipient.taskId,
        markdown: [findingDecisionMarkdown(answer, text.comment)],
        extraTaskIds: [target.child.id],
      });
    }
  } else if (text.kind === "text" && target.kind !== "finding") {
    const existing =
      target.kind === "result"
        ? (
            await tx
              .select({ id: resultReviews.id })
              .from(resultReviews)
              .where(
                and(
                  eq(resultReviews.taskId, target.child.id),
                  eq(resultReviews.commandId, commandId),
                  eq(resultReviews.goalieAgentId, session.agentId),
                  ne(resultReviews.state, "pending"),
                ),
              )
              .limit(1)
          ).length > 0
        : target.kind === "plan"
          ? (
              await tx
                .select({ id: events.id })
                .from(events)
                .where(
                  and(
                    eq(events.taskId, target.child.id),
                    eq(events.dedupeKey, `plan-reject:${commandId}`),
                  ),
                )
                .limit(1)
            ).length > 0
          : await collabFollowupAlreadyDelivered(tx, target, commandId);
    if (!existing) {
      const extraTaskIds: string[] = [];
      if (target.kind === "result") {
        review = await prepareResultReviewTransaction(tx, {
          taskId: target.child.id,
          resultId: target.resultId,
          attemptId: target.attemptId,
          decision: "changes_requested",
        });
        extraTaskIds.push(...review.ownerTaskIds);
      } else if (target.kind === "plan") {
        const roundId = await planDecisionRoundWitness(tx, {
          taskId: target.child.id,
          planId: target.planId,
        });
        if (roundId) {
          const hints = await readValidationCancellationOwnerHints(tx, {
            roundId,
            target: { kind: "plan", taskId: target.child.id, planId: target.planId },
            reason: "Validation cancelled because the current plan was rejected explicitly.",
            policy: "plan_decision_exact_round",
          });
          extraTaskIds.push(...hints.prefixTaskIds);
        }
      }
      prepared = await discoverParentAgentTaskRefsInTransaction(tx, {
        session,
        destinationProjectId: target.child.projectId,
        taskId: target.child.id,
        markdown: [target.kind === "result" ? text.text.trim() : text.text],
        extraTaskIds,
      });
    }
  }
  await lockParentAgentTaskRefsInTransaction(tx, prepared, async () => {
    if (review) await lockDocumentBindingAuthorities(tx, review.bindingAuthorityIds);
    await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
  });
  if (prepared && review) await prelockResultReviewTransaction(tx, review);
  let entries = collabTextPrefixes.get(tx);
  if (!entries)
    collabTextPrefixes.set(tx, (entries = new Map<string, PreparedParentAgentTaskRefs | null>()));
  entries.set(key, prepared ?? null);
  return prepared;
}

export function collabChildToolPrelock(
  session: ResolvedMcpSession,
  ref: string,
  decision: "accept" | "changes_requested" = "accept",
  authored?: { text: CollabChildToolText; commandId: string },
) {
  return {
    beforeTaskLock: async (tx: Tx) => {
      if (authored) {
        const discovered = await resolveCollabChildTarget(tx, session, ref, true, true);
        await prepareCollabChildToolRefs(
          tx,
          session,
          discovered,
          authored.text,
          authored.commandId,
        );
      }
      const target = await resolveCollabChildTarget(tx, session, ref, true);
      if (target.kind === "finding")
        await prelockCollabFindingDecisionAuthorities(tx, target.findingId, target.authority);
      if (target.kind === "result")
        await prelockCollabParentReview(
          tx,
          {
            taskId: target.child.id,
            resultId: target.resultId,
            attemptId: target.attemptId,
            parentAcceptance: target.authority,
          },
          decision,
        );
    },
  };
}

export async function mcpAcceptCollabChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { ref: string },
  identity: { commandId: string },
): Promise<{ ok: true; taskDbId: string; projectId: string; pending: boolean }> {
  const target = await resolveCollabChildTarget(db, session, input.ref, true);
  if (target.child.userManaged || target.child.executionPolicy.deliveryCode === "required")
    throw new McpToolError("user-managed child: members accept and merge this child's PR");
  if (target.kind === "task" || target.kind === "finding")
    throw new McpToolError("accept requires a child Result attempt or Plan revision");
  if (target.kind === "result") {
    const accepted = await acceptResultAttempt(
      db,
      {
        taskId: target.child.id,
        resultId: target.resultId,
        attemptId: target.attemptId,
        actor: { kind: "agent", id: session.agentId },
        decision: "accept",
        commandId: identity.commandId,
        parentAcceptance: target.authority,
      },
      {
        beforeTaskLock: async (tx) => {
          await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
          await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
        },
      },
    );
    return {
      ok: true,
      taskDbId: target.child.id,
      projectId: target.child.projectId,
      pending: "kind" in accepted,
    };
  }
  await recordPlanApproval(db, {
    taskId: target.child.id,
    planId: target.planId,
    userId: "",
    commandId: identity.commandId,
    validationRoundId: await planDecisionRoundWitness(db, {
      taskId: target.child.id,
      planId: target.planId,
    }),
    beforeTaskLock: async (tx) => {
      await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
      await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
      await authorizeCollabParentCommand(tx, target.child.id, target.authority);
    },
    afterPrecedenceLock: async (tx) => {
      await authorizeCollabParentCommand(tx, target.child.id, target.authority);
    },
  });
  return { ok: true, taskDbId: target.child.id, projectId: target.child.projectId, pending: false };
}

export async function mcpCancelCollabChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { task_id: string },
  identity: { commandId: string },
) {
  const target = await resolveCollabChildTarget(db, session, input.task_id, true);
  const state = await readTaskLifecycleState(db, target.child.id);
  if (state?.phase === "closed" && state.outcome === "error") {
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, target.child.projectId));
    const result = await archiveFailedTaskClosure(db, {
      taskId: target.child.id,
      projectId: target.child.projectId,
      repoUrl: project?.repoUrl ?? null,
      commandId: identity.commandId,
      ingress: "mcp_agent",
      actionOwner: { ownerKind: "task", ownerId: null },
      beforeTaskLock: async (tx) => {
        await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
        await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
        await authorizeCollabParentCommand(tx, target.child.id, target.authority);
      },
    });
    if (result.outcome === "refused" || result.outcome === "stale")
      throw new McpToolError(result.reason);
    return { ok: true as const, taskDbId: target.child.id, projectId: target.child.projectId };
  }
  await withTerminalLeaseNotificationTransaction(db, async (tx) => {
    await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
    const authority = await lockParentCommandAuthority(
      tx,
      session,
      session.taskId,
      target.child.id,
    );
    await authorizeCollabParentCommand(tx, target.child.id, target.authority);
    if (
      await hasExactTerminalCommandReplay(tx, {
        taskId: target.child.id,
        commandId: identity.commandId,
        ingress: "mcp_agent",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "abandoned", cause: "agent" },
        },
      })
    )
      return;
    const current = await readTaskLifecycleState(tx, target.child.id);
    if (!current || current.phase === "closed")
      throw new McpToolError("cannot cancel a successful or cancelled child");
    const won = await claimTaskCloseTransition(tx, target.child.id, {
      status: "cancelled",
      cause: "agent",
      ingress: "mcp_agent",
      commandId: identity.commandId,
      goalParentPrefix: authority.prefix,
      statusEvent: { agentId: session.agentId },
    });
    if (!won) throw new McpToolError("child state changed before cancellation");
  });
  return { ok: true as const, taskDbId: target.child.id, projectId: target.child.projectId };
}

export async function mcpRequestCollabChildChanges(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { ref: string; assignment: string },
  identity: { commandId: string },
) {
  const target = await resolveCollabChildTarget(db, session, input.ref, true);
  const prepareParentTaskRefs = async (tx: Tx) => {
    const prepared = await prepareCollabChildToolRefs(
      tx,
      session,
      target,
      { kind: "text", text: input.assignment },
      identity.commandId,
    );
    const markdown = target.kind === "result" ? input.assignment.trim() : input.assignment;
    if (parentAgentTaskCitationsChanged(prepared, [markdown]))
      throw new McpToolError("cited refs changed; retry");
    return prepared;
  };
  if (target.kind === "result") {
    await requestResultChangesAs(
      db,
      {
        taskId: target.child.id,
        resultId: target.resultId,
        attemptId: target.attemptId,
        actor: { kind: "agent", id: session.agentId },
        parentAcceptance: target.authority,
        feedback: input.assignment,
        commandId: identity.commandId,
      },
      {
        prepareParentTaskRefs,
        beforeTaskLock: async (tx) => {
          await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
          await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
        },
        beforeWrite: async (tx) => {
          await authorizeCollabParentCommand(tx, target.child.id, target.authority);
          if (
            !(await goalChildReviewBudget(tx, target.resultId, target.attemptId))
              .requestChangesAllowed
          )
            throw new McpToolError("child Result review budget exhausted");
        },
      },
    );
  } else if (target.kind === "plan") {
    await recordPlanRejection(db, {
      taskId: target.child.id,
      planId: target.planId,
      parentAdmissionId: target.authority.admissionId ?? undefined,
      commandId: identity.commandId,
      validationRoundId: await planDecisionRoundWitness(db, {
        taskId: target.child.id,
        planId: target.planId,
      }),
      ingress: "mcp_agent",
      deliveryPayload: input.assignment,
      feedback: input.assignment,
      authorControlledMarkdown: input.assignment,
      authorControlledActor: { kind: "agent" },
      prepareParentTaskRefs,
      beforeTaskLock: async (tx) => {
        await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
        await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
        await authorizeCollabParentCommand(tx, target.child.id, target.authority);
      },
      afterTaskLock: async (tx) => {
        await authorizeCollabParentCommand(tx, target.child.id, target.authority);
      },
    });
  } else {
    const coordinator = await getCoordinatorAgentForTask(db, target.child.id);
    if (!coordinator) throw new McpToolError("child coordinator unavailable");
    let documentGrants: ParentAgentDocumentGrants | null = null;
    const delivered = await withNotificationPublicationTransaction(db, async (tx) => {
      documentGrants = null;
      if (await collabFollowupAlreadyDelivered(tx, target, identity.commandId))
        return { outcome: "queued" as const, cause: "queued_for_wake" as const };
      const parentTaskRefs = await prepareParentTaskRefs(tx);
      await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
      await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
      await authorizeCollabParentCommand(tx, target.child.id, target.authority);
      if (await collabFollowupAlreadyDelivered(tx, target, identity.commandId))
        return { outcome: "queued" as const, cause: "queued_for_wake" as const };
      const notificationId = followupNotificationId(target, identity.commandId);
      return deliverOrQueueToAgent(tx as never as AppDb, {
        forceQueue: true,
        afterInputInserted: async (writer) => {
          const admission = await validateParentAgentTaskRefsInTransaction(
            writer,
            parentTaskRefs,
            target.child.id,
          );
          await validateWireframeReferencesInTransaction(writer, {
            kind: "author_controlled_wireframe_text",
            taskId: target.child.id,
            markdown: input.assignment,
            actor: { kind: "agent" },
            preparedWireframeCitations: admission?.preparedWireframeCitations,
            preparedWireframeCitationsOnly: true,
          });
          documentGrants = await applyParentAgentTaskRefsInTransaction(writer, admission);
        },
        taskId: target.child.id,
        targetAgentId: coordinator.id,
        payload: input.assignment,
        kind: "goal_feedback_notice",
        refId: target.child.id,
        pendingInputId: notificationId,
        notificationId,
        systemInputDedupeKey: followupTranscriptKey(target, identity.commandId),
        interruptAfterInput: false,
        assessmentOwnershipPrepared: true,
        reservePendingInputProduction: async (tx) => {
          await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
          await authorizeCollabParentCommand(tx, target.child.id, target.authority);
          return true;
        },
      });
    });
    await publishParentAgentDocumentGrants(db, documentGrants);
    runAfterCommit(db, "collab-child-feedback", async (root) => {
      await requestPendingInputDrain(root, coordinator.id, { kind: "ensure" });
    });
    return {
      ok: true as const,
      taskDbId: target.child.id,
      projectId: target.child.projectId,
      ...deliveryReport(delivered),
    };
  }
  return { ok: true as const, taskDbId: target.child.id, projectId: target.child.projectId };
}

async function collabOwnedTasks(db: AppDb | Tx, session: ResolvedMcpSession) {
  const found = await db.execute<{ id: string }>(
    sql`${goalOwnedDescendantsSql(session.projectId, session.taskId)} SELECT DISTINCT id FROM descendants ORDER BY id`,
  );
  return found.rows.map((row) => row.id);
}

export async function mcpListCollabChildren(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { status?: string[]; limit: number; offset: number },
) {
  return db.transaction(async (tx) => {
    await lockParentCommandAuthority(tx, session);
    const ids = await collabOwnedTasks(tx, session);
    const allowed: { id: string; title: string; slug: string; status: string }[] = [];
    for (const id of ids) {
      const [row] = await tx
        .select({ task: tasks, projectSlug: projects.slug })
        .from(tasks)
        .innerJoin(
          projects,
          and(eq(projects.id, tasks.projectId), eq(projects.accountId, session.accountId)),
        )
        .where(eq(tasks.id, id));
      if (!row) continue;
      const state = await resolveTaskState(tx, id);
      if (!state) continue;
      const status = taskStateStatusLabel(state);
      if (input.status?.length && !input.status.includes(status)) continue;
      allowed.push({
        id: formatTaskRef(row.projectSlug, row.task.number),
        title: withoutUntrustedNotice(composeTaskFieldForAgent(row.task, "title")),
        slug: row.task.slug,
        status,
      });
    }
    allowed.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const page = allowed.slice(input.offset, input.offset + input.limit);
    const hasMore = allowed.length > input.offset + input.limit;
    return {
      ...(page.some((task) => hasUntrustedSpan(task.title))
        ? { untrusted_notice: UNTRUSTED_NOTICE }
        : {}),
      tasks: page,
      has_more: hasMore,
      ...(hasMore ? { next_offset: input.offset + input.limit } : {}),
    };
  });
}

/** `set_task_progress(100)` on a collab: what the coordinator does next. */
export const COLLAB_PROGRESS_COMPLETE_NEXT =
  "Progress is at 100%. Call `submit_result` with your summary and deliverables so the user can review and accept them.";

export async function mcpSetCollabProgress(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { pct: number; note: string },
  identity: { commandId: string },
) {
  await withNotificationPublicationTransaction(db, async (tx) => {
    const authority = await lockParentCommandAuthority(tx, session);
    if (input.pct === 100) {
      const blockers = await loadGoalCompletionBlockers(tx, session.projectId, session.taskId);
      if (blockers.length)
        throw new McpToolError(
          `cannot mark progress complete while a child is active or a created task is untriaged (finish or cancel_child the children; fold each draft into a create_child, cancel_task it, or promote_task_to_backlog it): ${blockers.map((blocker) => formatTaskRef(blocker.projectSlug ?? session.projectSlug, blocker.number)).join(", ")}`,
        );
    }
    await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: session.taskId,
        commandId: identity.commandId,
        kind: "recompute_projections",
        ingress: "mcp_agent",
        payloadHash: sha256Hex(JSON.stringify(input)),
      },
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: {
              progressPct: authority.goal.progressPct,
              progressNote: authority.goal.progressNote,
            },
            changes: { progressPct: input.pct, progressNote: input.note },
          },
        ],
        effects: [],
      }),
    );
  });
  await publishPostCommitTaskMutation(db, {
    taskId: session.taskId,
    projectId: session.projectId,
    signals: [{ tag: "taskChanged" }],
    entitySources: ["tasks"],
  });
  return {
    ok: true as const,
    progress_pct: input.pct,
    reached: false,
    ...(input.pct === 100 ? { next: COLLAB_PROGRESS_COMPLETE_NEXT } : {}),
  };
}

export async function mcpCollabFindingDecision(
  db: AppDb,
  session: ResolvedMcpSession,
  input: {
    ref: string;
    decision: "answer" | "reject";
    option?: number;
    answer?: string;
    comment?: string;
  },
  identity: { commandId: string },
) {
  const target = await resolveCollabChildTarget(db, session, input.ref, true);
  if (target.kind !== "finding") throw new McpToolError("expected a child finding ref");
  const decided = await recordGoalieFindingDecision(db, {
    prepareParentTaskRefs: (tx) =>
      prepareCollabChildToolRefs(
        tx,
        session,
        target,
        { ...input, kind: "finding_decision" },
        identity.commandId,
      ),
    goalTaskId: session.taskId,
    goalieAgentId: session.agentId,
    parentAuthority: target.authority,
    beforeTaskLock: async (tx) => {
      await prelockCollabParentAcceptance(tx, target.child.id, target.authority);
      await lockParentCommandAuthority(tx, session, session.taskId, target.child.id);
    },
    findingId: target.findingId,
    decision: input.decision,
    option: input.option,
    answer: input.answer,
    comment: input.comment,
    commandId: identity.commandId,
  });
  return { ok: true as const, validationId: decided.validationId, ownGoalFinding: false };
}

export interface CreateCollabChildInput {
  title: string;
  assignment: string;
  workflow: string;
  project?: string;
  product?: TaskProduct;
  branch?: string;
  require_plan_approval?: boolean;
  from_result?: string;
}

interface RequestHashes {
  /** v2 encoding (stored): an omitted Plan approval hashes as true. */
  current: string;
  /** Unversioned encoding: an omitted Plan approval hashes as false. */
  legacy: string;
}

function requestFields(input: CreateCollabChildInput, requirePlanApproval: boolean) {
  return {
    title: input.title,
    assignment: normalizeMarkdown(input.assignment),
    workflow: input.workflow,
    project: input.project ?? null,
    product: input.product ?? null,
    branch: input.branch ?? null,
    requirePlanApproval,
    fromResult: input.from_result ?? null,
  };
}

function requestHash(input: CreateCollabChildInput): RequestHashes {
  const digest = (value: ReturnType<typeof requestFields> & { receiptVersion?: number }) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  return {
    current: digest({
      receiptVersion: 2,
      ...requestFields(input, input.require_plan_approval ?? true),
    }),
    legacy: digest(requestFields(input, input.require_plan_approval ?? false)),
  };
}

function matchesRequest(saved: string | null | undefined, hashes: RequestHashes): boolean {
  return saved === hashes.current || saved === hashes.legacy;
}

async function savedChild(tx: Tx, session: ResolvedMcpSession, commandId: string) {
  const [row] = await tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.creationCommandScope, "task"),
        eq(tasks.creationCommandScopeId, session.taskId),
        eq(tasks.creationCommandId, commandId),
      ),
    )
    .limit(1);
  return row;
}

async function assertNoRetainedChildReplay(
  tx: Tx,
  session: ResolvedMcpSession,
  commandId: string,
  hash: RequestHashes,
) {
  const [retained] = await tx
    .select({ source: taskChildAdmissions.admissionSource })
    .from(taskChildAdmissions)
    .where(
      and(
        eq(taskChildAdmissions.accountId, session.accountId),
        eq(taskChildAdmissions.parentTaskIdentity, session.taskId),
        sql`${taskChildAdmissions.admissionSource}->>'createCommandId' = ${commandId}`,
      ),
    )
    .limit(1);
  if (!retained) return;
  if (!matchesRequest(retained.source.requestHash, hash))
    throw new McpToolError("command id conflicts with the committed request");
  throw new McpToolError("linked child: committed child unavailable");
}

async function readLiveChildReplay(
  tx: Tx,
  session: ResolvedMcpSession,
  child: typeof tasks.$inferSelect,
  commandId: string,
  hash: RequestHashes,
) {
  if (!matchesRequest(child.creationRequestHash, hash))
    throw new McpToolError("command id conflicts with the committed request");
  if (child.parentTaskId !== session.taskId)
    throw new McpToolError("linked child: committed child unavailable");
  const [project] = await tx
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(
      and(
        eq(projects.id, child.projectId),
        eq(projects.accountId, session.accountId),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  if (!project) throw new McpToolError("linked child: committed child unavailable");
  let admissionId: string | null = null;
  if (child.projectId !== session.projectId) {
    const admission = await loadChildAdmission(tx, child.id);
    if (
      !admission ||
      admission.accountId !== session.accountId ||
      admission.parentTaskIdentity !== session.taskId ||
      admission.sourceProjectIdentity !== session.projectId ||
      admission.targetProjectIdentity !== child.projectId ||
      admission.admissionSource.createCommandId !== commandId ||
      !matchesRequest(admission.admissionSource.requestHash, hash)
    )
      throw new McpToolError("linked child: committed child unavailable");
    try {
      await readLinkedChildStructure(tx, admission);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      throw new McpToolError("linked child: committed child unavailable");
    }
    admissionId = admission.id;
  }
  return {
    id: child.id,
    number: child.number,
    slug: project.slug,
    projectId: child.projectId,
    admissionId,
  };
}

/** Call before task ownership: discover replay or fence the project for a new child. */
export async function prelockCollabChildCreation(
  tx: Tx,
  session: ResolvedMcpSession,
  input: CreateCollabChildInput,
  commandId: string,
): Promise<void> {
  const prepared = await prepareCollabChildCreation(tx, session, input, commandId);
  collabCreationPrefixes.set(tx, { input, commandId, prepared });
}

const collabCreationPrefixes = new WeakMap<
  object,
  {
    input: CreateCollabChildInput;
    commandId: string;
    prepared: Awaited<ReturnType<typeof prepareCollabChildCreation>>;
  }
>();

async function prepareCollabChildCreation(
  tx: Tx,
  session: ResolvedMcpSession,
  input: CreateCollabChildInput,
  commandId: string,
) {
  const hash = requestHash(input);
  const saved = await savedChild(tx, session, commandId);
  if (saved)
    return {
      kind: "replay" as const,
      child: await readLiveChildReplay(tx, session, saved, commandId, hash),
    };
  await assertNoRetainedChildReplay(tx, session, commandId, hash);
  const sourceRef = input.from_result ? parseCanonicalReadRef(input.from_result) : null;
  const sourceOwner = sourceRef
    ? await resolveCanonicalRefTaskOwner(tx, sourceRef, session.accountId)
    : null;
  const [project] = await tx
    .select({ id: projects.id, slug: projects.slug })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, session.accountId),
        sourceOwner?.projectId
          ? eq(projects.id, sourceOwner.projectId)
          : eq(projects.slug, input.project ?? session.projectSlug),
      ),
    )
    .limit(1);
  if (!project) throw new McpToolError("linked child: project unavailable");
  const carriedWitness =
    sourceOwner?.taskId && sourceOwner.projectId
      ? await discoverCarriedDecisions(tx, sourceOwner.projectId, sourceOwner.taskId)
      : undefined;
  const assignmentRefs = await discoverParentAgentTaskRefsInTransaction(tx, {
    session,
    destinationProjectId: project.id,
    markdown: [normalizeMarkdown(input.assignment)],
    extraTaskIds: sourceOwner?.taskId ? [sourceOwner.taskId] : undefined,
    origin: "setup",
  });
  const carriedRefs = carriedWitness
    ? await discoverParentAgentTaskRefsInTransaction(tx, {
        session,
        destinationProjectId: project.id,
        markdown: carriedWitness.markdown,
        extraTaskIds: carriedWitness.taskIds,
      })
    : undefined;
  const attachmentRefs = [assignmentRefs, carriedRefs].flatMap((refs) =>
    refs ? [refs.attachmentRefs] : [],
  );
  await lockNormalWorkAccounts(tx, { accountIds: [session.accountId] });
  for (const refs of attachmentRefs) await lockTaskRefAttachmentAuthorityInTransaction(tx, refs);
  let principalUserId: string;
  try {
    const authority =
      project.id === session.projectId
        ? await resolveHandoffPrincipal(tx, session.taskId, session.accountId, session.projectId)
        : await lockHandoffAuthority(tx, {
            accountId: session.accountId,
            sourceTaskId: session.taskId,
            sourceProjectId: session.projectId,
            targetProjectId: project.id,
          });
    principalUserId = authority.principalUserId;
    if (
      !(await isEligibleUncUser(tx, {
        accountId: session.accountId,
        projectId: project.id,
        userId: principalUserId,
      }))
    )
      throw new HandoffRefusal("principal_ineligible");
  } catch (error) {
    if (!(error instanceof HandoffRefusal)) throw error;
    if (error.code === "principal_ineligible")
      throw new McpToolError(
        "linked child: collab task has no admitted principal or admitting principal is not a member of " +
          project.slug,
      );
    throw new McpToolError("linked child: target project is not authorized");
  }
  await lockNormalWorkProjects(tx, [
    session.projectId,
    project.id,
    ...attachmentRefs.flatMap((refs) => refs.projectIds),
  ]);
  await lockProjectInsertFence(tx, project.id);
  if (attachmentRefs.length) await lockTaskRefAttachmentOwnersInTransaction(tx, attachmentRefs);
  return {
    kind: "new" as const,
    project,
    principalUserId,
    sourceOwner,
    assignmentRefs,
    carriedRefs,
    carriedWitness,
    attachmentRefs,
  };
}

/**
 * The decision text a replacement's first assignment carries from its source's
 * open findings: the authorized change and the current decision's latest
 * comment. Validator-authored title and detail are not parent text.
 */
async function discoverCarriedDecisions(tx: Tx, sourceProjectId: string, sourceTaskId: string) {
  const rootValidation = alias(validations, "collab_carried_text_root_validation");
  const root = alias(validationFindings, "collab_carried_text_root");
  const rows = await tx
    .select({
      findingId: validationFindings.id,
      rootId: root.id,
      taskId: validations.taskId,
      rootTaskId: rootValidation.taskId,
      decision: root.decision,
      authorizedChange: root.authorizedChange,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(root, eq(root.id, validationFindings.lineageRootFindingId))
    .innerJoin(rootValidation, eq(rootValidation.id, root.validationId))
    .where(
      and(
        eq(validationFindings.projectId, sourceProjectId),
        or(
          eq(validations.taskId, sourceTaskId),
          eq(validationFindings.carriedToTaskId, sourceTaskId),
        ),
        eq(validationFindings.status, "open"),
      ),
    )
    .orderBy(asc(validationFindings.id));
  const carried = rows.filter((row) => row.decision === "fix" || row.decision === "answer");
  const witness = {
    findingIds: rows.map((row) => row.findingId),
    taskIds: [...new Set(rows.flatMap((row) => [row.taskId, row.rootTaskId]))].sort(),
  };
  if (carried.length === 0) return { ...witness, markdown: [] };
  const decisionByRoot = new Map(carried.map((row) => [row.rootId, row.decision]));
  const commentByRoot = new Map<string, string | null>();
  for (const comment of await tx
    .select({
      findingId: findingDecisions.findingId,
      decision: findingDecisions.decision,
      comment: findingDecisions.comment,
    })
    .from(findingDecisions)
    .where(inArray(findingDecisions.findingId, [...decisionByRoot.keys()]))
    .orderBy(asc(findingDecisions.findingId), asc(findingDecisions.seq))) {
    if (decisionByRoot.get(comment.findingId) === comment.decision)
      commentByRoot.set(comment.findingId, comment.comment);
  }
  return {
    ...witness,
    markdown: carried.flatMap((row) => [
      ...(row.authorizedChange ? [row.authorizedChange] : []),
      ...[commentByRoot.get(row.rootId) ?? null].filter((text): text is string => text !== null),
    ]),
  };
}

export async function mcpCreateCollabChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: CreateCollabChildInput,
  identity: { commandId: string },
): Promise<{ task_id: string; taskDbId: string; projectId: string }> {
  if (session.childParent !== "collab") throw new McpToolError("collab coordinator required");
  const hash = requestHash(input);
  const resultInvalidationPostcommit: FrozenResultInvalidationPostcommitCollector = [];
  let documentGrants: ParentAgentDocumentGrants[] = [];
  const created = await db.transaction(async (tx) => {
    documentGrants = [];
    const prefix = collabCreationPrefixes.get(db);
    if (!("$client" in db) && (prefix?.input !== input || prefix.commandId !== identity.commandId))
      throw new McpToolError("cited refs changed; retry");
    const prepared =
      prefix?.prepared ??
      (await prepareCollabChildCreation(tx, session, input, identity.commandId));
    const authority = await lockParentCommandAuthority(tx, session);
    const saved = await savedChild(tx, session, identity.commandId);
    if (saved) {
      const replay = await readLiveChildReplay(tx, session, saved, identity.commandId, hash);
      if (
        prepared.kind === "replay" &&
        (prepared.child.id !== replay.id || prepared.child.admissionId !== replay.admissionId)
      )
        throw new McpToolError("linked child: committed child unavailable");
      return replay;
    }
    await assertNoRetainedChildReplay(tx, session, identity.commandId, hash);
    if (prepared.kind === "replay")
      throw new McpToolError("linked child: committed child unavailable");
    if (authority.state.phase !== "execute" || authority.state.outcome !== null)
      throw new McpToolError("collab is no longer executing");
    if (authority.goal.createdBy !== prepared.principalUserId)
      throw new McpToolError("linked child: admission principal changed");
    const [project] = await tx
      .select({ ...projectRepoSelection(), slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, prepared.project.id))
      .limit(1);
    if (!project) throw new McpToolError("project unavailable");
    const [workflow] = await tx
      .select({ id: workflows.id })
      .from(workflows)
      .where(
        and(
          eq(workflows.projectId, prepared.project.id),
          eq(workflows.name, input.workflow),
          isNull(workflows.deletedAt),
        ),
      )
      .limit(1);
    const wf = workflow ? await lockWorkflowForKind(tx, workflow.id, "share") : undefined;
    if (!wf || wf.projectId !== prepared.project.id || wf.deletedAt !== null)
      throw new McpToolError("workflow not active in target project");
    const kind = resolveGeneralTaskKindForWorkflow(wf, (message) => new McpToolError(message));
    if (kind === "collab") throw new McpToolError("child workflow must be standard or goal");
    // Honor the collab's child-workflow allow-list for the target project. A
    // project the collab never restricted accepts every standard/goal workflow.
    const policy = await resolveChildWorkflowPolicy(
      tx,
      { ...authority.goal, kind: "collab" },
      prepared.project.id,
    );
    if (policy && !policy.has(wf.id)) {
      throw new McpToolError(
        `workflow "${input.workflow}" is not allowed for this collab's children in ${project.slug} — pick an allowed workflow (list_linked_dev_targets)`,
      );
    }
    // Pins are copied onto the child: later edits of the collab's policy apply
    // to future children only.
    const pinned = policy?.get(wf.id);
    const pinnedWorkers = Object.fromEntries(
      Object.entries(pinned ?? {}).filter(([roleId]) => roleId !== wf.coordinatorRoleId),
    );
    const childWorkerOverrides = Object.keys(pinnedWorkers).length > 0 ? pinnedWorkers : null;
    const childCoordinatorOverride = pinned?.[wf.coordinatorRoleId] ?? null;
    const mode = await taskRepositoryMode(tx, prepared.project.id);
    const legacy = mode === "legacy";
    let product =
      input.product ?? ((legacy ? project.repoUrl : mode === "attached") ? "code" : "other");
    let baseBranch = input.branch ?? (legacy ? project.defaultBranch : null);
    let remoteId: string | null = null;
    let startPointRequestSha: string | null = null;
    let replacementSourceAttemptId: string | null = null;
    let carried: (typeof validationFindings.$inferSelect)[] = [];
    if (input.from_result) {
      const ref = parseUncRef(input.from_result);
      if (
        ref?.kind !== "resultAttempt" ||
        !prepared.sourceOwner ||
        prepared.sourceOwner.taskNumber === null
      )
        throw new McpToolError("invalid from_result");
      const source = await resolveDirectChild(
        tx,
        session,
        formatTaskRef(ref.projectSlug, prepared.sourceOwner.taskNumber),
      );
      const [lockedSource] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, source.id))
        .for(TASK_ROW_LOCK)
        .limit(1);
      const [result] = await tx
        .select({ result: taskResults, attempt: resultAttempts })
        .from(taskResults)
        .innerJoin(resultAttempts, eq(resultAttempts.resultId, taskResults.id))
        .where(
          and(
            eq(taskResults.taskId, source.id),
            eq(taskResults.number, ref.resultSequence),
            eq(resultAttempts.attemptNumber, ref.attempt),
          ),
        )
        .for("update")
        .limit(1);
      if (
        !lockedSource ||
        source.id !== prepared.sourceOwner.taskId ||
        source.projectId !== prepared.project.id ||
        !result ||
        result.result.currentAttemptId !== result.attempt.id ||
        result.result.state !== "open" ||
        result.attempt.state !== "submitted"
      )
        throw new McpToolError("from_result must be the current direct-child Result attempt");
      if (!(await goalChildReviewBudget(tx, result.result.id, result.attempt.id)).capped)
        throw new McpToolError("from_result must be capped at five reviewed attempts");
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, source.id))
        .for("update");
      if (!state || state.phase === "closed")
        throw new McpToolError("from_result child is terminal");
      const live = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(
          and(
            eq(tasks.replacementSourceAttemptId, result.attempt.id),
            ne(taskStates.phase, "closed"),
          ),
        )
        .limit(1);
      if (live.length) throw new McpToolError("from_result already has a live replacement");
      product = lockedSource.deliveryCode === "required" ? "code" : "other";
      baseBranch = lockedSource.baseBranch;
      remoteId = lockedSource.remoteId;
      replacementSourceAttemptId = result.attempt.id;
      if (input.project && input.project !== ref.projectSlug)
        throw new McpToolError("replacement project must match source");
      if (input.product && input.product !== product)
        throw new McpToolError("replacement product must match source");
      if (input.branch && input.branch !== baseBranch)
        throw new McpToolError("replacement base branch must match source");
      if (product === "code") {
        const snapshots = await tx
          .select()
          .from(resultItems)
          .where(
            and(
              eq(resultItems.attemptId, result.attempt.id),
              eq(resultItems.role, "primary"),
              eq(resultItems.registeredType, "repository_snapshot"),
            ),
          )
          .for("share");
        if (snapshots.length !== 1 || !snapshots[0]?.snapshotHeadSha)
          throw new McpToolError("from_result requires one frozen repository snapshot");
        startPointRequestSha = snapshots[0].snapshotHeadSha;
      }
      const current = await discoverCarriedDecisions(tx, source.projectId, source.id);
      if (
        JSON.stringify(prepared.carriedWitness?.findingIds) !==
          JSON.stringify(current.findingIds) ||
        JSON.stringify(prepared.carriedWitness?.taskIds) !== JSON.stringify(current.taskIds)
      )
        throw new McpToolError("cited refs changed; retry");
      const root = alias(validationFindings, "collab_replacement_root");
      carried = await tx
        .select({
          finding: validationFindings,
          decision: root.decision,
          authorizedChange: root.authorizedChange,
        })
        .from(validationFindings)
        .innerJoin(validations, eq(validations.id, validationFindings.validationId))
        .innerJoin(root, eq(root.id, validationFindings.lineageRootFindingId))
        .where(
          and(
            eq(validationFindings.projectId, source.projectId),
            inArray(validationFindings.id, current.findingIds),
            or(
              eq(validations.taskId, source.id),
              eq(validationFindings.carriedToTaskId, source.id),
            ),
            eq(validationFindings.status, "open"),
          ),
        )
        .orderBy(asc(validationFindings.id))
        .for("update")
        .then((rows) =>
          rows.map((row) => ({
            ...row.finding,
            decision: row.decision,
            authorizedChange: row.authorizedChange,
          })),
        );
    }
    if (product === "other" && (input.branch || kind === "goal"))
      throw new McpToolError("Other children cannot specify a branch or use a goal workflow");
    const deliverable = product === "code" ? "code" : "answer";
    if (legacy && !supportsTaskDeliverable(project, deliverable))
      throw new McpToolError("Code children require a project with a repository");
    const notReady = legacy && (await codeDeliverableNotReady(tx, project, deliverable));
    if (notReady) throw new McpToolError(notReady.message);
    const admissionId = prepared.project.id !== session.projectId ? ulid() : null;
    let artifactReservation: Awaited<ReturnType<typeof reserveArtifactInsert>> | undefined;
    const id = ulid();
    if (prepared.attachmentRefs.length)
      await lockTaskRefAttachmentResourcesInTransaction(tx, prepared.attachmentRefs);
    const number = await allocateProjectOwnedSerial(tx, prepared.project.id, "task");
    const content = normalizeMarkdown(input.assignment);
    const packet = carried.length
      ? await buildGoalChildFindingPacket(tx, {
          resultAttemptRef: input.from_result ?? "",
          assignment: content,
          findings: carried.flatMap((finding) =>
            finding.decision === "fix" || finding.decision === "answer"
              ? [{ ...finding, decision: finding.decision }]
              : [],
          ),
        })
      : null;
    const creationPolicy = taskCreationPolicy({ product, parentReviewed: product === "other" });
    // The collab's per-workflow effort applies to a regular child, and a
    // non-off value only while the workflow still has a validator; otherwise
    // the creator's preferred effort applies as for any child.
    const pinnedEffort =
      kind === "regular" ? (authority.goal.goalChildValidationEffort?.[wf.id] ?? null) : null;
    const preferredEffort =
      pinnedEffort !== null &&
      (pinnedEffort === "off" ||
        (await resolveHasValidator(tx, { id, workflowId: wf.id, kind: "regular" })))
        ? pinnedEffort
        : await preferredValidationEffort(tx, {
            userId: prepared.principalUserId,
            taskId: id,
            kind,
            deliveryCode: creationPolicy.deliveryCode,
            currentEffort: "off",
            workflowId: wf.id,
          });
    const task = withTaskExecutionPolicy({
      id,
      projectId: prepared.project.id,
      number,
      kind,
      title: input.title,
      slug: slugifyHandle(input.title).slice(0, 31) || "child",
      content,
      brief: content,
      workflowId: wf.id,
      parentTaskId: session.taskId,
      relatedTaskId: session.taskId,
      goalTaskId: null,
      userManaged: product === "code",
      createdBy: prepared.principalUserId,
      remoteId,
      baseBranch: product === "code" ? baseBranch : null,
      requirePlanApproval: input.require_plan_approval ?? true,
      workerAgentOverrides: childWorkerOverrides,
      coordinatorAgentOverride: childCoordinatorOverride,
      ...creationPolicy,
      ...(preferredEffort !== null ? { validationEffort: preferredEffort } : {}),
      startPointRequestSha,
      replacementSourceAttemptId,
      ...(packet
        ? {
            metadata: {
              replacement_first_assignment: packet.payload,
              replacement_first_assignment_snapshot: {
                resultAttemptRef: input.from_result ?? "",
                findings: packet.findings,
              },
            },
          }
        : {}),
    });
    await createTaskWithLifecycle(tx, {
      task,
      commandId: identity.commandId,
      ingress: "mcp_agent",
      receipt: { scope: "task", scopeId: session.taskId },
      receiptPayloadHash: hash.current,
      publicationTargets: [
        {
          taskId: session.taskId,
          get sources() {
            return [
              ...(["tasks.goal_task", "artifacts", "artifacts.detail"] as const),
              ...(resultInvalidationPostcommit.some((item) => item.taskId === session.taskId)
                ? ([
                    "reducer",
                    "result_attempts",
                    "validations",
                    "todos",
                    "agents",
                    "task_effects",
                  ] as const)
                : []),
            ];
          },
        },
      ],
      beforeCardAllocation: async (createTx) => {
        artifactReservation = await reserveArtifactInsert(createTx, {
          projectId: session.projectId,
          taskId: session.taskId,
        });
        return null;
      },
      resultInvalidationPostcommit,
    });
    // The packet is read under the finding locks. Do not admit newly selected
    // citations under an owner batch discovered from different decision text.
    if (
      parentAgentTaskCitationsChanged(
        prepared.carriedRefs,
        (packet?.findings ?? []).flatMap((finding) => [finding.authorizedChange, finding.comment]),
      )
    )
      throw new McpToolError("cited refs changed; retry");
    const setup = await validateParentAgentTaskRefsInTransaction(tx, prepared.assignmentRefs, id);
    const decisions = await validateParentAgentTaskRefsInTransaction(tx, prepared.carriedRefs, id);
    documentGrants = [
      await applyParentAgentTaskRefsInTransaction(tx, setup),
      await applyParentAgentTaskRefsInTransaction(tx, decisions),
    ];
    if (admissionId)
      await insertChildAdmission(tx, {
        id: admissionId,
        accountId: session.accountId,
        parentTaskId: session.taskId,
        parentTaskIdentity: session.taskId,
        childTaskId: id,
        childTaskIdentity: id,
        sourceProjectId: session.projectId,
        sourceProjectIdentity: session.projectId,
        targetProjectId: prepared.project.id,
        targetProjectIdentity: prepared.project.id,
        childNumber: number,
        principalUserId: prepared.principalUserId,
        admissionSource: {
          kind: "collab_parent",
          parentTaskId: session.taskId,
          principalSource: {
            sourceTaskId: session.taskId,
            loopRevisionId: authority.goal.loopRevisionId,
          },
          createCommandId: identity.commandId,
          requestHash: hash.current,
        },
      });
    if (!artifactReservation) throw new Error("child artifact reservation missing");
    await insertArtifact(
      tx,
      {
        id: ulid(),
        taskId: session.taskId,
        agentId: session.agentId,
        type: "task",
        title: input.title,
        refData: admissionId
          ? {
              child_admission_id: admissionId,
              target_task_id: id,
              target_project_id: prepared.project.id,
            }
          : { child_task_id: id, child_task_number: number },
      },
      { reservation: artifactReservation, resultInvalidationPostcommit },
    );
    if (carried.length) {
      await tx
        .update(validationFindings)
        .set({ carriedToTaskId: id })
        .where(
          inArray(
            validationFindings.id,
            carried.map((finding) => finding.id),
          ),
        );
    }
    const placement = {
      id,
      projectId: prepared.project.id,
      createdBy: prepared.principalUserId,
      accountId: session.accountId,
      runtimeId: null,
    };
    const roleConfigs = await resolveTaskRoleConfigs(
      tx,
      {
        workflowId: wf.id,
        workerAgentOverrides: childWorkerOverrides ?? {},
        coordinatorAgentOverride: childCoordinatorOverride,
      },
      { lock: true },
    );
    let selected: string | null = null;
    for (const candidate of await resolveTaskRuntimeCandidates(tx, placement, {
      presence: "placeable",
    })) {
      const locked = await lockRuntimeForRouting(tx, {
        runtimeId: candidate.id,
        projectId: placement.projectId,
        accountId: session.accountId,
        actorUserId: null,
        creatorUserId: placement.createdBy,
      });
      if (
        locked.kind === "blocked" ||
        !roleConfigs ||
        assessRuntimeDispatchability({ runtime: locked.runtime, roleConfigs }).kind === "blocked"
      )
        continue;
      selected = candidate.id;
      break;
    }
    if (!selected) throw new McpToolError("no eligible target runtime can run the child workflow");
    await setCreatedTaskRouting(tx, id, selected, { autoStart: product !== "code" });
    return { id, number, slug: prepared.project.slug, projectId: prepared.project.id };
  });
  await flushFrozenResultInvalidationPostcommit(db, resultInvalidationPostcommit);
  await publishParentAgentDocumentGrants(db, documentGrants);
  await requestRoutedTaskStart(db, created.id);
  return {
    task_id: formatTaskRef(created.slug, created.number),
    taskDbId: created.id,
    projectId: created.projectId,
  };
}

/** Setup text as the child's task stores it, so citations match what the child reads. */
function storedSetupText(...texts: (string | undefined)[]): (string | undefined)[] {
  return texts.map((text) => (text === undefined ? undefined : normalizeMarkdown(text)));
}

const collabEditPrefixes = new WeakMap<
  object,
  { input: UpdateCollabChildInput; prepared: CollabEditPrefix }
>();

interface CollabEditPrefix {
  child: typeof tasks.$inferSelect;
  refs: PreparedParentAgentTaskRefs | undefined;
}

async function prepareCollabChildEdit(
  tx: Tx,
  session: ResolvedMcpSession,
  input: UpdateCollabChildInput,
): Promise<CollabEditPrefix> {
  const child = await resolveDirectChild(tx, session, input.task_id, { discoveryOnly: true });
  const [content, brief] = storedSetupText(input.content, input.brief);
  const editsText = content !== undefined || brief !== undefined;
  const refs = editsText
    ? await discoverParentAgentTaskRefsInTransaction(tx, {
        session,
        destinationProjectId: child.projectId,
        taskId: child.id,
        markdown: [content, brief],
        retainedSetupMarkdown: [content ?? child.content, brief ?? child.brief],
        origin: "setup",
      })
    : undefined;
  await lockNormalWorkAccounts(tx, { accountIds: [session.accountId] });
  if (refs) await lockTaskRefAttachmentAuthorityInTransaction(tx, refs.attachmentRefs);
  const admitted = await resolveDirectChild(tx, session, input.task_id, { authorityOnly: true });
  if (admitted.id !== child.id) throw new McpToolError("child parent relation changed");
  await lockNormalWorkProjects(
    tx,
    refs?.attachmentRefs.projectIds ?? [session.projectId, child.projectId],
  );
  if (refs) await lockTaskRefAttachmentOwnersInTransaction(tx, refs.attachmentRefs);
  return { child, refs };
}

export function updateCollabChildPrelock(
  session: ResolvedMcpSession,
  input: UpdateCollabChildInput,
) {
  return {
    beforeTaskLock: async (tx: Tx) => {
      collabEditPrefixes.set(tx, {
        input,
        prepared: await prepareCollabChildEdit(tx, session, input),
      });
    },
  };
}

export interface UpdateCollabChildInput {
  expected_card_change_seq?: number;
  task_id: string;
  title?: string;
  content?: string;
  brief?: string;
  product?: TaskProduct;
  branch?: string;
}

export async function mcpUpdateCollabChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: UpdateCollabChildInput,
): Promise<{ taskDbId: string; projectId: string }> {
  const prefix = collabEditPrefixes.get(db);
  if (!("$client" in db) && prefix?.input !== input)
    throw new McpToolError("cited refs changed; retry");
  const child =
    prefix?.prepared.child ??
    (await resolveDirectChild(db, session, input.task_id, { discoveryOnly: true }));
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, child.projectId));
  if (!project) throw new McpToolError("project unavailable");
  if (
    input.branch !== undefined &&
    (input.product ?? (child.deliveryCode === "required" ? "code" : "other")) === "other"
  )
    throw new McpToolError("Other children cannot specify a branch");
  let preparedRefs: PreparedParentAgentTaskRefs | undefined;
  let documentGrants: ParentAgentDocumentGrants | null = null;
  const updated = await commitSetupTaskEdit(
    db,
    {
      projectId: child.projectId,
      taskId: child.id,
      title: input.title,
      content: input.content,
      brief: input.brief,
      deliverable:
        input.product === undefined ? undefined : input.product === "code" ? "code" : "answer",
      baseBranch: input.branch,
      expectedCardChangeSeq: input.expected_card_change_seq,
      requireSetup: true,
      projectSupportsDeliverable: (deliverable) => supportsTaskDeliverable(project, deliverable),
    },
    {
      rootPrelock: async (tx) => {
        documentGrants = null;
        const prepared = prefix?.prepared ?? (await prepareCollabChildEdit(tx, session, input));
        if (prepared.child.id !== child.id) throw new McpToolError("child parent relation changed");
        preparedRefs = prepared.refs;
        await lockParentCommandAuthority(tx, session, session.taskId, child.id);
      },
      beforeCommit: async (tx, task) => {
        const admitted = await resolveDirectChild(tx, session, input.task_id);
        if (admitted.id !== child.id) throw new McpToolError("child parent relation changed");
        if (
          parentAgentTaskCitationsChanged(
            preparedRefs,
            [
              input.content === undefined ? undefined : task.content,
              input.brief === undefined ? undefined : task.brief,
            ],
            preparedRefs ? [task.content, task.brief] : undefined,
          )
        )
          throw new McpToolError("cited refs changed; retry");
        const admission = await validateParentAgentTaskRefsInTransaction(
          tx,
          preparedRefs,
          child.id,
        );
        documentGrants = await applyParentAgentTaskRefsInTransaction(tx, admission);
      },
    },
  );
  await publishParentAgentDocumentGrants(db, documentGrants);
  await requestArmedChildStart(db, updated);
  return { taskDbId: child.id, projectId: child.projectId };
}
