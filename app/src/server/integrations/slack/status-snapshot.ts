import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { ChannelStatusSnapshot } from "@/server/db/json-types";
import { taskChannels, tasks } from "@/server/db/schema";
import { listSlackProjectBindingProjections } from "./provider-storage";
import type { SlackClient } from "./client";
import { SlackApiError } from "./client";
import type { OutboxHandlerContext, OutboundDestinationInput } from "../routing/registry";
import { slackOutboxCoordinates } from "./outbox-reconcile";

const GLYPHS = ["hourglass_flowing_sand", "eyes", "x"] as const;

/** Each request acts only as our bot user; Slack never removes another user's reaction. */
export async function applySlackStatusSnapshot(
  db: AppDb,
  client: SlackClient,
  destination: OutboundDestinationInput,
  fallback: ChannelStatusSnapshot,
  ctx: OutboxHandlerContext,
): Promise<ChannelStatusSnapshot> {
  if (destination.subject !== "task_channel") return fallback;
  const [channel] = await db
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, destination.channelRow.id));
  const snapshot = channel?.statusSnapshot ?? fallback;
  const [task] = channel ? await db.select().from(tasks).where(eq(tasks.id, channel.taskId)) : [];
  const origin = channel?.logicalKey === task?.integrationOriginChannelKey;
  const coordinates = slackOutboxCoordinates(destination);
  const policy = (await listSlackProjectBindingProjections(db, destination.projectId)).find(
    (binding) => binding.accountIntegrationId === coordinates.installationId,
  );
  const enabled =
    policy?.disabledAt === null && policy.taskNotificationsEnabled && channel?.status !== "closed";
  for (const target of snapshot.targets) {
    const desired = !enabled
      ? null
      : target.role === "origin" && origin && channel?.result
        ? snapshot.activity === "queued"
          ? GLYPHS[0]
          : snapshot.activity === "working"
            ? GLYPHS[1]
            : snapshot.activity === "failed"
              ? GLYPHS[2]
              : null
        : target.answered
          ? null
          : target.state === "queued"
            ? GLYPHS[0]
            : GLYPHS[1];
    for (const glyph of GLYPHS) {
      if (glyph === desired) continue;
      try {
        await client.reactionsRemove(
          { channel: coordinates.channel, timestamp: target.messageId, name: glyph, maxRetries: 0 },
          { signal: ctx.signal },
        );
      } catch (error) {
        if (
          !(error instanceof SlackApiError) ||
          !["no_reaction", "not_reacted", "message_not_found"].includes(error.code)
        )
          throw error;
      }
    }
    if (desired) {
      try {
        await client.reactionsAdd(
          {
            channel: coordinates.channel,
            timestamp: target.messageId,
            name: desired,
            maxRetries: 0,
          },
          { signal: ctx.signal },
        );
      } catch (error) {
        if (
          !(error instanceof SlackApiError) ||
          !["already_reacted", "message_not_found"].includes(error.code)
        )
          throw error;
      }
    }
  }
  if (destination.channelRow.kind === "dm" && coordinates.thread_ts) {
    const composer = snapshot.composer;
    const active =
      composer !== null &&
      enabled &&
      channel?.privacy === "private" &&
      channel.ownerUserId === composer.ownerUserId &&
      channel.rootGeneration === composer.rootGeneration &&
      snapshot.phase === "execute" &&
      new Date(composer.expiresAt).getTime() > Date.now();
    await client.assistantThreadsSetStatus(
      {
        channel_id: coordinates.channel,
        thread_ts: coordinates.thread_ts,
        status: active ? composer.text : "",
      },
      { signal: ctx.signal },
    );
  }
  return snapshot;
}
