import { and, eq, exists, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { ChannelStatusPresentation, ChannelStatusSnapshot } from "@/server/db/json-types";
import { integrationOutbox, taskChannels, tasks } from "@/server/db/schema";
import { listSlackProjectBindingProjections } from "./provider-storage";
import type { SlackClient } from "./client";
import { SlackApiError } from "./client";
import type {
  OutboxHandlerContext,
  OutboundDestinationInput,
  OutboxRow,
} from "../routing/registry";
import { slackOutboxCoordinates } from "./outbox-reconcile";

const GLYPHS = ["hourglass_flowing_sand", "eyes", "x"] as const;
type Glyph = (typeof GLYPHS)[number];

function isGlyph(value: string | null | undefined): value is Glyph {
  return GLYPHS.some((glyph) => glyph === value);
}

/**
 * Replace the confirmed presentation only while the dispatching row still holds
 * a live claim. Locks follow settlement order (channel, then outbox), and the
 * lease is checked against wall time once both are held.
 */
async function writePresentation(
  db: AppDb,
  row: OutboxRow,
  channelId: string,
  value: ChannelStatusPresentation,
): Promise<boolean> {
  const token = row.claimToken;
  if (!token) return false;
  return db.transaction(async (tx) => {
    await tx
      .select({ id: taskChannels.id })
      .from(taskChannels)
      .where(eq(taskChannels.id, channelId))
      .for("update");
    await tx
      .select({ id: integrationOutbox.id })
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, row.id))
      .for("update");
    const [written] = await tx
      .update(taskChannels)
      .set({ statusPresentation: value })
      .where(
        and(
          eq(taskChannels.id, channelId),
          exists(
            tx
              .select({ id: integrationOutbox.id })
              .from(integrationOutbox)
              .where(
                and(
                  eq(integrationOutbox.id, row.id),
                  eq(integrationOutbox.status, "sending"),
                  eq(integrationOutbox.claimToken, token),
                  sql`${integrationOutbox.claimExpiresAt} > clock_timestamp()`,
                ),
              ),
          ),
        ),
      )
      .returning({ id: taskChannels.id });
    return Boolean(written);
  });
}

/**
 * Each request acts only as our bot user; Slack never removes another user's reaction.
 * Targets whose confirmed glyph already matches are skipped; unknown targets are swept.
 */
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
  const scope = `${coordinates.installationId}:${coordinates.channel}`;
  const stored = channel?.statusPresentation?.scope === scope ? channel.statusPresentation : null;
  const known = new Map<string, Glyph | null>();
  for (const target of snapshot.targets) {
    const glyph = stored?.reactions[target.messageId];
    if (glyph === null || isGlyph(glyph)) known.set(target.messageId, glyph);
  }
  const plan = snapshot.targets.flatMap((target) => {
    const desired: Glyph | null = !enabled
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
    const current = known.get(target.messageId);
    if (current === desired) return [];
    const removals =
      current === undefined
        ? GLYPHS.filter((glyph) => glyph !== desired)
        : current === null
          ? []
          : [current];
    return [{ messageId: target.messageId, desired, removals }];
  });
  if (channel && plan.length) {
    const row = destination.outboxRow;
    const settled = new Map(known);
    for (const step of plan) settled.delete(step.messageId);
    let reached = 0;
    /** Steps from `unreachedFrom` on keep the glyph confirmed before this attempt. */
    const presentation = (unreachedFrom: number): ChannelStatusPresentation => {
      const reactions = new Map(settled);
      for (const step of plan.slice(unreachedFrom)) {
        const previous = known.get(step.messageId);
        if (previous !== undefined) reactions.set(step.messageId, previous);
      }
      return { scope, reactions: Object.fromEntries(reactions) };
    };
    // Planned targets stay unknown until their calls succeed, so a lost outcome forces a sweep.
    if (!(await writePresentation(db, row, channel.id, presentation(plan.length)))) return snapshot;
    // A missed final write leaves the planned targets unknown, which costs only a sweep;
    // it must not replace the provider outcome or hold up the composer.
    const finalize = async () => {
      await writePresentation(db, row, channel.id, presentation(reached)).catch(() => false);
    };
    if (ctx.beforeSettle) ctx.beforeSettle(finalize);
    try {
      for (const step of plan) {
        reached += 1;
        for (const glyph of step.removals) {
          try {
            await client.reactionsRemove(
              {
                channel: coordinates.channel,
                timestamp: step.messageId,
                name: glyph,
                maxRetries: 0,
              },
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
        if (step.desired) {
          try {
            await client.reactionsAdd(
              {
                channel: coordinates.channel,
                timestamp: step.messageId,
                name: step.desired,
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
        settled.set(step.messageId, step.desired);
      }
    } finally {
      if (!ctx.beforeSettle) await finalize();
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
