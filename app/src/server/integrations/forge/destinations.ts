import {
  checkFrozenForgeDestination,
  frozenForgeDestination,
  remoteRoutingEvidence,
  forgeRoutingConversation,
} from "./remote-routing";
import { readWakeBotPrincipal } from "../routing/wake-bots";
import { z } from "zod";
import { getIntegrationProvider, narrowSenderResolution } from "../routing/registry";
import type { InboxChannelDestinationInput, ChannelDestinationCheck } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import { forgeChannelRevisions } from "./authority";
import {
  forgeAuthorityKind,
  forgeConnectionKey,
  forgeRemoteCoordinatesSchema,
  forgeLogicalCoordinatesSchema,
} from "./contracts";

export const forgePublicCoordinatesSchema = forgeLogicalCoordinatesSchema.extend({
  connectionKey: z.string().min(1),
  repoPath: z.string().min(1).max(4096),
  confidential: z.boolean().default(false),
});
export function projectForgeCoordinates(coordinates: import("@/lib/json-value").JsonObject) {
  return forgePublicCoordinatesSchema.parse(coordinates);
}
async function resolve(
  tx: Tx,
  input: InboxChannelDestinationInput,
  lock: boolean,
): Promise<ChannelDestinationCheck> {
  const provider = input.channel.provider;
  if (provider !== "github" && provider !== "gitlab") return { refused: "destination_invalid" };
  const parsed = forgePublicCoordinatesSchema.safeParse(input.channel.destination);
  if (
    !parsed.success ||
    !["issue_comment", "pr_comment"].includes(input.channel.kind) ||
    (parsed.data.targetKind === "issue") !== (input.channel.kind === "issue_comment")
  )
    return { refused: "destination_invalid" };
  const coordinates = parsed.data;
  const remote = remoteRoutingEvidence(input.inbox);
  if (!remote) return { refused: "destination_access_revoked" };
  const authority = frozenForgeDestination(remote, input.projectId);
  if (
    !authority ||
    authority.provider !== provider ||
    authority.accountId !== input.accountId ||
    authority.repository.host !== coordinates.host ||
    authority.repository.id !== coordinates.repoId ||
    authority.repository.fullPath !== coordinates.repoPath
  )
    return { refused: "destination_access_revoked" };
  const connectionKey = forgeConnectionKey(provider, authority.config);
  const exactTrigger =
    input.channel.triggerOrigin &&
    coordinates.connectionKey === input.inbox.connectionKey &&
    forgeRoutingConversation(input.inbox, remote.authority) ===
      `${coordinates.host}:${coordinates.repoId}:${coordinates.targetKind}:${String(coordinates.number)}`;
  if (coordinates.connectionKey !== connectionKey && !exactTrigger)
    return { refused: "destination_access_revoked" };
  const access = await checkFrozenForgeDestination(tx, remote, input, lock);
  if ("refused" in access) return access;
  // Confidential destinations are limited to the authenticated source conversation.
  let ownerUserId: string | null = null;
  if (coordinates.confidential) {
    if (input.actor.isBot && !input.actor.machine) {
      const hint = input.inbox.wakeBotDestinationSponsor;
      const sponsor =
        input.inbox.wakeBotAuthority?.sponsorUserId ??
        (hint?.projectId === input.projectId ? hint.userId : "");
      ownerUserId =
        (await readWakeBotPrincipal(tx, input.projectId, input.inbox, sponsor, lock))
          ?.sponsorUserId ?? null;
    }
    if (!input.actor.machine && !input.actor.isBot)
      ownerUserId = narrowSenderResolution(
        await getIntegrationProvider(provider).resolveSender?.(tx, input.inbox),
      );
    const source = forgeRemoteCoordinatesSchema.safeParse({
      ...coordinates,
      authority: remote.authority,
    });
    if (
      !source.success ||
      input.inbox.accessTarget.kind !== forgeAuthorityKind(provider) ||
      input.inbox.connectionKey !== coordinates.connectionKey ||
      input.inbox.conversationKey !==
        `${coordinates.host}:${coordinates.repoId}:${coordinates.targetKind}:${String(coordinates.number)}` ||
      !ownerUserId
    )
      return { refused: "destination_private_owner_required" };
  }
  return {
    ...(coordinates.confidential
      ? { privacy: "private" as const, ownerUserId: ownerUserId ?? "" }
      : { privacy: "public" as const, ownerUserId: null }),
    ...forgeChannelRevisions(authority),
    coordinates: {
      ...coordinates,
      connectionKey,
      authority,
      sourceAuthority: remote.authority,
    },
  };
}
export function checkForgeDestination(tx: Tx, input: InboxChannelDestinationInput) {
  return resolve(tx, input, false);
}
export function resolveForgeDestination(tx: Tx, input: InboxChannelDestinationInput) {
  return resolve(tx, input, true);
}
