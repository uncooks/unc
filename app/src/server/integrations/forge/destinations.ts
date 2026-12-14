import { readWakeBotPrincipal } from "../routing/wake-bots";
import { z } from "zod";
import { getIntegrationProvider, narrowSenderResolution } from "../routing/registry";
import type { InboxChannelDestinationInput, ChannelDestinationCheck } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeChannelRevisions,
  freezeForgeConnection,
  revalidateForgeConnection,
} from "./authority";
import {
  forgeAuthorityKind,
  forgeConnectionKey,
  forgeCoordinatesSchema,
  forgeFrozenAuthoritySchema,
  forgeLogicalCoordinatesSchema,
  parseForgeConnectionKey,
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
  const config = parseForgeConnectionKey(provider, coordinates.connectionKey);
  if (!config) return { refused: "destination_invalid" };
  const frozenResult = forgeFrozenAuthoritySchema.safeParse(input.channel.destination.authority);
  const authority = frozenResult.success
    ? frozenResult.data
    : await freezeForgeConnection(tx, {
        accountId: input.accountId,
        projectId: input.projectId,
        provider,
        config,
        repository: {
          host: coordinates.host,
          id: coordinates.repoId,
          fullPath: coordinates.repoPath,
          url: `https://${coordinates.host}/${coordinates.repoPath}`,
        },
      });
  if (
    !authority ||
    authority.provider !== provider ||
    authority.accountId !== input.accountId ||
    forgeConnectionKey(provider, authority.config) !== coordinates.connectionKey ||
    authority.repository.host !== coordinates.host ||
    authority.repository.id !== coordinates.repoId ||
    authority.repository.fullPath !== coordinates.repoPath ||
    !(await revalidateForgeConnection(tx, authority, input.projectId, lock))
  )
    return { refused: "destination_access_revoked" };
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
    const source = forgeCoordinatesSchema.safeParse({
      ...coordinates,
      authority: input.inbox.accessTarget.frozen,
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
    coordinates: { ...coordinates, authority },
  };
}
export function checkForgeDestination(tx: Tx, input: InboxChannelDestinationInput) {
  return resolve(tx, input, false);
}
export function resolveForgeDestination(tx: Tx, input: InboxChannelDestinationInput) {
  return resolve(tx, input, true);
}
