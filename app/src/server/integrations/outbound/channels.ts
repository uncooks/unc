import { verifiedReply } from "../forge/reply-authority";
import { remoteCoordinates } from "./forge-lane";
import { clearChannelContext } from "../routing/channel-context";
import { notifyTaskChannelLifecycle } from "../routing/registry";
import { outboundDisplayName } from "./display-name";
import { authorizeOutboundNoticeHistoricalOutcome, readOutboundNotice } from "./notice-kinds";
import { enqueueLifecycleOutboxOp } from "./enqueue";
import { OutboxError } from "./errors";
import {
  readResultAudienceContext,
  resultAudienceAllowed,
  type ResultAudienceChannel,
  type ResultAudienceContext,
} from "./result-audience";
import { and, eq, inArray, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  integrationOutbox,
  integrationInboxDeliveries,
  taskChannels,
  taskSubscriptions,
  tasks,
  projects,
  taskStates,
} from "@/server/db/schema";
import { revokeSourceDisclosureGrants } from "./disclosure-grants";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { lockTaskRoutingKeys } from "../routing/claim-lifecycle";
import { insertTaskEventRowIfAbsent, collectTaskEventPublication } from "@/server/engine/events";

/** Close a route without cancelling a send whose provider outcome is not yet known. */
export async function closeTaskChannel(
  tx: Tx,
  channelId: string,
  reason: string,
  successorChannelId?: string,
  options: { closedReason?: "detached" } = {},
): Promise<void> {
  const [snapshot] = await tx.select().from(taskChannels).where(eq(taskChannels.id, channelId));
  if (!snapshot) return;
  await tx.select().from(tasks).where(eq(tasks.id, snapshot.taskId)).for(TASK_ROW_LOCK);
  await tx.select().from(taskStates).where(eq(taskStates.taskId, snapshot.taskId)).for("update");
  await lockTaskRoutingKeys(tx, snapshot.taskId);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, channelId))
    .for("update");
  if (!channel || channel.status === "closed") return;
  if (successorChannelId && channel.privacy === "private") {
    const [successor] = await tx
      .select()
      .from(taskChannels)
      .where(and(eq(taskChannels.id, successorChannelId), eq(taskChannels.taskId, channel.taskId)));
    const [root] = successor
      ? await tx
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, successor.id),
              eq(integrationOutbox.op, "create_root"),
              eq(integrationOutbox.rootGeneration, successor.rootGeneration),
            ),
          )
      : [];
    if (!successor || !root || successor.id === channel.id) throw new OutboxError("root_failed");
    await enqueueLifecycleOutboxOp(tx, {
      subject: { taskId: channel.taskId, channelId: channel.id },
      op: "closure_notice",
      laneRole: "terminal",
      rootGeneration: channel.rootGeneration,
      payload: {
        op: "closure_notice",
        reason: "superseded",
        successorChannelId: successor.id,
        successorRootGeneration: successor.rootGeneration,
        linkAllowed:
          successor.privacy === channel.privacy &&
          Boolean(channel.ownerUserId) &&
          successor.ownerUserId === channel.ownerUserId,
      },
      actor: { kind: "system" },
      dependsOnOpId: root.id,
      idempotencyKey: `channel-superseded:${channel.id}:${channel.rootGeneration}`,
    });
  }
  await clearChannelContext(tx, { taskId: channel.taskId, channelId: channel.id });
  await revokeSourceDisclosureGrants(tx, channel);
  const [closedChannel] = await tx
    .update(taskChannels)
    .set({
      status: "closed",
      closedAt: dbNow(),
      ...(options.closedReason ? { closedReason: options.closedReason } : {}),
    })
    .where(eq(taskChannels.id, channelId))
    .returning();
  if (closedChannel)
    await notifyTaskChannelLifecycle(tx, {
      reason: "close",
      taskId: channel.taskId,
      before: channel,
      after: closedChannel,
    });
  await tx
    .update(taskSubscriptions)
    .set({ status: "closed", closureReason: reason, closedAt: dbNow(), expiresAt: null })
    .where(eq(taskSubscriptions.channelId, channelId));
  const pendingDeletes = await tx
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.channelId, channelId),
        eq(integrationOutbox.status, "pending"),
        eq(integrationOutbox.op, "delete"),
      ),
    );
  const cleanupIds: string[] = [];
  for (const op of pendingDeletes)
    if (await authorizeOutboundNoticeHistoricalOutcome(tx, op, "delete")) cleanupIds.push(op.id);
  await tx
    .update(integrationOutbox)
    .set({
      status: "failed",
      dueAt: null,
      claimToken: null,
      claimExpiresAt: null,
      lastErrorCode: reason,
      updatedAt: dbNow(),
    })
    .where(
      and(
        eq(integrationOutbox.channelId, channelId),
        eq(integrationOutbox.status, "pending"),
        cleanupIds.length ? notInArray(integrationOutbox.id, cleanupIds) : undefined,
        or(
          ne(integrationOutbox.op, "closure_notice"),
          isNull(integrationOutbox.laneRole),
          ne(integrationOutbox.laneRole, "terminal"),
        ),
        or(isNull(integrationOutbox.disclosureGrantId), ne(integrationOutbox.op, "delete")),
      ),
    )
    .returning({
      accountId: integrationOutbox.accountId,
      projectId: integrationOutbox.projectId,
      taskId: integrationOutbox.taskId,
    });
  const closure = await insertTaskEventRowIfAbsent(tx, {
    taskId: channel.taskId,
    agentId: null,
    channelId,
    eventType: "TaskChannelClosed",
    source: "system",
    payload: { type: "TaskChannelClosed", channelId, reason },
    dedupeKey: `channel-closed:${channelId}`,
  });
  if (closure.inserted) await collectTaskEventPublication(tx, closure.row);
  if (!channel.result) return;
  const [remaining] = await tx
    .select({ id: taskChannels.id })
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, channel.taskId),
        inArray(taskChannels.status, ["pending", "active"]),
        eq(taskChannels.result, true),
      ),
    )
    .limit(1);
  if (remaining) return;
  const notice = await insertTaskEventRowIfAbsent(tx, {
    taskId: channel.taskId,
    agentId: null,
    eventType: "TaskResultChannelLost",
    source: "system",
    payload: { type: "TaskResultChannelLost", channelId, reason },
    dedupeKey: "result-channel-lost:" + channelId,
  });
  if (notice.inserted) await collectTaskEventPublication(tx, notice.row);
}

/** Candidate probe equivalent of resultAudienceAllowed for the outer task_channels row. */
export function resultAudienceAllowedSql(
  task: Pick<typeof tasks.$inferSelect, "id" | "integrationOriginChannelKey">,
) {
  return sql`(${taskChannels.logicalKey} = ${task.integrationOriginChannelKey} OR (
    ${taskChannels.result} AND NOT (${taskChannels.privacy} = 'public' AND EXISTS (
      SELECT 1 FROM task_channels AS result_origin
      WHERE result_origin.task_id = ${task.id}
        AND result_origin.logical_key = ${task.integrationOriginChannelKey}
        AND result_origin.privacy = 'private'
    ))
  ))`;
}

/** Explicit disclosure and content-free progress retain their own authorization. */
export function automaticResultDestinationAllowed(
  audience: ResultAudienceContext,
  channel: ResultAudienceChannel & Pick<typeof taskChannels.$inferSelect, "provider">,
  op: Pick<typeof integrationOutbox.$inferSelect, "actor" | "op" | "payload" | "lifecycleSeq">,
): boolean {
  const notice = readOutboundNotice(op);
  const automaticResult =
    op.lifecycleSeq !== null ||
    op.op === "status" ||
    op.op === "result_card" ||
    op.payload.automaticResult === true ||
    ("result" in op.payload && op.payload.result !== undefined) ||
    ("attemptId" in op.payload && op.payload.attemptId !== undefined) ||
    notice?.kind.disclosure === "result";
  return (
    !automaticResult ||
    op.op === "closure_notice" ||
    (channel.provider === "slack" && op.op === "status") ||
    notice?.kind.disclosure === "content_free" ||
    (op.actor !== null && op.actor.kind !== "system") ||
    resultAudienceAllowed(audience, channel)
  );
}

export async function resultDeliveryChannels(
  tx: Tx,
  taskId: string,
  channels: (typeof taskChannels.$inferSelect)[],
): Promise<(typeof taskChannels.$inferSelect)[]> {
  return automaticDeliveryChannels(tx, taskId, channels, true);
}

/** Origin-only routing has no fallback to another attached channel. */
export async function automaticDeliveryChannels(
  tx: Tx,
  taskId: string,
  channels: (typeof taskChannels.$inferSelect)[],
  resultAudience = false,
): Promise<(typeof taskChannels.$inferSelect)[]> {
  if (channels.length === 0) return channels;
  const [record] = await tx
    .select({ task: tasks, accountId: projects.accountId })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));
  const task = record?.task;
  const originKey = resultAudience
    ? task?.integrationOriginChannelKey
    : task?.automaticResultChannelKey;
  if (!record || !task) return [];
  channels = channels.filter(
    (channel) =>
      (channel.provider !== "github" &&
        channel.provider !== "gitlab" &&
        !remoteCoordinates(channel.coordinates)) ||
      (resultAudience && !!verifiedReply(channel, record.accountId, task.projectId)),
  );
  if (!resultAudience && !originKey) return channels;
  const audience = resultAudience ? await readResultAudienceContext(tx, task, channels) : null;
  const allowed: (typeof taskChannels.$inferSelect)[] = [];
  for (const channel of channels) {
    if (audience ? resultAudienceAllowed(audience, channel) : channel.logicalKey === originKey) {
      allowed.push(channel);
      continue;
    }
    const notice = await insertTaskEventRowIfAbsent(tx, {
      taskId,
      agentId: null,
      eventType: "TaskAutomaticDeliverySkipped",
      source: "system",
      payload: {
        type: "TaskAutomaticDeliverySkipped",
        channelId: channel.id,
        channelDisplayName: await outboundDisplayName(tx, {
          accountId: record.accountId,
          projectId: task.projectId,
          provider: channel.provider,
          kind: channel.kind,
          coordinates: channel.coordinates,
        }),
        reason: "origin_channel_only",
      },
      dedupeKey: "automatic-delivery-skipped:" + channel.id,
    });
    if (notice.inserted) await collectTaskEventPublication(tx, notice.row);
  }
  if (allowed.length !== channels.length && task.inboxDeliveryId) {
    const [delivery] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, task.inboxDeliveryId))
      .for("update");
    if (
      delivery &&
      !delivery.routingTrace.some(
        (entry) => entry.step === "automatic_delivery" && entry.reason === "origin_channel_only",
      )
    ) {
      await tx
        .update(integrationInboxDeliveries)
        .set({
          routingTrace: [
            ...delivery.routingTrace.slice(-63),
            { step: "automatic_delivery", reason: "origin_channel_only" },
          ],
        })
        .where(eq(integrationInboxDeliveries.id, delivery.id));
    }
  }
  return allowed;
}
