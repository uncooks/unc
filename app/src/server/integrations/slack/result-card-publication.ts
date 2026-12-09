import {
  ResultDocumentProposalConflictError,
  recordGoalDocumentReviewConflictAfterRollback,
  recordResultReviewDocumentConflictAfterRollback,
  publishResultReviewPostcommit,
} from "@/server/engine/results/review";
import { ResultAcceptanceRefusedError } from "@/server/engine/results/acceptance-refusal-error";
import { slackResultAcceptanceRefusalReason } from "@/server/engine/results/acceptance-refusal";
import { ValidationCancellationConflictError } from "@/server/engine/validation-cancellation-errors";
import { isMcpToolError } from "@/server/engine/mcp-tool-error";
import { GoalDocumentPublicationConflictError } from "@/server/engine/results/goal-document-publication";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { isJsonObject, jsonStringField, type JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { tasks, slackCanvasPublishRequests, resultReviews } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import {
  getResultDocumentPublicationProvider,
  type ResultDocumentPublicationChoicesInput,
  type ResultDocumentPublicationPreparation,
} from "@/server/engine/results/document-publication";
import { sameResultDocumentPublication } from "@/server/engine/results/document-publication-schema";
import {
  acceptResultAsMemberInTransaction,
  loadMemberResultDecisionActions,
} from "@/server/engine/results/member-decision";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
  resultReviewTransactionAuthorityFences,
} from "@/server/engine/results/review-locks";
import { prelockResultPublicationParticipants } from "@/server/engine/results/publication-authority";
import { assertCapabilityReviewAuthority } from "../routing/capability-preparation";
import {
  registerCapabilityHandler,
  type CapabilityAuthorizationContext,
  type CapabilityHandler,
} from "../routing/registry";
import { RoutingRefusal } from "../routing/settlement";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  authorizeResultProjectionCapability,
  resultEmbedDecision,
  resultProjectionForCapability,
  resultReviewCommandId,
} from "./result-card-capabilities";
import { slackCapabilityValue } from "./press-normalize";
import {
  registerResultCardActions,
  resultCardCapabilityAction,
} from "./result-card-action-registry";
import { SlackCanvasPublicationError } from "./canvas-publication";

export const RESULT_PUBLISH_KIND = "result.publish";
export const RESULT_PUBLISH_CONFIRM_KIND = "result.publish_confirm";
const preparedOpenings = new WeakMap<
  Tx,
  { input: ResultDocumentPublicationChoicesInput; prepared: ResultDocumentPublicationPreparation }
>();
type Request = typeof slackCanvasPublishRequests.$inferSelect;

function refuse(): never {
  throw new RoutingRefusal("publication_unavailable");
}
function openingNonce(context: CapabilityAuthorizationContext): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        context.target.targetId,
        context.target.generation,
        context.actor.uncUserId,
        context.occurrence.occurrenceId,
      ]),
    )
    .digest("hex");
}
async function openingInput(
  db: AppDb | Tx,
  context: CapabilityAuthorizationContext,
): Promise<ResultDocumentPublicationChoicesInput> {
  const row = await resultProjectionForCapability(db, context);
  const actorUserId = context.actor.uncUserId;
  if (!row || !actorUserId || context.target.targetId !== row.projection.id) refuse();
  return {
    taskId: row.projection.taskId,
    resultId: row.attempt.resultId,
    attemptId: row.attempt.id,
    requestNonce: openingNonce(context),
    authenticatedSurface: {
      kind: "card",
      actorUserId,
      projectionId: row.projection.id,
      generation: context.target.generation,
      sourceChannelId: row.channel.id,
      installationId: context.occurrence.connectionKey,
    },
  };
}
function selectedRequestId(context: CapabilityAuthorizationContext): string {
  const embed = resultEmbedDecision(context);
  if (embed) {
    if (embed.documentPublication?.provider !== "slack") refuse();
    return embed.documentPublication.requestId;
  }
  const payload = context.occurrence.payload;
  const state = isJsonObject(payload) ? (payload.state ?? null) : null;
  const block = isJsonObject(state) ? (state.publication ?? null) : null;
  const control = isJsonObject(block) ? (block.destination ?? null) : null;
  const option = isJsonObject(control) ? (control.selected_option ?? null) : null;
  const id = isJsonObject(option) ? jsonStringField(option, "value") : null;
  if (!z.uuid().safeParse(id).success || !id) refuse();
  return id;
}
async function selectedRequest(
  db: AppDb | Tx,
  context: CapabilityAuthorizationContext,
): Promise<Request> {
  const row = await resultProjectionForCapability(db, context);
  const [request] = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(eq(slackCanvasPublishRequests.id, selectedRequestId(context)));
  if (
    !row ||
    !request ||
    request.actorUserId !== context.actor.uncUserId ||
    request.taskId !== context.target.taskId ||
    request.resultId !== row.attempt.resultId ||
    request.attemptId !== row.attempt.id
  )
    refuse();
  const commandId = resultReviewCommandId(context);
  const [review] = await db
    .select({
      publication: resultReviews.documentPublication,
      resultId: resultReviews.resultId,
      attemptId: resultReviews.attemptId,
    })
    .from(resultReviews)
    .where(
      and(
        eq(resultReviews.taskId, request.taskId),
        eq(resultReviews.actorUserId, request.actorUserId),
        eq(resultReviews.commandId, commandId),
      ),
    );
  // A modal receipt cannot replay another selection from the same opening.
  if (
    review &&
    !sameResultDocumentPublication(review.publication, { provider: "slack", requestId: request.id })
  )
    throw new RoutingRefusal("publication_conflict");
  const consumedResume =
    request.consumedAt !== null &&
    request.consumedCommandId === commandId &&
    request.consumedActorUserId === context.actor.uncUserId &&
    review !== undefined &&
    review.resultId === request.resultId &&
    review.attemptId === request.attemptId;
  if (request.consumedAt && !consumedResume) throw new RoutingRefusal("publication_conflict");
  const embed = resultEmbedDecision(context);
  const surface = request.snapshot.surface;
  if (embed) {
    if (
      surface.kind !== "embed" ||
      surface.capabilityId !== embed.capabilityId ||
      surface.actorUserId !== context.actor.uncUserId ||
      surface.projectionId !== row.projection.id ||
      (!consumedResume && surface.generation !== row.projection.generation)
    )
      refuse();
  } else if (
    surface.kind !== "card" ||
    surface.actorUserId !== context.actor.uncUserId ||
    surface.projectionId !== row.projection.id ||
    surface.generation !== context.target.generation ||
    surface.sourceChannelId !== row.channel.id ||
    surface.installationId !== context.occurrence.connectionKey ||
    context.target.targetId !== `${row.projection.id}:${request.requestNonce}`
  )
    refuse();
  if (!request.consumedAt && request.expiresAt <= (await dueWorkTime(db)))
    throw new RoutingRefusal("publication_expired");
  return request;
}
async function publicationModal(
  tx: Tx,
  context: CapabilityAuthorizationContext,
): Promise<JsonValue> {
  const opening = preparedOpenings.get(tx);
  if (!opening) refuse();
  const row = await resultProjectionForCapability(tx, context);
  if (!row) refuse();
  const choices = await getResultDocumentPublicationProvider("slack").createChoicesInTransaction(
    tx,
    opening.input,
    opening.prepared.fingerprint,
  );
  const now = await dueWorkTime(tx);
  if (!choices.length || choices.some((choice) => choice.expiresAt <= now))
    throw new RoutingRefusal("publication_expired");
  const expires = Math.min(
    context.target.exp,
    ...choices.map((choice) => Math.floor(choice.expiresAt.getTime() / 1000)),
  );
  const capability = slackCapabilityValue({
    kind: RESULT_PUBLISH_CONFIRM_KIND,
    targetId: `${row.projection.id}:${opening.input.requestNonce}`,
    taskId: row.projection.taskId,
    generation: row.projection.generation,
    exp: expires,
  });
  const options = choices.map((choice) => ({
    text: { type: "plain_text", text: choice.label.slice(0, 75) },
    value: choice.documentPublication.requestId,
  }));
  const documents = choices[0]?.documents ?? [];
  const confirmationText =
    choices.length === 1
      ? (choices[0]?.confirmationText ?? "")
      : "Publish " +
        documents.map((document) => document.title).join(", ") +
        " to the channel or person you choose as a live Canvas. Later edits stay in sync.";
  if (confirmationText.length > 3000)
    throw new RoutingRefusal("publication_confirmation_too_large");
  return {
    ui: "modal",
    view: {
      type: "modal",
      callback_id: RESULT_PUBLISH_CONFIRM_KIND,
      private_metadata: JSON.stringify({
        capability,
        c: row.channel.coordinates.channel,
        threadTs: row.channel.coordinates.thread_ts ?? null,
      }),
      title: { type: "plain_text", text: "Publish to Canvas" },
      submit: { type: "plain_text", text: "Publish" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        {
          type: "input",
          block_id: "publication",
          label: { type: "plain_text", text: "Destination" },
          element: {
            type: "static_select",
            action_id: "destination",
            options,
            ...(options.length === 1 ? { initial_option: options[0] } : {}),
          },
        },
        {
          type: "section",
          text: {
            type: "plain_text",
            text: confirmationText,
          },
        },
      ],
    },
  };
}
const openHandler: CapabilityHandler = {
  actorScoped: true,
  opensModal: true,
  async prepare(tx, context) {
    const input = await openingInput(tx, context);
    const prepared = await getResultDocumentPublicationProvider("slack").prepareChoices(tx, input);
    preparedOpenings.set(tx, { input, prepared });
    return {
      fences: prepared.fences,
      beforeAuthority: prepared.participants
        ? (ownerTx) => prepared.participants?.beforeAuthority(ownerTx) ?? Promise.resolve()
        : undefined,
      async prelock(ownerTx) {
        if (!prepared.participants) return;
        await ownerTx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, input.taskId))
          .for(TASK_ROW_LOCK);
        await prepared.participants.afterAuthority(ownerTx);
      },
    };
  },
  async authorize(tx, context, options) {
    const checked = await authorizeResultProjectionCapability(tx, context, options);
    if ("refused" in checked) return checked;
    const row = await resultProjectionForCapability(tx, context);
    if (
      !row ||
      context.target.targetId !== row.projection.id ||
      context.target.generation !== row.projection.generation ||
      row.attempt.state !== "submitted" ||
      row.result.state !== "open" ||
      row.result.currentAttemptId !== row.attempt.id
    )
      return { refused: "target_stale" };
    const actions = await loadMemberResultDecisionActions(tx, {
      taskId: row.projection.taskId,
      attemptId: row.attempt.id,
      actorUserId: context.actor.uncUserId,
      sourceChannelId: row.channel.id,
    });
    return actions.includes("accept_and_publish") ? { ok: true } : { refused: "target_stale" };
  },
  execute: publicationModal,
  replayResult: publicationModal,
};
const confirmHandler: CapabilityHandler = {
  actorScoped: true,
  async authorizeExpiredReplay(tx, context) {
    // Embed handles retain their independent deadline; only card confirmations qualify.
    if (context.occurrence.provider !== "slack" || resultEmbedDecision(context))
      return { refused: "invalid_capability" };
    const request = await selectedRequest(tx, context);
    if (!request.consumedAt) return { refused: "invalid_capability" };
    const checked = await authorizeResultProjectionCapability(tx, context, { mode: "replay" });
    if ("refused" in checked) return checked;
    return { ok: true };
  },
  async prepare(tx, context) {
    const request = await selectedRequest(tx, context);
    const prepared = await prepareResultReviewTransaction(tx, {
      taskId: request.taskId,
      resultId: request.resultId,
      attemptId: request.attemptId,
      decision: "accept",
      publicationAdmission: {
        taskId: request.taskId,
        resultId: request.resultId,
        attemptId: request.attemptId,
        actorUserId: request.actorUserId,
        commandId: resultReviewCommandId(context),
        publication: { provider: "slack", requestId: request.id },
      },
    });
    const publication = prepared.publicationPreparation;
    return {
      review: true,
      beforeAuthority: publication
        ? (ownerTx) => prelockResultPublicationParticipants(ownerTx, publication)
        : undefined,
      fences: await resultReviewTransactionAuthorityFences(tx, prepared),
      prelock: (ownerTx) => prelockResultReviewTransaction(ownerTx, prepared),
    };
  },
  async authorize(tx, context, options) {
    const checked = await authorizeResultProjectionCapability(tx, context, options);
    if ("refused" in checked) return checked;
    await selectedRequest(tx, context);
    return { ok: true };
  },
  async execute(tx, context) {
    const request = await selectedRequest(tx, context);
    if (!context.review || !context.actor.uncUserId) refuse();
    assertCapabilityReviewAuthority(tx, context.review, {
      taskId: request.taskId,
      targetId: context.target.targetId,
      generation: context.target.generation,
      userId: context.actor.uncUserId,
    });
    const committed = await acceptResultAsMemberInTransaction(tx, {
      taskId: request.taskId,
      resultId: request.resultId,
      attemptId: request.attemptId,
      actorUserId: request.actorUserId,
      commandId: resultReviewCommandId(context),
      action: { kind: "accept_deliverable", ownerKind: "result", ownerId: request.attemptId },
      documentPublication: { provider: "slack", requestId: request.id },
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
  },
};

function publicationErrors(handler: CapabilityHandler): CapabilityHandler {
  return {
    ...handler,
    async afterRollback(db, context, error) {
      if (error instanceof ResultAcceptanceRefusedError)
        return { refused: await slackResultAcceptanceRefusalReason(db, error, context.occurrence) };
      if (error instanceof SlackCanvasPublicationError) return { refused: error.code };
      if (error instanceof GoalDocumentPublicationConflictError) {
        await recordGoalDocumentReviewConflictAfterRollback(db, error);
        return { refused: "result_document_conflict" };
      }
      if (error instanceof ResultDocumentProposalConflictError) {
        await recordResultReviewDocumentConflictAfterRollback(db, error);
        return { refused: "result_document_conflict" };
      }
      if (error instanceof ValidationCancellationConflictError) return { refused: "target_stale" };
      return isMcpToolError(error) ? { refused: "result_review_conflict" } : undefined;
    },
  };
}
let registered = false;
export function registerResultCardPublicationCapabilities(): void {
  if (registered) return;
  registered = true;
  registerCapabilityHandler(RESULT_PUBLISH_KIND, publicationErrors(openHandler));
  registerCapabilityHandler(RESULT_PUBLISH_CONFIRM_KIND, publicationErrors(confirmHandler));
  registerResultCardActions("canvas-publication", (context) => ({
    ...(context.view.memberPublishAvailable
      ? { primary: [resultCardCapabilityAction(context, RESULT_PUBLISH_KIND, "Publish", true)] }
      : {}),
  }));
}
