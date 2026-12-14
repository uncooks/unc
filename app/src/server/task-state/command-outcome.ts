import { resultReviewAbandonmentRefusal } from "@/server/engine/messages/results";
import { memberApprovalRequestHash } from "@/server/engine/results/member-approval-identity";
import { isTaskVisibleToUser } from "@/lib/manager-task";
import { managerCreationCommand } from "@/server/engine/manager-task-creation";
import { CommandRecoveringError, CommandRefusedError } from "./command-refused-error";
import { withReadConnection } from "@/server/db/read-connection";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import { reportPublicFailure } from "@/server/public-error";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  events,
  members,
  projects,
  resultReviews,
  resultAttemptMemberApprovals,
  resultMemberMergeCommands,
  taskEffects,
  tasks,
  pendingAgentInputs,
} from "@/server/db/schema";
import { browserCommandContext, type BrowserCommandMetadata } from "./browser-command-context";
import type { SessionPayload } from "@/server/trpc/init";

export { browserCommandKinds, browserCommandKindSchema } from "@/lib/browser-command";
export type { BrowserCommandKind, CommandOutcome } from "@/lib/browser-command";
import {
  canonicalCommandRequest,
  type BrowserCommandKind,
  type CommandOutcome,
} from "@/lib/browser-command";
import { createHash } from "node:crypto";

export { CommandRefusedError } from "./command-refused-error";

function conflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Command id belongs to a different browser request",
    cause: new CommandRefusedError("Command identity conflict"),
  });
}

function assertIdentity(
  metadata: BrowserCommandMetadata | undefined,
  input: BrowserCommandMetadata,
): void {
  if (metadata?.actorId !== input.actorId || metadata.requestHash !== input.requestHash) conflict();
}

export interface CommittedCommandInput extends BrowserCommandMetadata {
  taskId: string;
  commandId: string;
  kind: BrowserCommandKind;
}

export interface ReviewCommandRows {
  drawnId: string | null;
  merge: typeof resultMemberMergeCommands.$inferSelect | null;
  review: typeof resultReviews.$inferSelect | null;
  effectId: string | null;
  approval?: typeof resultAttemptMemberApprovals.$inferSelect | null;
  /** Present when the read also checked project access and loaded the task. */
  access?: { member: boolean; task: typeof tasks.$inferSelect | null };
}

/**
 * One statement reads every retained owner a review command can replay from:
 * the first drawn decision event, the member-merge command, the review and a
 * pending review's document-apply effect. With `access`, the same statement
 * checks the actor's project membership and loads the task row.
 */
export async function loadReviewCommandRows(
  db: AppDb | Tx,
  input: CommittedCommandInput,
  access?: { projectId: string },
): Promise<ReviewCommandRows> {
  const drawn = db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        inArray(
          events.eventType,
          input.kind === "reviewResult"
            ? ["UserResultDecision", "UserDiffComments"]
            : ["UserDiffComments"],
        ),
        sql`${events.payload}->>'commandId' = ${input.commandId}`,
      ),
    )
    .orderBy(asc(events.id))
    .limit(1);
  const [row] = await db
    .select({
      drawnId: sql<string | null>`(${drawn})`,
      merge: resultMemberMergeCommands,
      review: resultReviews,
      approval: resultAttemptMemberApprovals,
      effectId: taskEffects.id,
      memberUserId: members.userId,
      task: tasks,
    })
    .from(sql`(SELECT 1) AS review_command_probe`)
    .leftJoin(
      resultMemberMergeCommands,
      and(
        eq(resultMemberMergeCommands.taskId, input.taskId),
        eq(resultMemberMergeCommands.commandId, input.commandId),
      ),
    )
    .leftJoin(
      resultReviews,
      and(eq(resultReviews.taskId, input.taskId), eq(resultReviews.commandId, input.commandId)),
    )
    .leftJoin(
      resultAttemptMemberApprovals,
      and(
        eq(resultAttemptMemberApprovals.taskId, input.taskId),
        eq(resultAttemptMemberApprovals.actorUserId, input.actorId),
        eq(resultAttemptMemberApprovals.commandId, input.commandId),
      ),
    )
    .leftJoin(
      taskEffects,
      and(
        eq(resultReviews.state, "pending"),
        eq(taskEffects.taskId, input.taskId),
        eq(taskEffects.effectKind, "result_document_apply"),
        eq(taskEffects.target, resultReviews.attemptId),
        sql`${taskEffects.resultDocumentExecutionState} IS DISTINCT FROM 'released'`,
        or(
          eq(taskEffects.resultDocumentReviewId, resultReviews.id),
          and(
            sql`${taskEffects.resultDocumentReviewId} IS NULL`,
            or(
              sql`${taskEffects.payload}->>'acceptanceRequestHash' = ${input.requestHash}`,
              sql`${taskEffects.payload}->'serverCompletion'->>'requestHash' = ${input.requestHash}`,
            ),
          ),
        ),
      ),
    )
    .leftJoin(
      projects,
      access ? and(eq(projects.id, access.projectId), projectAccessSql(projects.id)) : sql`false`,
    )
    .leftJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, input.actorId)),
    )
    .leftJoin(tasks, access ? eq(tasks.id, input.taskId) : sql`false`)
    .limit(1);
  return {
    drawnId: row?.drawnId ?? null,
    merge: row?.merge ?? null,
    review: row?.review ?? null,
    approval: row?.approval ?? null,
    effectId: row?.effectId ?? null,
    ...(access ? { access: { member: row?.memberUserId != null, task: row?.task ?? null } } : {}),
  };
}

/** A member-merge command's outcome, from its row and its first drawn decision event. */
export function memberMergeCommandOutcome(
  merge: Pick<typeof resultMemberMergeCommands.$inferSelect, "id" | "commandId" | "state">,
  drawnId: string | null,
  replayed: boolean,
): CommandOutcome {
  return {
    kind: "reviewResult",
    commandId: merge.commandId,
    replayed,
    committedVersion: null,
    attemptId: merge.id,
    state: merge.state === "committed" ? "accepted" : "accepted_pending",
    settleBy: drawnId ? "event" : "slice",
    ...(drawnId ? { eventId: drawnId } : {}),
  };
}

/** `undefined` when neither review owner exists, so the caller continues. */
function reviewCommandOutcome(
  input: CommittedCommandInput,
  { drawnId, merge, review, effectId, approval }: ReviewCommandRows,
): CommandOutcome | null | undefined {
  const correlation = {
    settleBy: drawnId ? ("event" as const) : ("slice" as const),
    ...(drawnId ? { eventId: drawnId } : {}),
  };
  const base: CommandOutcome = {
    kind: input.kind,
    commandId: input.commandId,
    replayed: true,
    committedVersion: null,
    state: "accepted",
  };
  if (merge) {
    assertIdentity({ actorId: merge.actorUserId, requestHash: merge.requestHash }, input);
    return { ...memberMergeCommandOutcome(merge, drawnId, true), kind: input.kind };
  }
  if (approval) {
    if (
      approval.requestHash !==
      memberApprovalRequestHash({ ...approval, browserRequestHash: input.requestHash })
    )
      conflict();
    return { ...base, attemptId: approval.attemptId, settleBy: "slice" };
  }
  if (!review) return undefined;
  assertIdentity({ actorId: review.actorUserId ?? "", requestHash: review.requestHash }, input);
  if (review.state === "abandoned")
    return {
      ...base,
      state: "refused",
      refusal: resultReviewAbandonmentRefusal(review.abandonmentCode),
    };
  if (review.state === "pending" && !effectId) return null;
  return {
    ...base,
    ...(review.actionEventId ? { eventId: review.actionEventId } : {}),
    attemptId: effectId ?? review.attemptId,
    state: review.state === "pending" ? "accepted_pending" : "accepted",
    ...correlation,
  };
}

/** Read only retained domain rows. Current membership and action owners do not participate. */
export async function findCommittedCommand(
  db: AppDb | Tx,
  input: CommittedCommandInput,
  /** Review command rows the caller read for this exact identity. */
  preloaded?: ReviewCommandRows,
): Promise<CommandOutcome | null> {
  const drawnTypes: Partial<Record<BrowserCommandKind, string[]>> = {
    answerUserQuestion: ["SystemInput"],
    dismissUserQuestion: ["SystemInput"],
    approvePlan: ["UserApprovePlan"],
    rejectPlan: ["UserRejectPlan"],
    commentOnPlan: ["UserPlanComments"],
    reviewResult: ["UserResultDecision", "UserDiffComments"],
    submitReviewComments: ["UserDiffComments"],
  };
  const types = drawnTypes[input.kind];
  const reviewKind = input.kind === "reviewResult" || input.kind === "submitReviewComments";
  const rows = reviewKind ? (preloaded ?? (await loadReviewCommandRows(db, input))) : null;
  const [drawn] = rows
    ? rows.drawnId
      ? [{ id: rows.drawnId }]
      : []
    : types
      ? await db
          .select({ id: events.id })
          .from(events)
          .where(
            and(
              eq(events.taskId, input.taskId),
              inArray(events.eventType, types),
              sql`${events.payload}->>'commandId' = ${input.commandId}`,
            ),
          )
          .orderBy(asc(events.id))
          .limit(1)
      : [];
  const correlation = types
    ? {
        settleBy: drawn ? ("event" as const) : ("slice" as const),
        ...(drawn ? { eventId: drawn.id } : {}),
      }
    : {};
  const base: CommandOutcome = {
    kind: input.kind,
    commandId: input.commandId,
    replayed: true,
    committedVersion: null,
    state: "accepted",
  };
  if (rows) {
    const outcome = reviewCommandOutcome(input, rows);
    if (outcome !== undefined) return outcome;
  }
  if (input.kind === "createManager") {
    const [task] = await db
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.createdBy, input.actorId),
          eq(tasks.creationCommandId, managerCreationCommand(input.actorId, input.commandId)),
        ),
      )
      .limit(1);
    if (!task) return null;
    if (task.creationRequestHash !== input.requestHash) conflict();
    return { ...base, settleBy: "slice" };
  }
  const prefixes: Partial<Record<BrowserCommandKind, string[]>> = {
    sendCoordinatorInput: ["composer-input:"],
    retryChatDelivery: ["chat-delivery-retry:"],
    retryChatRouting: ["chat-routing-retry:"],
    answerUserQuestion: ["browser-question:"],
    dismissUserQuestion: ["browser-question:"],
    approvePlan: ["plan-approve:"],
    rejectPlan: ["plan-reject:"],
    commentOnPlan: ["plan-comments:"],
    submitReviewComments: ["diff-comments:"],
    startTask: ["task-first-start:"],
    spawnCoordinator: ["task-first-start:", "browser-spawn-coordinator:"],
    stopAgent: ["browser-agent-stop:"],
    closeConversation: ["task-lifecycle-command:"],
    respawnAgent: ["browser-agent-respawn:"],
    pauseTask: ["task-execution-pause:"],
    resumeTask: ["task-execution-resume:"],
  };
  const keys = prefixes[input.kind];
  if (!keys) return null;
  const [event] = await db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        or(
          ...keys.map((prefix) =>
            prefix.includes("composer")
              ? sql`${events.dedupeKey} = ${prefix} || (${events.payload}->>'userId') || ':' || ${input.commandId}`
              : eq(events.dedupeKey, `${prefix}${input.commandId}`),
          ),
        ),
      ),
    )
    .limit(1);
  if (!event) return null;
  const payload = event.payload;
  if (input.kind === "pauseTask" || input.kind === "resumeTask") {
    const paused = input.kind === "pauseTask";
    if (
      !(
        (payload.type === (paused ? "TaskExecutionPaused" : "TaskExecutionResumed") ||
          (payload.type === "TaskExecutionCommandAccepted" && payload.paused === paused)) &&
        payload.userId === input.actorId
      )
    )
      conflict();
  }
  if (
    input.kind === "closeConversation" &&
    (payload.type !== "TaskCompleted" || payload.cause !== "user" || event.source !== "user")
  )
    conflict();
  assertIdentity(
    payload.type === "UserPlanComments"
      ? { actorId: payload.userId, requestHash: payload.requestHash }
      : payload.type !== "McpStdioExited" && "command" in payload
        ? payload.command
        : undefined,
    input,
  );
  if (
    (input.kind === "answerUserQuestion" || input.kind === "dismissUserQuestion") &&
    (payload.type !== "UserQuestionDecisionAdmitted" ||
      payload.decision !== (input.kind === "answerUserQuestion" ? "answer" : "dismiss"))
  )
    conflict();
  const effectKind = input.kind === "stopAgent" ? "runtime_stop" : "runtime_spawn";
  const [effect] = ["startTask", "spawnCoordinator", "stopAgent"].includes(input.kind)
    ? await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, input.taskId),
            eq(taskEffects.originKey, `lifecycle:${event.id}`),
            eq(taskEffects.effectKind, effectKind),
          ),
        )
        .limit(1)
    : [];
  const chatAttempt =
    payload.type === "UserChatDeliveryRetried" || payload.type === "UserChatRouteRetried"
      ? payload.attemptId
      : undefined;
  const auditAttempt =
    payload.type === "UserRespawnAgent" || payload.type === "UserSpawnCoordinator"
      ? payload.attemptId
      : undefined;
  return {
    ...base,
    eventId: event.id,
    ...((chatAttempt ?? auditAttempt ?? effect?.id)
      ? { attemptId: chatAttempt ?? auditAttempt ?? effect?.id }
      : {}),
    ...correlation,
  };
}

/** The semantic request includes every parsed field except its retry id. */
export function browserCommandRequestHash(input: { commandId: string }): string {
  return createHash("sha256").update(canonicalCommandRequest(input)).digest("hex");
}

function commandTaskId(input: { taskId?: string }): string {
  if (!input.taskId)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Task id is required",
      cause: new CommandRefusedError("Task id is required"),
    });
  return input.taskId;
}

/** Caller must first prove the retained command's exact actor/hash owner. */
export async function replayedInputDelivered(
  db: AppDb | Tx,
  input: { taskId: string; eventId: string | undefined },
): Promise<boolean> {
  if (!input.eventId) return false;
  const [event] = await db
    .select({ followupInputEnqueuedAt: events.followupInputEnqueuedAt })
    .from(events)
    .where(and(eq(events.id, input.eventId), eq(events.taskId, input.taskId)))
    .limit(1);
  const [pending] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.taskId, input.taskId),
        eq(pendingAgentInputs.triggeringEventId, input.eventId),
      ),
    )
    .limit(1);
  return event !== undefined && !pending && !event.followupInputEnqueuedAt;
}

async function replayResponse(
  db: AppDb,
  identity: CommittedCommandInput,
  outcome: CommandOutcome,
  reviewRows?: ReviewCommandRows,
): Promise<Record<string, string | number | boolean | CommandOutcome | undefined>> {
  const response = {
    ok: true,
    commandOutcome: outcome,
    ...(outcome.kind.includes("Input") ? { delivered: true } : {}),
    ...(outcome.kind === "stopAgent" ? { stopped: true } : {}),
    ...(["pauseTask", "resumeTask"].includes(outcome.kind)
      ? { paused: outcome.kind === "pauseTask" }
      : {}),
  };
  if (outcome.kind === "commentOnPlan") {
    return { ...response, eventId: outcome.eventId, replayed: true };
  }
  if (outcome.kind.includes("Input") && outcome.eventId) {
    return {
      ...response,
      delivered: await replayedInputDelivered(db, {
        taskId: identity.taskId,
        eventId: outcome.eventId,
      }),
    };
  }

  if (["startTask", "spawnCoordinator"].includes(outcome.kind) && outcome.eventId) {
    const [event] = await db
      .select({ agentId: events.agentId })
      .from(events)
      .where(eq(events.id, outcome.eventId))
      .limit(1);
    const [effect] = outcome.attemptId
      ? await db
          .select({ agentId: taskEffects.agentId })
          .from(taskEffects)
          .where(eq(taskEffects.id, outcome.attemptId))
          .limit(1)
      : [];
    return {
      ...response,
      spawned: true,
      agentId: event?.agentId ?? (effect?.agentId ? Number(effect.agentId) : undefined),
    };
  }
  if (outcome.kind === "reviewResult" || outcome.kind === "submitReviewComments") {
    const { review, merge } = reviewRows ?? (await loadReviewCommandRows(db, identity));
    if (merge)
      return {
        ...response,
        ...(merge.reviewId ? { reviewId: merge.reviewId } : {}),
        ...(merge.acceptedHeadSha ? { acceptedHeadSha: merge.acceptedHeadSha } : {}),
        ...(merge.mergeSha ? { mergeSha: merge.mergeSha } : {}),
        decision: "accept",
        replayed: true,
        actionRevision: review?.actionRevision ?? 1,
      };
    if (review)
      return {
        ...response,
        reviewId: review.id,
        decision: review.decision,
        actionRevision: review.actionRevision,
        replayed: true,
        ...(review.state === "pending"
          ? { kind: "document_application_pending", effectId: outcome.attemptId }
          : {}),
      };
  }
  return response;
}

function isAdmittedOutcome(
  result: object,
  identity: { commandId: string; kind: BrowserCommandKind },
): result is { commandOutcome: CommandOutcome } {
  if (!("commandOutcome" in result)) return false;
  const outcome = result.commandOutcome;
  return (
    typeof outcome === "object" &&
    outcome !== null &&
    "commandId" in outcome &&
    "kind" in outcome &&
    outcome.commandId === identity.commandId &&
    outcome.kind === identity.kind &&
    "replayed" in outcome &&
    outcome.replayed === false
  );
}

export async function runBrowserCommand<Result extends object>(
  ctx: { db: AppDb; session: SessionPayload },
  input: { commandId: string; projectId: string; taskId?: string },
  kind: BrowserCommandKind,
  operation: (access: ReviewCommandRows["access"]) => Promise<Result>,
  /**
   * A review command reads its replay owners, the actor's project access and
   * the task row in one statement; the operation receives the access half.
   */
  options: { reviewAccess?: { projectId: string }; requestHash?: string } = {},
): Promise<Result & { commandOutcome: CommandOutcome; followupError?: string }> {
  const identity = {
    taskId: commandTaskId(input),
    actorId: ctx.session.user.id,
    commandId: input.commandId,
    requestHash: options.requestHash ?? browserCommandRequestHash(input),
    kind,
  };
  const reviewKind = kind === "reviewResult" || kind === "submitReviewComments";
  const reviewRows = reviewKind
    ? await loadReviewCommandRows(ctx.db, identity, options.reviewAccess)
    : undefined;
  const task = reviewRows?.access?.task;
  if (task && !isTaskVisibleToUser(task, identity.actorId))
    throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  const committedRows = async () =>
    reviewKind ? await loadReviewCommandRows(ctx.db, identity) : undefined;
  const replay = reviewKind
    ? await findCommittedCommand(ctx.db, identity, reviewRows)
    : await withReadConnection(ctx.db, (reader) => findCommittedCommand(reader, identity));
  // Domain response fields are reconstructed below when their retained owners carry them.
  if (replay?.state === "refused")
    throw new TRPCError({
      code: "CONFLICT",
      message: replay.refusal,
      cause: new CommandRefusedError(replay.refusal ?? "Document application did not start"),
    });
  if (replay)
    return (await replayResponse(ctx.db, identity, replay, reviewRows)) as Result & {
      commandOutcome: CommandOutcome;
    };
  return browserCommandContext.run({ ...identity, committedVersion: null }, async () => {
    try {
      const result = await operation(reviewRows?.access);
      // An operation that admitted the command in this process returns the
      // outcome its admission transaction derived from the rows it wrote.
      const admitted =
        browserCommandContext.getStore()?.admissionRecorded && isAdmittedOutcome(result, identity)
          ? result.commandOutcome
          : null;
      const committed =
        admitted ?? (await findCommittedCommand(ctx.db, identity, await committedRows()));
      if (!committed)
        throw new Error("Browser command returned without its durable admission owner");
      return {
        ...result,
        commandOutcome: {
          ...committed,
          replayed: !browserCommandContext.getStore()?.admissionRecorded,
          committedVersion: browserCommandContext.getStore()?.committedVersion ?? null,
        },
      };
    } catch (error) {
      const rows = await committedRows();
      const committed = await findCommittedCommand(ctx.db, identity, rows);
      if (committed)
        return {
          ...(await replayResponse(ctx.db, identity, committed, rows)),
          commandOutcome: {
            ...committed,
            replayed: !browserCommandContext.getStore()?.admissionRecorded,
            committedVersion: browserCommandContext.getStore()?.committedVersion ?? null,
          },
          ...(browserCommandContext.getStore()?.admissionRecorded
            ? { followupError: reportPublicFailure(error, "command-followup") }
            : {}),
        } as Result & { commandOutcome: CommandOutcome; followupError?: string };
      // No admission: the browser's persisted command remains unknown and retries unchanged.
      if (
        error instanceof LifecyclePolicyBusyError ||
        error instanceof LockContentionBusyError ||
        error instanceof TaskTerminalLeaseBusyError
      )
        throw error;
      if (error instanceof CommandRecoveringError)
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: error.message, cause: error });
      const refused =
        error instanceof CommandRefusedError
          ? error
          : new CommandRefusedError(error instanceof Error ? error.message : String(error), {
              cause: error,
            });
      if (error instanceof TRPCError)
        throw new TRPCError({ code: error.code, message: error.message, cause: refused });
      if (
        error instanceof Error &&
        ((isMcpToolError(error) && !error.failure) ||
          error instanceof CommandRefusedError ||
          error.name === "CommandRefusedError")
      )
        throw new TRPCError({ code: "CONFLICT", message: error.message, cause: refused });
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: refused.message,
        cause: refused,
      });
    }
  });
}
