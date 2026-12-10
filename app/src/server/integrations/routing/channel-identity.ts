import { z } from "zod";
import { notDetachedTombstone } from "@/server/db/task-channel-identity";
import { channelIdentityCoordinates } from "./registry";
import { and, eq, or, sql } from "drizzle-orm";
import { taskChannels } from "@/server/db/schema";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { ChannelSpec } from "@/server/db/json-types";

export function channelLogicalKey(channel: ChannelSpec): string {
  return JSON.stringify(
    canonicalJson([channel.provider, channel.kind, channelIdentityCoordinates(channel)]),
  );
}

const issueOriginKeySchema = z.tuple([
  z.enum(["github", "gitlab"]),
  z.literal("issue_comment"),
  z.object({
    targetKind: z.literal("issue"),
    number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }),
]);

/** The forge issue number frozen into the task's originating channel identity. */
export function originChannelBranchKey(logicalKey: string | null): string | null {
  if (logicalKey === null) return null;
  try {
    const parsed = issueOriginKeySchema.safeParse(JSON.parse(logicalKey));
    return parsed.success ? String(parsed.data[2].number) : null;
  } catch {
    return null;
  }
}

/** Creation identity stays stable while root confirmation advances the coordinates. */
export function taskChannelIdentity(channel: ChannelSpec) {
  return and(
    notDetachedTombstone(taskChannels),
    or(
      eq(taskChannels.logicalKey, channelLogicalKey(channel)),
      and(
        eq(taskChannels.provider, channel.provider),
        eq(taskChannels.kind, channel.kind),
        sql`${taskChannels.coordinates} = ${JSON.stringify(channel.destination)}::jsonb`,
      ),
    ),
  );
}

export function isDetachedManualChannel(
  row: Partial<Pick<typeof taskChannels.$inferSelect, "manual" | "status" | "closedReason">>,
): boolean {
  return row.manual === true && row.status === "closed" && row.closedReason === "detached";
}

export function matchesTaskChannel(
  row: Pick<typeof taskChannels.$inferSelect, "logicalKey" | "provider" | "kind" | "coordinates"> &
    Partial<Pick<typeof taskChannels.$inferSelect, "manual" | "status" | "closedReason">>,
  channel: ChannelSpec,
): boolean {
  if (isDetachedManualChannel(row)) return false;
  return (
    row.logicalKey === channelLogicalKey(channel) ||
    channelLogicalKey({
      ...channel,
      provider: row.provider,
      kind: row.kind,
      destination: row.coordinates,
    }) === channelLogicalKey(channel)
  );
}
