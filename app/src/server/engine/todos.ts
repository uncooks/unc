import { getTransactionParent } from "@/server/db/transaction-scope";
import { alias } from "drizzle-orm/pg-core";
import {
  applyParentAgentTaskRefsInTransaction,
  discoverParentAgentTaskRefsInTransaction,
  lockParentAgentTaskRefsInTransaction,
  parentAgentTaskCitationsChanged,
  validateParentAgentTaskRefsInTransaction,
  publishParentAgentDocumentGrants,
  type PreparedParentAgentTaskRefs,
} from "@/server/engine/parent-agent-document-refs";
import {
  lockGoalAnswerRecipient,
  verifyCommittedCollabAnswerInTransaction,
  type CommittedCollabAnswer,
} from "@/server/engine/goal-bridge";
import {
  acquireForgeAttachmentAuthorities,
  prepareForgeItemAttachment,
  sameForgeItemIntent,
  writeForgeItemAttachment,
  type ManualHumanAttachmentProof,
  type PreparedForgeItemAttachment,
} from "@/server/integrations/routing/manual-attachment";
import { getTaskForUser } from "@/server/trpc/access";
import { formatChannelAttachmentReply } from "@/server/engine/messages";
import { childAdmissionMarker } from "./handoff-event";
import { todoFileSelection } from "@/server/engine/todo-files";
import {
  LinkedChildInputRefusedError,
  childInputAdmission,
  lockLinkedChildInputParent,
  linkedChildInputAllowed,
} from "./linked-child-input-authority";
import { BrowserQuestionActionConflictError } from "./browser-question-action-error";
export { BrowserQuestionActionConflictError } from "./browser-question-action-error";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { acquireGoalChildEntry, assertGoalChildEntry } from "./goal-child-entry";
import { markTaskOwnerAcquisition } from "@/server/task-state/entry-lock-order";
import { parentFirstTaskOrder, rootCollabTaskSql } from "@/server/task-state/task-batch-locks";
import { settleGoalQuestionInput } from "./goal-child-input-settlement";
import { normalWorkProjectAccount } from "@/server/db/normal-work-authority";
import { seedTaskOwnerForPublication } from "@/server/task-state/entity-publication";
import type { CommandOutcome } from "@/lib/browser-command";
import {
  OwnerContext,
  lockTaskStateOwner,
  lockTaskOwner,
  lockAgentOwner,
} from "@/server/task-state/owner-context";
import { takeOverTerminalMemoryRepairCycle } from "./memory/terminal-repair-owner";
import type { AvailableAction } from "@/lib/task-state/dto";
import { matchQuestionAnswers } from "@/lib/question-answer";
import type { AppDb } from "@/server/db/client";
import { withReadConnection } from "@/server/db/read-connection";
import { appendPublicationTail } from "@/server/replica/publication-batch";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import type { Tx } from "@/server/task-state/tx";
import type { PendingAnswerJson } from "@/server/db/json-types";
import { agents, events, plans, taskStates, todos, tasks } from "@/server/db/schema";
import {
  McpToolError,
  deliverOrQueueToAgent,
  requestPendingInputDrain,
} from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import {
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { PARENT_PEER_LABEL, formatChildPeerLabel, linkedPeerProject } from "@/lib/cross-task-peer";
import {
  dispatchGoalAnswerPropagation,
  goalAnswerPropagationIntent,
} from "@/server/engine/goal-answer-propagation";
import {
  dispatchParentAnswerPropagation,
  parentAnswerPropagationIntent,
} from "@/server/engine/parent-answer-propagation";
import {
  deliverBridgeInput,
  reserveBridgeInputInTransaction,
  type BridgeInputReservation,
} from "@/server/engine/bridge-input";
import { admitAndArmTextMentions, type TextMentionRoute } from "@/server/engine/chat-mentions";
import {
  attachHumanTextReferencesInTransaction,
  reserveHumanTextAttachmentNoticesInTransaction,
  emptyHumanTextAttachments,
  prepareHumanTextReferencesInTransaction,
  publishHumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import type { InputProvenance } from "@/server/engine/messages";
import {
  CREATE_TODO_NO_APPROVED_PLAN_WARNING,
  buildAnswerPayload,
  formatAssignmentFinishedLine,
  formatBlockerResolvedLine,
  formatCascadeReadyLine,
  formatDismissedLine,
} from "@/server/engine/messages";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { dispatchQueuedInputAfterCommit } from "@/server/engine/spawn-repair";
import {
  resetCounterForUserAction,
  resetCounterForUserActionInTransaction,
} from "@/server/engine/system-input-counter";
import type { SlackClientFactory } from "@/server/integrations/slack/client";
import { createHash } from "node:crypto";
import { mutateTaskPresentationInTransaction } from "@/server/task-state/presentation-mutation";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import {
  commitOptionalTaskCardMutation,
  commitTaskCardMutation,
} from "@/server/task-state/card-publication";
import type { TaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import {
  readTaskLifecycleState,
  taskLifecycleStateFromRow,
} from "@/server/engine/task-lifecycle-state";
import type { TaskOwnerMutation } from "@/server/task-state/owner-mutations";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import { and, asc, eq, inArray, isNull, max, or, sql, getColumns } from "drizzle-orm";
import { ulid } from "ulid";
import { markOutboxBearingTx } from "@/server/integrations/outbound/errors";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { browserCommandMetadata } from "@/server/task-state/browser-command-context";
import { prepareAndDeliverPayloadWithUploads } from "@/server/engine/uploads";
import { todoSeqToId } from "@/server/engine/todo-create";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import type { SessionAuthority } from "@/server/runtime/session-authority";

type QuestionWithGoal = typeof todos.$inferSelect & {
  parentTaskId: string | null;
  questionProjectId: string;
  questionCreatorUserId: string;
};
/**
 * The asker's answer input, as attachment notices see it. The answer stands in
 * for a notice only while it carries the answer inline; a filed resolution
 * reaches the agent as a read line instead.
 */
function answerDeliveryCitations(
  askerAgentId: number,
  answered: Parameters<typeof todoFileSelection>[0],
  deliveryLine: string,
) {
  return todoFileSelection(answered, false, true).resolutionFiled
    ? undefined
    : { targetAgentId: askerAgentId, text: deliveryLine };
}

async function readQuestionWithGoal(
  db: AppDb,
  todoId: string,
): Promise<QuestionWithGoal | undefined> {
  return (
    await db
      .select({
        ...getColumns(todos),
        parentTaskId: tasks.parentTaskId,
        questionProjectId: tasks.projectId,
        questionCreatorUserId: tasks.createdBy,
      })
      .from(todos)
      .innerJoin(tasks, eq(tasks.id, todos.taskId))
      .where(eq(todos.id, todoId))
      .limit(1)
  )[0];
}

async function settleCompletedGoalQuestion(
  tx: Tx,
  source: typeof todos.$inferSelect,
  parentTaskId: string | null,
): Promise<void> {
  if (parentTaskId === null || source.targetType !== "user") return;
  await settleGoalQuestionInput(tx, {
    childTaskId: source.taskId,
    parentTaskId,
    questionId: source.id,
    mirrorId: source.linkedTodoId,
  });
}

/** Order all participating parent task rows before the question's parent-state receipt. */
function enterQuestionParentBeforeRefOwners(
  tx: Tx,
  { taskId, parentTaskId }: Pick<QuestionWithGoal, "taskId" | "parentTaskId">,
) {
  return async (ownerTaskIds: readonly string[]) => {
    if (parentTaskId === null) return;
    if (ownerTaskIds.length) {
      // Reciprocal citations must lock both goals in the same order; leave
      // the question's child row for the batch after acquiring its receipt.
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            inArray(tasks.id, [
              ...new Set(ownerTaskIds.filter((id) => id !== taskId).concat(parentTaskId)),
            ]),
            or(rootCollabTaskSql(), eq(tasks.kind, "goal")),
          ),
        )
        .orderBy(...parentFirstTaskOrder)
        .for(TASK_ROW_LOCK);
    }
    await acquireGoalChildEntry(tx, taskId, parentTaskId);
  };
}

/** Goal MCP bodies reuse their enclosing transaction and its acquisition receipt. */
async function withQuestionCompletion<T>(
  db: AppDb | Tx,
  taskId: string,
  parentTaskId: string | null,
  work: (tx: Tx) => Promise<T>,
): Promise<T> {
  if (!("$client" in db) && parentTaskId !== null) {
    assertGoalChildEntry(db, taskId, parentTaskId);
    return work(db);
  }
  return withNotificationPublicationTransaction(db as AppDb, work);
}

export interface BrowserQuestionCommand {
  commandId: string;
  action: AvailableAction;
}

interface ValidatedBrowserQuestionAction {
  advisoryQuestion?: QuestionWithGoal;
  todoId: string;
  state: TaskLifecycleState;
  replay: boolean;
  command: BrowserQuestionCommand;
}

const questionActionLocks = new Map<string, Promise<void>>();

/** Names the first guard that refuses `action`, or `null` when the action is still offered. */
function browserQuestionActionUnavailableReason(
  state: TaskLifecycleState | null,
  question: {
    id: string;
    completed: boolean;
    kind: string;
    targetType: string;
    pendingAnswer: PendingAnswerJson | null;
  } | null,
  action: AvailableAction,
): string | null {
  if (state === null) return "Task has no lifecycle state";
  if (state.phase === "closed") return "Task is closed";
  if (question === null) return "Question not found";
  if (question.completed) return `Question ${question.id} is already answered or dismissed`;
  if (question.kind !== "question")
    return `Todo ${question.id} is a ${question.kind}, not a question`;
  if (question.targetType !== "user")
    return `Question ${question.id} is addressed to ${question.targetType}, not the user`;
  if (question.pendingAnswer !== null)
    return `Question ${question.id} already has a pending answer from another command`;
  if (action.kind !== "answer_question" && action.kind !== "dismiss_question")
    return `${action.kind} is not a question action`;
  if (action.ownerKind !== "todo" || action.ownerId !== question.id)
    return `${action.kind} targets ${action.ownerKind} ${action.ownerId}, not question ${question.id}`;
  return null;
}

function questionParentMovedError(
  todoId: string,
  openedParentTaskId: string | null,
  currentParentTaskId: string | null,
): BrowserQuestionActionConflictError {
  return new BrowserQuestionActionConflictError(
    `Question ${todoId} moved to parent ${currentParentTaskId ?? "none"} (opened under parent ${openedParentTaskId ?? "none"})`,
  );
}

async function browserQuestionCommandCommitted(
  db: AppDb | Tx,
  taskId: string,
  _pendingAnswer: PendingAnswerJson | null,
  commandId: string,
): Promise<boolean> {
  const [decision] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.dedupeKey, `browser-question:${commandId}`)))
    .limit(1);
  if (!decision) return false;
  const command = browserCommandMetadata(commandId);
  if (
    decision.payload.type !== "UserQuestionDecisionAdmitted" ||
    (command &&
      (decision.payload.command.actorId !== command.actorId ||
        decision.payload.command.requestHash !== command.requestHash))
  ) {
    throw new BrowserQuestionActionConflictError("Question command id was reused");
  }
  return true;
}

/** Serialize same-process clicks while PostgreSQL remains authoritative. */
export async function runBrowserQuestionAction<T>(
  db: AppDb,
  opts: {
    taskId: string;
    todoSeq: number;
    /** A bound command, or browser scope verification and binding on the advisory reader. */
    command: BrowserQuestionCommand | ((reader: AppDb) => Promise<BrowserQuestionCommand>);
    /** Deterministic concurrency seam; production callers leave this unset. */
    afterValidationBeforeClaim?: () => void | Promise<void>;
  },
  operation: (guard: ValidatedBrowserQuestionAction) => Promise<T>,
): Promise<T> {
  const prior = questionActionLocks.get(opts.taskId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prior.then(() => current);
  questionActionLocks.set(opts.taskId, tail);
  await prior;
  try {
    const readGuard = async (reader: AppDb) => {
      const command =
        typeof opts.command === "function" ? await opts.command(reader) : opts.command;
      const { action, commandId } = command;
      const [prepared] = await reader
        .select({
          question: todos,
          state: taskStates,
          parentTaskId: tasks.parentTaskId,
          questionProjectId: tasks.projectId,
          questionCreatorUserId: tasks.createdBy,
        })
        .from(todos)
        .leftJoin(taskStates, eq(taskStates.taskId, todos.taskId))
        .innerJoin(tasks, eq(tasks.id, todos.taskId))
        .where(and(eq(todos.taskId, opts.taskId), eq(todos.seq, opts.todoSeq)))
        .limit(1);
      const state = prepared?.state ? taskLifecycleStateFromRow(prepared.state) : null;
      if (!prepared)
        throw new BrowserQuestionActionConflictError(
          `Question #${String(opts.todoSeq)} not found on task ${opts.taskId}`,
        );
      const { question } = prepared;
      if (action.ownerKind !== "todo" || action.ownerId !== question.id)
        throw new BrowserQuestionActionConflictError(
          `${action.kind} targets ${action.ownerKind} ${action.ownerId}, not question ${question.id}`,
        );

      const unavailable = browserQuestionActionUnavailableReason(state, question, action);
      if (
        state === null ||
        (unavailable !== null &&
          !(await browserQuestionCommandCommitted(
            reader,
            opts.taskId,
            question.pendingAnswer,
            commandId,
          )))
      )
        throw new BrowserQuestionActionConflictError(
          unavailable ?? `Question ${question.id} is no longer offered for ${action.kind}`,
        );

      return {
        todoId: question.id,
        state,
        advisoryQuestion: {
          ...question,
          parentTaskId: prepared.parentTaskId,
          questionProjectId: prepared.questionProjectId,
          questionCreatorUserId: prepared.questionCreatorUserId,
        },
        replay: unavailable !== null,
        command,
      };
    };
    // Group scope verification and the advisory reads only when binding the command requires it.
    const guard =
      typeof opts.command === "function"
        ? await withReadConnection(db, readGuard)
        : await readGuard(db);
    // The advisory connection is released before any prelock or write begins.
    if (!guard.replay) await opts.afterValidationBeforeClaim?.();
    return await operation(guard);
  } finally {
    release();
    if (questionActionLocks.get(opts.taskId) === tail) questionActionLocks.delete(opts.taskId);
  }
}

/**
 * Create a self-tracking progress todo on yourself. Returns the per-task seq as `id`.
 */
export async function mcpCreateTodo(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { content: string },
): Promise<{ id: number; todoId: string; warning?: string }> {
  const todoId = ulid();
  const seq = await commitTaskCardMutation(
    db,
    {
      taskId: session.taskId,
      writerKind: "todo",
      signals: [{ tag: "todoChanged" }],
    },
    async (tx) => {
      const rows = await tx
        .select({ m: max(todos.seq) })
        .from(todos)
        .where(eq(todos.taskId, session.taskId));
      const newSeq = (rows[0]?.m ?? 0) + 1;
      await takeOverTerminalMemoryRepairCycle(tx, session.taskId);
      await tx.insert(todos).values({
        id: todoId,
        taskId: session.taskId,
        seq: newSeq,
        content: input.content,
        createdByAgentId: session.agentId,
        kind: "todo",
        targetType: "agent",
        targetAgentId: session.agentId,
      });
      return newSeq;
    },
  );

  let warning: string | undefined;
  if (session.role === "coordinator") {
    const approvedPlan = await db
      .select({ id: plans.id })
      .from(plans)
      .where(and(eq(plans.taskId, session.taskId), eq(plans.approvalStatus, "approved")))
      .limit(1);
    if (approvedPlan.length === 0) {
      warning = CREATE_TODO_NO_APPROVED_PLAN_WARNING;
    }
  }

  return { id: seq, todoId, warning };
}

/**
 * Complete a self-tracking todo (kind='todo'). No cascades. Use kind-specific
 * tools (`finish_assignment`, `answer_question`, `resolve_blocker`) for other kinds.
 */
/**
 * Hook fired once a completion tool has validated everything it can (the todo
 * exists, is the caller's, is the right kind, is not already terminal) and
 * immediately before the terminal write. Throwing from it aborts the
 * completion. The [commit-claim gate](../mcp/commit-claim-gate.ts) uses it so a
 * call that was going to fail anyway cannot spend its one-per-HEAD nudge.
 */
export interface CompletionHooks {
  beforeWrite?: () => Promise<void>;
}

export async function mcpCompleteTodo(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { id: number; resolution?: string; commit_sha?: string },
  hooks: CompletionHooks = {},
): Promise<{ ok: true }> {
  const todoId = await todoSeqToId(db, session.taskId, input.id);
  const rows = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
  const t = rows[0];
  if (!t) throw new McpToolError("todo not found");
  if (t.targetAgentId !== session.agentId && session.role !== "coordinator") {
    throw new McpToolError("cannot complete another agent's todo");
  }
  if (t.completed) throw new McpToolError("todo already completed");
  if (t.kind === "assignment") {
    throw new McpToolError(
      "this is an assignment — call finish_assignment with full description of your changes in outcome, don't print it to TTY",
    );
  }
  if (t.kind === "question") {
    throw new McpToolError(
      "this is a question — call answer_question with full answer, don't print it to TTY",
    );
  }
  if (t.kind === "blocker") {
    throw new McpToolError(
      "this is a blocker — call resolve_blocker with full resolution, don't print it to TTY",
    );
  }

  await hooks.beforeWrite?.();

  await commitTaskCardMutation(
    db,
    {
      taskId: session.taskId,
      writerKind: "todo",
      signals: [{ tag: "todoChanged" }],
    },
    async (tx) => {
      const claimed = await tx
        .update(todos)
        .set({
          completed: true,
          completedAt: new Date(),
          resolution: input.resolution ?? null,
          commitSha: input.commit_sha ?? null,
        })
        .where(and(eq(todos.id, todoId), eq(todos.completed, false)))
        .returning();
      if (claimed.length === 0) throw new McpToolError("todo already completed");
    },
  );

  return { ok: true };
}

/**
 * Answer a question-kind todo. Delivers the answer verbatim to the asker (createdByAgentId).
 * Works for both agent-asked (ask_agent) and user-asked (ask_user) questions.
 */
interface CollabQuestionAnswerPrefix {
  witness: CommittedCollabAnswer["recipient"];
  refs: PreparedParentAgentTaskRefs | undefined;
}

const collabQuestionAnswerPrefixes = new WeakMap<
  Tx,
  Map<string, CollabQuestionAnswerPrefix | null>
>();

/** Discover and fence the exact open mirror and its recipient before locking either owner. */
export async function prepareChildQuestionAnswerRefsInTransaction(
  tx: Tx,
  session: ResolvedMcpSession,
  todoId: string,
  answers: readonly string[],
): Promise<CollabQuestionAnswerPrefix | null> {
  const key = `${session.taskId}:${todoId}`;
  for (let holder: Tx | undefined = tx; holder; holder = getTransactionParent(holder)) {
    const held = collabQuestionAnswerPrefixes.get(holder)?.get(key);
    if (held !== undefined) return held;
  }
  if (session.childParent !== "collab") return null;
  const linked = alias(todos, "answer_linked_todo");
  const [row] = await tx
    .select({
      childTodoId: linked.id,
      childTaskId: tasks.id,
      childProjectId: tasks.projectId,
      childAdmissionId: todos.childAdmissionId,
    })
    .from(todos)
    .innerJoin(linked, eq(linked.id, todos.linkedTodoId))
    .innerJoin(tasks, eq(tasks.id, linked.taskId))
    .where(
      and(
        eq(todos.id, todoId),
        eq(todos.taskId, session.taskId),
        eq(todos.kind, "question"),
        eq(todos.completed, false),
        eq(todos.targetType, "agent"),
        eq(todos.targetAgentId, session.agentId),
        eq(linked.kind, "question"),
        eq(linked.targetType, "user"),
        eq(linked.completed, false),
        eq(linked.linkedTodoId, todos.id),
        eq(tasks.parentTaskId, session.taskId),
        eq(tasks.userManaged, false),
      ),
    )
    .limit(1);
  let prefix: CollabQuestionAnswerPrefix | null = null;
  if (row) {
    const refs = await discoverParentAgentTaskRefsInTransaction(tx, {
      session,
      destinationProjectId: row.childProjectId,
      taskId: row.childTaskId,
      markdown: answers,
    });
    await lockParentAgentTaskRefsInTransaction(tx, refs);
    prefix = { witness: { ...row, accountId: session.accountId }, refs };
  }
  let entries = collabQuestionAnswerPrefixes.get(tx);
  if (!entries)
    collabQuestionAnswerPrefixes.set(
      tx,
      (entries = new Map<string, CollabQuestionAnswerPrefix | null>()),
    );
  entries.set(key, prefix);
  return prefix;
}

export async function mcpAnswerQuestion(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { id: number; answer: string },
  /** Test seam — Slack answers post through the injected client. */
  clientFactory?: SlackClientFactory,
): Promise<{ ok: true }> {
  const todoId = await todoSeqToId(db, session.taskId, input.id);
  return answerQuestionCore(db, {
    todoId,
    collabAnswerSession: session.childParent === "collab" ? session : undefined,
    answers: [input.answer],
    senderWire: session.agentWire,
    senderAgentId: session.agentId,
    taskId: session.taskId,
    // An agent answering through MCP. Agent-target questions are exactly what
    // this path exists for, so the human allowlist does not apply to it.
    caller: "agent",
    ...(clientFactory ? { clientFactory } : {}),
  });
}

/** Human completion is permitted only for user-target questions, at the core boundary. */
function assertUserMayAnswer(t: { kind: string; targetType: string }): void {
  if (t.targetType !== "user") {
    throw new McpToolError("this question is not addressed to a user");
  }
}

/**
 * Server-side entrypoint for a user answering a question todo (triggered by UI submit).
 * Accepts either internal ULID (`todoId`) or per-task seq (`todoSeq`).
 */
export async function answerQuestionAsUser(
  db: AppDb,
  opts: {
    todoId?: string;
    projectId?: string;
    onCommittedCounterReset?: (agentId: number | null, outcome: CommandOutcome) => void;
    todoSeq?: number;
    answers: string[];
    userWire: string;
    /** The answering user. Recorded on the todo as the authoritative answerer. */
    userId?: string;
    taskId: string;
    /** Human UI answer attribution and time. See `answerQuestionCore`. */
    provenance?: AnswerProvenanceInput;
    /** Test seam — Slack answers post through the injected client. */
    clientFactory?: SlackClientFactory;
    browserAction?: ValidatedBrowserQuestionAction;
    /** Deterministic crash seam after the durable effect commits. */
    afterSlackClaimBeforeDispatch?: () => void | Promise<void>;
    /** Browser answers route agent mentions like task chat. */
    mentionRoute?: TextMentionRoute;
    /** The access request version the browser rendered. See `answerQuestionCore`. */
    expectedDocumentAccessVersion?: number;
    expectedChannelAttachmentVersion?: number;
    attachChannelRefs?: string[];
  },
): Promise<{ ok: true; sourceUnavailable?: boolean }> {
  const todoId =
    opts.browserAction?.todoId ??
    opts.todoId ??
    (opts.todoSeq != null ? await todoSeqToId(db, opts.taskId, opts.todoSeq) : null);
  if (todoId == null) throw new McpToolError("todoId or todoSeq required");

  const t = opts.browserAction?.advisoryQuestion ?? (await readQuestionWithGoal(db, todoId));
  if (!t) throw new McpToolError("todo not found");

  // Pre-check only — `answerQuestionCore` is where this is enforced. Here so the
  // counter reset below cannot fire for a request the core is about to refuse.
  assertUserMayAnswer(t);

  // Non-browser callers retain the legacy delivery-first ordering. Browser
  // recovery happens only after its exact claim commits in the core.
  const askerAgentId = t.createdByAgentId;
  if (askerAgentId !== null && opts.browserAction === undefined) {
    await resetCounterForUserAction(db, askerAgentId);
  }

  const result = await answerQuestionCore(db, {
    todoId,
    advisoryQuestion: t,
    projectId: opts.projectId,
    onCommittedCounterReset: opts.onCommittedCounterReset,
    answers: opts.answers,
    senderWire: opts.userWire,
    senderAgentId: null,
    taskId: opts.taskId,
    caller: "user",
    publishUserQuestionChanged: true,
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
    ...(opts.browserAction ? { browserAction: opts.browserAction } : {}),
    ...(opts.userId != null ? { senderUserId: opts.userId } : {}),
    ...(opts.clientFactory ? { clientFactory: opts.clientFactory } : {}),
    ...(opts.afterSlackClaimBeforeDispatch
      ? { afterSlackClaimBeforeDispatch: opts.afterSlackClaimBeforeDispatch }
      : {}),
    ...(opts.mentionRoute ? { mentionRoute: opts.mentionRoute } : {}),
    ...(opts.expectedDocumentAccessVersion !== undefined
      ? { expectedDocumentAccessVersion: opts.expectedDocumentAccessVersion }
      : {}),
    expectedChannelAttachmentVersion: opts.expectedChannelAttachmentVersion,
    attachChannelRefs: opts.attachChannelRefs,
  });
  return result;
}

/**
 * Server-side entrypoint for a user dismissing a question todo (UI Dismiss button).
 * Completes the todo with a single delivery line to the asker, regardless of
 * how many questions the todo carries. Replaces the previous "send the same
 * dismissed answer for every question" behavior that produced duplicated output.
 */
export async function dismissQuestionAsUser(
  db: AppDb,
  opts: {
    todoId?: string;
    todoSeq?: number;
    message: string;
    userWire: string;
    taskId: string;
    userId?: string;
    browserAction?: ValidatedBrowserQuestionAction;
    /** Browser dismissals route agent mentions like task chat. */
    mentionRoute?: TextMentionRoute;
  },
): Promise<{ ok: true }> {
  const todoId =
    opts.browserAction?.todoId ??
    opts.todoId ??
    (opts.todoSeq != null ? await todoSeqToId(db, opts.taskId, opts.todoSeq) : null);
  if (todoId == null) throw new McpToolError("todoId or todoSeq required");

  const t = await readQuestionWithGoal(db, todoId);
  if (t?.taskId !== opts.taskId) throw new McpToolError("todo not found");
  if (t.kind !== "question") {
    throw new McpToolError("dismiss is only valid for kind=question todos");
  }
  if (t.targetType !== "user") {
    throw new McpToolError("dismiss is only valid for user-target question todos");
  }
  if (t.completed && !opts.browserAction?.replay) {
    if (opts.browserAction !== undefined)
      throw new BrowserQuestionActionConflictError(
        `Question ${t.id} is already answered or dismissed`,
      );
    throw new McpToolError("todo already completed");
  }

  // Legacy/non-browser callers retain delivery-before-completion. Browser
  // actions must first commit their exact revision + todo-owner claim below.
  const askerAgentId = t.createdByAgentId;
  if (askerAgentId !== null && opts.browserAction === undefined) {
    await resetCounterForUserAction(db, askerAgentId);
  }

  const parentSeq = await lookupParentSeq(db, t.parentTodoId);
  // No provenance clause, so no clock — which is why the browser dismissal has
  // never hit the replay conflict its answer sibling did. This line is hashed
  // into the command's replay identity, so anything added to it has to be
  // derived once per command, not read per call: `completedAt` below is the
  // instant to use, exactly as `answerQuestionCore` does.
  const deliveryLine = formatDismissedLine(opts.userWire, parentSeq, t.seq, opts.message);

  const browserAction = opts.browserAction;
  if (browserAction) {
    const commandId = browserAction.command.commandId;
    const completedAt = t.completedAt ?? new Date();
    // Assigned per transaction attempt: only the committed one publishes.
    let attachments = emptyHumanTextAttachments();
    const claimed = await commitOptionalTaskCardMutation<{
      fresh: boolean;
      systemInputEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
      resetEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
      pendingInputId: string | undefined;
      shouldDrain: boolean;
    }>(
      db,
      {
        taskId: opts.taskId,
        writerKind: "question",
        beforeTaskLock: async (tx) => {
          if (
            opts.userId &&
            !(await browserQuestionCommandCommitted(tx, opts.taskId, null, commandId))
          )
            await prepareHumanTextReferencesInTransaction(
              tx,
              {
                userId: opts.userId,
                taskId: opts.taskId,
                markdown: opts.message,
              },
              { beforeTaskOwners: enterQuestionParentBeforeRefOwners(tx, t) },
            );
          else await acquireGoalChildEntry(tx, opts.taskId, t.parentTaskId);
        },
        entitySources: ["todos.questions"],
        signals: [{ tag: "todoChanged" }, { tag: "taskChanged" }],
      },
      async (tx) => {
        markOutboxBearingTx(tx);
        attachments = emptyHumanTextAttachments();
        const [stateRow] = await tx
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, opts.taskId))
          .for("update")
          .limit(1);
        const [asker] =
          askerAgentId === null
            ? []
            : await tx
                .select()
                .from(agents)
                .where(and(eq(agents.id, askerAgentId), eq(agents.taskId, opts.taskId)))
                .for("update")
                .limit(1);
        if (askerAgentId !== null && !asker)
          throw new BrowserQuestionActionConflictError(
            `The agent that asked question ${t.id} (${askerAgentId}) is no longer on task ${opts.taskId}`,
          );
        const [question] = await tx
          .select({
            ...getColumns(todos),
            currentParentTaskId: sql<
              string | null
            >`(select parent_task_id from tasks where id = ${opts.taskId})`,
          })
          .from(todos)
          .where(and(eq(todos.id, todoId), eq(todos.taskId, opts.taskId)))
          .for("update")
          .limit(1);
        if (
          question &&
          (await browserQuestionCommandCommitted(
            tx,
            opts.taskId,
            question.pendingAnswer,
            commandId,
          ))
        ) {
          if (question.currentParentTaskId !== t.parentTaskId)
            throw questionParentMovedError(
              question.id,
              t.parentTaskId,
              question.currentParentTaskId,
            );
          await settleCompletedGoalQuestion(tx, question, t.parentTaskId);
          return {
            changed: false,
            value: {
              fresh: false,
              systemInputEvent: undefined,
              resetEvent: undefined,
              pendingInputId: undefined,
              shouldDrain: false,
            },
          };
        }
        const currentState = await readTaskLifecycleState(tx, opts.taskId);
        if (!stateRow) {
          throw new BrowserQuestionActionConflictError(
            `Task ${opts.taskId} has no lifecycle state`,
          );
        }
        if (!question) {
          throw new BrowserQuestionActionConflictError(
            `Question ${todoId} not found on task ${opts.taskId}`,
          );
        }
        // Covers completion, kind, target type, pending answer and action owner.
        const unavailable = browserQuestionActionUnavailableReason(
          currentState,
          question,
          browserAction.command.action,
        );
        if (unavailable !== null) throw new BrowserQuestionActionConflictError(unavailable);
        if (opts.userId) {
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            { userId: opts.userId, taskId: opts.taskId, markdown: opts.message },
            { deferNotices: true },
          );
        }
        const [updated] = await tx
          .update(todos)
          .set({ completed: true, completedAt, resolution: deliveryLine })
          .where(and(eq(todos.id, todoId), eq(todos.completed, false)))
          .returning({ id: todos.id });
        if (!updated)
          throw new BrowserQuestionActionConflictError(
            `Question ${todoId} was answered or dismissed meanwhile`,
          );
        if (question.currentParentTaskId !== t.parentTaskId)
          throw questionParentMovedError(question.id, t.parentTaskId, question.currentParentTaskId);
        await settleCompletedGoalQuestion(tx, question, t.parentTaskId);
        const admission = await insertTaskEventRowIfAbsent(tx, {
          taskId: opts.taskId,
          agentId: null,
          eventType: "UserQuestionDecisionAdmitted",
          source: "user",
          dedupeKey: `browser-question:${commandId}`,
          payload: {
            type: "UserQuestionDecisionAdmitted",
            todoId,
            todoSeq: t.seq,
            decision: "dismiss",
            drawn: askerAgentId !== null && asker !== undefined,
            command: browserCommandMetadata(commandId) ?? {
              actorId: opts.userId ?? "",
              requestHash: hashTaskStatePayload({
                action: browserAction.command.action,
                message: opts.message,
              }),
            },
          },
        });
        if (!admission.inserted)
          throw new BrowserQuestionActionConflictError("Question command already admitted");
        if (opts.userId)
          await recordHumanTaskAction(tx, {
            taskId: opts.taskId,
            userId: opts.userId,
            task: { id: t.taskId, createdBy: t.questionCreatorUserId },
          });

        if (opts.mentionRoute && opts.userId)
          await admitAndArmTextMentions(tx, {
            taskId: opts.taskId,
            cycle: stateRow.cycle,
            eventId: admission.row.id,
            commandId,
            userId: opts.userId,
            route: opts.mentionRoute,
            surface: "question_dismissal",
            validation: "route",
          });

        collectNotificationPublicationKeys(
          tx,
          await resolveNotificationSubjects(tx, [`todo:${todoId}`]),
        );

        let systemInputEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
        let resetEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
        let pendingInputId: string | undefined;
        let shouldDrain = false;
        if (askerAgentId !== null && asker) {
          resetEvent = await resetCounterForUserActionInTransaction(tx, asker, {
            commandId,
          });
          const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
            tx,
            attachments,
            answerDeliveryCitations(askerAgentId, { ...t, resolution: deliveryLine }, deliveryLine),
          );
          const queued = await insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: opts.taskId,
              targetAgentId: askerAgentId,
              payload: deliveryLine,
              kind: "question_answered",
              refId: todoId,
              notificationId: `browser-question:${commandId}`,
              coveredAttachmentNotices,
            },
            {
              emit: {
                kind: "question_answered",
                commandId,
                sender: { wire: opts.userWire, userId: opts.userId },
                todoSeq: t.seq,
                body: opts.message,
              },
            },
          );
          systemInputEvent = queued.event;
          pendingInputId = queued.row?.id;
        } else {
          await reserveHumanTextAttachmentNoticesInTransaction(tx, attachments);
        }
        if (askerAgentId !== null && opts.userId) {
          shouldDrain = true;
        } else if (askerAgentId !== null) {
          shouldDrain = true;
        }

        return {
          changed: true,
          value: { fresh: true, systemInputEvent, resetEvent, pendingInputId, shouldDrain },
        };
      },
    ).then((settled) => settled.value);
    if (!claimed.fresh) return { ok: true };
    await publishHumanTextAttachments(db, attachments);
    if (claimed.systemInputEvent) await publishInsertedTaskEvent(db, claimed.systemInputEvent);
    if (claimed.resetEvent) await publishInsertedTaskEvent(db, claimed.resetEvent);
    runAfterCommit(db, "browser question delivery", async (db) => {
      if (claimed.pendingInputId) {
        await ensureAgentRunningForPendingInput(db, claimed.pendingInputId);
      }
      if (askerAgentId !== null && claimed.shouldDrain) {
        await requestPendingInputDrain(db, askerAgentId, { kind: "dispatch" });
      }
    });
    return { ok: true };
  }

  if (askerAgentId !== null && opts.browserAction === undefined && t.parentTaskId === null) {
    // Deliver (or durably queue) the dismissal BEFORE marking the question
    // resolved — same transactional ordering as answerQuestionCore, so a
    // disconnected asker's runtime queues the line instead of dropping it.
    //
    // Use the upload-aware delivery path so any Markdown upload link
    // pasted into the dismiss message (allowed by the 65535-char schema)
    // triggers AttachUploads and the repository-file rewrite — matching answerQuestionCore.
    await prepareAndDeliverPayloadWithUploads(db, {
      taskId: opts.taskId,
      targetAgentId: askerAgentId,
      payload: deliveryLine,
      interruptAfterInput: false,
      kind: "question_answered",
      refId: todoId,
      sender: { wire: opts.userWire, userId: opts.userId },
      todoSeq: t.seq,
      body: opts.message,
    });
    await requestPendingInputDrain(db, askerAgentId, { kind: "dispatch" });
  }

  const completedAt = t.completedAt ?? new Date();
  let dismissEvent: Awaited<ReturnType<typeof insertPendingAgentInput>>["event"];
  const claim = await withQuestionCompletion(db, opts.taskId, t.parentTaskId, async (tx) => {
    await acquireGoalChildEntry(tx, opts.taskId, t.parentTaskId);
    const expected = {
      completed: false,
      completedAt: t.completedAt,
      resolution: t.resolution,
    };
    const changes = { completed: true, completedAt, resolution: deliveryLine };
    const result = await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: opts.taskId,
        commandId: `dismiss-question:${todoId}`,
        onApplied: async (tx) => {
          if (opts.userId)
            await recordHumanTaskAction(tx, {
              taskId: opts.taskId,
              userId: opts.userId,
              task: { id: t.taskId, createdBy: t.questionCreatorUserId },
            });

          if (t.parentTaskId === null) return;
          const [current] = await tx
            .select({ ...getColumns(todos), currentParentTaskId: tasks.parentTaskId })
            .from(todos)
            .innerJoin(tasks, eq(tasks.id, todos.taskId))
            .where(eq(todos.id, todoId));
          if (!current)
            throw new BrowserQuestionActionConflictError(
              `Question ${todoId} not found on task ${opts.taskId}`,
            );
          if (current.currentParentTaskId !== t.parentTaskId)
            throw questionParentMovedError(todoId, t.parentTaskId, current.currentParentTaskId);
          await settleCompletedGoalQuestion(tx, current, t.parentTaskId);
          if (askerAgentId !== null) {
            const queued = await insertPendingAgentInput(
              tx,
              {
                id: ulid(),
                taskId: opts.taskId,
                targetAgentId: askerAgentId,
                payload: deliveryLine,
                kind: "question_answered",
                refId: todoId,
                notificationId: `dismiss-question:${todoId}`,
              },
              {
                emit: {
                  kind: "question_answered",
                  sender: { wire: opts.userWire, userId: opts.userId },
                  todoSeq: t.seq,
                  body: opts.message,
                },
              },
            );
            dismissEvent = queued.event;
          }
        },
        outboxBearing: true,
        kind: "recompute_projections",
        ingress: "browser",
        payloadHash: hashTaskStatePayload({ todoId, deliveryLine }),
      },
      serializeProjectionMutationInput({
        ownerMutations: [{ ownerKind: "todo", ownerId: todoId, expected, changes }],
      }),
    );

    return result;
  });

  if (dismissEvent) await publishInsertedTaskEvent(db, dismissEvent);
  if (!claim.replayed && t.parentTaskId !== null && askerAgentId !== null) {
    await dispatchQueuedInputAfterCommit(db, { agentId: askerAgentId, armed: null });
  }
  if (!claim.replayed) {
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: opts.taskId,
      signals: [{ tag: "todoChanged" }, { tag: "userQuestionChanged" }],
    });
  }

  return { ok: true };
}

/**
 * Close all open user-target question todos on a task with a sentinel resolution.
 * Called when a plan action supersedes any pending ask_user question.
 * Does NOT deliver any PTY message to the coordinator.
 */
export async function closeSupersededUserQuestions(
  db: AppDb,
  taskId: string,
  resolution: string,
  authority?: SessionAuthority,
): Promise<void> {
  const result = await withNotificationPublicationTransaction(db, async (tx) => {
    if (authority) await authority.assertHeld(tx);
    const open = await tx
      .select({ id: todos.id, completedAt: todos.completedAt, resolution: todos.resolution })
      .from(todos)
      .where(
        and(
          eq(todos.taskId, taskId),
          eq(todos.kind, "question"),
          eq(todos.targetType, "user"),
          eq(todos.completed, false),
        ),
      )
      .orderBy(asc(todos.id));
    if (open.length === 0) return null;
    const openIds = open.map((r) => r.id);
    const completedAt = new Date();
    const payloadHash = hashTaskStatePayload({ openIds, resolution });
    const transition = await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId,
        commandId: `supersede-user-questions:${payloadHash}`,
        outboxBearing: true,
        kind: "recompute_projections",
        ingress: "browser",
        payloadHash,
      },
      serializeProjectionMutationInput({
        ownerMutations: open.map((question) => ({
          ownerKind: "todo" as const,
          ownerId: question.id,
          expected: {
            completed: false,
            completedAt: question.completedAt,
            resolution: question.resolution,
          },
          changes: { completed: true, completedAt, resolution },
        })),
      }),
    );

    return { openIds, transition };
  });
  if (result === null) return;

  await publishCommittedTaskMutationWithoutPreImage(
    db,
    {
      taskId,
      signals: [{ tag: "userQuestionChanged" }, { tag: "todoChanged" }],
    },
    authority,
  );
}

/**
 * Who is answering. Explicit, and required, because the human allowlist below
 * cannot be recovered from the todo: the very todos a human may not answer are
 * ones an AGENT legitimately answers through `answer_question`, so the todo's
 * shape says nothing about whether this particular call is allowed. A new
 * entrypoint has to state which it is rather than inherit a default.
 *
 *   * `user`   — a human acting through the web (`answerQuestionAsUser`).
 *                Allowlisted.
 *   * `agent`  — an agent's own `answer_question` MCP call.
 *   * `system` — a server-derived answer with no external caller at all: the
 *                goal-bridge propagating a goalie's answer down into the child
 *                todo it mirrors. Every argument is computed from rows the
 *                control plane already owns.
 */
export type AnswerQuestionCaller = "user" | "agent" | "system";

/**
 * Provenance as a caller is able to state it.
 *
 * The unc browser path indicates human provenance without supplying a clock.
 * Its command is idempotent by `commandId`, and the replay identity the kernel
 * compares hashes the pending-input payload — which is the delivered line, ISO
 * stamp and all. A clock read per call therefore makes an exact replay of one
 * human action look like a different intent, and the browser retries: a dropped
 * response, a reloaded tab. `answerQuestionCore` derives the instant instead,
 * from the todo's own `completedAt`, which is written once by the first attempt
 * and read back by every replay.
 */
export type AnswerProvenanceInput =
  | InputProvenance
  /** No caller-owned clock. `answerQuestionCore` supplies one that survives a replay. */
  | { atMs?: undefined };

/** Selecting an agent-authored choice is not authored prose and cannot ping people. */
function authoredQuestionAnswers(
  question: Pick<typeof todos.$inferSelect, "questions" | "choices">,
  answers: readonly string[],
): string[] {
  return answers.filter((answer, index) => {
    const choices = question.questions?.[index]?.choices ?? (index === 0 ? question.choices : null);
    return !choices?.includes(answer);
  });
}

/** The child on the other end of a goal-side mirror's answer, as its transcript names it. */
async function childAnswerRecipient(
  tx: Tx,
  childTaskId: string | null,
  parentProjectId: string,
): Promise<{ label: string; peerProjectId?: string }> {
  const [child] = childTaskId
    ? await tx
        .select({ number: tasks.number, projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, childTaskId))
        .limit(1)
    : [];
  if (!child) throw new Error("goal answer recipient task not found");
  return {
    label: formatChildPeerLabel(child.number),
    ...linkedPeerProject(child.projectId, parentProjectId),
  };
}

export interface CrossTaskAnswerTranscript {
  kind: "question_answered" | "cross_task_answer";
  senderLabel: string;
  body: string;
  /** `cross_task_answer` only: the answering child's linked project. */
  peerProjectId?: string;
}

export async function answerQuestionCore(
  db: AppDb,
  opts: {
    todoId: string;
    childAdmissionId?: string;
    projectId?: string;
    /** Advisory only; the answer transaction locks and compares the current question. */
    advisoryQuestion?: QuestionWithGoal;
    onCommittedCounterReset?: (agentId: number | null, outcome: CommandOutcome) => void;
    answers: string[];
    senderWire: string;
    senderAgentId: number | null;
    taskId: string;
    caller: AnswerQuestionCaller;
    /**
     * The unc user answering, when a human is. Recorded on the todo, because
     * `resolution` cannot identify a person — see `todos.answeredByUserId`.
     */
    senderUserId?: string;
    /**
     * Human UI attribution and time — delivered to the asking
     * agent as part of the answer line, never recorded in `resolution`.
     *
     * A caller states the instant only when it owns a real one that outlives the
     * request. The browser question path must not read a clock per call — see
     * `AnswerProvenanceInput`.
     */
    provenance?: AnswerProvenanceInput;
    /** Test seam — Slack answers post through the injected client. */
    clientFactory?: SlackClientFactory;
    browserAction?: ValidatedBrowserQuestionAction;
    afterSlackClaimBeforeDispatch?: () => void | Promise<void>;
    /** The answer commit also publishes the user-question list. */
    publishUserQuestionChanged?: boolean;
    /** Browser answers route agent mentions like task chat. */
    mentionRoute?: TextMentionRoute;
    /**
     * The `documentAccess.version` of the access request the browser rendered.
     * Required for a `request_document_access` question: a merge keeps one
     * question, so nothing else tells an answer to an older document list apart.
     */
    expectedDocumentAccessVersion?: number;
    expectedChannelAttachmentVersion?: number;
    attachChannelRefs?: string[];
    /**
     * The asker is a coordinator of another task than the answerer (an
     * `ask_child` source answered from its child): its answer input revives a
     * finally stopped asker instead of being dropped.
     */
    bridgeAsker?: boolean;
    /**
     * The answer crosses between a parent and a child task: the asker's
     * transcript row names the answering coordinator by its cross-task label
     * and shows the reply as authored. The delivered line and the stored
     * resolution keep `senderWire`.
     */
    crossTaskTranscript?: CrossTaskAnswerTranscript;
    collabAnswerSession?: ResolvedMcpSession;
    committedCollabAnswer?: CommittedCollabAnswer;
  },
): Promise<{ ok: true; sourceUnavailable?: boolean }> {
  const t = opts.advisoryQuestion ?? (await readQuestionWithGoal(db, opts.todoId));
  if (t?.taskId !== opts.taskId || t.id !== opts.todoId) throw new McpToolError("todo not found");
  if (t.kind !== "question") {
    throw new McpToolError("answer_question is only valid for kind=question todos");
  }
  if (t.completed && !opts.browserAction?.replay) {
    if (opts.browserAction !== undefined)
      throw new BrowserQuestionActionConflictError(
        `Question ${t.id} is already answered or dismissed`,
      );
    throw new McpToolError("todo already completed");
  }

  // The authoritative placement of the human allowlist: any web entrypoint that
  // reaches this function is covered by it whether or not its author knew.
  if (opts.caller === "user") assertUserMayAnswer(t);

  const selectedChannelRefs = [...new Set(opts.attachChannelRefs ?? [])];
  let preparedChannelAttachments: { ref: string; prepared: PreparedForgeItemAttachment }[] = [];
  if (t.channelAttachment && !opts.browserAction?.replay) {
    if (!opts.browserAction || !opts.senderUserId || opts.caller !== "user")
      throw new McpToolError("channel_attachment_requires_browser");
    const { task } = await getTaskForUser(db, opts.senderUserId, opts.taskId);
    if (
      task.projectId !== t.questionProjectId ||
      (opts.projectId && opts.projectId !== task.projectId)
    )
      throw new BrowserQuestionActionConflictError("channel_attachment_target_changed");
    const request = t.channelAttachment;
    if (request.version !== opts.expectedChannelAttachmentVersion)
      throw new BrowserQuestionActionConflictError("channel_attachment_version_changed");
    preparedChannelAttachments = await Promise.all(
      selectedChannelRefs.map(async (ref) => {
        const item = request.items.find((item) => item.ref === ref);
        if (!item)
          throw new BrowserQuestionActionConflictError("channel_attachment_target_changed");
        return {
          ref,
          prepared: await prepareForgeItemAttachment(db, {
            projectId: task.projectId,
            taskId: task.id,
            ref: `${item.targetKind}/${item.number}`,
            expectedTarget: item,
          }),
        };
      }),
    );
  } else if (
    !t.channelAttachment &&
    (opts.attachChannelRefs !== undefined || opts.expectedChannelAttachmentVersion !== undefined)
  ) {
    throw new BrowserQuestionActionConflictError("channel_attachment_target_changed");
  }

  const parentSeq = await lookupParentSeq(db, t.parentTodoId);

  const questions = t.questions?.map((question) => question.content) ?? [];
  const answered = matchQuestionAnswers(questions, opts.answers);
  if (!answered) {
    throw new McpToolError(
      questions.length > 1
        ? `answers length (${String(opts.answers.length)}) does not match questions length (${String(questions.length)})`
        : "an answer is required",
    );
  }
  // ONE instant per command, not one per call.
  //
  // Null on the first attempt and set on every replay, so both frame the same
  // line — and the line is hashed into the browser command's replay identity.
  // It is also the todo's own completion stamp, written a few statements below
  // from this same value; the two uses agree because on this path the human's
  // answer IS what completes the todo, in this request, on this clock.
  const completedAt = t.completedAt ?? new Date();
  const provenance =
    opts.provenance === undefined || opts.provenance.atMs !== undefined
      ? opts.provenance
      : { atMs: completedAt.getTime() };
  const { deliveryLine, resolution } = buildAnswerPayload(
    t.seq,
    answered,
    opts.senderWire,
    parentSeq,
    provenance,
  );

  const askerAgentId = t.createdByAgentId;
  const browserAction = opts.browserAction;
  if (browserAction) {
    const commandId = browserAction.command.commandId;
    // Assigned per transaction attempt: only the committed one publishes.
    let attachments = emptyHumanTextAttachments();
    let channelProofs: ManualHumanAttachmentProof[] = [];
    const claimed = await commitOptionalTaskCardMutation<{
      fresh: boolean;
      admissionEventId: string | undefined;
      systemInputEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
      resetEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
      pendingInputId: string | undefined;
      shouldDrain: boolean;
      sourceUnavailable: boolean;
    }>(
      db,
      {
        taskId: opts.taskId,
        projectId: opts.projectId,
        writerKind: "question",
        beforeTaskLock: async (tx) => {
          if (
            opts.senderUserId &&
            !(await browserQuestionCommandCommitted(tx, opts.taskId, null, commandId))
          ) {
            const userId = opts.senderUserId;
            await prepareHumanTextReferencesInTransaction(
              tx,
              {
                userId,
                taskId: opts.taskId,
                markdown: authoredQuestionAnswers(t, opts.answers).join("\n"),
              },
              {
                beforeTaskOwners: enterQuestionParentBeforeRefOwners(tx, t),
                async acquireProviderAuthority() {
                  channelProofs = await acquireForgeAttachmentAuthorities(
                    tx,
                    preparedChannelAttachments.map(({ prepared }) => prepared),
                    userId,
                  );
                },
              },
            );
          } else await acquireGoalChildEntry(tx, opts.taskId, t.parentTaskId);
        },
        // Either the answer completes the question or a Slack claim parks it in
        // `pendingAnswer`; both move the question set, and the Slack branch also
        // arms a delivery effect.
        entitySources: ["todos.questions", "task_effects"],
        signals: [
          { tag: "todoChanged" },
          { tag: "taskChanged" },
          ...(opts.publishUserQuestionChanged ? [{ tag: "userQuestionChanged" as const }] : []),
        ],
      },
      async (tx) => {
        markOutboxBearingTx(tx);
        attachments = emptyHumanTextAttachments();
        const owners = OwnerContext.bound(tx) ?? OwnerContext.open(tx);
        const taskOwner = await lockTaskOwner(tx, owners, opts.taskId, "no_key_update");
        if (!taskOwner)
          throw new BrowserQuestionActionConflictError(`Task ${opts.taskId} no longer exists`);
        const accountId = normalWorkProjectAccount(tx, taskOwner.projectId);
        if (accountId)
          seedTaskOwnerForPublication(tx, opts.taskId, {
            projectId: taskOwner.projectId,
            accountId,
          });
        const stateRow = await lockTaskStateOwner(tx, owners, opts.taskId, "update");
        const asker =
          askerAgentId === null ? null : await lockAgentOwner(tx, owners, askerAgentId, "update");
        if (asker && asker.taskId !== opts.taskId)
          throw new BrowserQuestionActionConflictError(
            `The agent that asked question ${t.id} (${asker.id}) moved to task ${asker.taskId}`,
          );
        if (askerAgentId !== null && !asker)
          throw new BrowserQuestionActionConflictError(
            `The agent that asked question ${t.id} (${askerAgentId}) is no longer on task ${opts.taskId}`,
          );
        const [question] = await tx
          .select({
            ...getColumns(todos),
            currentParentTaskId: sql<
              string | null
            >`(select parent_task_id from tasks where id = ${opts.taskId})`,
          })
          .from(todos)
          .where(and(eq(todos.id, opts.todoId), eq(todos.taskId, opts.taskId)))
          .for("update")
          .limit(1);
        if (
          question &&
          (await browserQuestionCommandCommitted(
            tx,
            opts.taskId,
            question.pendingAnswer,
            commandId,
          ))
        ) {
          if (question.currentParentTaskId !== t.parentTaskId)
            throw questionParentMovedError(
              question.id,
              t.parentTaskId,
              question.currentParentTaskId,
            );
          await settleCompletedGoalQuestion(tx, question, t.parentTaskId);
          return {
            changed: false,
            value: {
              fresh: false,
              admissionEventId: undefined,
              systemInputEvent: undefined,
              resetEvent: undefined,
              pendingInputId: undefined,
              shouldDrain: false,
              sourceUnavailable: false,
            },
          };
        }
        if (!stateRow) {
          throw new BrowserQuestionActionConflictError(
            `Task ${opts.taskId} has no lifecycle state`,
          );
        }
        if (!question) {
          throw new BrowserQuestionActionConflictError(
            `Question ${opts.todoId} not found on task ${opts.taskId}`,
          );
        }
        // Covers completion, kind, target type, pending answer and action owner.
        const unavailable = browserQuestionActionUnavailableReason(
          taskLifecycleStateFromRow(stateRow),
          question,
          browserAction.command.action,
        );
        if (unavailable !== null) throw new BrowserQuestionActionConflictError(unavailable);
        const channelNotices: string[] = [];
        const alreadyAttached: { ref: string; channelId: string }[] = [];
        const notSelected: string[] = [];
        if (question.channelAttachment !== null) {
          if (question.channelAttachment.version !== opts.expectedChannelAttachmentVersion)
            throw new BrowserQuestionActionConflictError("channel_attachment_version_changed");
          if (
            !opts.senderUserId ||
            preparedChannelAttachments.length !== selectedChannelRefs.length
          )
            throw new BrowserQuestionActionConflictError("channel_attachment_target_changed");
          for (const { ref, prepared } of preparedChannelAttachments) {
            const stored = question.channelAttachment.items.find((item) => item.ref === ref);
            if (
              !stored ||
              stored.provider !== prepared.frozen.provider ||
              !sameForgeItemIntent(stored, prepared.coordinates)
            )
              throw new BrowserQuestionActionConflictError("channel_attachment_target_changed");
          }
          for (const [index, { ref, prepared }] of preparedChannelAttachments.entries()) {
            const proof = channelProofs[index];
            if (!proof) throw new Error("manual_attachment_proof_missing");
            const attached = await writeForgeItemAttachment(tx, prepared, proof, {
              taskId: opts.taskId,
              via: "request",
            });
            if (attached.created) channelNotices.push(attached.notice);
            else alreadyAttached.push({ ref, channelId: attached.channelId });
          }
          for (const item of question.channelAttachment.items) {
            if (!selectedChannelRefs.includes(item.ref)) notSelected.push(item.ref);
          }
        } else if (t.channelAttachment !== null) {
          throw new BrowserQuestionActionConflictError("channel_attachment_target_changed");
        }
        // The answer was built and checked against `t`. An `ask_user` merge
        // that appended questions since then makes it an answer to a list
        // the user never saw in full.
        if (JSON.stringify(question.questions) !== JSON.stringify(t.questions)) {
          throw new BrowserQuestionActionConflictError(
            `The agent changed question ${question.id} since you opened it (${String(question.questions?.length ?? 0)} items now, ${String(t.questions?.length ?? 0)} answered); reload it`,
          );
        }
        if (
          question.documentAccess !== null &&
          opts.expectedDocumentAccessVersion !== question.documentAccess.version
        ) {
          throw new BrowserQuestionActionConflictError(
            `The agent added to access request #${String(question.seq)} since you opened it; reload it`,
          );
        }

        if (opts.senderUserId) {
          attachments = await attachHumanTextReferencesInTransaction(
            tx,
            {
              userId: opts.senderUserId,
              taskId: opts.taskId,
              markdown: authoredQuestionAnswers(question, opts.answers).join("\n"),
            },
            question.documentAccess === null
              ? { deferNotices: true }
              : {
                  deferNotices: true,
                  upgradeReadToEditDocumentIds: new Set(
                    question.documentAccess.documents.map((document) => document.documentId),
                  ),
                },
          );
        }
        const [updated] = await tx
          .update(todos)
          .set({
            completed: true,
            completedAt,
            resolution,
            ...(opts.senderUserId ? { answeredByUserId: opts.senderUserId } : {}),
          })
          .where(
            and(eq(todos.id, question.id), eq(todos.completed, false), isNull(todos.pendingAnswer)),
          )
          .returning({ id: todos.id });
        if (!updated)
          throw new BrowserQuestionActionConflictError(
            `Question ${question.id} was answered, dismissed or claimed by another command meanwhile`,
          );
        if (question.currentParentTaskId !== t.parentTaskId)
          throw questionParentMovedError(question.id, t.parentTaskId, question.currentParentTaskId);
        await settleCompletedGoalQuestion(tx, question, t.parentTaskId);
        const admission = await insertTaskEventRowIfAbsent(tx, {
          taskId: opts.taskId,
          agentId: null,
          eventType: "UserQuestionDecisionAdmitted",
          source: "user",
          dedupeKey: `browser-question:${commandId}`,
          payload: {
            type: "UserQuestionDecisionAdmitted",
            todoId: opts.todoId,
            todoSeq: t.seq,
            decision: "answer",
            ...(question.channelAttachment
              ? {
                  channelAttachment: {
                    refs: selectedChannelRefs,
                    version: question.channelAttachment.version,
                  },
                }
              : {}),
            drawn: askerAgentId !== null && asker !== null,
            command: browserCommandMetadata(commandId) ?? {
              actorId: opts.senderUserId ?? "",
              requestHash: hashTaskStatePayload({
                action: browserAction.command.action,
                answers: opts.answers,
                attachChannelRefs: opts.attachChannelRefs,
                expectedChannelAttachmentVersion: opts.expectedChannelAttachmentVersion,
              }),
            },
          },
        });
        if (!admission.inserted)
          throw new BrowserQuestionActionConflictError("Question command already admitted");
        if (opts.senderUserId)
          await recordHumanTaskAction(tx, {
            taskId: opts.taskId,
            userId: opts.senderUserId,
            task: { id: t.taskId, createdBy: t.questionCreatorUserId },
            mentionSource: { markdown: authoredQuestionAnswers(question, opts.answers) },
          });
        if (opts.mentionRoute && opts.senderUserId)
          await admitAndArmTextMentions(tx, {
            taskId: opts.taskId,
            cycle: stateRow.cycle,
            eventId: admission.row.id,
            commandId,
            userId: opts.senderUserId,
            route: opts.mentionRoute,
            surface: "question_answer",
            validation: "route",
          });

        collectNotificationPublicationKeys(
          tx,
          await resolveNotificationSubjects(tx, [`todo:${question.id}`]),
        );

        let systemInputEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
        let resetEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
        let pendingInputId: string | undefined;
        let shouldDrain = false;
        if (askerAgentId !== null && asker) {
          resetEvent = await resetCounterForUserActionInTransaction(tx, asker, {
            commandId,
            owners,
          });
          const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
            tx,
            attachments,
            answerDeliveryCitations(askerAgentId, { ...t, resolution }, deliveryLine),
          );
          const queued = await insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: opts.taskId,
              targetAgentId: askerAgentId,
              payload: question.channelAttachment
                ? `${deliveryLine}\n\n${formatChannelAttachmentReply({ attachedNotices: channelNotices, alreadyAttached, notSelected })}`
                : deliveryLine,
              kind: "question_answered",
              refId: opts.todoId,
              notificationId: `browser-question:${commandId}`,
              coveredAttachmentNotices,
            },
            {
              emit: {
                kind: "question_answered",
                commandId,
                sender: {
                  agentId: opts.senderAgentId,
                  wire: opts.senderWire,
                  userId: opts.senderUserId,
                },
                todoSeq: t.seq,
                body: resolution,
              },
            },
            { owners },
          );
          systemInputEvent = queued.event;
          pendingInputId = queued.row?.id;
        } else {
          await reserveHumanTextAttachmentNoticesInTransaction(tx, attachments);
        }
        shouldDrain = askerAgentId !== null;

        const source = { sourceUnavailable: false };
        return {
          changed: true,
          value: {
            fresh: true,
            admissionEventId: admission.row.id,
            systemInputEvent,
            resetEvent,
            pendingInputId,
            shouldDrain,
            sourceUnavailable: source.sourceUnavailable,
          },
        };
      },
    ).then((settled) => settled.value);
    if (!claimed.fresh) return { ok: true };
    opts.onCommittedCounterReset?.(askerAgentId, {
      kind: "answerUserQuestion",
      commandId,
      replayed: false,
      committedVersion: null,
      state: "accepted",
      eventId: claimed.systemInputEvent?.id ?? claimed.admissionEventId,
      settleBy: claimed.systemInputEvent ? "event" : "slice",
    });
    await publishHumanTextAttachments(db, attachments);
    if (claimed.systemInputEvent) await publishInsertedTaskEvent(db, claimed.systemInputEvent);
    if (claimed.resetEvent) await publishInsertedTaskEvent(db, claimed.resetEvent);
    runAfterCommit(db, "browser question delivery", async (db) => {
      if (claimed.pendingInputId) {
        await ensureAgentRunningForPendingInput(db, claimed.pendingInputId);
      }
    });
    return { ok: true, sourceUnavailable: claimed.sourceUnavailable };
  }

  const committed = await withQuestionCompletion(db, opts.taskId, t.parentTaskId, async (tx) => {
    const collabAnswer = opts.collabAnswerSession
      ? await prepareChildQuestionAnswerRefsInTransaction(
          tx,
          opts.collabAnswerSession,
          t.id,
          opts.answers,
        )
      : null;
    const admissionId = opts.childAdmissionId ?? t.childAdmissionId;
    const permission = await childInputAdmission(tx, {
      taskId: opts.taskId,
      notificationId: admissionId
        ? childAdmissionMarker(admissionId, `answer-question:${opts.todoId}`).dedupeKey
        : null,
    });
    await lockLinkedChildInputParent(tx, permission);
    if (!(await linkedChildInputAllowed(tx, permission))) throw new LinkedChildInputRefusedError();
    await acquireGoalChildEntry(tx, opts.taskId, t.parentTaskId);
    return commitLocalQuestionAnswerInTransaction(tx, opts, t, {
      deliveryLine,
      resolution,
      completedAt,
      collabAnswer,
    });
  });
  await publishQuestionAnswerPostcommit(db, committed.postcommit);
  return committed.outcome;
}

export type QuestionAnswerPostcommit = ((db: AppDb) => Promise<void>)[];
export async function publishQuestionAnswerPostcommit(
  db: AppDb,
  collectors: QuestionAnswerPostcommit,
): Promise<void> {
  for (const publish of collectors) await publish(db);
}
type LocalAnswerOptions = Pick<
  Parameters<typeof answerQuestionCore>[1],
  | "taskId"
  | "todoId"
  | "answers"
  | "senderWire"
  | "senderAgentId"
  | "senderUserId"
  | "caller"
  | "publishUserQuestionChanged"
  | "childAdmissionId"
  | "bridgeAsker"
  | "crossTaskTranscript"
  | "committedCollabAnswer"
  | "collabAnswerSession"
>;

function questionRevision(
  question: Pick<typeof todos.$inferSelect, "questions" | "content" | "choices">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([question.questions, question.content, question.choices]))
    .digest("hex");
}

async function commitLocalQuestionAnswerInTransaction(
  tx: Tx,
  opts: LocalAnswerOptions,
  t: typeof todos.$inferSelect,
  prepared: {
    deliveryLine: string;
    resolution: string;
    completedAt: Date;
    collabAnswer?: CollabQuestionAnswerPrefix | null;
  },
  clearPending = false,
) {
  markOutboxBearingTx(tx);
  const { deliveryLine, resolution, completedAt } = prepared;
  const admissionId = opts.childAdmissionId ?? t.childAdmissionId;
  const linkedMarker = admissionId
    ? childAdmissionMarker(admissionId, `answer-question:${opts.todoId}`)
    : null;
  markTaskOwnerAcquisition(tx, opts.taskId);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, opts.taskId)).for(TASK_ROW_LOCK);
  if (!task) throw new McpToolError("task not found");
  assertGoalChildEntry(tx, opts.taskId, task.parentTaskId);
  await tx.select().from(taskStates).where(eq(taskStates.taskId, opts.taskId)).for("update");
  if (t.createdByAgentId !== null)
    await tx.select().from(agents).where(eq(agents.id, t.createdByAgentId)).for("update");
  const [current] = await tx
    .select()
    .from(todos)
    .where(and(eq(todos.id, t.id), eq(todos.taskId, opts.taskId)))
    .for("update");
  // A concurrent mirror may establish the backlink on this open source.
  // Complete the exact source and settle the reciprocal link from the locked row.
  if (
    !current ||
    current.completed ||
    current.targetType !== t.targetType ||
    current.createdByAgentId !== t.createdByAgentId ||
    (t.targetType !== "user" && current.linkedTodoId !== t.linkedTodoId) ||
    current.childAdmissionId !== t.childAdmissionId ||
    questionRevision(current) !== questionRevision(t) ||
    JSON.stringify(current.pendingAnswer) !== JSON.stringify(t.pendingAnswer)
  )
    throw new TaskOwnerMutationConflictError(
      {
        ownerKind: "todo",
        ownerId: t.id,
        expected: { completed: false, questions: t.questions, pendingAnswer: t.pendingAnswer },
        changes: {
          completed: true,
          questions: t.questions,
          pendingAnswer: clearPending ? null : t.pendingAnswer,
        },
      },
      opts.taskId,
    );
  const askerAgentId = t.createdByAgentId;

  // A linked agent-target question is one half of a cross-task pair. Its
  // counterpart says which way the answer travels: a user-target child
  // question it mirrors (goal answer propagation), or the parent's own
  // `ask_child` question it was asked through (parent answer propagation).
  const [linked] =
    t.targetType === "agent" && t.linkedTodoId != null
      ? await tx
          .select({
            taskId: todos.taskId,
            targetType: todos.targetType,
            createdByAgentId: todos.createdByAgentId,
          })
          .from(todos)
          .where(eq(todos.id, t.linkedTodoId))
          .limit(1)
      : [];
  const acceptedCollab = prepared.collabAnswer;
  const collabMirror =
    opts.collabAnswerSession !== undefined &&
    linked?.targetType === "user" &&
    t.linkedTodoId !== null;
  const documentRecipientTaskId = acceptedCollab
    ? await lockGoalAnswerRecipient(tx, current)
    : null;
  let admission: Awaited<ReturnType<typeof validateParentAgentTaskRefsInTransaction>>;
  let collabRecipient: CommittedCollabAnswer["recipient"] | undefined;
  if (collabMirror && documentRecipientTaskId !== null && acceptedCollab) {
    const witness = acceptedCollab.witness;
    if (
      documentRecipientTaskId !== witness.childTaskId ||
      current.linkedTodoId !== witness.childTodoId ||
      current.childAdmissionId !== witness.childAdmissionId ||
      parentAgentTaskCitationsChanged(acceptedCollab.refs, opts.answers)
    )
      throw new McpToolError("mirrored answer changed; retry");
    const permission = await childInputAdmission(tx, {
      taskId: task.id,
      sourceChildTaskId: documentRecipientTaskId,
      notificationId: witness.childAdmissionId
        ? childAdmissionMarker(witness.childAdmissionId, "answer-question").dedupeKey
        : null,
    });
    if (
      (permission?.admissionId ?? null) === witness.childAdmissionId &&
      (await linkedChildInputAllowed(tx, permission))
    ) {
      admission = await validateParentAgentTaskRefsInTransaction(
        tx,
        acceptedCollab.refs,
        documentRecipientTaskId,
      );
      collabRecipient = witness;
    }
  }
  if (opts.committedCollabAnswer)
    await verifyCommittedCollabAnswerInTransaction(tx, current, opts.committedCollabAnswer);
  const goalAnswerEffect =
    linked?.targetType === "user" && t.linkedTodoId != null && (!collabMirror || collabRecipient)
      ? goalAnswerPropagationIntent({
          goalTaskId: t.taskId,
          goalieTodoId: t.id,
          childTodoId: t.linkedTodoId,
          answers: opts.answers,
          ...(collabRecipient
            ? {
                collab: {
                  recipient: collabRecipient,
                  localWireframeSkips: (admission?.preparedWireframeCitations ?? [])
                    .filter((proof) => proof.target === null)
                    .map((proof) => proof.value),
                },
              }
            : {}),
        })
      : null;
  const parentAnswerEffect =
    linked?.targetType === "agent" &&
    linked.createdByAgentId !== null &&
    linked.taskId === task.parentTaskId &&
    t.linkedTodoId != null
      ? parentAnswerPropagationIntent({
          childTaskId: t.taskId,
          mirrorTodoId: t.id,
          sourceTodoId: t.linkedTodoId,
          answers: opts.answers,
        })
      : null;

  const claim = await (async () => {
    // Conditional claim: an agent retirement may cancel the question after the
    // render. Browser delivery has not started yet, so a losing owner CAS rolls
    // back its reservation, event and transition together.
    // `questions` rides along unchanged so the CAS also fails when an
    // `ask_user` merge appended questions after `t` was read.
    const expected = {
      completed: false,
      pendingAnswer: t.pendingAnswer,
      completedAt: t.completedAt,
      resolution: t.resolution,
      questions: t.questions,
      ...(opts.senderUserId != null ? { answeredByUserId: t.answeredByUserId } : {}),
    };
    const changes = {
      completed: true,
      pendingAnswer: clearPending ? null : t.pendingAnswer,
      completedAt,
      resolution,
      questions: t.questions,
      ...(opts.senderUserId != null ? { answeredByUserId: opts.senderUserId } : {}),
    };
    const ownerMutations: TaskOwnerMutation[] = [
      { ownerKind: "todo", ownerId: opts.todoId, expected, changes },
    ];
    const citationActor =
      opts.caller === "user"
        ? opts.senderUserId
          ? ({ kind: "human", userId: opts.senderUserId } as const)
          : null
        : ({ kind: "agent" } as const);
    if (citationActor && !collabMirror && !opts.committedCollabAnswer) {
      await associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        markdown: opts.answers.join("\n"),
        taskId: opts.taskId,
        actor: citationActor,
      });
    }
    let systemInputEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
    let pendingInputId: string | undefined;
    let bridgeReservation: BridgeInputReservation | undefined;
    let outboundEvent: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
    if (askerAgentId !== null) {
      const notificationId = linkedMarker?.dedupeKey ?? `answer-question:${opts.todoId}`;
      const crossTask = opts.crossTaskTranscript;
      const transcript = {
        emit: {
          // Published below, after the todo publication adopts the claim's version.
          publication: "caller" as const,
          ...(linkedMarker ?? {}),
          kind: crossTask?.kind ?? "question_answered",
          sender: {
            agentId: opts.senderAgentId,
            wire: crossTask?.senderLabel ?? opts.senderWire,
            userId: opts.senderUserId,
          },
          todoSeq: t.seq,
          body: crossTask?.body ?? resolution,
          ...(crossTask?.peerProjectId === undefined
            ? {}
            : { peerProjectId: crossTask.peerProjectId }),
        },
      };
      if (opts.bridgeAsker === true) {
        // The asker is a coordinator of another task than the answerer's: a
        // finally stopped asker is revived here instead of dropping the answer.
        bridgeReservation = await reserveBridgeInputInTransaction(
          tx,
          {
            taskId: opts.taskId,
            targetAgentId: askerAgentId,
            payload: deliveryLine,
            interruptAfterInput: false,
            kind: "question_answered",
            refId: opts.todoId,
            notificationId,
          },
          transcript,
        );
        systemInputEvent = bridgeReservation.inputEvent;
      } else {
        const queued = await insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: opts.taskId,
            targetAgentId: askerAgentId,
            payload: deliveryLine,
            kind: "question_answered",
            refId: opts.todoId,
            notificationId,
          },
          transcript,
        );
        systemInputEvent = queued.event;
        pendingInputId = queued.row?.id;
      }
    } else if (parentAnswerEffect !== null || goalAnswerEffect !== null) {
      // A mirror has no local asker: its answer travels to the other task, so
      // the answerer's own transcript records it here, with the act.
      const recipient =
        parentAnswerEffect !== null
          ? { label: PARENT_PEER_LABEL }
          : await childAnswerRecipient(tx, linked?.taskId ?? null, task.projectId);
      const identity = `cross-task-answer:${opts.todoId}`;
      const marker = admissionId ? childAdmissionMarker(admissionId, identity) : null;
      const recorded = await insertTaskEventRowIfAbsent(tx, {
        taskId: opts.taskId,
        agentId: null,
        eventType: "SystemInput",
        source: "system",
        publication: "caller",
        dedupeKey: marker?.dedupeKey ?? identity,
        payload: buildSystemInputPayload({
          kind: "cross_task_answer",
          ...(marker ? { data: marker.data } : {}),
          text: deliveryLine,
          sender: {
            agentId: opts.senderAgentId,
            wire: opts.senderWire,
            userId: opts.senderUserId,
          },
          todoSeq: t.seq,
          body: opts.answers.join("\n\n"),
          recipientWire: recipient.label,
          ...(recipient.peerProjectId === undefined
            ? {}
            : { peerProjectId: recipient.peerProjectId }),
        }),
      });
      if (recorded.inserted) outboundEvent = recorded.row;
    }
    const result = await mutateTaskPresentationInTransaction(
      tx,
      {
        taskId: opts.taskId,
        commandId: `answer-question:${opts.todoId}`,
        outboxBearing: true,
        kind: "recompute_projections",
        ingress: opts.caller === "agent" ? "mcp_agent" : "browser",
        payloadHash: hashTaskStatePayload({ todoId: opts.todoId, resolution }),
        onApplied: async (ownerTx) => {
          if (opts.senderUserId)
            await recordHumanTaskAction(ownerTx, {
              taskId: opts.taskId,
              userId: opts.senderUserId,
              task,
              mentionSource: { markdown: authoredQuestionAnswers(current, opts.answers) },
            });
        },
      },
      serializeProjectionMutationInput({
        ownerMutations,
        effects: [goalAnswerEffect, parentAnswerEffect].filter((effect) => effect !== null),
      }),
    );
    if (!result.replayed) {
      await settleCompletedGoalQuestion(tx, current, task.parentTaskId);
    }
    const documentGrants =
      !result.replayed && goalAnswerEffect !== null && documentRecipientTaskId !== null
        ? await applyParentAgentTaskRefsInTransaction(tx, admission)
        : null;
    const source = { sourceUnavailable: false };
    return {
      documentGrants,
      transition: result,
      systemInputEvent,
      outboundEvent,
      pendingInputId,
      bridgeReservation,
      sourceUnavailable: source.sourceUnavailable,
    };
  })();
  // The claim transaction allocated one task version. The first publication
  // after commit adopts it and names its lazy slices, so the todo publication
  // runs before the SystemInput event's `taskChanged` one.
  const publishAnswer = async (db: AppDb) => {
    if (claim.transition.replayed) return;
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: opts.taskId,
      signals: [{ tag: "todoChanged" }],
    });
    const event = claim.systemInputEvent;
    if (event !== undefined) {
      // In a commit group the todo frame and card coalesce into the task's
      // tail; the transcript follows them as the next tail.
      const queued = appendPublicationTail(
        `question-answer-transcript:${event.id}`,
        () => ({}),
        () => undefined,
        async () => {
          await publishInsertedTaskEvent(db, event);
        },
      );
      if (!queued) await publishInsertedTaskEvent(db, event);
    }
    if (claim.outboundEvent !== undefined) await publishInsertedTaskEvent(db, claim.outboundEvent);
    if (opts.publishUserQuestionChanged) {
      await publishCommittedTaskMutationWithoutPreImage(db, {
        taskId: opts.taskId,
        signals: [{ tag: "userQuestionChanged" }],
      });
    }
  };
  // Inside a collected root commit the answer publishes in that commit's group.
  const collected = collectPostcommitPublication(
    tx,
    `task-entity:${opts.taskId}:zz-publish:question-answer:${opts.todoId}`,
    publishAnswer,
  );
  const postcommit: QuestionAnswerPostcommit = [
    async (db) => {
      if (!collected) await publishAnswer(db);
      await publishParentAgentDocumentGrants(db, claim.documentGrants);
      // Under the MCP fence `db` is the open transaction: the helper queues the
      // drain for the fence, which wakes or sends after commit.
      const bridgeReservation = claim.bridgeReservation;
      if (bridgeReservation !== undefined) {
        runAfterCommit(db, "bridge answer delivery", (root) =>
          deliverBridgeInput(root, bridgeReservation, { publishInputEvent: false }),
        );
      } else if (askerAgentId !== null) {
        await dispatchQueuedInputAfterCommit(db, { agentId: askerAgentId, armed: null });
      }

      if (goalAnswerEffect !== null) {
        runAfterCommit(db, "goal answer propagation", (root) =>
          dispatchGoalAnswerPropagation(root, t.taskId, t.id),
        );
      }
      if (parentAnswerEffect !== null) {
        runAfterCommit(db, "parent answer propagation", (root) =>
          dispatchParentAnswerPropagation(root, t.taskId, t.id),
        );
      }
    },
  ];
  return { outcome: { ok: true as const, sourceUnavailable: claim.sourceUnavailable }, postcommit };
}

async function lookupParentSeq(db: AppDb, parentTodoId: string | null): Promise<number | null> {
  if (parentTodoId == null) return null;
  const rows = await db
    .select({ seq: todos.seq })
    .from(todos)
    .where(eq(todos.id, parentTodoId))
    .limit(1);
  return rows[0]?.seq ?? null;
}

/**
 * Resolve a blocker-kind todo. Unblocks the sender (createdByAgentId) and delivers the fix.
 */
export async function mcpResolveBlocker(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { id: number; resolution: string; commit_sha?: string },
  hooks: CompletionHooks = {},
): Promise<{ ok: true }> {
  const todoId = await todoSeqToId(db, session.taskId, input.id);
  const rows = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
  const t = rows[0];
  if (!t) throw new McpToolError("todo not found");
  if (t.kind !== "blocker") {
    throw new McpToolError("resolve_blocker is only valid for kind=blocker todos");
  }
  if (t.completed) throw new McpToolError("todo already completed");

  await hooks.beforeWrite?.();

  const senderAgentId = t.createdByAgentId;
  const notificationId = `blocker-resolution:${todoId}`;
  const line = formatBlockerResolvedLine(
    session.agentWire,
    t.seq,
    input.resolution,
    input.commit_sha,
  );

  // The answer reservation shares the open-blocker claim, so the resolution row
  // is visible before any older held head can become eligible.
  let blockerSystemInput: Awaited<ReturnType<typeof insertTaskEventRow>> | undefined;
  const claimedBlocker = await commitTaskCardMutation(
    db,
    { taskId: session.taskId, writerKind: "todo", signals: [{ tag: "todoChanged" }] },
    async (tx) => {
      const sender =
        senderAgentId === null
          ? null
          : (
              await tx
                .select({
                  id: agents.id,
                  executionGeneration: agents.executionGeneration,
                })
                .from(agents)
                .where(and(eq(agents.id, senderAgentId), eq(agents.taskId, session.taskId)))
                .limit(1)
                .for("update")
            )[0];
      if (senderAgentId !== null && sender === undefined) {
        throw new McpToolError("blocker owner agent not found");
      }

      const claimed = await tx
        .update(todos)
        .set({
          completed: true,
          completedAt: new Date(),
          resolution: input.resolution,
          commitSha: input.commit_sha ?? null,
        })
        .where(
          and(
            eq(todos.id, todoId),
            eq(todos.taskId, session.taskId),
            eq(todos.kind, "blocker"),
            eq(todos.completed, false),
            senderAgentId === null
              ? sql`${todos.createdByAgentId} IS NULL`
              : eq(todos.createdByAgentId, senderAgentId),
          ),
        )
        .returning();
      if (claimed.length === 0) return claimed;
      await associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        markdown: input.resolution,
        taskId: session.taskId,
        actor: { kind: "agent" },
      });

      if (sender !== null && sender !== undefined) {
        const queued = await insertPendingAgentInput(
          tx,
          {
            id: ulid(),
            taskId: session.taskId,
            targetAgentId: sender.id,
            payload: line,
            kind: "blocker_resolved",
            refId: todoId,
            notificationId,
          },
          {
            emit: {
              kind: "blocker_resolved",
              sender: { agentId: session.agentId, wire: session.agentWire },
              todoSeq: t.seq,
              body: input.resolution,
            },
          },
        );
        blockerSystemInput = queued.event;
      }
      return claimed;
    },
  );
  if (claimedBlocker.length === 0) throw new McpToolError("todo already completed");
  if (blockerSystemInput) await publishInsertedTaskEvent(db, blockerSystemInput);

  if (senderAgentId !== null) {
    try {
      await deliverOrQueueToAgent(db, {
        taskId: session.taskId,
        targetAgentId: senderAgentId,
        payload: line,
        interruptAfterInput: false,
        kind: "blocker_resolved",
        refId: todoId,
        notificationId,
        reservedNotificationId: notificationId,
        sender: { agentId: session.agentId, wire: session.agentWire },
        todoSeq: t.seq,
        body: input.resolution,
      });
    } catch (err) {
      if (!("$client" in db)) throw err;
      console.warn(`[todos] deliver blocker resolution to ${String(senderAgentId)}:`, err);
    }
    await dispatchQueuedInputAfterCommit(db, { agentId: senderAgentId, armed: null });
  }

  return { ok: true };
}

/**
 * Finish an assignment-kind todo.
 *   - If parentTodoId points to a blocker todo, notify that parent's target to resolve_blocker.
 *   - Otherwise deliver outcome to the assigner (createdByAgentId).
 */
export async function mcpFinishAssignment(
  db: AppDb,
  session: ResolvedMcpSession,
  input: { id: number; outcome: string; commit_sha?: string },
  hooks: CompletionHooks = {},
): Promise<{ ok: true }> {
  const todoId = await todoSeqToId(db, session.taskId, input.id);
  const rows = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
  const t = rows[0];
  if (!t) throw new McpToolError("todo not found");
  if (t.kind !== "assignment") {
    throw new McpToolError("finish_assignment is only valid for kind=assignment todos");
  }
  if (t.completed) throw new McpToolError("todo already completed");
  if (t.targetAgentId !== session.agentId) {
    throw new McpToolError("only the assigned agent can finish this assignment");
  }

  await hooks.beforeWrite?.();

  // Conditional claim, not a bare `WHERE id`. The `t.completed` read above is a
  // snapshot: an agent retirement (`engine/agent-retire.ts`) can cancel this
  // todo in the window between that read and this write. Without the predicate
  // both sides would "win" — the coordinator would get a cancellation notice AND
  // an `assignment_finished` line for the same todo, with the resolution
  // depending on write order. Losing the claim means the todo is already
  // terminal; report it the same way the snapshot check does.
  const claimed = await commitTaskCardMutation(
    db,
    { taskId: session.taskId, writerKind: "todo", signals: [{ tag: "todoChanged" }] },
    async (tx) => {
      const rows = await tx
        .update(todos)
        .set({
          completed: true,
          completedAt: new Date(),
          resolution: input.outcome,
          commitSha: input.commit_sha ?? null,
        })
        .where(and(eq(todos.id, todoId), eq(todos.completed, false)))
        .returning();
      if (rows.length > 0) {
        await associateWireframeReferencesInTransaction(tx, {
          kind: "author_controlled_wireframe_text",
          markdown: input.outcome,
          taskId: session.taskId,
          actor: { kind: "agent" },
        });
      }
      return rows;
    },
  );
  if (claimed.length === 0) throw new McpToolError("todo already completed");

  // Cascade: if parent is a blocker todo, notify the parent's target to resolve_blocker.
  //
  // Only while the parent is still OPEN. A blocker whose raiser was retired is
  // cancelled with it (`engine/agent-retire.ts`), and `mcpResolveBlocker` rejects
  // an already-completed todo — so cascading here would hand the coordinator an
  // instruction ("call resolve_blocker(#X)") that can only throw. A finished
  // child of a dead blocker falls through to the ordinary forward-outcome path
  // below, which is exactly what the assigner needs.
  if (t.parentTodoId !== null) {
    const parentRows = await db.select().from(todos).where(eq(todos.id, t.parentTodoId)).limit(1);
    const parent = parentRows[0];
    if (parent?.kind === "blocker" && !parent.completed) {
      const coordAgentId = parent.targetAgentId;
      if (coordAgentId != null) {
        const line = formatCascadeReadyLine(
          t.seq,
          session.agentWire,
          input.outcome,
          input.commit_sha,
          parent.seq,
        );
        try {
          await deliverOrQueueToAgent(db, {
            taskId: session.taskId,
            targetAgentId: coordAgentId,
            payload: line,
            interruptAfterInput: false,
            kind: "blocker_cascade_ready",
            // The notification id deduplicates by parent. The ref identifies the
            // finished assignment whose outcome may be filed at dispatch.
            refId: todoId,
            notificationId: `blocker-cascade-ready:${parent.id}`,
            sender: { agentId: session.agentId, wire: session.agentWire },
            // The parent blocker, not the finished child: this message exists to
            // tell the coordinator which blocker is now resolvable.
            todoSeq: parent.seq,
            body: input.outcome,
            authorControlledWireframeText: {
              kind: "author_controlled_wireframe_text",
              markdown: input.outcome,
            },
          });
        } catch (err) {
          if (!("$client" in db)) throw err;
          console.warn(`[todos] deliver assignment cascade to coord ${String(coordAgentId)}:`, err);
        }
      }
      return { ok: true };
    }
  }

  // Forward assignment: deliver outcome to assigner directly.
  const assignerAgentId = t.createdByAgentId;
  if (assignerAgentId !== null) {
    const line = formatAssignmentFinishedLine(
      session.agentWire,
      t.seq,
      input.outcome,
      input.commit_sha,
    );
    try {
      await deliverOrQueueToAgent(db, {
        taskId: session.taskId,
        targetAgentId: assignerAgentId,
        payload: line,
        interruptAfterInput: false,
        kind: "assignment_finished",
        refId: todoId,
        notificationId: `assignment-finished:${todoId}`,
        sender: { agentId: session.agentId, wire: session.agentWire },
        todoSeq: t.seq,
        body: input.outcome,
        authorControlledWireframeText: {
          kind: "author_controlled_wireframe_text",
          markdown: input.outcome,
        },
      });
    } catch (err) {
      if (!("$client" in db)) throw err;
      console.warn(`[todos] deliver assignment outcome to ${String(assignerAgentId)}:`, err);
    }
    await dispatchQueuedInputAfterCommit(db, { agentId: assignerAgentId, armed: null });
  }

  return { ok: true };
}
