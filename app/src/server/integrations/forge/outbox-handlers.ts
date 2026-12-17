import { promptMessage } from "./prompt";
import { stagedOperation } from "../outbound/forge-lane";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import {
  admitExternalOutbox,
  confirmExternalOutboxDispatch,
  confirmExternalOutboxReconcile,
  externalOutboxClient,
  prepareExternalOutboxClient,
  forgeOutboxMethods,
} from "../outbound/external-failure";
import { classifyExternalFailure, externalFailureFromError } from "@/server/external-failure";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  forgeChannelComments,
  forgeIdentityPrompts,
  integrationOutbox,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
import { dbNow } from "@/server/db/sql-clock";
import {
  GitProviderError,
  GitProviderRateLimitedError,
  RepositoryIdentityPreparationError,
} from "@/server/git/errors";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import {
  isRepositoryRuntimeWaitable,
  REPOSITORY_RUNTIME_WAIT_MS,
} from "@/server/runtime/repository-reach";
import { CommandNotDispatchedError } from "@/server/runtime/connection";
import type {
  ChannelOutboundSpec,
  DispatchOutcome,
  OutboundDestinationInput,
  OutboxHandlerContext,
  OutboxRow,
  ReconcileHandler,
} from "../routing/registry";
import { resolveForgeIdentityPromptOrigin } from "./authority";
import {
  forgeAuthorityKind,
  forgeReactionSchema,
  type ForgeSendCoordinates,
  type ForgeProvider,
} from "./contracts";
import { forgePublicCoordinatesSchema } from "./destinations";
import { forgeConversationLabel } from "@/lib/forge-labels";
import { forgeSendFence, recheckForgeSendDestination } from "./channel-kinds";
import {
  createForgeSendPreparer,
  forgeRuntimeAbsent,
  forgeSendCoordinates,
  remoteForgeSendRefusal,
} from "./send-evidence";
import {
  defaultForgeClientFactory,
  withForgeContactWitness,
  type ForgeClientFactory,
} from "./runtime-client";
import { resolveForgePostingIdentity } from "./posting-identity";
import {
  FORGE_COMMAND_WINDOW_MS,
  forgeCheckpointSchema,
  forgeOutboxReceipt,
  reconcileForgeComment,
  type ForgeCheckpoint,
} from "./outbox-reconcile";

export const FORGE_OUTBOX_ERROR_CODES = [
  "hold_inactive",
  "posting_identity_mismatch",
  "repository_identity_mismatch",
  "comment_receipt_missing",
  "send_evidence_stale",
  "runtime_required",
  "prepare_timeout",
  "rate_limited",
  "destination_deleted",
  "destination_access_revoked",
  "provider_rejected",
  "repository_id_repair",
  "remote_forge_send_unsupported",
] as const;
export interface ForgeOutboundDependencies {
  clientFactory?: ForgeClientFactory;
  resolvePostingIdentity?: typeof resolveForgePostingIdentity;
  signInUrl?: string;
}
function forgeWriteFailure(error: Error | null): DispatchOutcome {
  if (error instanceof ExternalAdmissionSupersededError)
    return { not_sent: true, retryable: true, admissionSuperseded: true };
  const failure = error
    ? (externalFailureFromError(error)?.failure ?? classifyExternalFailure(error))
    : null;
  if (error instanceof RepositoryIdentityPreparationError) {
    if (failure?.disposition === "wait")
      return { not_sent: true, retryable: true, runtimeRequired: true };
    if (failure?.disposition === "transient") return { not_sent: true, retryable: true };
    if (failure?.disposition === "access" || failure?.disposition === "unit")
      return { rejected: true, code: "repository_id_repair" };
    return { not_sent: true, retryable: true };
  }
  if (error instanceof GitProviderError && error.errorClass === "repository_identity_mismatch")
    return { rejected: true, code: "repository_identity_mismatch" };
  if (failure?.disposition === "access")
    return { rejected: true, code: "destination_access_revoked" };

  if (error instanceof GitProviderRateLimitedError)
    return { rate_limited: true, retryAfterMs: 1000 };
  if (forgeRuntimeAbsent(error)) return { not_sent: true, retryable: true, runtimeRequired: true };
  if (error instanceof CommandNotDispatchedError) return { not_sent: true, retryable: true };
  if (
    error instanceof GitProviderError &&
    [
      "not_found",
      "unauthorized",
      "forbidden",
      "conflict",
      "invalid",
      "redaction_capacity_exceeded",
    ].includes(error.errorClass ?? "")
  )
    return {
      rejected: true,
      code:
        error.errorClass === "not_found"
          ? "destination_deleted"
          : error.errorClass === "forbidden" || error.errorClass === "unauthorized"
            ? "destination_access_revoked"
            : "provider_rejected",
    };
  return { ambiguous: true };
}
export function classifyForgeWriteFailure(error: Error | null): DispatchOutcome {
  return {
    ...forgeWriteFailure(error),
    external: error ? externalFailureFromError(error) : undefined,
  };
}
function target(coordinates: ForgeSendCoordinates) {
  return { kind: coordinates.targetKind, number: coordinates.number };
}
function markedBody(text: string, marker: string) {
  return `${text}\n\n${marker}`;
}
function markerFor(op: OutboxRow) {
  return `<!-- unc:outbox:${op.id} -->`;
}

export function createForgeOutbound(
  provider: ForgeProvider,
  dependencies: ForgeOutboundDependencies = {},
): { outbound: ChannelOutboundSpec; identityPrompt: ChannelOutboundSpec } {
  const factory = dependencies.clientFactory ?? defaultForgeClientFactory;
  const postingIdentity = dependencies.resolvePostingIdentity ?? resolveForgePostingIdentity;
  async function saveReceipt(
    db: AppDb,
    op: OutboxRow,
    checkpoint: ForgeCheckpoint,
    comment: { commentId: string; url: string; authorId: string },
    role: "message" | "status",
  ) {
    if (!op.channelId) return;
    await db
      .update(forgeChannelComments)
      .set({ commentId: comment.commentId, url: comment.url })
      .where(
        and(
          eq(forgeChannelComments.channelId, op.channelId),
          eq(forgeChannelComments.marker, checkpoint.marker),
          eq(forgeChannelComments.authorId, comment.authorId),
        ),
      );
    if (role === "message")
      await db
        .insert(forgeChannelComments)
        .values({
          channelId: op.channelId,
          role,
          outboxOpId: op.id,
          marker: checkpoint.marker,
          authorId: comment.authorId,
          commentId: comment.commentId,
          url: comment.url,
          reconcileAfter: new Date(checkpoint.reconcileAfter),
        })
        .onConflictDoNothing();
  }
  async function dispatch(
    op: OutboxRow,
    destination: OutboundDestinationInput,
    ctx: OutboxHandlerContext,
  ): Promise<DispatchOutcome> {
    let mutationStarted = false;
    let providerContacted = false;
    try {
      const remoteRefusal = await remoteForgeSendRefusal(ctx.db, destination);
      if (remoteRefusal) return { rejected: true, code: remoteRefusal, providerContacted: false };
      const payload = op.payload;
      if (!("op" in payload)) return { rejected: true, code: "channel_op_unsupported" };
      const coordinates = await forgeSendCoordinates(ctx.db, destination);
      if (!coordinates || coordinates.authority.provider !== provider)
        return { rejected: true, code: "destination_unauthorized" };
      const deadlineAt = Date.now() + FORGE_COMMAND_WINDOW_MS;
      const client = withForgeContactWitness(
        externalOutboxClient(
          ctx.db,
          op,
          await prepareExternalOutboxClient(ctx.db, op, "getPostingIdentity", () =>
            factory(ctx.db, coordinates.authority, {
              projectId:
                "prompt" in coordinates
                  ? coordinates.authority.anchor.projectId
                  : (destination.projectId ?? undefined),
              signal: ctx.signal,
              dispatchLease: ctx.dispatchLease,
              deadlineAt,
            }),
          ),
          forgeOutboxMethods,
        ),
        () => {
          providerContacted = true;
        },
      );
      if (payload.op === "identity_prompt" && !stagedOperation(op)) {
        if (
          destination.subject !== "connection_user" ||
          !("identity_hold" in destination.authorization) ||
          payload.holdId !== destination.authorization.identity_hold
        )
          return { rejected: true, code: "destination_unauthorized" };
        const origin = await resolveForgeIdentityPromptOrigin(ctx.db, payload.holdId);
        if (!origin || origin.providerUserId !== destination.recipientProviderUserId)
          return { rejected: true, code: "hold_inactive" };
        const hold = await loadIdentityHoldOrigin(ctx.db, payload.holdId);
        const [clock] = await ctx.db
          .select({ now: dbNow().mapWith(integrationInboxDeliveries.admittedAt) })
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, payload.holdId));
        if (
          !hold ||
          !clock ||
          hold.status !== "awaiting_identity" ||
          !hold.expiresAt ||
          hold.expiresAt <= clock.now
        )
          return { rejected: true, code: "hold_inactive" };
      }
      const identity = await postingIdentity(ctx.db, coordinates.authority, client);
      let marker = markerFor(op);
      let commentId: string | undefined;
      if (payload.op === "update") {
        if (!op.channelId) return { rejected: true, code: "comment_receipt_missing" };
        const [receipt] = await ctx.db
          .select()
          .from(forgeChannelComments)
          .where(
            and(
              eq(forgeChannelComments.channelId, op.channelId),
              eq(forgeChannelComments.commentId, payload.providerMessageId),
            ),
          );
        if (!receipt) return { rejected: true, code: "comment_receipt_missing" };
        if (receipt.authorId !== identity.authorId)
          return { rejected: true, code: "posting_identity_mismatch" };
        marker = receipt.marker;
        commentId = receipt.commentId ?? undefined;
      }
      const checkpoint: ForgeCheckpoint = {
        coordinates,
        authorId: identity.authorId,
        marker,
        reconcileAfter: deadlineAt + 5000,
        opId: op.id,
        resendCount: op.resendCount,
        ...(commentId ? { commentId } : {}),
      };
      if (payload.op === "identity_prompt" && !stagedOperation(op)) {
        const where = and(
          eq(forgeIdentityPrompts.accountId, op.accountId),
          eq(forgeIdentityPrompts.host, coordinates.host),
          eq(forgeIdentityPrompts.repoId, coordinates.repoId),
          eq(forgeIdentityPrompts.targetKind, coordinates.targetKind),
          eq(forgeIdentityPrompts.number, coordinates.number),
          eq(
            forgeIdentityPrompts.providerUserId,
            destination.subject === "connection_user" ? destination.recipientProviderUserId : "",
          ),
        );
        await ctx.db
          .insert(forgeIdentityPrompts)
          .values({
            accountId: op.accountId,
            host: coordinates.host,
            repoId: coordinates.repoId,
            targetKind: coordinates.targetKind,
            number: coordinates.number,
            providerUserId:
              destination.subject === "connection_user" ? destination.recipientProviderUserId : "",
            outboxOpId: op.id,
            coordinates,
          })
          .onConflictDoNothing();
        const [reserved] = await ctx.db.select().from(forgeIdentityPrompts).where(where);
        if (!reserved) return { rejected: true, code: "destination_unauthorized" };
        if (reserved.outboxOpId !== op.id || reserved.state === "sent")
          return { sent: true, providerContacted };
        if (reserved.state === "unconfirmed" || op.resendCount > 0) return { ambiguous: true };
      }
      if (payload.op === "reaction" && payload.remove) {
        if (!op.channelId) return { rejected: true, code: "comment_receipt_missing" };
        // A removal uses the exact reaction receipt, never a name-based deletion.
        const rows = await ctx.db
          .select({ payload: integrationOutbox.payload, receipt: integrationOutbox.receipt })
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, op.channelId),
              eq(integrationOutbox.op, "reaction"),
              eq(integrationOutbox.status, "sent"),
            ),
          )
          .orderBy(desc(integrationOutbox.createdAt), desc(integrationOutbox.id));
        const match = rows.find(
          (row) =>
            "op" in row.payload &&
            row.payload.op === "reaction" &&
            !row.payload.remove &&
            row.payload.providerMessageId === payload.providerMessageId &&
            row.payload.reaction === payload.reaction,
        );
        const receipt = z
          .object({ reactionId: z.string(), authorId: z.string() })
          .safeParse(match?.receipt?.providerReceipt);
        if (!receipt.success) return { rejected: true, code: "comment_receipt_missing" };
        if (receipt.data.authorId !== identity.authorId)
          return { rejected: true, code: "posting_identity_mismatch" };
        checkpoint.reactionId = receipt.data.reactionId;
      }
      const text =
        payload.op === "identity_prompt"
          ? stagedOperation(op)
            ? promptMessage(provider)
            : `Sign in to unc with your ${provider === "github" ? "GitHub" : "GitLab"} account to continue: ${dependencies.signInUrl ?? `${resolvePublicOrigin()}/login`}`
          : "text" in payload
            ? (payload.text ?? "")
            : "";
      const body = markedBody(text, marker);
      if (
        ["post", "create_root", "result_card", "update", "status", "identity_prompt"].includes(
          payload.op,
        ) &&
        Buffer.byteLength(body, "utf8") > 65536
      )
        return { rejected: true, code: "invalid_payload" };
      await ctx.checkpoint(checkpoint);
      mutationStarted = true;
      if (
        ["post", "create_root", "result_card", "update", "status", "identity_prompt"].includes(
          payload.op,
        )
      ) {
        const result = commentId
          ? await client.updateComment({
              target: target(coordinates),
              commentId,
              body,
            })
          : await client.postComment({
              target: target(coordinates),
              body,
            });
        if (result.authorId !== identity.authorId) {
          if (payload.op === "identity_prompt" && !stagedOperation(op))
            await ctx.db
              .update(forgeIdentityPrompts)
              .set({ state: "unconfirmed" })
              .where(eq(forgeIdentityPrompts.outboxOpId, op.id));
          return { ambiguous: true, code: "posting_identity_mismatch" };
        }
        if (!("sourceAuthority" in coordinates))
          await saveReceipt(ctx.db, op, checkpoint, result, "message");
        if (payload.op === "identity_prompt" && !stagedOperation(op))
          await ctx.db
            .update(forgeIdentityPrompts)
            .set({ state: "sent" })
            .where(eq(forgeIdentityPrompts.outboxOpId, op.id));
        return {
          sent: true,
          providerContacted,
          providerMessageId: result.commentId,
          receipt: forgeOutboxReceipt(coordinates, result, marker),
        };
      }
      if (payload.op === "delete") {
        await client.deleteComment({
          target: target(coordinates),
          commentId: payload.providerMessageId,
        });
        return { sent: true, providerContacted };
      }
      if (payload.op === "reaction") {
        const reaction = forgeReactionSchema.safeParse(payload.reaction);
        if (!reaction.success) return { rejected: true, code: "invalid_payload" };
        if (payload.remove && checkpoint.reactionId) {
          await client.removeReaction({
            target: target(coordinates),
            commentId: payload.providerMessageId,
            reactionId: checkpoint.reactionId,
          });
          return { sent: true, providerContacted };
        }
        const result = await client.addReaction({
          target: target(coordinates),
          commentId: payload.providerMessageId,
          reaction: reaction.data,
          authorId: identity.authorId,
        });
        return {
          sent: true,
          providerContacted,
          receipt: { providerReceipt: { ...result, authorId: identity.authorId } },
        };
      }
      return { rejected: true, code: "channel_op_unsupported" };
    } catch (error) {
      if (
        mutationStarted &&
        stagedOperation(op) &&
        !(error instanceof CommandNotDispatchedError) &&
        !(error instanceof ExternalAdmissionSupersededError) &&
        !(
          (error instanceof GitProviderError || error instanceof RuntimeRequiredError) &&
          error.mutationUnsent
        )
      )
        return { ambiguous: true, providerContacted };
      const outcome = classifyForgeWriteFailure(error instanceof Error ? error : null);
      // After a staged checkpoint the guard above admits only certified non-sends.
      if (mutationStarted && stagedOperation(op) && !("not_sent" in outcome))
        return {
          not_sent: true,
          retryable: true,
          providerContacted: false,
          external: outcome.external,
        };
      if (mutationStarted && "ambiguous" in outcome && op.op === "identity_prompt")
        await ctx.db
          .update(forgeIdentityPrompts)
          .set({ state: "unconfirmed" })
          .where(eq(forgeIdentityPrompts.outboxOpId, op.id));
      // Reads cannot create an ambiguous write; safely retry preparation failures.
      return !mutationStarted && "ambiguous" in outcome
        ? { not_sent: true, providerContacted, retryable: true, external: outcome.external }
        : {
            ...outcome,
            providerContacted:
              outcome.external?.admission.blocked ||
              error instanceof RuntimeRequiredError ||
              error instanceof CommandNotDispatchedError
                ? false
                : providerContacted,
          };
    }
  }
  const reconcile: ReconcileHandler = {
    notBefore(op) {
      const parsed = forgeCheckpointSchema.safeParse(op.providerCheckpoint);
      return parsed.success &&
        parsed.data.opId === op.id &&
        parsed.data.resendCount === op.resendCount &&
        !parsed.data.commentId
        ? new Date(parsed.data.reconcileAfter)
        : null;
    },
    async reconcile(op, destination, ctx) {
      let providerContacted = false;
      try {
        // An unsupported remote attempt must never fall back to a scalar sender.
        if (await remoteForgeSendRefusal(ctx.db, destination)) return { unknown: true };
        if (!["post", "create_root", "result_card", "status", "identity_prompt"].includes(op.op))
          return { unknown: true };
        const parsed = forgeCheckpointSchema.safeParse(ctx.providerCheckpoint);
        if (!parsed.success || parsed.data.commentId) return { unknown: true };
        const coordinates = await forgeSendCoordinates(ctx.db, destination);
        if (!coordinates || !isDeepStrictEqual(coordinates, parsed.data.coordinates))
          return { unknown: true };
        const client = externalOutboxClient(
          ctx.db,
          op,
          await prepareExternalOutboxClient(ctx.db, op, "findCommentByMarker", () =>
            factory(ctx.db, coordinates.authority, {
              projectId:
                "prompt" in coordinates
                  ? coordinates.authority.anchor.projectId
                  : (destination.projectId ?? undefined),
              signal: ctx.signal,
              dispatchLease: ctx.dispatchLease,
            }),
          ),
          forgeOutboxMethods,
        );
        if ("prompt" in coordinates) {
          if (Date.now() < parsed.data.reconcileAfter)
            return { deferred: true, retryAt: parsed.data.reconcileAfter };
          providerContacted = true;
          const current = await client.getCommentTarget({ target: target(coordinates) });
          if (current.confidential !== coordinates.confidential)
            return { unknown: true, providerContacted };
        }
        const result = await reconcileForgeComment(client, op, parsed.data, () => {
          providerContacted = true;
        });
        if ("found" in result) {
          const receipt = z
            .object({ commentId: z.string(), url: z.string(), authorId: z.string() })
            .safeParse(result.receipt.providerReceipt);
          if (receipt.success && !("sourceAuthority" in coordinates))
            await saveReceipt(ctx.db, op, parsed.data, receipt.data, "message");
          if (op.op === "identity_prompt" && !stagedOperation(op))
            await ctx.db
              .update(forgeIdentityPrompts)
              .set({ state: "sent" })
              .where(eq(forgeIdentityPrompts.outboxOpId, op.id));
        }
        return { ...result, providerContacted };
      } catch (error) {
        if (error instanceof ExternalAdmissionSupersededError)
          return { not_sent: true, retryable: true, admissionSuperseded: true };
        if (
          error instanceof GitProviderError &&
          error.errorClass === "repository_identity_mismatch"
        )
          return {
            rejected: true,
            code: "repository_identity_mismatch",
            providerContacted,
            external: externalFailureFromError(error),
          };
        if (
          forgeRuntimeAbsent(error instanceof Error ? error : null) &&
          (await isRepositoryRuntimeWaitable(ctx.db, op.accountId))
        )
          return { deferred: true, retryAt: Date.now() + REPOSITORY_RUNTIME_WAIT_MS };
        if (error instanceof GitProviderRateLimitedError)
          return {
            rate_limited: true,
            retryAfterMs: 1000,
            providerContacted,
            external: externalFailureFromError(error),
          };
        return {
          unknown: true,
          providerContacted,
          external: error instanceof Error ? externalFailureFromError(error) : undefined,
        };
      }
    },
  };
  const outbound: ChannelOutboundSpec = {
    externalAdmission: admitExternalOutbox,
    errorCodes: FORGE_OUTBOX_ERROR_CODES,
    supportedOps: ["post", "update", "delete", "reaction", "result_card"],
    postable: true,
    handlers: Object.fromEntries(
      ["post", "create_root", "update", "delete", "reaction", "result_card", "identity_prompt"].map(
        (op) => [op, confirmExternalOutboxDispatch({ dispatch })],
      ),
    ),
    reconcile: confirmExternalOutboxReconcile(reconcile),
    prepareSend: createForgeSendPreparer(factory),
    rootRequired: () => false,
    sendAuthorityKind: forgeAuthorityKind(provider),
    sendFence: (input) => forgeSendFence(provider, input),
    recheckDestination: recheckForgeSendDestination,
    inPlaceStatus: {
      maxProcessingMs: FORGE_COMMAND_WINDOW_MS,
      applyLatest: async (state, _seq, destination, ctx) =>
        confirmExternalOutboxDispatch({ dispatch }).dispatch(
          { ...destination.outboxRow, payload: state },
          destination,
          ctx,
        ),
    },
    resolveDisplayName(_db, input) {
      const parsed = forgePublicCoordinatesSchema.safeParse(input.coordinates);
      return Promise.resolve(parsed.success ? outbound.label(parsed.data) : "Destination");
    },
    label(coordinates) {
      return forgeConversationLabel(provider, forgePublicCoordinatesSchema.parse(coordinates));
    },
  };
  return {
    outbound,
    identityPrompt: {
      ...outbound,
      supportedOps: ["identity_prompt"],
      postable: false,
      inPlaceStatus: undefined,
      handlers: { identity_prompt: confirmExternalOutboxDispatch({ dispatch }) },
      label: () => `${provider} identity prompt`,
    },
  };
}
