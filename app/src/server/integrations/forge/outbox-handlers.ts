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
import { forgeAuthorityKind, type ForgeSendCoordinates, type ForgeProvider } from "./contracts";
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
      const coordinates = forgeSendCoordinates(destination);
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
      const identity = await postingIdentity(ctx.db, coordinates.authority, client);
      const marker = markerFor(op);
      if (payload.op !== "post" && payload.op !== "result_card" && payload.op !== "identity_prompt")
        return { rejected: true, code: "channel_op_unsupported" };
      const checkpoint: ForgeCheckpoint = {
        coordinates,
        authorId: identity.authorId,
        marker,
        reconcileAfter: deadlineAt + 5000,
        opId: op.id,
        resendCount: op.resendCount,
      };
      const text = payload.op === "identity_prompt" ? promptMessage(provider) : payload.text;
      const body = markedBody(text, marker);
      if (Buffer.byteLength(body, "utf8") > 65536)
        return { rejected: true, code: "invalid_payload" };
      await ctx.checkpoint(checkpoint);
      mutationStarted = true;
      const result = await client.postComment({ target: target(coordinates), body });
      if (result.authorId !== identity.authorId)
        return { ambiguous: true, code: "posting_identity_mismatch" };
      return {
        sent: true,
        providerContacted,
        providerMessageId: result.commentId,
        receipt: forgeOutboxReceipt(coordinates, result, marker),
      };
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
        if (op.op !== "post" && op.op !== "result_card" && op.op !== "identity_prompt")
          return { unknown: true };
        const parsed = forgeCheckpointSchema.safeParse(ctx.providerCheckpoint);
        if (!parsed.success || parsed.data.commentId) return { unknown: true };
        const coordinates = forgeSendCoordinates(destination);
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
    supportedOps: ["post", "result_card"],
    postable: true,
    handlers: {
      post: confirmExternalOutboxDispatch({ dispatch }),
      result_card: confirmExternalOutboxDispatch({ dispatch }),
    },
    reconcile: confirmExternalOutboxReconcile(reconcile),
    prepareSend: createForgeSendPreparer(factory),
    rootRequired: () => false,
    sendAuthorityKind: forgeAuthorityKind(provider),
    sendFence: (input) => forgeSendFence(provider, input),
    recheckDestination: recheckForgeSendDestination,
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
