import { bestEffortInSavepoint } from "@/server/db/best-effort-savepoint";
import { extractAgentTaskRefs } from "@/lib/document-ref-ingress";
import type { z } from "zod";
import type { goalAnswerPropagationPayloadSchema } from "@/server/task-state/effects/intents";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { McpToolError } from "./mcp-tool-error";
import { childTransitionCompanion } from "./child-transition";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { contentParentTaskIdOf } from "./content-parent";
import {
  LinkedChildInputRefusedError,
  childInputAdmission,
  lockLinkedChildInputParent,
  linkedChildInputAllowed,
  sourceChildAdmission,
} from "./linked-child-input-authority";
import {
  taskChildRouting,
  loadChildRouting,
  resolveChildRouting,
} from "@/server/engine/child-routing";
import { alias } from "drizzle-orm/pg-core";
import {
  agents,
  pendingAgentInputs,
  artifacts,
  findingDecisions,
  ownerNotificationIntents,
  projects,
  resultAttempts,
  taskResults,
  tasks,
  taskStates,
  todos,
  validationFindings,
  validations,
} from "@/server/db/schema";

import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import {
  reserveGoalQuestionNotice,
  armGoalQuestionNotice,
  dispatchGoalQuestionNotice,
} from "./goal-question-notice";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { terminallyRemovePendingInputsMatching } from "./pending-input-outbox";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { goalResultReviewNotificationId } from "./goal-result-review";
import { dbNow } from "@/server/db/sql-clock";
import { goalChildReviewBudget } from "@/server/engine/results/goal-review-budget";
import { loadGoalResultValidationHint } from "@/server/engine/results/goal-validation-hint";
import { and, desc, eq, inArray, isNull, max, ne, sql } from "drizzle-orm";
import { formatTaskRef, formatTodoRef } from "@/lib/unc-ref";
import { isGoalOwnedDescendant } from "./goal-ownership";
import { draftNoticeNotificationId, draftNoticeRefId } from "./draft-notice";
import { childAdmissionMarker } from "./handoff-event";
import { PARENT_PEER_LABEL, formatChildPeerLabel, linkedPeerProject } from "@/lib/cross-task-peer";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ValidationSettlementDeliveryIntentPayload } from "@/server/db/schema";

import { deliverOrQueueToAgent, describeDroppedInput } from "@/server/engine/delivery";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { lockGoalChildParentRows } from "./goal-child-locks";
import { applicableGoalChildInput } from "./goal-child-inputs";
import { takeOverTerminalMemoryRepairCycle } from "./memory/terminal-repair-owner";
import { answerQuestionCore } from "@/server/engine/todos";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { loadCurrentResultAttemptView, loadResultAttemptView } from "@/server/engine/results/view";
import { validatorTopologyFor } from "@/server/engine/validator-selection";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import {
  formatCollabChildQuestionNotice,
  formatCollabChildReviewNotice,
  formatCollabPlanReviewNotice,
  formatChildQuestionBody,
  formatGoalChildQuestionNotice,
  formatGoalChildStatusNotice,
  formatDescendantTaskNotice,
  formatGoalFindingOwnerReviewNotice,
  formatGoalPlanReviewNotice,
  formatGoalieValidationSettlementNotice,
  type ChildReviewNoticeInput,
  type GoalReviewContextInput,
  type GoalReviewIntegrationHint,
} from "@/server/engine/messages";
import {
  associateWireframeReferencesInTransaction,
  validateWireframeReferencesInTransaction,
  type AssociateWireframeReferencesInput,
} from "@/server/engine/wireframe-ref-ingress";

/**
 * Cross-task goal-orchestration bridge.
 *
 * Nothing else in the control plane crosses task boundaries: `notifyCoordinator`
 * (agent-state.ts) resolves the coordinator by the SAME task's id, and
 * `deliverOrQueueToAgent` targets a single agent id the caller already resolved.
 * The goalie loop needs a goal task's coordinator (the "goalie") to react to
 * events that happen on its CHILD tasks — a genuinely cross-task signal. These
 * helpers are the only place that resolves one task's coordinator from another
 * task's context and hands it work.
 */

type ChildTaskRow = typeof tasks.$inferSelect;
type TodoRow = typeof todos.$inferSelect;

async function loadGoalieReviewContext(
  db: AppDbOrTx,
  child: ChildTaskRow,
): Promise<GoalReviewContextInput> {
  let eligibleValidatorRoles: string[] | undefined;
  if (child.goalTaskId !== null) {
    const topology = await validatorTopologyFor(db, child.goalTaskId);
    eligibleValidatorRoles = topology.eligibleRoles.map((role) => role.slug);
  }
  const decisions = await db
    .select({
      authorizedChange: findingDecisions.authorizedChange,
      decision: findingDecisions.decision,
      actorKind: findingDecisions.actorKind,
      actorAgentId: findingDecisions.actorAgentId,
      actorUserId: findingDecisions.actorUserId,
    })
    .from(findingDecisions)
    .innerJoin(validationFindings, eq(validationFindings.id, findingDecisions.findingId))
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(eq(validations.taskId, child.id))
    .orderBy(findingDecisions.createdAt);
  const changes = decisions.filter((decision) => decision.authorizedChange !== null);
  return {
    eligibleValidatorRoles,
    changes: changes.map((change) => ({
      authorizedChange: change.authorizedChange ?? "",
      decision: change.decision,
      actorKind: change.actorKind,
      actorAgentId: change.actorAgentId,
      actorUserId: change.actorUserId,
    })),
  };
}

/** A goal or collab parent and its child, with the slug notices format the child's ref with. */
interface GoalBridgePair {
  goal: ChildTaskRow;
  child: ChildTaskRow;
  childProjectSlug: string;
}

async function resolveGoalBridgePair(
  db: AppDb | Tx,
  goalTaskId: string,
  childTaskId: string,
): Promise<GoalBridgePair | null> {
  const [row] = await db
    .select({ child: tasks, childProjectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, childTaskId))
    .limit(1);
  if (row === undefined) return null;
  const [goal] = await db.select().from(tasks).where(eq(tasks.id, goalTaskId)).limit(1);
  if (!goal || !isGoalBridgePair(goal, row.child)) return null;
  return { goal, child: row.child, childProjectSlug: row.childProjectSlug };
}

function isGoalBridgePair(goal: ChildTaskRow, child: ChildTaskRow): boolean {
  if (goal.kind === "goal")
    return child.goalTaskId === goal.id && goal.projectId === child.projectId;
  return goal.kind === "collab" && child.parentTaskId === goal.id;
}

function isDirectGoalBridgePair(goal: ChildTaskRow, child: ChildTaskRow): boolean {
  return (
    isGoalBridgePair(goal, child) &&
    (goal.kind !== "goal" || child.relatedTaskId === goal.id) &&
    child.parentTaskId === goal.id &&
    taskChildRouting(child).contentRecipient === "parent"
  );
}

async function resolveDirectGoalBridgePair(
  db: AppDb | Tx,
  goalTaskId: string,
  childTaskId: string,
): Promise<GoalBridgePair | null> {
  const pair = await resolveGoalBridgePair(db, goalTaskId, childTaskId);
  return pair && isDirectGoalBridgePair(pair.goal, pair.child) ? pair : null;
}

/** A mirrored child question with its task and that task's current parent. */
export interface GoalAnswerPreflight {
  childTodo: TodoRow;
  child: ChildTaskRow;
  parent: ChildTaskRow | null;
}

/** One statement reads the child question, its task and the task's parent. */
export async function loadGoalAnswerPreflight(
  db: AppDb,
  childTodoId: string,
): Promise<GoalAnswerPreflight | null> {
  const parentTask = alias(tasks, "parent_task");
  const [row] = await db
    .select({ childTodo: todos, child: tasks, parent: parentTask })
    .from(todos)
    .innerJoin(tasks, eq(tasks.id, todos.taskId))
    .leftJoin(parentTask, eq(parentTask.id, tasks.parentTaskId))
    .where(eq(todos.id, childTodoId))
    .limit(1);
  return row ?? null;
}

type GoalAnswerPayload = z.infer<typeof goalAnswerPropagationPayloadSchema>;

export interface CommittedCollabAnswer extends NonNullable<GoalAnswerPayload["collab"]> {
  parentTaskId: string;
  mirrorTodoId: string;
  answers: string[];
}

/** Verify the committed delivery against the mirror and the live admission; never grant on replay. */
export async function verifyCommittedCollabAnswerInTransaction(
  tx: Tx,
  childTodo: TodoRow,
  answer: CommittedCollabAnswer,
): Promise<void> {
  const { recipient } = answer;
  const [authority] = await tx
    .select({ mirror: todos, parent: tasks })
    .from(todos)
    .innerJoin(tasks, eq(tasks.id, todos.taskId))
    .where(and(eq(todos.id, answer.mirrorTodoId), eq(tasks.id, answer.parentTaskId)))
    .limit(1);
  const [destination] = await tx
    .select({ child: tasks, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, childTodo.taskId), projectAccessSql(projects.id)))
    .limit(1);
  if (!authority || !destination) throw new LinkedChildInputRefusedError();
  const { mirror, parent } = authority;
  const { child, accountId } = destination;
  if (
    parent.kind !== "collab" ||
    childTodo.id !== recipient.childTodoId ||
    child.id !== recipient.childTaskId ||
    child.projectId !== recipient.childProjectId ||
    accountId !== recipient.accountId ||
    mirror.kind !== "question" ||
    mirror.targetType !== "agent" ||
    !mirror.completed ||
    answer.answers.length !== 1 ||
    mirror.resolution !== answer.answers[0] ||
    mirror.linkedTodoId !== childTodo.id ||
    mirror.childAdmissionId !== recipient.childAdmissionId ||
    childTodo.linkedTodoId !== mirror.id ||
    childTodo.targetType !== "user" ||
    !isDirectGoalBridgePair(parent, child)
  )
    throw new LinkedChildInputRefusedError();
  const permission = await childInputAdmission(tx, {
    taskId: parent.id,
    sourceChildTaskId: child.id,
    notificationId: recipient.childAdmissionId
      ? childAdmissionMarker(recipient.childAdmissionId, "answer-question").dedupeKey
      : null,
  });
  if (
    (permission?.admissionId ?? null) !== recipient.childAdmissionId ||
    !(await linkedChildInputAllowed(tx, permission))
  )
    throw new LinkedChildInputRefusedError();

  const selectedWireframeRefs = answer.answers
    .flatMap((markdown) => extractAgentTaskRefs(markdown))
    .filter(({ ref }) => ref.kind === "wireframe" || ref.kind === "wireframeRevision")
    .map(({ value }) => value);
  try {
    await validateWireframeReferencesInTransaction(tx, {
      kind: "author_controlled_wireframe_text",
      taskId: child.id,
      markdown: "",
      actor: { kind: "agent" },
      selectedWireframeRefs,
      requireHeldWireframeCitations: true,
      preparedWireframeCitations: answer.localWireframeSkips.map((value) => ({
        taskId: child.id,
        accountId,
        hostProjectId: child.projectId,
        value,
        target: null,
      })),
    });
  } catch (error) {
    if (!(error instanceof McpToolError)) throw error;
    throw new LinkedChildInputRefusedError();
  }
}

/**
 * The child a parent-side mirror's answer reaches, rechecked under locks: the
 * child task and its question are locked parent-first, and the question must
 * still be open, link back to the mirror and belong to a direct parent-managed
 * child of the mirror's task. `null` when propagation would discard the answer.
 */
export async function lockGoalAnswerRecipient(
  tx: Tx,
  mirror: Pick<TodoRow, "id" | "taskId" | "linkedTodoId">,
): Promise<string | null> {
  if (mirror.linkedTodoId == null) return null;
  const [discovered] = await tx
    .select({ taskId: todos.taskId })
    .from(todos)
    .where(eq(todos.id, mirror.linkedTodoId))
    .limit(1);
  if (!discovered) return null;
  const [child] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, discovered.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  const [childTodo] = await tx
    .select()
    .from(todos)
    .where(eq(todos.id, mirror.linkedTodoId))
    .for("update")
    .limit(1);
  const [parent] = await tx.select().from(tasks).where(eq(tasks.id, mirror.taskId)).limit(1);
  if (
    !child ||
    !parent ||
    childTodo?.taskId !== child.id ||
    childTodo.kind !== "question" ||
    childTodo.completed ||
    childTodo.targetType !== "user" ||
    childTodo.linkedTodoId !== mirror.id ||
    !isDirectGoalBridgePair(parent, child)
  )
    return null;
  return child.id;
}

/** `loadChildRouting(child).contentRecipient` over the preflight's rows. */
export function goalAnswerContentRecipient({
  child,
  parent,
}: GoalAnswerPreflight): "parent" | "members" {
  const local = parent && !(parent.kind === "goal" && parent.projectId !== child.projectId);
  return resolveChildRouting(
    local
      ? {
          parentTaskId: parent.id,
          goalIntegrationTaskId: child.goalTaskId,
          userManaged: child.userManaged,
        }
      : null,
  ).contentRecipient;
}

/** Refusal is terminal even when the parent has no deliverable coordinator. */
async function contentNoticeAllowed(
  db: AppDb | Tx,
  parentTaskId: string,
  childTaskId: string,
): Promise<boolean> {
  const check = async (tx: Tx) => {
    const permission = await childInputAdmission(tx, {
      taskId: parentTaskId,
      sourceChildTaskId: childTaskId,
    });
    await lockLinkedChildInputParent(tx, permission);
    return linkedChildInputAllowed(tx, permission);
  };
  return "$client" in db ? db.transaction(check) : check(db);
}

/**
 * Load the Result and branch facts used by the goal-review message formatter.
 * Attempt-bound notices fail closed when their exact review owner is stale.
 */
async function reviewIntegrationHint(
  db: AppDb,
  childRow: ChildTaskRow,
  attemptId?: string,
  /** Read inside the caller's transaction, which already bound the attempt. */
  bound?: { tx: Tx; validationRequired: boolean },
): Promise<{
  hint: GoalReviewIntegrationHint | null;
  refId: string;
  notificationId?: string;
  /** The exact Result attempt under review; absent for the legacy no-Result review. */
  attemptId?: string;
} | null> {
  const childTaskId = childRow.id;
  const reader = bound?.tx ?? db;
  try {
    const [boundAttempt] =
      attemptId === undefined
        ? []
        : bound
          ? [{ validationRequired: bound.validationRequired }]
          : await db
              .select({ validationRequired: resultAttempts.validationRequired })
              .from(taskResults)
              .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
              .where(
                and(
                  eq(taskResults.taskId, childTaskId),
                  eq(taskResults.state, "open"),
                  eq(resultAttempts.id, attemptId),
                  eq(resultAttempts.state, "submitted"),
                ),
              )
              .limit(1);
    if (attemptId !== undefined && !boundAttempt) return null;
    const result =
      attemptId !== undefined && boundAttempt
        ? await loadResultAttemptView(
            db,
            {
              taskId: childTaskId,
              attemptId,
              validationRequired: boundAttempt.validationRequired,
            },
            bound?.tx,
          )
        : await loadCurrentResultAttemptView(db, childTaskId, undefined, false, bound?.tx);
    if (result && (result.resultState !== "open" || result.attemptState !== "submitted")) {
      return null;
    }
    if (result) {
      const validation = await loadGoalResultValidationHint(reader, {
        taskId: childTaskId,
        attemptId: result.attemptId,
      });
      return {
        hint: {
          kind: "result",
          attemptRef: result.attemptRef,
          validation,
          context: await loadGoalieReviewContext(reader, childRow),
        },
        refId: `goal:${childTaskId}:review:${result.attemptId}`,
        notificationId: goalResultReviewNotificationId(result.attemptId, validation),
        attemptId: result.attemptId,
      };
    }
    // Legacy review belongs only to children with no Result owner.
    if (attemptId !== undefined) return null;
    const [resultOwner] = await db
      .select({ id: taskResults.id })
      .from(taskResults)
      .where(eq(taskResults.taskId, childTaskId))
      .limit(1);
    if (resultOwner) return null;
    const coordinator = await getCoordinatorAgentForTask(db, childTaskId);
    const branch = coordinator?.branchName ?? null;
    if (branch) {
      // Head commit on the coordinator branch, from the latest matching commit
      // artifact (refData.branch). Scoped to the coordinator branch so a worker
      // branch's commits don't masquerade as the canonical head.
      const commitRows = await db
        .select({ refData: artifacts.refData })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.taskId, childTaskId),
            eq(artifacts.type, "commit"),
            sql`${artifacts.refData}->>'branch' = ${branch}`,
          ),
        )
        .orderBy(desc(artifacts.createdAt))
        .limit(1);
      const sha = (commitRows[0]?.refData as { sha?: string } | undefined)?.sha ?? null;
      return {
        hint: { kind: "legacy_branch", branch, headSha: sha },
        refId: `goal:${childTaskId}:review:legacy`,
      };
    }
  } catch (err) {
    // A failed statement aborted the caller's transaction; its handler retries.
    if (bound) throw err;
    console.warn(`[goal-bridge] resolve integration hint for child ${childTaskId}:`, err);
    return null;
  }
  return {
    hint: null,
    refId: `goal:${childTaskId}:review:legacy`,
  };
}

/**
 * Notify a goal or Collab owner that a child's exact Plan revision waits for it.
 * `reserve` decides the input in the delivery transaction, after its locks.
 */
export async function notifyGoalieOfPlanRevision(
  db: AppDb,
  input: { childTaskId: string; planId: string; reserve?: (tx: Tx) => Promise<boolean> },
): Promise<boolean> {
  const [child] = await db.select().from(tasks).where(eq(tasks.id, input.childTaskId)).limit(1);
  if (!child || child.parentTaskId === null) return false;
  const pair = await resolveDirectGoalBridgePair(db, child.parentTaskId, child.id);
  if (!pair) return false;
  if (
    pair.goal.kind === "collab" &&
    !(await contentNoticeAllowed(db, child.parentTaskId, child.id))
  )
    return false;
  const goalie = await getCoordinatorAgentForTask(db, child.parentTaskId);
  if (!goalie) throw new Error("goal coordinator is unavailable for Plan notice delivery");
  const projectSlug = pair.childProjectSlug;
  const ref = await formatPlanRevisionRefById(db, {
    projectId: child.projectId,
    projectSlug,
    taskId: child.id,
    planId: input.planId,
  });
  const context = await loadGoalieReviewContext(db, child);
  const delivery = await deliverOrQueueToAgent(db, {
    taskId: child.parentTaskId,
    targetAgentId: goalie.id,
    payload:
      pair.goal.kind === "collab"
        ? formatCollabPlanReviewNotice({ ref, projectSlug, childNumber: child.number })
        : formatGoalPlanReviewNotice({ ref, projectSlug, childNumber: child.number }, context),
    interruptAfterInput: false,
    kind: "goal_child_notice",
    sourceChildTaskId: child.id,
    refId: `goal-plan-review:${input.planId}`,
    notificationId: `goal-plan-review:${input.planId}`,
    ...(input.reserve === undefined ? {} : { reservePendingInputProduction: input.reserve }),
    companionTranscriptEvent: childTransitionCompanion(
      child.id,
      `goal-plan-review:${input.planId}`,
      { transition: "plan_submitted", planId: input.planId },
    ),
  });
  // The Plan holds until the goalie reads this, so a drop stays retryable.
  if (delivery.outcome === "dropped") {
    if (pair.goal.kind === "collab" && delivery.cause === "refused") return false;
    throw new Error(
      `Plan notice not delivered: ${describeDroppedInput(goalie.wireName, delivery.cause)}`,
    );
  }
  return true;
}

/**
 * Deliver a cross-task nudge to a goal task's coordinator. Child questions
 * resume goal execution through the delivery choke's atomic input reservation.
 * Result review notices preserve the goal's assessment.
 *
 * Returns which of the three outcomes happened, because the `failed` caller
 * has to tell "no goalie to tell" (fall back to the human) apart from "not a
 * child of this goal" (tell nobody).
 *
 * HARD CONTRACT: this signature is imported by the review-quiescence wiring
 * (W2). Do not change without coordinating.
 */

export async function notifyGoalieOfChild(
  db: AppDb,
  opts: GoalieChildNoticeOptions,
): Promise<GoalieChildNoticeDelivery | "dropped"> {
  return deliverGoalieChildNotice(db, opts, false);
}

export type GoalieChildNoticeDelivery = "delivered" | "durably_queued" | "not_applicable";

/** Result-owned effects use this path so transport failure remains retryable. */
export async function notifyGoalieOfChildStrict(
  db: AppDb,
  opts: GoalieChildNoticeOptions,
  deps: { deliver?: typeof deliverOrQueueToAgent } = {},
): Promise<GoalieChildNoticeDelivery> {
  const outcome = await deliverGoalieChildNotice(db, opts, true, deps);
  if (outcome === "dropped") throw new Error("Result notice not delivered to the goalie");
  return outcome;
}

/** A Result review, optionally bound to its exact attempt, or an escalated child question. */
export type GoalieChildNoticeOptions = { goalTaskId: string; childTaskId: string } & (
  | { reason: "review"; attemptId?: string }
  | { reason: "escalation"; questionTodoId: string }
);

/** The resolved goal/child pair and recipient of a goalie child notice. */
export interface PreparedGoalieChildNotice {
  goalie: NonNullable<Awaited<ReturnType<typeof getCoordinatorAgentForTask>>>;
  child: ChildTaskRow;
  childProjectSlug: string;
  /** Kind of the child's direct parent, read with the recipient. */
  parentKind: ChildTaskRow["kind"];
  /** The review hint `composeGoalieReviewNotice` read with the recipient. */
  reviewHint?: NonNullable<Awaited<ReturnType<typeof reviewIntegrationHint>>>;
}

/** Resolve a goalie child notice's recipient; a caller may run it in its own transaction. */
export async function prepareGoalieChildNotice(
  db: AppDb | Tx,
  opts: GoalieChildNoticeOptions,
  strict: boolean,
): Promise<PreparedGoalieChildNotice | "not_applicable"> {
  const pair = await resolveDirectGoalBridgePair(db, opts.goalTaskId, opts.childTaskId);
  if (pair === null) return "not_applicable";
  if (
    pair.goal.kind === "collab" &&
    !(await contentNoticeAllowed(db, opts.goalTaskId, opts.childTaskId))
  )
    return "not_applicable";
  const goalie = await getCoordinatorAgentForTask(db, opts.goalTaskId);
  if (!goalie) {
    if (strict) throw new Error("goal coordinator is unavailable for Result notice delivery");
    return "not_applicable";
  }
  return {
    goalie,
    child: pair.child,
    childProjectSlug: pair.childProjectSlug,
    parentKind: pair.goal.kind,
  };
}

/** Read a prepared review notice's hint inside the transaction that bound its attempt. */
export async function composeGoalieReviewNotice(
  db: AppDb,
  opts: GoalieChildNoticeOptions,
  prepared: PreparedGoalieChildNotice,
  bound: { tx: Tx; validationRequired: boolean },
): Promise<PreparedGoalieChildNotice | "not_applicable"> {
  if (opts.reason !== "review") return prepared;
  const reviewHint = await reviewIntegrationHint(db, prepared.child, opts.attemptId, bound);
  return reviewHint === null ? "not_applicable" : { ...prepared, reviewHint };
}

async function deliverGoalieChildNotice(
  db: AppDb,
  opts: GoalieChildNoticeOptions,
  strict: boolean,
  deps: { deliver?: typeof deliverOrQueueToAgent } = {},
): Promise<GoalieChildNoticeDelivery | "dropped"> {
  const prepared = await prepareGoalieChildNotice(db, opts, strict);
  if (prepared === "not_applicable") return "not_applicable";
  return sendGoalieChildNotice(db, opts, prepared, strict, deps);
}

/** The goal-side question todo mirroring a child's question, or null once it is unmirrored. */
async function loadGoalQuestionMirror(
  db: AppDb,
  goalTaskId: string,
  childQuestionId: string,
): Promise<{ questionRef: string; questionSeq: number } | null> {
  const [mirror] = await db
    .select({ seq: todos.seq, taskNumber: tasks.number, projectSlug: projects.slug })
    .from(todos)
    .innerJoin(tasks, eq(tasks.id, todos.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(todos.taskId, goalTaskId), eq(todos.linkedTodoId, childQuestionId)))
    .limit(1);
  return mirror
    ? {
        questionRef: formatTodoRef(mirror.projectSlug, mirror.taskNumber, mirror.seq),
        questionSeq: mirror.seq,
      }
    : null;
}

/** Compose and deliver a prepared goalie child notice. Strict delivery throws on a drop. */
export async function sendGoalieChildNotice(
  db: AppDb,
  opts: GoalieChildNoticeOptions,
  prepared: PreparedGoalieChildNotice,
  strict: boolean,
  deps: { deliver?: typeof deliverOrQueueToAgent } = {},
): Promise<GoalieChildNoticeDelivery | "dropped"> {
  const { goalie, child } = prepared;
  const questionId = opts.reason === "escalation" ? opts.questionTodoId : undefined;
  const reviewHint =
    opts.reason === "review"
      ? (prepared.reviewHint ?? (await reviewIntegrationHint(db, child, opts.attemptId)))
      : null;
  if (opts.reason === "review" && reviewHint === null) return "not_applicable";
  const childData = {
    projectSlug: prepared.childProjectSlug,
    childNumber: child.number,
    childTitle: child.title,
  };
  let input: ChildReviewNoticeInput;
  if (questionId === undefined) {
    input = { ...childData, reason: "review", reviewHint: reviewHint?.hint ?? null };
  } else {
    // The goalie answers the goal-side mirror of the child's question.
    const mirror = await loadGoalQuestionMirror(db, opts.goalTaskId, questionId);
    if (mirror === null) return "not_applicable";
    input = { ...childData, reason: "escalation", ...mirror };
  }
  const reviewedAttemptId = reviewHint?.hint?.kind === "result" ? reviewHint.attemptId : undefined;
  const payload = (
    prepared.parentKind === "collab" ? formatCollabChildReviewNotice : formatGoalChildStatusNotice
  )(input);
  try {
    const delivery = await (deps.deliver ?? deliverOrQueueToAgent)(db, {
      taskId: opts.goalTaskId,
      targetAgentId: goalie.id,
      payload,
      interruptAfterInput: false,
      kind: "goal_child_notice",
      sourceChildTaskId: opts.childTaskId,
      assessmentIntent: questionId !== undefined ? "resume" : "preserve",
      // A question's chat rows are written with its mirror (`recordRoutedChildQuestion`).
      ...(questionId === undefined && reviewedAttemptId !== undefined
        ? {
            // One row per attempt, even when a validation change re-sends the notice.
            companionTranscriptEvent: childTransitionCompanion(
              opts.childTaskId,
              `goal-result-review:${reviewedAttemptId}`,
              { transition: "result_submitted", attemptId: reviewedAttemptId },
            ),
          }
        : {}),
      // Exact questions have independent durable reservation and notification identities.
      refId:
        questionId !== undefined
          ? `goal-child-question:${questionId}`
          : (reviewHint?.refId ?? `goal:${opts.childTaskId}:${opts.reason}`),
      notificationId:
        questionId !== undefined ? `goal-child-question:${questionId}` : reviewHint?.notificationId,
      reservePendingInputProduction:
        questionId !== undefined
          ? (tx) =>
              reserveGoalQuestionNotice(tx, {
                childTaskId: opts.childTaskId,
                goalTaskId: opts.goalTaskId,
                questionId,
              })
          : undefined,
    });
    if (delivery.outcome === "dropped") {
      if (prepared.parentKind === "collab" && delivery.cause === "refused") return "not_applicable";
      const reason = describeDroppedInput(goalie.wireName, delivery.cause);
      if (strict) throw new Error(`Result notice not delivered: ${reason}`);
      console.warn(`[goal-bridge] child ${opts.childTaskId} notice not delivered: ${reason}`);
      return "dropped";
    }
    return delivery.outcome === "queued" ? "durably_queued" : "delivered";
  } catch (err) {
    if (strict) throw err;
    console.error(
      `[goal-bridge] notify goalie ${String(goalie.id)} of child ${opts.childTaskId}:`,
      err,
    );
    return "not_applicable";
  }
}

/**
 * A goal's or collab's work created a draft (`create_task`): notify the owning
 * coordinator so it can TRIAGE it — fold it into a child, cancel it, or
 * promote it to the user's backlog. The caller passes every owner
 * `findDescendantTaskOwners` resolved in the creating transaction; each owner
 * gets its own notice.
 *
 * A goal hears it only while executing (assessment or terminal goals are
 * wrapping up). A collab hears it while executing or assessing: a
 * conversation sits in assessment between turns. The notice preserves the
 * owner's assessment. Its identity names the draft, so delivery and send
 * re-check that the draft is still an untriaged draft the owner holds, and a
 * linked draft's notice carries its creator's admission marker like any
 * linked child input. Best-effort: failures never fail the triggering create_task.
 */
export async function notifyOwnerOfDescendantTask(
  db: AppDb,
  opts: { ownerTaskId: string; creatorTaskId: string; newTaskId: string },
): Promise<void> {
  try {
    const rows = await db
      .select({
        id: tasks.id,
        kind: tasks.kind,
        projectId: tasks.projectId,
        number: tasks.number,
        title: tasks.title,
        projectSlug: projects.slug,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(inArray(tasks.id, [opts.ownerTaskId, opts.creatorTaskId, opts.newTaskId]));
    const owner = rows.find((row) => row.id === opts.ownerTaskId);
    const creator = rows.find((row) => row.id === opts.creatorTaskId);
    const created = rows.find((row) => row.id === opts.newTaskId);
    if (!owner || !creator || !created) return;
    if (owner.kind !== "goal" && owner.kind !== "collab") return;
    if (!(await isGoalOwnedDescendant(db, owner.projectId, owner.id, created.id))) return;

    const ownerState = await readTaskLifecycleState(db, owner.id);
    const listening =
      owner.kind === "goal"
        ? ownerState?.phase === "execute"
        : ownerState?.phase === "execute" || ownerState?.phase === "assess";
    if (!listening) return;

    const coordinator = await getCoordinatorAgentForTask(db, owner.id);
    if (!coordinator) return;

    const refId = draftNoticeRefId(created.id);
    // A linked draft is governed by its creator's admission: bind the notice
    // to it so the linked-input fences refuse it once that admission ends.
    const linked = await sourceChildAdmission(db, {
      taskId: owner.id,
      sourceChildTaskId: created.id,
    });
    if (linked.crossProject && !linked.admission) return;
    const identity = draftNoticeNotificationId(created.id, owner.id);
    const notificationId = linked.admission
      ? childAdmissionMarker(linked.admission.id, identity).dedupeKey
      : identity;
    await deliverOrQueueToAgent(db, {
      taskId: owner.id,
      targetAgentId: coordinator.id,
      payload: formatDescendantTaskNotice({
        ownerKind: owner.kind,
        creatorTaskId: creator.id,
        creatorRef: formatTaskRef(creator.projectSlug, creator.number),
        creatorNumber: creator.number,
        creatorTitle: creator.title,
        createdTaskId: created.id,
        createdRef: formatTaskRef(created.projectSlug, created.number),
        createdNumber: created.number,
        createdTitle: created.title,
      }),
      interruptAfterInput: false,
      assessmentIntent: "preserve",
      kind: "goal_relation_notice",
      // One nudge per created task — repeated quiescence/delivery passes collapse.
      refId,
      notificationId,
      companionTranscriptEvent: childTransitionCompanion(created.id, refId, {
        transition: "backlog_added",
        relatedTaskId: creator.id,
      }),
    });
  } catch (err) {
    console.warn(`[goal-bridge] notify owner of descendant task ${opts.newTaskId}:`, err);
  }
}

/**
 * Mirror a goal child's `question` todo onto the owning goal task as an
 * agent-target question aimed at the goalie, cross-linked via `linkedTodoId`.
 * The child-side todo is KEPT (the child stays blocked/awaiting and holds its
 * slot). Delivers the nudge to the goalie via `notifyGoalieOfChild`.
 *
 * Returns `true` only when the question was actually mirrored to a live goalie.
 * Returns `false` (no-op) when the todo isn't a goal child's question or the
 * goal has no live goalie — the caller uses that to fall back to the human
 * web-push, so a child question can never be silently swallowed.
 */
export async function mirrorChildQuestionToGoalie(
  db: AppDb,
  childQuestionTodo: TodoRow,
  deps: { dispatchNotice?: typeof dispatchGoalQuestionNotice } = {},
): Promise<boolean> {
  if (childQuestionTodo.kind !== "question") return false;

  const childRows = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, childQuestionTodo.taskId))
    .limit(1);
  const child = childRows[0];
  const goalTaskId = child ? await contentParentTaskIdOf(db, child) : null;
  if (!child || goalTaskId == null) return false;
  if ((await resolveDirectGoalBridgePair(db, goalTaskId, child.id)) === null) {
    if (childQuestionTodo.linkedTodoId !== null) {
      await unmirrorChildQuestion(db, {
        goalTaskId,
        childTaskId: child.id,
        questionId: childQuestionTodo.id,
        mirrorId: childQuestionTodo.linkedTodoId,
      });
    }
    return false;
  }

  const goalie = await getCoordinatorAgentForTask(db, goalTaskId);
  if (!goalie || goalie.stopReason === RETIRED_STOP_REASON) return false; // no goalie to route to — caller falls back to the human push

  const parent = await resolveDirectGoalBridgePair(db, goalTaskId, child.id);
  if (!parent) return false;
  const [asker] =
    childQuestionTodo.createdByAgentId === null
      ? []
      : await db
          .select({ id: agents.id, wireName: agents.wireName })
          .from(agents)
          .where(eq(agents.id, childQuestionTodo.createdByAgentId))
          .limit(1);
  const content = (
    parent.goal.kind === "collab" ? formatCollabChildQuestionNotice : formatGoalChildQuestionNotice
  )({
    projectSlug: parent.childProjectSlug,
    childNumber: child.number,
    childTitle: child.title,
    content: childQuestionTodo.content,
    questions: childQuestionTodo.questions,
  });

  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      const permission = await childInputAdmission(tx, {
        taskId: goalTaskId,
        sourceChildTaskId: child.id,
      });
      await lockLinkedChildInputParent(tx, permission);
      await lockGoalChildParentRows(tx, { goalTaskId, goalieAgentId: goalie.id });
      return boundary.mutateBatchInTransaction(tx, [goalTaskId, child.id], async (ownerTx) => {
        if (!(await linkedChildInputAllowed(ownerTx, permission)))
          return { value: null, targets: [] };
        const applicable = await applicableGoalChildInput(ownerTx, {
          taskId: goalTaskId,
          sourceChildTaskId: child.id,
          refId: `goal-child-question:${childQuestionTodo.id}`,
        });
        if (!applicable) return { value: null, targets: [] };
        await armGoalQuestionNotice(ownerTx, {
          childTaskId: child.id,
          goalTaskId,
          questionId: childQuestionTodo.id,
          cycle: applicable.cycle,
        });
        if (applicable.questionMirrorId !== null) {
          return {
            value: { goalSideTodoId: applicable.questionMirrorId, created: false },
            targets: [],
          };
        }
        const goalSideTodoId = ulid();
        await associateWireframeReferencesInTransaction(ownerTx, {
          kind: "author_controlled_wireframe_text",
          taskId: goalTaskId,
          actor: { kind: "agent" },
          markdown: [
            childQuestionTodo.content,
            ...(childQuestionTodo.questions ?? []).map((question) => question.content),
          ].join("\n\n"),
        });
        const [sequence] = await ownerTx
          .select({ m: max(todos.seq) })
          .from(todos)
          .where(eq(todos.taskId, goalTaskId));
        const goalSideSeq = (sequence?.m ?? 0) + 1;
        await takeOverTerminalMemoryRepairCycle(ownerTx, goalTaskId);
        await ownerTx.insert(todos).values({
          id: goalSideTodoId,
          taskId: goalTaskId,
          seq: goalSideSeq,
          content,
          createdByAgentId: null,
          kind: "question",
          targetType: "agent",
          targetAgentId: goalie.id,
          linkedTodoId: childQuestionTodo.id,
          childAdmissionId: permission?.admissionId ?? null,
        });
        await ownerTx
          .update(todos)
          .set({ linkedTodoId: goalSideTodoId })
          .where(eq(todos.id, childQuestionTodo.id));
        await recordRoutedChildQuestion(ownerTx, {
          child,
          goal: parent.goal,
          goalieId: goalie.id,
          question: childQuestionTodo,
          asker: asker ?? null,
          mirror: {
            id: goalSideTodoId,
            seq: goalSideSeq,
            admissionId: permission?.admissionId ?? null,
          },
        });
        return {
          value: { goalSideTodoId, created: true },
          targets: [
            { taskId: goalTaskId, sources: ["todos"] },
            { taskId: child.id, sources: ["todos.detail"] },
          ],
        };
      });
    }),
    [goalTaskId, child.id],
  );
  if (settlement.value === null) return false;

  await publishCommittedTaskMutation(db, {
    taskId: goalTaskId,
    signals: [{ tag: "todoChanged" }],
    settlement,
  });

  const dispatchNotice = async (root: AppDb) => {
    try {
      await (deps.dispatchNotice ?? dispatchGoalQuestionNotice)(
        root,
        child.id,
        childQuestionTodo.id,
      );
    } catch (error) {
      console.warn(
        `[goal-bridge] question notice ${childQuestionTodo.id} remains durably armed:`,
        error,
      );
    }
  };
  if ("$client" in db) await dispatchNotice(db);
  else runAfterCommit(db, "goal question notice dispatch", dispatchNotice);
  if ((await resolveDirectGoalBridgePair(db, goalTaskId, child.id)) === null) {
    await unmirrorChildQuestion(db, {
      goalTaskId,
      childTaskId: child.id,
      questionId: childQuestionTodo.id,
      mirrorId: settlement.value.goalSideTodoId,
    });
    return false;
  }
  return true;
}

/**
 * The routed question's chat rows, written with its goal-side mirror so both
 * transcripts hold it whether or not the goalie's notice is ever delivered:
 * the child coordinator asked its parent, and the goalie was asked by the
 * child. Neither is a pending input.
 */
async function recordRoutedChildQuestion(
  tx: Tx,
  input: {
    child: Pick<typeof tasks.$inferSelect, "id" | "number" | "projectId">;
    goal: Pick<typeof tasks.$inferSelect, "id" | "projectId">;
    goalieId: number;
    question: TodoRow;
    asker: { id: number; wireName: string } | null;
    mirror: { id: string; seq: number; admissionId: string | null };
  },
): Promise<void> {
  const body = formatChildQuestionBody(input.question);
  const record = async (
    taskId: string,
    identity: string,
    admissionId: string | null,
    fields: Pick<
      Parameters<typeof buildSystemInputPayload>[0],
      "sender" | "todoSeq" | "recipientWire" | "peerProjectId"
    > & { agentId: number | null },
  ) => {
    const marker = admissionId ? childAdmissionMarker(admissionId, identity) : null;
    const { agentId, ...payload } = fields;
    await insertTaskEventRowIfAbsent(tx, {
      taskId,
      agentId,
      eventType: "SystemInput",
      source: "system",
      dedupeKey: marker?.dedupeKey ?? identity,
      payload: buildSystemInputPayload({
        kind: "cross_task_question",
        ...(marker ? { data: marker.data } : {}),
        text: body,
        body,
        ...payload,
      }),
    });
  };
  if (input.asker !== null)
    await record(
      input.child.id,
      `cross-task-question:${input.question.id}`,
      input.question.childAdmissionId,
      {
        agentId: null,
        sender: { agentId: input.asker.id, wire: input.asker.wireName },
        todoSeq: input.question.seq,
        recipientWire: PARENT_PEER_LABEL,
      },
    );
  await record(input.goal.id, `cross-task-question:${input.mirror.id}`, input.mirror.admissionId, {
    agentId: input.goalieId,
    sender: { wire: formatChildPeerLabel(input.child.number) },
    todoSeq: input.mirror.seq,
    ...linkedPeerProject(input.child.projectId, input.goal.projectId),
  });
}

/** Relation-loss fallback keeps mirror, backlink and canonical notice cancellation atomic. */
export async function unmirrorChildQuestion(
  db: AppDb,
  input: { goalTaskId: string; childTaskId: string; questionId: string; mirrorId: string },
): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    db.transaction(async (tx) => {
      const permission = await childInputAdmission(tx, {
        taskId: input.goalTaskId,
        sourceChildTaskId: input.childTaskId,
      });
      await lockLinkedChildInputParent(tx, permission);
      await lockGoalChildParentRows(tx, { goalTaskId: input.goalTaskId, goalieAgentId: null });
      return boundary.mutateBatchInTransaction(
        tx,
        [input.goalTaskId, input.childTaskId],
        async (ownerTx) => {
          await terminallyRemovePendingInputsMatching(ownerTx, {
            where: and(
              eq(pendingAgentInputs.taskId, input.goalTaskId),
              eq(pendingAgentInputs.sourceChildTaskId, input.childTaskId),
              eq(pendingAgentInputs.kind, "goal_child_notice"),
              eq(pendingAgentInputs.refId, `goal-child-question:${input.questionId}`),
            ),
            reason: "task_terminal",
          });
          const changed = await ownerTx
            .update(todos)
            .set({
              completed: true,
              completedAt: new Date(),
              resolution: "cancelled: the goalie cannot receive it; the question went to the user",
            })
            .where(
              and(
                eq(todos.id, input.mirrorId),
                eq(todos.taskId, input.goalTaskId),
                eq(todos.linkedTodoId, input.questionId),
                eq(todos.completed, false),
              ),
            )
            .returning({ id: todos.id });
          collectNotificationPublicationKeys(
            ownerTx,
            await resolveNotificationSubjects(
              ownerTx,
              changed.map(({ id }) => `todo:${id}`),
            ),
          );
          await ownerTx
            .update(todos)
            .set({ linkedTodoId: null })
            .where(
              and(
                eq(todos.id, input.questionId),
                eq(todos.taskId, input.childTaskId),
                eq(todos.linkedTodoId, input.mirrorId),
              ),
            );
          return {
            value: undefined,
            targets: [
              { taskId: input.goalTaskId, sources: ["todos"] },
              { taskId: input.childTaskId, sources: ["todos.detail"] },
            ],
          };
        },
      );
    }),
    [input.goalTaskId, input.childTaskId],
  );
  await publishCommittedTaskMutation(db, {
    taskId: input.goalTaskId,
    signals: [{ tag: "todoChanged" }],
    settlement,
  });
}

/**
 * Propagate a goalie's answer to a mirrored goal-side question down into the
 * originating child-task question via the normal child-task answer path
 * (`answerQuestionCore`), which delivers to the child's asker and unblocks it.
 * Idempotent: no-op if the linked child todo is missing or already answered.
 *
 * The durable goal answer effect calls this for agent-target linked todos.
 * Child-side answers target the user and arm no goal answer effect.
 */
export async function propagateGoalieAnswerToChild(
  db: AppDb,
  goalSideTodo: TodoRow,
  answers: string[],
  /** The caller's preflight of `goalSideTodo.linkedTodoId`, when it already holds one. */
  held?: GoalAnswerPreflight,
  collab?: GoalAnswerPayload["collab"],
): Promise<void> {
  const childTodoId = goalSideTodo.linkedTodoId;
  if (childTodoId == null) return;

  const preflight = held ?? (await loadGoalAnswerPreflight(db, childTodoId));
  if (!preflight) return;
  const { childTodo, child, parent } = preflight;
  if (
    childTodo.id !== childTodoId ||
    childTodo.kind !== "question" ||
    childTodo.completed ||
    childTodo.targetType !== "user" ||
    childTodo.linkedTodoId !== goalSideTodo.id
  )
    return;
  if (parent?.id !== goalSideTodo.taskId || !isDirectGoalBridgePair(parent, child)) return;

  // The goalie answers ONE consolidated question; the child's todo may carry
  // several items. Match the child's expected answer count so answerQuestionCore
  // accepts it, replicating the consolidated answer across items when needed.
  const items = childTodo.questions;
  const expected = items && items.length > 1 ? items.length : 1;
  const consolidated = answers.join("\n\n");
  const childAnswers =
    answers.length === expected ? answers : Array.from({ length: expected }, () => consolidated);

  // Wire name of the answering goalie, for the delivered answer line.
  let goalieWire = "goalie";
  if (goalSideTodo.targetAgentId != null) {
    const gaRows = await db
      .select({ wireName: agents.wireName })
      .from(agents)
      .where(eq(agents.id, goalSideTodo.targetAgentId))
      .limit(1);
    const wireName = gaRows[0]?.wireName;
    if (wireName) goalieWire = wireName;
  }

  // Every collab propagation is read-only with respect to attachments, even
  // when its accepted effect carries no local skips.
  if (parent.kind === "collab" && !collab) {
    const [project] = await db
      .select({ accountId: projects.accountId })
      .from(projects)
      .where(and(eq(projects.id, child.projectId), projectAccessSql(projects.id)))
      .limit(1);
    if (!project) return;
    collab = {
      recipient: {
        childTodoId,
        childTaskId: child.id,
        childProjectId: child.projectId,
        childAdmissionId: goalSideTodo.childAdmissionId,
        accountId: project.accountId,
      },
      localWireframeSkips: [],
    };
  }
  try {
    await answerQuestionCore(db, {
      todoId: childTodoId,
      answers: childAnswers,
      senderWire: goalieWire,
      senderAgentId: null,
      crossTaskTranscript: {
        kind: "question_answered",
        senderLabel: PARENT_PEER_LABEL,
        body: consolidated,
      },
      taskId: childTodo.taskId,
      // Not a human request: every argument above is derived from rows this
      // function just read, so the human allowlist is not the applicable check.
      caller: "system",
      childAdmissionId: goalSideTodo.childAdmissionId ?? undefined,
      ...(collab
        ? {
            committedCollabAnswer: {
              ...collab,
              parentTaskId: goalSideTodo.taskId,
              mirrorTodoId: goalSideTodo.id,
              answers,
            },
          }
        : {}),
    });
  } catch (error) {
    if (!(error instanceof LinkedChildInputRefusedError)) throw error;
    // Stale ancestry settles the durable reply; the child keeps its own question.
  }
}

/** Forwarding checks present authority; forwarded prose cannot create new claims. */
export async function forwardedWireframesReadableInTransaction(
  tx: Tx,
  ingress: Pick<AssociateWireframeReferencesInput, "taskId" | "markdown" | "selectedWireframeRefs">,
): Promise<boolean> {
  const result = await bestEffortInSavepoint(
    tx,
    "forwarded wireframe citation",
    (writer) =>
      validateWireframeReferencesInTransaction(writer, {
        kind: "author_controlled_wireframe_text",
        ...ingress,
        actor: { kind: "agent" },
        acceptHeldWireframeCitations: true,
      }),
    {
      isExpected: (error) =>
        error instanceof McpToolError && error.cause === undefined && !error.failure,
    },
  );
  return result.ok;
}

/** A delayed notice must still belong to the same parent and admitted child. */
export async function goalSettlementRecipientAllowedInTransaction(
  tx: Tx,
  childTaskId: string,
  recipientTaskId: string,
): Promise<boolean> {
  if (recipientTaskId === childTaskId) return true;
  const pair = await resolveGoalBridgePair(tx, recipientTaskId, childTaskId);
  if (!pair) return false;
  if (pair.goal.kind === "goal") {
    // An explicit goalie-requested round reports to its requester even when
    // the child normally routes its own reviews to members.
    if (pair.child.parentTaskId !== pair.goal.id || pair.child.relatedTaskId !== pair.goal.id)
      return false;
  } else if (!isDirectGoalBridgePair(pair.goal, pair.child)) return false;
  const permission = await childInputAdmission(tx, {
    taskId: recipientTaskId,
    sourceChildTaskId: childTaskId,
  });
  return linkedChildInputAllowed(tx, permission);
}

/** Render a settled goalie round as a ref-only review message. */
export async function composeGoalieValidationSettlementNotice(
  db: AppDbOrTx,
  payload: ValidationSettlementDeliveryIntentPayload,
  deliveryTaskId?: string,
): Promise<string> {
  let planRef: string | null = null;
  if (payload.targetKind === "plan" && payload.planId !== null) {
    const [project] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, payload.projectId))
      .limit(1);
    if (project) {
      planRef = await formatPlanRevisionRefById(db, {
        projectId: payload.projectId,
        projectSlug: project.slug,
        taskId: payload.taskId,
        planId: payload.planId,
      });
    }
  }
  const decisionRows = await db
    .select({
      authorizedChange: findingDecisions.authorizedChange,
      decision: findingDecisions.decision,
      actorKind: findingDecisions.actorKind,
      actorAgentId: findingDecisions.actorAgentId,
      actorUserId: findingDecisions.actorUserId,
    })
    .from(findingDecisions)
    .innerJoin(validationFindings, eq(validationFindings.id, findingDecisions.findingId))
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(eq(validations.taskId, payload.taskId))
    .orderBy(findingDecisions.createdAt);
  const changes: typeof decisionRows = [];
  const collectChanges = async (tx: Tx) => {
    if (
      deliveryTaskId !== undefined &&
      !(await goalSettlementRecipientAllowedInTransaction(tx, payload.taskId, deliveryTaskId))
    )
      return;
    for (const change of decisionRows) {
      if (
        change.authorizedChange &&
        (deliveryTaskId === undefined ||
          (await forwardedWireframesReadableInTransaction(tx, {
            taskId: deliveryTaskId,
            markdown: change.authorizedChange,
          })))
      )
        changes.push(change);
    }
  };
  if ("$client" in db) await db.transaction(collectChanges);
  else await collectChanges(db);
  const [attempt] = payload.attemptId
    ? await db
        .select({ id: resultAttempts.id, resultId: resultAttempts.resultId })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, payload.attemptId))
        .limit(1)
    : [];
  return formatGoalieValidationSettlementNotice({
    targetKind: payload.targetKind,
    ownPlan: payload.targetKind === "plan" && payload.taskId === deliveryTaskId,
    planRef,
    passes: payload.passes,
    changes: changes.map((change) => ({
      authorizedChange: change.authorizedChange ?? "",
      decision: change.decision,
      actorKind: change.actorKind,
      actorAgentId: change.actorAgentId,
      actorUserId: change.actorUserId,
    })),
    overAttemptCap: attempt
      ? !(await goalChildReviewBudget(db, attempt.resultId, attempt.id)).requestChangesAllowed
      : false,
  });
}

export { formatChildValidationSettlementNotice as composeChildValidationSettlementNotice } from "@/server/engine/messages";

/** Deliver pending child finding decisions to the owning goalie. */
export async function flushGoalieOwnerNotificationIntents(
  db: AppDb,
  input: {
    taskId?: string;
    limit?: number;
    intentId?: string;
    claimToken?: string;
    now?: Date;
  } = {},
): Promise<number> {
  const intents = await db
    .select({ intent: ownerNotificationIntents, finding: validationFindings })
    .from(ownerNotificationIntents)
    .innerJoin(validationFindings, eq(validationFindings.id, ownerNotificationIntents.findingId))
    .where(
      and(
        isNull(ownerNotificationIntents.consumedAt),
        input.intentId ? eq(ownerNotificationIntents.id, input.intentId) : undefined,
        input.claimToken
          ? eq(ownerNotificationIntents.materializeClaimToken, input.claimToken)
          : undefined,
        input.taskId ? eq(ownerNotificationIntents.taskId, input.taskId) : undefined,
      ),
    )
    .orderBy(ownerNotificationIntents.createdAt, ownerNotificationIntents.id)
    .limit(input.limit ?? 64);
  let delivered = 0;
  for (const row of intents) {
    const claimed = await db.transaction(async (tx) => {
      const [snapshot] = await tx.select().from(tasks).where(eq(tasks.id, row.intent.taskId));
      const permission = snapshot?.parentTaskId
        ? await childInputAdmission(tx, {
            taskId: snapshot.parentTaskId,
            sourceChildTaskId: snapshot.id,
          })
        : null;
      await lockLinkedChildInputParent(tx, permission);
      const [goal] = snapshot?.parentTaskId
        ? await tx
            .select()
            .from(tasks)
            .where(eq(tasks.id, snapshot.parentTaskId))
            .for(TASK_ROW_LOCK)
        : [];
      const [child] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, row.intent.taskId))
        .for(TASK_ROW_LOCK);
      const [finding] = await tx
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.id, row.intent.findingId))
        .for("update");
      const [intent] = await tx
        .select()
        .from(ownerNotificationIntents)
        .where(
          and(
            eq(ownerNotificationIntents.id, row.intent.id),
            isNull(ownerNotificationIntents.consumedAt),
            input.claimToken
              ? eq(ownerNotificationIntents.materializeClaimToken, input.claimToken)
              : undefined,
          ),
        )
        .for("update");
      if (!intent) return null;
      const [state] = goal
        ? await tx.select().from(taskStates).where(eq(taskStates.taskId, goal.id))
        : [];
      const [root] = finding
        ? await tx
            .select({
              decisionStatus: validationFindings.decisionStatus,
              decisionOptions: validationFindings.decisionOptions,
              proposal: validationFindings.proposal,
            })
            .from(validationFindings)
            .where(eq(validationFindings.id, finding.lineageRootFindingId))
            .for("update")
        : [];
      // Owner comments are history: they never answer the escalation.
      const [decision] = await tx
        .select({ id: findingDecisions.id })
        .from(findingDecisions)
        .where(
          and(
            eq(findingDecisions.findingId, finding?.lineageRootFindingId ?? intent.findingId),
            ne(findingDecisions.decision, "comment"),
          ),
        )
        .orderBy(desc(findingDecisions.seq))
        .limit(1);
      const reason = !(await linkedChildInputAllowed(tx, permission))
        ? "pair_mismatch"
        : !child?.parentTaskId
          ? "not_goal_child"
          : (await loadChildRouting(tx, finding?.carriedToTaskId ?? child.id)).contentRecipient !==
              "parent"
            ? "member_owned"
            : !goal ||
                goal.id !== child.parentTaskId ||
                (goal.kind !== "goal" && goal.kind !== "collab") ||
                (goal.kind === "goal" &&
                  (goal.projectId !== child.projectId || child.relatedTaskId !== goal.id))
              ? "pair_mismatch"
              : state?.phase === "closed"
                ? "goal_closed"
                : finding?.status !== "open" ||
                    root?.decisionStatus !== "pending" ||
                    decision?.id !== intent.decisionId
                  ? "finding_resolved"
                  : null;
      if (!reason) {
        // The escalation's question and options live on the lineage root.
        return goal
          ? {
              goalTaskId: goal.id,
              parentKind: goal.kind,
              question: root?.proposal ?? null,
              options: root?.decisionOptions ?? null,
            }
          : null;
      }
      await tx
        .update(ownerNotificationIntents)
        .set({
          consumedAt: input.now ?? dbNow(),
          settlementReason: reason,
          materializeRetryAttempts: 0,
          materializeRetryFirstFailedAt: null,
          materializeRetryNotBefore: null,
          materializeRetryGaveUpAt: null,
          materializeRetryLastError: null,
          materializeAt: null,
          materializeClaimToken: null,
          materializeClaimUntil: null,
        })
        .where(eq(ownerNotificationIntents.id, intent.id));
      return null;
    });
    if (!claimed) continue;
    const { goalTaskId } = claimed;
    const goalie = await getCoordinatorAgentForTask(db, goalTaskId);
    if (!goalie) continue;
    const refs = await formatValidationFindingIds(db, [row.finding.id]);
    const production = { refused: false };
    const delivery = await deliverOrQueueToAgent(db, {
      taskId: goalTaskId,
      targetAgentId: goalie.id,
      payload: formatGoalFindingOwnerReviewNotice({
        parentKind: claimed.parentKind,
        ref: refs.get(row.finding.id) ?? row.finding.id,
        severity: row.finding.severity,
        title: row.finding.title,
        detail: row.finding.detail,
        path: row.finding.path,
        decision: row.intent.payload.decision,
        proposal: claimed.question ?? row.finding.proposal,
        options: claimed.options,
        refs: (row.finding.refs ?? []).flatMap((ref) => (ref.ref ? [ref.ref] : [])),
      }),
      interruptAfterInput: false,
      kind: "goal_child_notice",
      sourceChildTaskId: row.intent.taskId,
      forceQueue: true,
      reservePendingInputProduction: async (tx) => {
        const subject = {
          taskId: goalTaskId,
          sourceChildTaskId: row.intent.taskId,
          refId: `finding-decision:${row.intent.decisionId}`,
        };
        const permission = await childInputAdmission(tx, subject);
        if (
          !(await linkedChildInputAllowed(tx, permission)) ||
          !(await applicableGoalChildInput(tx, subject))
        ) {
          production.refused = true;
          return false;
        }
        if (
          !(await forwardedWireframesReadableInTransaction(tx, {
            taskId: goalTaskId,
            markdown: [
              row.finding.title,
              row.finding.detail,
              row.finding.path,
              claimed.question ?? row.finding.proposal,
              ...(claimed.options ?? []),
            ]
              .filter(Boolean)
              .join("\n\n"),
            selectedWireframeRefs: (row.finding.refs ?? []).flatMap((ref) =>
              ref.ref ? [ref.ref] : [],
            ),
          }))
        ) {
          production.refused = true;
          return false;
        }
        if (!input.claimToken) return true;
        const consumed = await tx
          .update(ownerNotificationIntents)
          .set({
            consumedAt: input.now ?? dbNow(),
            materializeRetryAttempts: 0,
            materializeRetryFirstFailedAt: null,
            materializeRetryNotBefore: null,
            materializeRetryGaveUpAt: null,
            materializeRetryLastError: null,
            materializeAt: null,
            materializeClaimToken: null,
            materializeClaimUntil: null,
          })
          .where(
            and(
              eq(ownerNotificationIntents.id, row.intent.id),
              eq(ownerNotificationIntents.materializeClaimToken, input.claimToken),
              isNull(ownerNotificationIntents.consumedAt),
            ),
          )
          .returning({ id: ownerNotificationIntents.id });
        return consumed.length > 0;
      },
      companionTranscriptEvent: childTransitionCompanion(
        row.intent.taskId,
        `finding-decision:${row.intent.decisionId}`,
        { transition: "escalated_finding" },
      ),
      refId: `finding-decision:${row.intent.decisionId}`,
      notificationId: `finding-decision:${row.intent.decisionId}`,
    });
    if (production.refused) continue;
    // An unconsumed intent is retried on the next flush, once the goalie can read it.
    if (delivery.outcome === "dropped") {
      if (claimed.parentKind === "collab" && delivery.cause === "refused") {
        await db
          .update(ownerNotificationIntents)
          .set({
            consumedAt: input.now ?? dbNow(),
            settlementReason: "pair_mismatch",
            materializeAt: null,
            materializeClaimToken: null,
            materializeClaimUntil: null,
          })
          .where(eq(ownerNotificationIntents.id, row.intent.id));
        continue;
      }
      console.warn(
        `[goal-bridge] finding decision ${row.intent.decisionId} not delivered: ${describeDroppedInput(goalie.wireName, delivery.cause)}`,
      );
      continue;
    }
    await db
      .update(ownerNotificationIntents)
      .set({
        consumedAt: input.now ?? dbNow(),
        materializeRetryAttempts: 0,
        materializeRetryFirstFailedAt: null,
        materializeRetryNotBefore: null,
        materializeRetryGaveUpAt: null,
        materializeRetryLastError: null,
        materializeAt: null,
        materializeClaimToken: null,
        materializeClaimUntil: null,
      })
      .where(
        and(
          eq(ownerNotificationIntents.id, row.intent.id),
          input.claimToken
            ? eq(ownerNotificationIntents.materializeClaimToken, input.claimToken)
            : undefined,
          isNull(ownerNotificationIntents.consumedAt),
        ),
      );
    delivered += 1;
  }
  return delivered;
}
