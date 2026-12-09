import { and, eq } from "drizzle-orm";
import { taskChannels, type tasks } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";

export interface ResultAudienceContext {
  integrationOriginChannelKey: string | null;
  originPrivacy: (typeof taskChannels.$inferSelect)["privacy"] | null;
}

/** Read the origin even after closure; privacy belongs to the source, not the current target. */
export async function readResultAudienceContext(
  db: AppDb | Tx,
  task: Pick<typeof tasks.$inferSelect, "id" | "integrationOriginChannelKey">,
  inventory: readonly (typeof taskChannels.$inferSelect)[] = [],
): Promise<ResultAudienceContext> {
  const key = task.integrationOriginChannelKey;
  if (!key) return { integrationOriginChannelKey: key, originPrivacy: null };
  const known = inventory.find(
    (channel) => channel.taskId === task.id && channel.logicalKey === key,
  );
  const origin =
    known ??
    (
      await db
        .select({ privacy: taskChannels.privacy })
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, task.id), eq(taskChannels.logicalKey, key)))
        .limit(1)
    )[0];
  return { integrationOriginChannelKey: key, originPrivacy: origin?.privacy ?? null };
}

export type ResultAudienceChannel = Pick<
  typeof taskChannels.$inferSelect,
  "logicalKey" | "result" | "privacy"
>;

/** A checked public destination of a private origin needs exact Share consent. */
export function resultConsentRequired(
  audience: ResultAudienceContext,
  channel: ResultAudienceChannel,
): boolean {
  return (
    channel.logicalKey !== audience.integrationOriginChannelKey &&
    channel.result &&
    audience.originPrivacy === "private" &&
    channel.privacy === "public"
  );
}

/** Origin and checked recipients are automatic unless private-source consent is required. */
export function resultAudienceAllowed(
  audience: ResultAudienceContext,
  channel: ResultAudienceChannel,
): boolean {
  return (
    channel.logicalKey === audience.integrationOriginChannelKey ||
    (channel.result && !resultConsentRequired(audience, channel))
  );
}
