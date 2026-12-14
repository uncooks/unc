import { and, eq } from "drizzle-orm";
import { taskChannels, taskHandoffs, slackHandoffCards } from "@/server/db/schema";
import { authorizeRecordedHandoff, HandoffRefusal } from "@/server/engine/handoff-authority";
import {
  registerSlackEntityDetailsHandler,
  type SlackCoreEntityDetailsContext,
} from "./entity-details-registry";
import { HANDOFF_EXTERNAL_REF_TYPE } from "./handoff-render";
import { handoffCardContent } from "./handoff-cards";
import { lookupIdentity, isAccountMember } from "./identity";
import { readSlackRoutingBinding } from "./routing-authority";

export async function presentHandoffDetails(input: SlackCoreEntityDetailsContext): Promise<void> {
  const { integration, request, db } = input;
  const outcome = await db.transaction(async (tx) => {
    const candidates = await tx
      .select({ row: taskHandoffs, channel: taskChannels, card: slackHandoffCards })
      .from(taskHandoffs)
      .innerJoin(taskChannels, eq(taskChannels.taskId, taskHandoffs.sourceTaskId))
      .innerJoin(
        slackHandoffCards,
        and(
          eq(slackHandoffCards.handoffId, taskHandoffs.id),
          eq(slackHandoffCards.channelId, taskChannels.id),
        ),
      )
      .where(
        and(
          eq(taskHandoffs.accountId, integration.accountId),
          eq(taskHandoffs.targetTaskIdentity, request.externalRef.id),
          eq(taskChannels.provider, "slack"),
        ),
      );
    const match = candidates.find(
      ({ channel, card }) =>
        channel.coordinates.installationId === integration.id &&
        channel.status !== "closed" &&
        (!request.channel || channel.coordinates.channel === request.channel) &&
        (!request.threadTs || channel.coordinates.thread_ts === request.threadTs) &&
        (!request.messageTs || card.messageTs === request.messageTs),
    );
    if (!match || !integration.externalWorkspaceId) return { kind: "not_found" as const };
    const binding = await readSlackRoutingBinding(
      tx,
      integration.accountId,
      integration.id,
      match.row.sourceProjectIdentity,
    );
    if (!binding) return { kind: "not_found" as const };
    try {
      await authorizeRecordedHandoff(tx, match.row);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      return { kind: "not_found" as const };
    }
    const identity = await lookupIdentity(tx, {
      accountId: integration.accountId,
      provider: "slack",
      externalWorkspaceId: integration.externalWorkspaceId,
      externalUserId: request.user,
    });
    if (!identity) {
      if (
        match.channel.privacy === "private" &&
        match.channel.coordinates.ownerProviderUserId !== request.user
      )
        return { kind: "not_found" as const };
      return { kind: "unlinked" as const };
    }
    if (
      !(await isAccountMember(tx, identity.userId, integration.accountId)) ||
      (match.channel.privacy === "private" && match.channel.ownerUserId !== identity.userId)
    )
      return { kind: "not_found" as const };
    const { content } = await handoffCardContent(tx, match.row, match.channel);
    return content.entity
      ? { kind: "content" as const, entity: content.entity }
      : { kind: "not_found" as const };
  });
  await input.client().entityPresentDetails({
    trigger_id: request.triggerId,
    ...(outcome.kind === "content"
      ? { metadata: outcome.entity }
      : {
          error:
            outcome.kind === "unlinked"
              ? {
                  status: "custom" as const,
                  custom_title: "Link your Slack account",
                  custom_message:
                    "Your Slack account isn't linked to unc yet. Link it, or ask an unc admin to map it, to see this task here.",
                }
              : { status: "not_found" as const },
        }),
  });
}
let registered = false;
export function registerHandoffDetails() {
  if (registered) return;
  registered = true;
  registerSlackEntityDetailsHandler(HANDOFF_EXTERNAL_REF_TYPE, presentHandoffDetails);
}
