import type { InboxOccurrence } from "./registry";
import type { OwnerRoutingProfile } from "./owner-delivery";

/** Machine follow-up loops authenticate their own Run-as, never the destination task's creator. */
export function ownerMachineUserId(
  inbox: InboxOccurrence,
  profile: Pick<OwnerRoutingProfile, "revision" | "channelId"> & {
    task: Pick<OwnerRoutingProfile["task"], "createdBy">;
    claim?: { id: string };
  },
): string {
  if (inbox.wakeBotAuthority?.sponsorUserId) return inbox.wakeBotAuthority.sponsorUserId;
  if (profile.revision.config.action === "follow_up") {
    if (inbox.actor.machine) return profile.revision.runAsUserId ?? "";
    if (inbox.actor.isBot && !profile.claim && !profile.channelId)
      return profile.revision.runAsUserId ?? profile.task.createdBy;
  }
  return profile.task.createdBy;
}
