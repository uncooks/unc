import { and, eq, inArray } from "drizzle-orm";
import { agents, roles, taskChannels, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { loadEffectiveInboxByDeliveryId } from "./occurrence-preparation";
import { getIntegrationProvider } from "./registry";
import { routingSourceChannelIds, type RoutingSourceAuthorization } from "./source-channel";

/** Task/source authorization is already fenced. Explicit addressing wins over conversational ownership. */
export async function resolveChannelInputRecipient(
  tx: Tx,
  input: {
    taskId: string;
    deliveryId: string;
    coordinatorId: number;
    sourceAuthorization: RoutingSourceAuthorization;
  },
) {
  const inbox = await loadEffectiveInboxByDeliveryId(tx, input.deliveryId);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId));
  const explicit =
    inbox && task
      ? await getIntegrationProvider(inbox.provider).resolveInputRecipient?.(tx, {
          inbox,
          task,
          coordinatorId: input.coordinatorId,
        })
      : null;
  if (explicit?.addressed) return explicit.agentId ?? input.coordinatorId;
  const ids = routingSourceChannelIds(
    tx,
    input.taskId,
    input.deliveryId,
    input.sourceAuthorization,
  );
  const channels = ids.length
    ? await tx
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, input.taskId),
            eq(taskChannels.side, true),
            inArray(taskChannels.id, ids),
          ),
        )
        .orderBy(taskChannels.id)
    : [];
  const [source] = channels;
  if (!source || source.recipientAgentId === null) return input.coordinatorId;
  const [recipient] = await tx
    .select({ agent: agents, role: roles })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .where(and(eq(agents.id, source.recipientAgentId), eq(agents.taskId, input.taskId)));
  if (
    recipient?.role.deletedAt === null &&
    recipient.agent.stoppedAt === null &&
    recipient.agent.intentionalStopAt === null &&
    recipient.agent.state !== "errored" &&
    recipient.agent.state !== "unknown"
  )
    return recipient.agent.id;
  await insertTaskEventRowIfAbsent(tx, {
    taskId: input.taskId,
    agentId: input.coordinatorId,
    channelId: source.id,
    eventType: "SystemInput",
    source: "system",
    dedupeKey: `channel-recipient-fallback:${input.deliveryId}`,
    payload: {
      type: "SystemInput",
      kind: "channel_routing_notice",
      text: `The side channel's recipient is unavailable; this input was routed to the coordinator.`,
    },
  });
  return input.coordinatorId;
}
