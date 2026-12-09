import { and, asc, eq } from "drizzle-orm";
import { taskChannels } from "@/server/db/schema";
import type { TaskChannelRow } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";

/** Human-facing channel discovery never crosses a private or side-channel boundary. */
export async function listChannelsVisibleFrom(
  tx: Tx,
  channelId: string,
): Promise<TaskChannelRow[]> {
  const [source] = await tx.select().from(taskChannels).where(eq(taskChannels.id, channelId));
  if (!source) return [];
  if (source.privacy === "private" || source.side) return [source];
  return tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, source.taskId),
        eq(taskChannels.privacy, "public"),
        eq(taskChannels.side, false),
      ),
    )
    .orderBy(asc(taskChannels.createdAt), asc(taskChannels.id));
}
