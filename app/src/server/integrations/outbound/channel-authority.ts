import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationChannelRebinds, taskChannels } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  notifyTaskChannelLifecycle,
  type ChannelRebindInput,
  type ChannelRebindPreparation,
} from "../routing/registry";
import { requestChannelStatusRefresh } from "./status-refresh";

type Channel = typeof taskChannels.$inferSelect;

/** Disable floors survive re-enable and cannot be erased by an admission-revision refresh. */
export async function channelAuthorityDisabled(
  db: AppDb | Tx,
  input: ChannelRebindInput,
  channel: Channel,
): Promise<boolean> {
  const [demand] = await db
    .select()
    .from(integrationChannelRebinds)
    .where(
      and(
        eq(integrationChannelRebinds.bindingId, input.bindingId),
        eq(integrationChannelRebinds.accountId, input.accountId),
        eq(integrationChannelRebinds.projectId, input.projectId),
        eq(integrationChannelRebinds.connectionKey, input.connectionKey),
      ),
    );
  return Boolean(
    demand &&
    ((demand.disableBindingRevFloor !== null &&
      (channel.bindingRevision === null ||
        channel.bindingRevision < demand.disableBindingRevFloor)) ||
      (demand.disableAccessRevFloor !== null &&
        (channel.accessRevision === null ||
          channel.accessRevision < demand.disableAccessRevFloor))),
  );
}

/** Provider preparation precedes caller-owned task→channel locks. This hook never reopens a channel. */
export async function finalizeTaskChannelAuthority(
  tx: Tx,
  input: ChannelRebindInput,
  preparation: ChannelRebindPreparation,
  channel: Channel,
  allowClosed = false,
): Promise<{ channel: Channel } | { refused: string }> {
  if (
    channel.id !== input.channel.id ||
    channel.taskId !== input.channel.taskId ||
    (channel.status === "closed" && !allowClosed)
  )
    return { refused: "channel_closed" };
  if (await channelAuthorityDisabled(tx, input, channel))
    return { refused: "channel_authority_disabled" };
  const resolved = await preparation.resolve(tx, channel);
  if ("refused" in resolved) return resolved;
  if (resolved.privacy !== channel.privacy || resolved.ownerUserId !== channel.ownerUserId)
    return { refused: "channel_destination_changed" };
  if (
    resolved.accessRevision === channel.accessRevision &&
    resolved.bindingRevision === channel.bindingRevision
  )
    return { channel };
  const [updated] = await tx
    .update(taskChannels)
    .set({ accessRevision: resolved.accessRevision, bindingRevision: resolved.bindingRevision })
    .where(and(eq(taskChannels.id, channel.id), eq(taskChannels.taskId, channel.taskId)))
    .returning();
  if (!updated) return { refused: "channel_not_found" };
  await notifyTaskChannelLifecycle(tx, {
    reason: "rebind",
    taskId: channel.taskId,
    before: channel,
    after: updated,
  });
  await requestChannelStatusRefresh(tx, channel.taskId);
  return { channel: updated };
}
