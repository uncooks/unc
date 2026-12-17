import { stagedPrompt } from "../outbound/forge-lane";
import { createForgeChannelRead } from "./channel-read";
import type { ChannelReadOperation } from "../routing/registry";
import type {
  ChannelKindSpec,
  ChannelOutboundSpec,
  PrivateChannelAccessSpec,
  OutboundDestinationInput,
} from "../routing/registry";
import { assertSendAuthorityProof } from "../routing/registry";
import {
  forgeAuthorityKind,
  forgeConversationKey,
  forgeSendCoordinatesSchema,
  forgeLogicalCoordinates,
  type ForgeProvider,
} from "./contracts";
import {
  forgePublicCoordinatesSchema,
  projectForgeCoordinates,
  checkForgeDestination,
  resolveForgeDestination,
} from "./destinations";
import { resolveForgeIdentityPromptOrigin } from "./authority";

export function forgeSendFence(provider: ForgeProvider, input: OutboundDestinationInput) {
  if (input.subject === "task_user") throw new Error("Unsupported Forge subject");
  const key =
    input.subject === "connection_user"
      ? input.connection.connectionKey
      : forgeSendCoordinatesSchema.parse(
          input.subject === "task_channel"
            ? input.channelRow.coordinates
            : input.destination.coordinates,
        ).connectionKey;
  return input.subject === "connection_user"
    ? {
        authorityKind: forgeAuthorityKind(provider),
        lockOwner: key,
        projectId: null,
        subject: "connection_user" as const,
      }
    : { authorityKind: forgeAuthorityKind(provider), lockOwner: key, projectId: input.projectId };
}
export async function recheckForgeSendDestination(
  tx: Parameters<ChannelOutboundSpec["recheckDestination"]>[0],
  input: OutboundDestinationInput,
  proof: Parameters<ChannelOutboundSpec["recheckDestination"]>[2],
) {
  assertSendAuthorityProof(tx, input, proof);
  if (input.subject === "connection_user") {
    if (!("identity_hold" in input.authorization)) return { refused: "destination_unauthorized" };
    if (stagedPrompt(input.outboxRow)) return { ok: true as const };
    const origin = await resolveForgeIdentityPromptOrigin(tx, input.authorization.identity_hold);
    return origin ? { ok: true as const } : { refused: "destination_unauthorized" };
  }
  return { ok: true as const };
}
export function createForgeChannelKinds(
  provider: ForgeProvider,
  outbound: ChannelOutboundSpec,
  privateAccess: PrivateChannelAccessSpec,
  readChannel: ChannelReadOperation = createForgeChannelRead(),
): Record<string, ChannelKindSpec> {
  return Object.fromEntries(
    ["issue_comment", "pr_comment"].map((kind) => [
      kind,
      {
        kind,
        coordinateSchema: forgePublicCoordinatesSchema,
        logicalCoordinates: forgeLogicalCoordinates,
        projectCoordinates: projectForgeCoordinates,
        privateAccess,
        readChannel,
        spawnsThreads: false,
        connectionKey(coordinates) {
          return forgePublicCoordinatesSchema.safeParse(coordinates).data?.connectionKey ?? null;
        },
        conversationKey(coordinates) {
          const c = forgePublicCoordinatesSchema.safeParse(coordinates);
          return c.success
            ? forgeConversationKey(
                { host: c.data.host, id: c.data.repoId },
                { kind: c.data.targetKind, number: c.data.number },
              )
            : null;
        },
        replyEventTypes: [
          `${provider}.comment.created`,
          ...(kind === "pr_comment"
            ? [`${provider}.review.submitted`, `${provider}.pr.updated`]
            : []),
        ],
        destinationFence(input) {
          const c = forgePublicCoordinatesSchema.parse(input.channel.destination);
          return {
            authorityKind: forgeAuthorityKind(provider),
            lockOwner: c.connectionKey,
            projectId: input.projectId,
          };
        },
        checkDestination: checkForgeDestination,
        resolveDestination: resolveForgeDestination,
        outbound: { ...outbound, revocable: true },
      } satisfies ChannelKindSpec,
    ]),
  );
}
