import { isResultProjectionDisclosureLive } from "./result-card-disclosure";
import { ResultAcceptanceRefusedError } from "@/server/engine/results/acceptance-refusal-error";
import { slackResultAcceptanceRefusalReason } from "@/server/engine/results/acceptance-refusal";
import { GoalDocumentPublicationConflictError } from "@/server/engine/results/goal-document-publication";
import {
  recordGoalDocumentReviewConflictAfterRollback,
  publishResultReviewPostcommit,
  recordResultReviewDocumentConflictAfterRollback,
  ResultDocumentProposalConflictError,
} from "@/server/engine/results/review";
import { resultDocumentPublicationRefSchema } from "@/server/engine/results/document-publication-schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { ValidationCancellationConflictError } from "@/server/engine/validation-cancellation-errors";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { isJsonObject, jsonStringField, type JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  resultAttempts,
  slackResultCardProjections,
  slackReviewCapabilities,
  taskChannels,
  taskResults,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  acceptResultAsMemberInTransaction,
  requestResultChangesAsMemberInTransaction,
  prevalidateMemberResultChanges,
} from "@/server/engine/results/member-decision";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
  prelockResultReviewReferenceParticipants,
  resultReviewTransactionAuthorityFences,
} from "@/server/engine/results/review-locks";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import { assertCapabilityReviewAuthority } from "../routing/capability-preparation";
import {
  registerCapabilityHandler,
  type CapabilityAuthorizationContext,
  type CapabilityHandler,
  type CapabilityContext,
  type CapabilityPreparation,
  type AuthorityCheck,
} from "../routing/registry";
import { RoutingRefusal } from "../routing/settlement";
import { normalizeSlackWireframeRefText } from "@/lib/wireframe-ref-ingress";
import { parseSlackCapabilityValue, slackCapabilityValue } from "./press-normalize";

export const resultEmbedDecisionSchema = z.strictObject({
  capabilityId: z.string(),
  commandId: z.string(),
  feedback: z.string().optional(),
  authorControlledFeedback: z.string().optional(),
  documentPublication: resultDocumentPublicationRefSchema.optional(),
});
export type ResultEmbedDecision = z.infer<typeof resultEmbedDecisionSchema>;

export function resultEmbedDecision(
  context: CapabilityAuthorizationContext,
): ResultEmbedDecision | null {
  const payload = context.occurrence.payload;
  if (!isJsonObject(payload) || !("reviewDecision" in payload)) return null;
  const parsed = resultEmbedDecisionSchema.safeParse(payload.reviewDecision);
  if (!parsed.success) throw new RoutingRefusal("invalid_review_decision");
  if (parsed.data.documentPublication && context.target.kind !== "result.publish_confirm")
    throw new RoutingRefusal("invalid_review_decision");
  return parsed.data;
}

export async function resultProjectionForCapability(
  db: AppDb | Tx,
  context: CapabilityAuthorizationContext,
) {
  const projectionId = context.target.targetId.split(":")[0];
  if (!projectionId || !z.uuid().safeParse(projectionId).success) return null;
  const [row] = await db
    .select({
      projection: slackResultCardProjections,
      channel: taskChannels,
      attempt: resultAttempts,
      result: taskResults,
    })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .innerJoin(resultAttempts, eq(resultAttempts.id, slackResultCardProjections.attemptId))
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(eq(slackResultCardProjections.id, projectionId));
  return row ?? null;
}

function changesFeedback(context: CapabilityAuthorizationContext) {
  const embed = resultEmbedDecision(context);
  const state = isJsonObject(context.occurrence.payload)
    ? (context.occurrence.payload.state ?? null)
    : null;
  const block = isJsonObject(state) ? (state.feedback ?? null) : null;
  const control = isJsonObject(block) ? (block.feedback ?? null) : null;
  const modalText = isJsonObject(control) ? jsonStringField(control, "value") : null;
  return {
    feedback: embed?.feedback ?? modalText,
    // Embed feedback can carry a generated Result prefix; only the typed note names refs.
    authored: embed ? (embed.authorControlledFeedback ?? null) : modalText,
  };
}

function authoredFeedbackMarkdown(authored: string | null) {
  return authored === null ? undefined : normalizeSlackWireframeRefText(authored);
}

async function prepare(
  tx: Tx,
  context: CapabilityAuthorizationContext,
): Promise<CapabilityPreparation> {
  const row = await resultProjectionForCapability(tx, context);
  if (!row) return {};
  const markdown =
    context.target.kind === "result.request_changes" &&
    row.attempt.state === "submitted" &&
    row.result.state === "open" &&
    row.result.currentAttemptId === row.attempt.id &&
    context.actor.uncUserId &&
    !context.actor.machine &&
    !context.actor.isBot
      ? authoredFeedbackMarkdown(changesFeedback(context).authored)
      : undefined;
  const prepared = await prepareResultReviewTransaction(tx, {
    taskId: row.projection.taskId,
    resultId: row.attempt.resultId,
    attemptId: row.attempt.id,
    humanFeedback:
      markdown === undefined || !context.actor.uncUserId
        ? undefined
        : { userId: context.actor.uncUserId, markdown, externalBestEffort: true },
    decision:
      context.target.kind === "result.accept" || context.target.kind === "result.approve"
        ? "accept"
        : "changes_requested",
  });
  return {
    review: true,
    beforeAuthority: (ownerTx) => prelockResultReviewReferenceParticipants(ownerTx, prepared),
    fences: await resultReviewTransactionAuthorityFences(tx, prepared, {
      updateInstallationIds:
        context.target.kind === "result.request_changes" ? [context.occurrence.connectionKey] : [],
    }),
    async prelock(ownerTx: Tx) {
      try {
        await prelockResultReviewTransaction(ownerTx, prepared);
      } catch (error) {
        if (error instanceof ValidationCancellationConflictError)
          throw new RoutingRefusal("target_stale");
        throw error;
      }
    },
  };
}

export async function authorizeResultProjectionCapability(
  tx: Tx,
  context: CapabilityAuthorizationContext,
  options: { mode: "execute" | "replay" },
): Promise<AuthorityCheck> {
  const row = await resultProjectionForCapability(tx, context);
  const userId = context.actor.uncUserId;
  if (
    !row ||
    !userId ||
    context.actor.machine ||
    context.actor.isBot ||
    row.projection.taskId !== context.target.taskId ||
    row.attempt.taskId !== row.projection.taskId ||
    row.channel.taskId !== row.projection.taskId ||
    row.channel.provider !== "slack" ||
    row.channel.status === "closed" ||
    row.channel.coordinates.installationId !== context.occurrence.connectionKey ||
    row.projection.desiredDeleted ||
    row.attempt.state === "invalidated"
  )
    return { refused: "target_unauthorized" };
  if (!(await isResultProjectionDisclosureLive(tx, row.projection)))
    return { refused: "target_stale" };
  if (row.channel.privacy === "private" && row.channel.ownerUserId !== userId)
    return { refused: "target_unauthorized" };
  const embed = resultEmbedDecision(context);
  if (embed) {
    const [handle] = await tx
      .select()
      .from(slackReviewCapabilities)
      .where(
        and(
          eq(slackReviewCapabilities.id, embed.capabilityId),
          sql`${slackReviewCapabilities.expiresAt} > clock_timestamp()`,
        ),
      );
    if (
      !handle ||
      handle.projectionId !== row.projection.id ||
      handle.userId !== userId ||
      handle.accountId !== context.occurrence.accountId ||
      handle.accountIntegrationId !== context.occurrence.connectionKey ||
      handle.externalUserId !== context.actor.providerUserId ||
      handle.attemptId !== row.attempt.id ||
      context.target.generation !== 0
    )
      return { refused: "target_unauthorized" };
  } else {
    if (
      context.target.generation > row.projection.generation ||
      ((options.mode === "execute" || context.target.kind.endsWith("_open")) &&
        context.target.generation !== row.projection.generation)
    )
      return { refused: "target_stale" };
  }
  const payload = context.occurrence.payload;
  if (
    !isJsonObject(payload) ||
    payload.channelId !== row.channel.coordinates.channel ||
    (row.channel.coordinates.thread_ts && payload.threadTs !== row.channel.coordinates.thread_ts)
  )
    return { refused: "target_unauthorized" };
  if (
    options.mode === "execute" &&
    !embed &&
    (row.attempt.state !== "submitted" ||
      row.result.state !== "open" ||
      row.result.currentAttemptId !== row.attempt.id)
  )
    return { refused: "target_stale" };
  return { ok: true as const };
}

async function requestChangesModal(
  tx: Tx,
  context: CapabilityAuthorizationContext,
  previous?: JsonValue,
): Promise<JsonValue> {
  const row = await resultProjectionForCapability(tx, context);
  if (!row) throw new RoutingRefusal("target_missing");
  const view = previous && isJsonObject(previous) ? previous.view : null;
  const metadata = view && isJsonObject(view) ? jsonStringField(view, "private_metadata") : null;
  // Only a persisted modal receipt can supply the child target, never the incoming press payload.
  const child = metadata
    ? z.object({ capability: z.string() }).safeParse(JSON.parse(metadata))
    : null;
  const retained = child?.success ? parseSlackCapabilityValue(child.data.capability) : null;
  const targetId =
    retained?.kind === "result.request_changes" &&
    retained.taskId === row.projection.taskId &&
    retained.generation === row.projection.generation &&
    retained.targetId.startsWith(`${row.projection.id}:`)
      ? retained.targetId
      : `${row.projection.id}:${randomUUID()}`;
  const value = slackCapabilityValue({
    kind: "result.request_changes",
    targetId,
    taskId: row.projection.taskId,
    generation: row.projection.generation,
    exp: Math.min(context.target.exp, Math.floor((await dueWorkTime(tx)).getTime() / 1000) + 900),
  });
  return {
    ui: "modal",
    view: {
      type: "modal",
      callback_id: "result.request_changes",
      private_metadata: JSON.stringify({
        capability: value,
        threadTs: row.channel.coordinates.thread_ts ?? null,
      }),
      title: { type: "plain_text", text: "Request changes" },
      submit: { type: "plain_text", text: "Send" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        {
          type: "input",
          block_id: "feedback",
          label: { type: "plain_text", text: "What should change?" },
          element: {
            type: "plain_text_input",
            action_id: "feedback",
            multiline: true,
            max_length: 8192,
          },
        },
      ],
    },
  };
}

export function resultReviewCommandId(context: CapabilityAuthorizationContext): string {
  return (
    resultEmbedDecision(context)?.commandId ??
    `slack-result:${createHash("sha256")
      .update(
        JSON.stringify([
          context.target.kind,
          context.target.targetId,
          context.target.generation,
          context.actor.uncUserId,
        ]),
      )
      .digest("hex")}`
  );
}

async function execute(tx: Tx, context: CapabilityContext): Promise<JsonValue> {
  const row = await resultProjectionForCapability(tx, context);
  const userId = context.actor.uncUserId;
  if (!row || !userId || !context.review) throw new RoutingRefusal("target_unauthorized");
  assertCapabilityReviewAuthority(tx, context.review, {
    taskId: row.projection.taskId,
    targetId: context.target.targetId,
    generation: context.target.generation,
    userId,
  });
  const commandId = resultReviewCommandId(context);
  const base = {
    taskId: row.projection.taskId,
    resultId: row.attempt.resultId,
    attemptId: row.attempt.id,
    actorUserId: userId,
    commandId,
  };
  if (context.target.kind === "result.request_changes_open") {
    return requestChangesModal(tx, context);
  }
  if (context.target.kind === "result.accept" || context.target.kind === "result.approve") {
    const committed = await acceptResultAsMemberInTransaction(tx, {
      ...base,
      action: {
        kind:
          context.target.kind === "result.approve" ? "approve_deliverable" : "accept_deliverable",
        ownerKind: "result",
        ownerId: row.attempt.id,
      },
    });
    context.afterCommit((db) => publishResultReviewPostcommit(db, committed.postcommit));
    return {
      outcome:
        "approved" in committed.outcome
          ? "approved"
          : "kind" in committed.outcome
            ? "document_application_pending"
            : "accepted",
      replayed: "replayed" in committed.outcome ? committed.outcome.replayed : false,
    };
  }
  const { feedback, authored } = changesFeedback(context);
  if (!feedback?.trim() || feedback.length > 100_000) throw new RoutingRefusal("invalid_request");
  const markdown = authoredFeedbackMarkdown(authored);
  const committed = await requestResultChangesAsMemberInTransaction(tx, {
    ...base,
    action: { kind: "reject_deliverable", ownerKind: "result", ownerId: row.attempt.id },
    feedback,
    authorControlledFeedback: markdown,
    grantsDocuments: markdown !== undefined,
    externalBestEffort: true,
  });
  context.afterCommit((db) => publishResultReviewPostcommit(db, committed.postcommit));
  return { outcome: "changes_requested", replayed: committed.outcome.replayed };
}

const handler: CapabilityHandler = {
  async prevalidate(db, context) {
    if (context.target.kind !== "result.request_changes") return undefined;
    const row = await resultProjectionForCapability(db, context);
    const userId = context.actor.uncUserId;
    if (!row || !userId) return { refused: "target_unauthorized" };
    const embed = resultEmbedDecision(context);
    const { feedback, authored } = changesFeedback(context);
    if (!feedback?.trim() || feedback.length > 100_000) return { refused: "invalid_request" };
    const markdown = authoredFeedbackMarkdown(authored);
    await prevalidateMemberResultChanges(db, {
      taskId: row.projection.taskId,
      resultId: row.attempt.resultId,
      attemptId: row.attempt.id,
      actorUserId: userId,
      commandId: embed?.commandId ?? `slack-prevalidate:${context.target.targetId}`,
      action: { kind: "reject_deliverable", ownerKind: "result", ownerId: row.attempt.id },
      feedback,
      authorControlledFeedback: markdown,
      grantsDocuments: markdown !== undefined,
      externalBestEffort: true,
    });
    return undefined;
  },
  prepare,
  authorize: authorizeResultProjectionCapability,
  execute,
  async afterRollback(db, context, error) {
    if (error instanceof ResultAcceptanceRefusedError)
      return { refused: await slackResultAcceptanceRefusalReason(db, error, context.occurrence) };
    if (error instanceof GoalDocumentPublicationConflictError) {
      await recordGoalDocumentReviewConflictAfterRollback(db, error);
      return { refused: "result_document_conflict" };
    }
    if (error instanceof ResultDocumentProposalConflictError) {
      await recordResultReviewDocumentConflictAfterRollback(db, error);
      return { refused: "result_document_conflict" };
    }
    if (error instanceof ValidationCancellationConflictError) return { refused: "target_stale" };
    if (isMcpToolError(error)) return { refused: "result_review_conflict" };
    return undefined;
  },
};
let registered = false;
export function registerResultCardCapabilities(): void {
  if (registered) return;
  registered = true;
  registerCapabilityHandler("result.accept", handler);
  registerCapabilityHandler("result.approve", { ...handler, actorScoped: true });
  registerCapabilityHandler("result.request_changes", { ...handler, actorScoped: true });
  registerCapabilityHandler("result.request_changes_open", {
    ...handler,
    actorScoped: true,
    opensModal: true,
    replayResult: requestChangesModal,
  });
}
