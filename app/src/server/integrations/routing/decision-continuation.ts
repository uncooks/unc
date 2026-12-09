import { and, eq, inArray } from "drizzle-orm";
import {
  projectLoopRevisions,
  taskChannels,
  taskSubscriptions,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { MaterializationContext } from "./registry";
import { getIntegrationProvider } from "./registry";
import { RoutingHolderHandoff } from "./materialize";

/** Call from a materialization hook; the create probe already owns this shared key. */
export async function installDecisionGroupContinuation(
  tx: Tx,
  context: MaterializationContext,
): Promise<void> {
  const { task, inbox, delivery } = context;
  const spec = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType]?.decisionGroup;
  const key = spec?.key(inbox);
  const duration = spec?.continuationMs;
  if (!key || !duration || !Number.isSafeInteger(duration) || duration <= 0 || !task.loopRevisionId)
    return;
  const [root] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, delivery.decisionGroupId ?? delivery.id));
  if (root?.decisionState?.outcome?.taskId !== task.id) return;
  const [revision] = await tx
    .select()
    .from(projectLoopRevisions)
    .where(eq(projectLoopRevisions.id, task.loopRevisionId));
  const candidate = delivery.candidates.find((item) => item.revisionId === task.loopRevisionId);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, task.id),
        eq(taskChannels.logicalKey, task.integrationOriginChannelKey ?? ""),
      ),
    );
  if (!revision || !candidate || !channel) return;
  const [holder] = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.keyScope, "decision-group"),
        eq(taskSubscriptions.key, key),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    );
  if (holder) {
    if (holder.taskId !== task.id) throw new RoutingHolderHandoff([holder.id]);
    return;
  }
  const deadline = new Date(task.createdAt.getTime() + duration);
  await tx.insert(taskSubscriptions).values({
    accountId: inbox.accountId,
    projectId: task.projectId,
    taskId: task.id,
    projectSubscriptionId: candidate.subscriptionId,
    loopId: revision.loopId,
    loopRevisionId: revision.id,
    triggerProvider: inbox.provider,
    triggerConnectionKey: inbox.connectionKey,
    triggerEventTypes: [inbox.eventType],
    purpose: "continuation",
    followupRow: "replies",
    keyScope: "decision-group",
    key,
    channelId: channel.id,
    status: "open",
    hardExpiresAt: deadline,
    expiresAt: deadline,
    orderingGroupId: delivery.decisionGroupId ?? delivery.id,
    acceptance: { eventTypes: [inbox.eventType] },
  });
}
