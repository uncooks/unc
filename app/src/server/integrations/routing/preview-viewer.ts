import { and, eq, or } from "drizzle-orm";
import { jsonValueSchema } from "@/lib/json-value";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { members, projects, taskChannels, tasks, taskSubscriptions } from "@/server/db/schema";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import type { Tx } from "@/server/task-state/tx";
import { canViewerSeeTaskChannel } from "../outbound/channel-read";
import { matchesChannelContextSource } from "./channel-context";
import { isAuthorizedAddress } from "./address";
import type { OwnerRoutingProfile } from "./owner-delivery";
import { checkTaskChannelDestinations } from "./channel-destinations";
import { getIntegrationProvider, type InboxOccurrence } from "./registry";

function isChannelRoutingScope(scope: string): boolean {
  if (!scope.startsWith("[")) return false;
  try {
    const key = jsonValueSchema.parse(JSON.parse(scope));
    return Array.isArray(key) && (key[3] === "conversation" || key[3] === "pending-root");
  } catch {
    return false;
  }
}

/** A simulated routing principal cannot authorize a browser read. No provider witness is available. */
export async function canDisclosePreviewTarget(
  tx: Tx,
  input: {
    taskId: string;
    viewerUserId: string;
    inbox: InboxOccurrence;
    channelIds: readonly (string | null | undefined)[];
    useTaskOrigin: boolean;
    selectedClaimScope?: string;
    /** A task resolver whose configured route does not attach this occurrence's channel. */
    verifiedTaskOnly?: boolean;
  },
): Promise<boolean> {
  const { taskId, viewerUserId, inbox } = input;
  const [target] = await tx
    .select({ projectId: tasks.projectId, originKey: tasks.integrationOriginChannelKey })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(members, eq(members.organizationId, projects.accountId))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(projects.accountId, inbox.accountId),
        eq(members.userId, viewerUserId),
        projectAccessSql(projects.id),
        taskVisibleToUserSql(viewerUserId),
      ),
    )
    .limit(1);
  if (!target) return false;

  const claims = inbox.routingKeys.length
    ? await tx
        .select({ channelId: taskSubscriptions.channelId, scope: taskSubscriptions.keyScope })
        .from(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.taskId, taskId),
            eq(taskSubscriptions.accountId, inbox.accountId),
            or(
              ...inbox.routingKeys.map(({ scope, key }) =>
                and(eq(taskSubscriptions.keyScope, scope), eq(taskSubscriptions.key, key)),
              ),
            ),
          ),
        )
    : [];
  const channels = await tx.select().from(taskChannels).where(eq(taskChannels.taskId, taskId));
  const ids = new Set(
    [...input.channelIds, ...claims.map((claim) => claim.channelId)].filter((id): id is string =>
      Boolean(id),
    ),
  );
  if ([...ids].some((id) => !channels.some((channel) => channel.id === id))) return false;

  if (input.useTaskOrigin && target.originKey) {
    const origin = channels.filter((channel) => channel.logicalKey === target.originKey);
    if (origin.length !== 1 || !origin[0]) return false;
    ids.add(origin[0].id);
  }

  const provider = getIntegrationProvider(inbox.provider);
  const trigger = provider.deriveTriggerChannel?.(inbox);
  const matching = channels.filter((channel) =>
    matchesChannelContextSource(channel, inbox, trigger),
  );
  if (matching.length > 1) return false;
  if (matching[0]) ids.add(matching[0].id);

  // A persisted channel claim needs a readable boundary. Generated keys can
  // describe the occurrence even on a verified task-only route.
  if (!ids.size) {
    const selectedChannelClaim =
      input.selectedClaimScope !== undefined && isChannelRoutingScope(input.selectedClaimScope);
    if (selectedChannelClaim || claims.some(({ scope }) => isChannelRoutingScope(scope)))
      return false;
    if (!trigger) {
      if (inbox.routingKeys.some(({ scope }) => isChannelRoutingScope(scope))) return false;
      const conversation = Boolean(inbox.conversationKey ?? inbox.parentSubjectKey);
      return !(conversation && Object.keys(provider.channelKinds ?? {}).length > 0);
    }
    if (!input.verifiedTaskOnly) return false;

    // Some task-only resolvers carry public provider coordinates without
    // attaching that channel. No private or unverified surface can use this
    // fallback, even when the resolver will not attach it.
    const checked = await checkTaskChannelDestinations(tx, [
      {
        accountId: inbox.accountId,
        projectId: target.projectId,
        channel: trigger,
        actor: inbox.actor,
        inbox,
        stage: "followup",
      },
    ]);
    return (
      !("refused" in checked) &&
      checked.pending.length === 0 &&
      checked.destinations[0]?.destination.privacy === "public"
    );
  }
  const viewer = { userId: viewerUserId, accountId: inbox.accountId, projectId: target.projectId };
  for (const channel of channels) {
    if (ids.has(channel.id) && !(await canViewerSeeTaskChannel(tx, viewer, channel))) return false;
  }
  return true;
}

/** Shared across pre-identity viability and the ordinary owner preview. */
export async function canDiscloseOwnerPreview(
  tx: Tx,
  inbox: InboxOccurrence,
  profile: OwnerRoutingProfile,
  viewerUserId: string,
  staged?: InboxOccurrence | null,
): Promise<boolean> {
  const config = profile.revision.config;
  const taskOnlyResolver =
    !profile.claim &&
    !profile.channelId &&
    config.action === "follow_up" &&
    (!config.attachAsChannel ||
      !(await isAuthorizedAddress(tx, profile.task.projectId, inbox, "channel_attachment")));
  const canReadSource = (source: InboxOccurrence, verifiedTaskOnly: boolean) =>
    canDisclosePreviewTarget(tx, {
      taskId: profile.task.id,
      viewerUserId,
      inbox: source,
      channelIds: [profile.claim?.channelId, profile.channelId],
      useTaskOrigin: Boolean(profile.claim && !profile.claim.channelId && !profile.channelId),
      selectedClaimScope: profile.claim?.keyScope,
      verifiedTaskOnly,
    });
  return (
    (await canReadSource(inbox, taskOnlyResolver)) &&
    (!staged || (await canReadSource(staged, false)))
  );
}
