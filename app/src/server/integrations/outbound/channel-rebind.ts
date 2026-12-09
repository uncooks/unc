import { finalizeTaskChannelAuthority } from "./channel-authority";
import {
  lockAccountDeletionAuthority,
  AccountDeletionStartedError,
} from "@/server/db/account-deletion-authority";
import {
  lockNormalWorkProjects,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationChannelRebinds, taskChannels, taskStates, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { lockRoutingAuthorityFences } from "../routing/access-fence";
import { lockTaskRoutingKeys } from "../routing/claim-lifecycle";
import { listIntegrationProviders, type ChannelRebindInput } from "../routing/registry";
import { closeTaskChannel } from "./channels";

type Demand = typeof integrationChannelRebinds.$inferSelect;
type Channel = typeof taskChannels.$inferSelect;

function input(demand: Demand, channel: Channel): ChannelRebindInput {
  return {
    accountId: demand.accountId,
    projectId: demand.projectId,
    bindingId: demand.bindingId,
    connectionKey: demand.connectionKey,
    channel,
  };
}
function matching(demand: Demand, channel: Channel): boolean {
  const kind = listIntegrationProviders().find((provider) => provider.id === demand.provider)
    ?.channelKinds?.[channel.kind];
  return (
    channel.provider === demand.provider &&
    kind?.connectionKey(channel.coordinates) === demand.connectionKey
  );
}
async function taskChannelsForDemand(db: AppDb | Tx, demand: Demand, taskId?: string) {
  const rows = await db
    .select({ channel: taskChannels })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .where(
      and(
        eq(tasks.projectId, demand.projectId),
        eq(taskChannels.provider, demand.provider),
        ne(taskChannels.status, "closed"),
        taskId ? eq(tasks.id, taskId) : undefined,
      ),
    )
    .orderBy(asc(taskChannels.taskId), asc(taskChannels.id));
  return rows.map(({ channel }) => channel).filter((channel) => matching(demand, channel));
}

/** One task per transaction. Authority always precedes task → state → routing → channel.
 * Send admission linearizes before a revision bump; already-admitted provider outcomes still settle.
 */
export async function rebindTaskChannelsForBinding(
  db: AppDb,
  bindingId: string,
  taskId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [discovered] = await tx
      .select()
      .from(integrationChannelRebinds)
      .where(eq(integrationChannelRebinds.bindingId, bindingId));
    if (!discovered) return;
    await lockAccountDeletionAuthority(tx, discovered.accountId);
    const channels = await taskChannelsForDemand(tx, discovered, taskId);
    const preparations = channels.map((channel) => ({
      channel,
      preparation: listIntegrationProviders()
        .find((provider) => provider.id === channel.provider)
        ?.channelKinds?.[channel.kind]?.prepareRebind?.(input(discovered, channel)),
    }));
    await lockRoutingAuthorityFences(
      tx,
      preparations.flatMap(({ preparation }) => preparation?.fences ?? []),
    );
    let deletionRefusal: string | null = null;
    try {
      await lockNormalWorkProjects(tx, [discovered.projectId]);
    } catch (error) {
      if (error instanceof AccountDeletionStartedError)
        deletionRefusal = "account_is_being_deleted";
      else if (error instanceof ProjectDeletionStartedError)
        deletionRefusal = "project_is_being_deleted";
      else throw error;
    }
    const [task] = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, discovered.projectId)))
      .for(TASK_ROW_LOCK);
    if (!task) return;
    await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId)).for("update");
    await lockTaskRoutingKeys(tx, taskId);
    // Authority writers can finish before we acquire their fence. Consume only the current facts.
    const [demand] = await tx
      .select()
      .from(integrationChannelRebinds)
      .where(eq(integrationChannelRebinds.bindingId, bindingId));
    if (!demand) return;
    for (const { channel: snapshot, preparation } of preparations) {
      const [channel] = await tx
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, snapshot.id))
        .for("update");
      if (!channel || channel.status === "closed" || !matching(demand, channel)) continue;
      const result = deletionRefusal
        ? { refused: deletionRefusal }
        : preparation
          ? await finalizeTaskChannelAuthority(tx, input(demand, snapshot), preparation, channel)
          : { refused: "channel_rebind_unsupported" };
      if ("refused" in result) await closeTaskChannel(tx, channel.id, result.refused);
    }
  });
}

export function pendingChannelRebinds(db: AppDb, limit: number) {
  return db
    .select({ bindingId: integrationChannelRebinds.bindingId })
    .from(integrationChannelRebinds)
    .orderBy(asc(integrationChannelRebinds.updatedAt), asc(integrationChannelRebinds.bindingId))
    .limit(limit);
}

/** A concurrent bump preserves the leaf for another pass over every affected task. */
export async function materializeChannelRebind(db: AppDb, bindingId: string): Promise<void> {
  const [demand] = await db
    .select()
    .from(integrationChannelRebinds)
    .where(eq(integrationChannelRebinds.bindingId, bindingId));
  if (!demand) return;
  const channels = await taskChannelsForDemand(db, demand);
  for (const taskId of new Set(channels.map((channel) => channel.taskId)))
    await rebindTaskChannelsForBinding(db, bindingId, taskId);
  // No task locks follow this leaf-only CAS. Changed demand always gets a fresh full pass.
  await db
    .delete(integrationChannelRebinds)
    .where(
      and(
        eq(integrationChannelRebinds.bindingId, bindingId),
        eq(integrationChannelRebinds.bindingRevision, demand.bindingRevision),
        eq(integrationChannelRebinds.accessRevision, demand.accessRevision),
        eq(integrationChannelRebinds.updatedAt, demand.updatedAt),
        sql`${integrationChannelRebinds.disableBindingRevFloor} IS NOT DISTINCT FROM ${demand.disableBindingRevFloor}::integer`,
        sql`${integrationChannelRebinds.disableAccessRevFloor} IS NOT DISTINCT FROM ${demand.disableAccessRevFloor}::integer`,
      ),
    );
}
