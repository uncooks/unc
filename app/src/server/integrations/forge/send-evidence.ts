import { stagedPrompt } from "../outbound/forge-lane";
import { forgePromptCoordinatesSchema } from "./contracts";
import { preparePromptWriter } from "./prompt";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { classifyExternalFailure, externalFailureFromError } from "@/server/external-failure";
import {
  externalOutboxClient,
  forgeOutboxMethods,
  prepareExternalOutboxClient,
} from "../outbound/external-failure";
import { assertDisclosureSend } from "../outbound/disclosure-grants";
import { OutboxError } from "../outbound/errors";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { eq } from "drizzle-orm";
import { tasks } from "@/server/db/schema";
import { automaticResultDestinationAllowed } from "../outbound/channels";
import { readResultAudienceContext } from "../outbound/result-audience";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import {
  GitProviderError,
  GitProviderRateLimitedError,
  RepositoryIdentityPreparationError,
} from "@/server/git/errors";
import { isRuntimeAbsentError, RuntimeRequiredError } from "@/server/git/runtime-required";
import { CommandNotDispatchedError } from "@/server/runtime/connection";
import type { ChannelOutboundSpec, OutboundDestinationInput } from "../routing/registry";
import {
  forgeSendCoordinatesSchema,
  forgeRemoteCoordinatesSchema,
  forgeConnectionKey,
  type ForgeSendCoordinates,
} from "./contracts";
import { resolveForgeIdentityPromptOrigin, revalidateForgeConnection } from "./authority";
import { defaultForgeClientFactory, type ForgeClientFactory } from "./runtime-client";
import { revalidateForgeRemoteAuthority } from "./remote-authority";

export const FORGE_SEND_EVIDENCE_TTL_MS = 60_000;
export const forgeSendEvidenceSchema = z.strictObject({
  coordinates: forgeSendCoordinatesSchema,
  opId: z.string(),
  resendCount: z.number().int(),
  rootGeneration: z.number().int().nullable(),
  preparedAt: z.number().int(),
});
export async function forgeSendCoordinates(
  db: Parameters<NonNullable<ChannelOutboundSpec["prepareSend"]>>[0],
  input: OutboundDestinationInput,
): Promise<ForgeSendCoordinates | null> {
  if (input.subject === "connection_user") {
    if (!("identity_hold" in input.authorization)) return null;
    if (stagedPrompt(input.outboxRow))
      return (
        forgePromptCoordinatesSchema.safeParse(input.outboxRow.destination.coordinates).data ?? null
      );
    const origin = await resolveForgeIdentityPromptOrigin(db, input.authorization.identity_hold);
    return origin?.coordinates ?? null;
  }
  if (input.subject === "task_user") return null;
  const result = forgeSendCoordinatesSchema.safeParse(
    input.subject === "task_channel" ? input.channelRow.coordinates : input.destination.coordinates,
  );
  return result.success ? result.data : null;
}
/** Only explicit posts on a proven pair may use the remote adapter. */
export async function remoteForgeSendRefusal(
  db: Parameters<NonNullable<ChannelOutboundSpec["prepareSend"]>>[0],
  input: OutboundDestinationInput,
) {
  const destination = input.outboxRow.destination;
  const liveCoordinates =
    input.subject === "task_channel"
      ? input.channelRow.coordinates
      : input.subject === "pre_task" || input.subject === "provider_projection"
        ? input.destination.coordinates
        : destination.coordinates;
  if (stagedPrompt(input.outboxRow)) {
    const c = forgePromptCoordinatesSchema.safeParse(destination.coordinates).data;
    if (
      !c ||
      input.subject !== "connection_user" ||
      c.prompt.holdId !== input.outboxRow.identityHoldId ||
      c.prompt.sender !== input.recipientProviderUserId
    )
      return "destination_unauthorized";
    const read = input.purpose === "reconcile";
    return (await revalidateForgeRemoteAuthority(
      db,
      c.authority,
      read ? {} : { activation: "enabled" },
    )) &&
      (await revalidateForgeRemoteAuthority(
        db,
        c.sourceAuthority,
        read ? {} : { activation: "epoch" },
      ))
      ? null
      : "destination_access_revoked";
  }
  const saved = forgeRemoteCoordinatesSchema.safeParse(destination.coordinates);
  const current = forgeRemoteCoordinatesSchema.safeParse(liveCoordinates);
  if (!saved.success && !current.success) return null;
  if (!saved.success || !current.success || !isDeepStrictEqual(current.data, saved.data))
    return "destination_unauthorized";
  const { authority, connectionKey, host, repoId, repoPath } = saved.data;
  if (
    authority.accountId !== input.accountId ||
    authority.anchor.projectId !== input.projectId ||
    authority.provider !== destination.provider ||
    connectionKey !== destination.connection.connectionKey ||
    connectionKey !== forgeConnectionKey(authority.provider, authority.config) ||
    host !== authority.repository.host ||
    repoId !== authority.repository.id ||
    repoPath !== authority.repository.fullPath
  )
    return "destination_unauthorized";
  if (!(await revalidateForgeRemoteAuthority(db, authority, { activation: "enabled" })))
    return "destination_access_revoked";
  if (
    input.subject !== "task_channel" ||
    input.outboxRow.op !== "post" ||
    input.outboxRow.actor?.kind !== "agent" ||
    !saved.data.sourceAuthority
  )
    return "remote_forge_send_unsupported";
  if (
    !(await revalidateForgeRemoteAuthority(db, saved.data.sourceAuthority, { activation: "epoch" }))
  )
    return "destination_access_revoked";
  return null;
}
export function verifyForgeSendEvidence(
  input: OutboundDestinationInput,
  coordinates: ForgeSendCoordinates,
  evidence?: JsonValue,
): boolean {
  if (input.purpose === "reconcile" || input.purpose === "enqueue") return true;
  const parsed = forgeSendEvidenceSchema.safeParse(evidence);
  return (
    parsed.success &&
    parsed.data.opId === input.outboxRow.id &&
    parsed.data.resendCount === input.outboxRow.resendCount &&
    parsed.data.rootGeneration === input.outboxRow.rootGeneration &&
    parsed.data.preparedAt <= Date.now() &&
    Date.now() - parsed.data.preparedAt <= FORGE_SEND_EVIDENCE_TTL_MS &&
    isDeepStrictEqual(parsed.data.coordinates, coordinates)
  );
}
async function automaticDestinationAllowed(
  db: Parameters<NonNullable<ChannelOutboundSpec["prepareSend"]>>[0],
  input: OutboundDestinationInput,
): Promise<boolean> {
  if (input.subject !== "task_channel") return true;
  if (input.outboxRow.disclosureGrantId) {
    if (
      input.outboxRow.taskId !== input.channelRow.taskId ||
      input.outboxRow.channelId !== input.channelRow.id
    )
      throw new OutboxError("destination_unauthorized");
    await db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, input.channelRow.taskId))
        .for(TASK_ROW_LOCK);
      await assertDisclosureSend(tx, input.outboxRow);
    });
    return true;
  }
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.channelRow.taskId));
  return Boolean(
    task &&
    automaticResultDestinationAllowed(
      await readResultAudienceContext(db, task, [input.channelRow]),
      input.channelRow,
      input.outboxRow,
    ),
  );
}
/** No serving runtime socket: a reconnect, not a retry budget, ends it. */
export function forgeRuntimeAbsent(error: Error | null): boolean {
  return (
    isRuntimeAbsentError(error) ||
    (error instanceof CommandNotDispatchedError && !error.missingCapabilities?.length)
  );
}

export function createForgeSendPreparer(
  factory: ForgeClientFactory = defaultForgeClientFactory,
): NonNullable<ChannelOutboundSpec["prepareSend"]> {
  return async (db, input, { signal, dispatchLease, onProviderContact }) => {
    let providerContacted = false;
    try {
      const remoteRefusal = await remoteForgeSendRefusal(db, input);
      if (remoteRefusal) return { refused: remoteRefusal, providerContacted: false };
      if (!(await automaticDestinationAllowed(db, input)))
        return { refused: "origin_channel_only", providerContacted: false };
      const coordinates = await forgeSendCoordinates(db, input);
      if (!coordinates) return { refused: "destination_unauthorized" };
      if (
        !("sourceAuthority" in coordinates) &&
        !(await revalidateForgeConnection(
          db,
          coordinates.authority,
          input.projectId ?? undefined,
          false,
        ))
      )
        return { refused: "destination_access_revoked" };
      if ("prompt" in coordinates && !(await preparePromptWriter(db, coordinates, signal)))
        return { refused: "destination_access_revoked", providerContacted: true };
      const preparedAt = Date.now();
      const client = externalOutboxClient(
        db,
        input.outboxRow,
        await prepareExternalOutboxClient(db, input.outboxRow, "getCommentTarget", () =>
          factory(db, coordinates.authority, {
            projectId:
              "prompt" in coordinates
                ? coordinates.authority.anchor.projectId
                : (input.projectId ?? undefined),
            signal,
            dispatchLease,
          }),
        ),
        forgeOutboxMethods,
      );
      providerContacted = true;
      onProviderContact?.();
      const target = await client.getCommentTarget({
        target: { kind: coordinates.targetKind, number: coordinates.number },
      });
      if (
        target.confidential !== coordinates.confidential ||
        ("prompt" in coordinates && (target.state !== "open" || target.locked))
      )
        return { refused: "destination_access_revoked", providerContacted };
      if (!(await automaticDestinationAllowed(db, input)))
        return { refused: "origin_channel_only", providerContacted: false };
      return {
        providerContacted,
        evidence: {
          coordinates,
          opId: input.outboxRow.id,
          resendCount: input.outboxRow.resendCount,
          rootGeneration: input.outboxRow.rootGeneration,
          preparedAt,
        },
      };
    } catch (error) {
      if (error instanceof ExternalAdmissionSupersededError) throw error;
      const external = error instanceof Error ? externalFailureFromError(error) : undefined;
      if (external?.admission.blocked) providerContacted = false;
      if (error instanceof RepositoryIdentityPreparationError) {
        const failure = external?.failure ?? classifyExternalFailure(error);
        if (failure.disposition === "transient" || failure.disposition === "wait")
          return {
            external,
            providerContacted: false,
            retryable: true,
            code: failure.disposition === "wait" ? "runtime_required" : "repository_id_repair",
            ...(failure.disposition === "wait" ? { runtimeRequired: true } : {}),
          };
        return { external, providerContacted: false, refused: "repository_id_repair" };
      }
      if (error instanceof OutboxError)
        return {
          external,
          providerContacted,
          refused:
            error.code === "disclosure_revoked"
              ? "destination_access_revoked"
              : "destination_unauthorized",
        };
      if (error instanceof GitProviderError && error.errorClass === "repository_identity_mismatch")
        return { external, refused: "repository_identity_mismatch", providerContacted };
      if (error instanceof GitProviderRateLimitedError)
        return {
          external,
          providerContacted,
          retryable: true,
          code: "rate_limited",
          retryAfterMs: 1000,
        };
      if (
        error instanceof GitProviderError &&
        ["not_found", "forbidden", "unauthorized", "invalid"].includes(error.errorClass ?? "")
      )
        return {
          external,
          providerContacted,
          refused:
            error.errorClass === "not_found" ? "destination_deleted" : "destination_access_revoked",
        };
      if (error instanceof Error && forgeRuntimeAbsent(error))
        return {
          external,
          retryable: true,
          code: "runtime_required",
          retryAfterMs: 1000,
          runtimeRequired: true,
        };
      return {
        external,
        providerContacted:
          providerContacted &&
          !(error instanceof RuntimeRequiredError || error instanceof CommandNotDispatchedError),
        retryable: true,
        code:
          error instanceof RuntimeRequiredError || error instanceof CommandNotDispatchedError
            ? "runtime_required"
            : "prepare_timeout",
        retryAfterMs: 1000,
      };
    }
  };
}
