import {
  approveResultAsMemberInTransaction,
  type ResultMemberApprovalOutcome,
} from "./member-approval";
import { CommandRecoveringError } from "@/server/task-state/command-refused-error";
import type { TextMentionRoute } from "@/server/engine/chat-mentions";
import { resultDocumentPublicationRefSchema } from "./document-publication-schema";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
/**
 * The member Result decision policy, shared by every ingress that lets a
 * person accept or request changes on a Result: the web routers and the Slack
 * review capability. Each wrapper probes the review command identity first, so
 * a retry after a lost response replays (or resumes a pending document
 * application) before the task's current state is bound. Only a fresh command
 * binds the exact action, passes the acceptance class, and reaches the engine.
 * Validation never blocks a member: the engine's accept cancels a running round.
 */
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { resultAttempts, resultItems, tasks } from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import type { AvailableAction, TaskStateDto } from "@/lib/task-state/dto";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  classifyResultAcceptance,
  resultAcceptanceAllows,
  type ResultAcceptanceClass,
} from "./member-completion-scope";
import { resultAcceptBlock, resultRequiresPublication } from "./accept-block";
import { isPostmergeRepairAttempt } from "./document-repair";
import { resultAcceptRequiresRepositoryMerge } from "./document-application";
import { isEmptyRepositoryAttempt } from "./empty-repository";
import {
  acceptResultAttemptWithPostcommitInTransaction,
  findMemberReviewCommand,
  type BrowserDiffCommentDelivery,
  documentPublicationEligible,
  requestResultChangesAsInTransaction,
  prevalidateResultChanges,
  publishResultReviewPostcommit,
  withResultReviewDocumentConflictHandling,
  type ResultReviewTransaction,
  type ResultAcceptanceTransactionResult,
  type ResultReviewCommandResult,
} from "./review";

import type { Tx } from "@/server/task-state/tx";
import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { findCommittedCommand } from "@/server/task-state/command-outcome";
import type { CommandOutcome } from "@/lib/browser-command";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { OwnerContext, lockTaskOwnerRow } from "@/server/task-state/owner-context";
import { hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { withResultInputInvalidationDrain } from "./input-invalidation-intents";
import { rethrowResultAcceptanceRefusalAsWarning } from "./acceptance-refusal";
import {
  retryResultReviewPreparation,
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
  resultReviewTransactionPrelocks,
} from "./review-locks";

export class MemberReviewTaskNotFoundError extends McpToolError {
  constructor() {
    super("task not found");
  }
}

async function lockMemberReview(
  tx: Tx,
  input: AcceptResultAsMemberInput | RequestResultChangesAsMemberInput,
  decision: "accept" | "changes_requested",
  owners?: OwnerContext,
): Promise<void> {
  const publicationAdmission =
    "documentPublication" in input && input.documentPublication
      ? {
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          actorUserId: input.actorUserId,
          commandId: input.commandId,
          publication: input.documentPublication,
        }
      : undefined;
  const identity = {
    ...input,
    decision,
    publicationAdmission,
    ...("authorControlledFeedback" in input &&
    input.grantsDocuments &&
    input.authorControlledFeedback !== undefined
      ? {
          humanFeedback: {
            userId: input.actorUserId,
            markdown: input.authorControlledFeedback,
            externalBestEffort: input.externalBestEffort,
          },
        }
      : {}),
  };
  if (!resultReviewTransactionPrelocks(tx, identity)) {
    await prelockResultReviewTransaction(tx, await prepareResultReviewTransaction(tx, identity));
  }
  const task = owners
    ? await lockTaskOwnerRow(tx, owners, input.taskId, "no_key_update")
    : (
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1)
      )[0];
  if (!task) throw new MemberReviewTaskNotFoundError();
}

/** The action the client rendered, bound to the current revision when it is still offered. */
export function bindExactTaskAction(
  state: TaskStateDto,
  action: TaskAvailableAction,
): AvailableAction {
  const current = state.availableActions.find(
    (candidate) =>
      candidate.kind === action.kind &&
      candidate.ownerKind === action.ownerKind &&
      candidate.ownerId === action.ownerId,
  );
  return current ?? { ...action, expectedRevision: state.revision };
}

export const RESULT_ACCEPTANCE_AUTHORITY_MESSAGE =
  "this Result acceptance must use its designated lifecycle authority";

/** The attempt's acceptance class and frozen primary type, for the display offer. */
async function memberResultAcceptanceClass(
  db: AppDb | Tx,
  input: { task: typeof tasks.$inferSelect; attemptId: string },
): Promise<{ acceptanceClass: ResultAcceptanceClass; primaryType: string | null }> {
  const [primaryItem] = await db
    .select({ type: resultItems.registeredType })
    .from(resultItems)
    .where(and(eq(resultItems.attemptId, input.attemptId), eq(resultItems.role, "primary")))
    .orderBy(resultItems.position)
    .limit(1);
  const primaryType = primaryItem?.type ?? null;
  const acceptanceClass = classifyResultAcceptance(input.task, primaryType, {
    postmergeRepair:
      primaryType === "repository_snapshot" &&
      (await isPostmergeRepairAttempt(db, { taskId: input.task.id, attemptId: input.attemptId })),
    emptyRepository:
      primaryType === "repository_snapshot" &&
      (await isEmptyRepositoryAttempt(db, input.attemptId)),
  });
  return { acceptanceClass, primaryType };
}

async function loadTask(db: AppDb | Tx, taskId: string): Promise<typeof tasks.$inferSelect> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) throw new McpToolError("task not found");
  return task;
}

function assertResultAction(
  action: TaskAvailableAction,
  kind: "accept_deliverable" | "reject_deliverable",
  attemptId: string,
): void {
  if (action.kind !== kind || action.ownerKind !== "result" || action.ownerId !== attemptId) {
    throw new McpToolError("Expected exact Result action");
  }
}

export interface AcceptResultAsMemberInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  actorUserId: string;
  commandId: string;
  action: TaskAvailableAction;
  documentPublication?: ResultDocumentPublicationRef;
  /** Accept and close: close the conversation-checkpoint task on this Result. */
  closeTask?: true;
}

export async function acceptResultAsMember(
  db: AppDb,
  input: AcceptResultAsMemberInput,
): Promise<
  (ResultAcceptanceTransactionResult | ResultMemberApprovalOutcome) & {
    commandOutcome?: CommandOutcome;
  }
> {
  const committed = await rethrowResultAcceptanceRefusalAsWarning(
    db,
    `browser:${input.commandId}`,
    () =>
      withResultReviewDocumentConflictHandling(db, () =>
        retryResultReviewPreparation(() =>
          withResultInputInvalidationDrain(db, () =>
            withNotificationPublicationTransaction(db, async (tx) => {
              const accepted = await acceptResultAsMemberInTransaction(tx, input);
              return { ...accepted, commandOutcome: await admittedCommandOutcome(tx, input) };
            }),
          ),
        ),
      ),
  );
  await publishResultReviewPostcommit(db, committed.postcommit);
  if ("kind" in committed.outcome && committed.outcome.recovering)
    throw new CommandRecoveringError();
  return committed.commandOutcome
    ? { ...committed.outcome, commandOutcome: committed.commandOutcome }
    : committed.outcome;
}

/**
 * The browser command this transaction admitted, derived from the rows it
 * wrote, so the command needs no read after COMMIT. Undefined outside a
 * browser command or when this transaction admitted nothing.
 */
async function admittedCommandOutcome(
  tx: Tx,
  input: AcceptResultAsMemberInput,
): Promise<CommandOutcome | undefined> {
  const command = browserCommandContext.getStore();
  if (
    !command?.admissionRecorded ||
    command.commandId !== input.commandId ||
    command.taskId !== input.taskId ||
    command.actorId !== input.actorUserId
  )
    return undefined;
  const outcome = await findCommittedCommand(tx, {
    taskId: input.taskId,
    commandId: input.commandId,
    kind: "reviewResult",
    actorId: command.actorId,
    requestHash: command.requestHash,
  });
  return outcome ? { ...outcome, replayed: false } : undefined;
}

/** Reuses a prepared prefix in this tx; performs no external I/O or publication. */
export async function acceptResultAsMemberInTransaction(
  tx: Tx,
  input: AcceptResultAsMemberInput,
): Promise<
  ResultReviewTransaction<ResultAcceptanceTransactionResult | ResultMemberApprovalOutcome>
> {
  if (input.action.kind === "approve_deliverable")
    return approveResultAsMemberInTransaction(tx, input);
  const db = tx as never as AppDb;
  if (
    "publishToCanvas" in input ||
    (input.documentPublication !== undefined &&
      !resultDocumentPublicationRefSchema.safeParse(input.documentPublication).success)
  )
    throw new McpToolError("invalid Result document publication reference");
  assertResultAction(input.action, "accept_deliverable", input.attemptId);
  // The fresh plain review, its action projection and acceptance share the exact task lock.
  const owners =
    input.documentPublication === undefined && !input.closeTask && hasDispatchCollection(tx)
      ? OwnerContext.open(tx)
      : undefined;
  await lockMemberReview(tx, input, "accept", owners);
  const recorded = await findMemberReviewCommand(db, {
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    actorUserId: input.actorUserId,
    decision: "accept",
    commandId: input.commandId,
    documentPublication: input.documentPublication,
    ...(input.closeTask ? { closeTask: input.closeTask } : {}),
  });
  if (recorded) owners?.invalidate(tx, "task", input.taskId, "all");
  if (recorded?.replay) return { outcome: recorded.replay, postcommit: [] };
  const accept = (expectedRevision: number, expectedCycle?: number) =>
    acceptResultAttemptWithPostcommitInTransaction(
      tx,
      {
        taskId: input.taskId,
        resultId: input.resultId,
        attemptId: input.attemptId,
        actor: { kind: "user", id: input.actorUserId },
        decision: "accept",
        commandId: input.commandId,
        expectedRevision,
        expectedCycle,
        documentPublication: input.documentPublication,
        ...(input.closeTask ? { closeTask: input.closeTask } : {}),
      },
      {
        heldReviewCommand: { review: recorded?.review ?? null },
        // Pending commands resume with their existing recheck path.
        ...(recorded ? {} : { memberReviewTaskOwners: owners }),
      },
    );
  if (recorded) {
    // The pending document application stores the whole acceptance input, so
    // the resume repeats it: the recorded revision and the attempt's cycle,
    // which was the task's cycle when the attempt was the review owner.
    const [attempt] = await db
      .select({ cycle: resultAttempts.cycle })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, input.attemptId))
      .limit(1);
    return accept(recorded.actionRevision, attempt?.cycle);
  }

  const state = await resolveTaskState(tx, input.taskId, { owners });
  if (!state) throw new McpToolError("task not found");
  const action = bindExactTaskAction(state, input.action);
  // The accept classifies the Result under ordinary member authority on its locked task.
  return accept(action.expectedRevision, state.cycle);
}

export interface RequestResultChangesAsMemberInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  actorUserId: string;
  commandId: string;
  action: TaskAvailableAction;
  feedback: string;
  authorControlledFeedback?: string;
  /** Grant the documents `authorControlledFeedback` cites (browser callers). */
  grantsDocuments?: boolean;
  externalBestEffort?: true;
  browserDelivery?: BrowserDiffCommentDelivery;
  /** Browser feedback routes agent mentions like task chat; validators only join. */
  mentionRoute?: TextMentionRoute;
}

/** Prevalidate author-controlled references before opening the review transaction. */
export function prevalidateMemberResultChanges(
  db: AppDb,
  input: RequestResultChangesAsMemberInput,
): Promise<void> {
  assertResultAction(input.action, "reject_deliverable", input.attemptId);
  return prevalidateResultChanges(db, { ...input, actor: { kind: "user", id: input.actorUserId } });
}

export async function requestResultChangesAsMember(
  db: AppDb,
  input: RequestResultChangesAsMemberInput,
): Promise<ResultReviewCommandResult> {
  if (!input.grantsDocuments) await prevalidateMemberResultChanges(db, input);
  const committed = await retryResultReviewPreparation(() =>
    withResultInputInvalidationDrain(db, () =>
      withNotificationPublicationTransaction(db, (tx) =>
        requestResultChangesAsMemberInTransaction(tx, input),
      ),
    ),
  );
  await publishResultReviewPostcommit(db, committed.postcommit);
  return committed.outcome;
}

/** External callers must contribute any prepared human feedback before authority locks. */
export async function requestResultChangesAsMemberInTransaction(
  tx: Tx,
  input: RequestResultChangesAsMemberInput,
): Promise<ResultReviewTransaction<ResultReviewCommandResult>> {
  const db = tx as never as AppDb;
  assertResultAction(input.action, "reject_deliverable", input.attemptId);
  const request = () =>
    requestResultChangesAsInTransaction(tx, {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      actor: { kind: "user", id: input.actorUserId },
      feedback: input.feedback,
      authorControlledFeedback: input.authorControlledFeedback,
      grantsDocuments: input.grantsDocuments,
      externalBestEffort: input.externalBestEffort,
      commandId: input.commandId,
      browserDelivery: input.browserDelivery,
      ...(input.mentionRoute ? { mentionRoute: input.mentionRoute } : {}),
    });
  const probe = () =>
    findMemberReviewCommand(db, {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      actorUserId: input.actorUserId,
      decision: "changes_requested",
      commandId: input.commandId,
      feedback: input.feedback,
      browserDelivery: input.browserDelivery,
    });
  let recorded = await probe();
  if (recorded?.replay) return { outcome: recorded.replay, postcommit: [] };
  await lockMemberReview(tx, input, "changes_requested");
  recorded = await probe();
  if (recorded?.replay) return { outcome: recorded.replay, postcommit: [] };
  // A pending reservation resumes under its own frozen identity.
  if (recorded) return request();
  const state = await resolveTaskState(db, input.taskId);
  if (!state) throw new McpToolError("task not found");
  bindExactTaskAction(state, input.action);
  return request();
}

export type MemberResultDecision = "accept" | "approve" | "accept_and_publish" | "request_changes";

/**
 * The decisions a member may take on this attempt right now, for display. The
 * write paths above re-derive the same answer at decision time.
 */
export async function loadMemberResultDecisionActions(
  db: AppDb | Tx,
  input: { taskId: string; attemptId: string; actorUserId?: string; sourceChannelId?: string },
): Promise<MemberResultDecision[]> {
  const state = await resolveTaskState(db, input.taskId);
  if (!state) return [];
  const offered = (kind: "accept_deliverable" | "approve_deliverable" | "reject_deliverable") =>
    state.availableActions.some(
      (action) =>
        action.kind === kind && action.ownerKind === "result" && action.ownerId === input.attemptId,
    );
  const decisions: MemberResultDecision[] = [];
  if (offered("approve_deliverable")) decisions.push("approve");
  const task = await loadTask(db, input.taskId);
  const classified = offered("accept_deliverable")
    ? await memberResultAcceptanceClass(db, { task, attemptId: input.attemptId })
    : null;
  if (
    classified !== null &&
    resultAcceptanceAllows(classified.acceptanceClass, "ordinary_member", {
      task,
      primaryType: classified.primaryType,
    }) &&
    // Documents that wait on the merge refuse a plain accept, published or not.
    !(await resultAcceptRequiresRepositoryMerge(db, input)) &&
    // A Result that owes a pull request waits for it, and for its validation.
    !(
      resultRequiresPublication(task, classified.acceptanceClass) &&
      (await resultAcceptBlock(db, input)) !== null
    )
  ) {
    decisions.push("accept");
    if (await documentPublicationEligible(db, input)) decisions.push("accept_and_publish");
  }
  if (offered("reject_deliverable")) decisions.push("request_changes");
  return decisions;
}
