import { and, eq } from "drizzle-orm";
import { externalIdentities } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { isEligibleUncUser } from "../routing/eligibility";
import type { ChannelRebindInput, ChannelRebindPreparation } from "../routing/registry";
import { lockSlackChannelRebindAuthority } from "./provider-storage";
import { SLACK_AUTHORITY, slackCoordinatesSchema } from "./routing-types";

/** A retained channel carries no new permission witness. Only current local authority can rebind it. */
export function prepareSlackChannelRebind(input: ChannelRebindInput): ChannelRebindPreparation {
  const contexts = new WeakMap<Tx, Awaited<ReturnType<typeof lockSlackChannelRebindAuthority>>>();
  const owners = new WeakMap<Tx, boolean>();
  return {
    fences: [
      {
        identity: {
          authorityKind: SLACK_AUTHORITY,
          lockOwner: input.connectionKey,
          projectId: input.projectId,
        },
        acquire: async (tx) => {
          const context = await lockSlackChannelRebindAuthority(tx, input);
          contexts.set(tx, context);
          const coordinates = slackCoordinatesSchema.safeParse(input.channel.coordinates);
          if (
            input.channel.kind !== "dm" ||
            !context?.integration.externalWorkspaceId ||
            !coordinates.success ||
            !coordinates.data.ownerProviderUserId ||
            !input.channel.ownerUserId
          )
            return;
          const [identity] = await tx
            .select({ userId: externalIdentities.userId })
            .from(externalIdentities)
            .where(
              and(
                eq(externalIdentities.accountId, input.accountId),
                eq(externalIdentities.provider, "slack"),
                eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
                eq(externalIdentities.externalUserId, coordinates.data.ownerProviderUserId),
                eq(externalIdentities.userId, input.channel.ownerUserId),
              ),
            )
            .for("share");
          owners.set(
            tx,
            Boolean(identity) &&
              (await isEligibleUncUser(tx, {
                accountId: input.accountId,
                projectId: input.projectId,
                userId: input.channel.ownerUserId,
              })),
          );
        },
      },
    ],
    resolve(tx, channel) {
      const context = contexts.get(tx);
      const coordinates = slackCoordinatesSchema.safeParse(channel.coordinates);
      if (!context?.integration.externalWorkspaceId)
        return { refused: "destination_access_revoked" };
      if (
        !coordinates.success ||
        channel.id !== input.channel.id ||
        channel.taskId !== input.channel.taskId ||
        channel.provider !== "slack" ||
        coordinates.data.installationId !== input.connectionKey ||
        !["channel", "thread", "dm"].includes(channel.kind)
      )
        return { refused: "destination_unauthorized" };
      const revisions = {
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      };
      if (channel.kind !== "dm") {
        if (
          coordinates.data.channel.startsWith("D") ||
          (channel.kind === "thread" && !coordinates.data.thread_ts) ||
          channel.privacy !== "public" ||
          channel.ownerUserId !== null
        )
          return { refused: "destination_unauthorized" };
        return { privacy: "public", ownerUserId: null, ...revisions };
      }
      if (
        !coordinates.data.channel.startsWith("D") ||
        !coordinates.data.ownerProviderUserId ||
        channel.privacy !== "private" ||
        !channel.ownerUserId ||
        channel.ownerUserId !== input.channel.ownerUserId ||
        coordinates.data.ownerProviderUserId !== input.channel.coordinates.ownerProviderUserId ||
        !owners.get(tx)
      )
        return { refused: "destination_private_owner_required" };
      return { privacy: "private", ownerUserId: channel.ownerUserId, ...revisions };
    },
  };
}
