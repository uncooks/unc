import { isAuthorizedAddress } from "./address";
import { ulid } from "ulid";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { buildSystemInputPayload } from "@/server/engine/system-input-payload";
import { insertTaskEventRowIfAbsent, collectTaskEventPublication } from "@/server/engine/events";
import {
  listTaskChannelDescriptions,
  renderChannelAttachedBlock,
  renderChannelDetachedNotice,
} from "@/server/engine/messages/channels";
import { assertNormalWorkProjectAuthorityHeld } from "@/server/db/normal-work-authority";
import { readRoutingProfile } from "./claim-profile";
import { channelLogicalKey, taskChannelIdentity } from "./channel-identity";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
export { channelLogicalKey } from "./channel-identity";
import {
  assertRoutingSourceAuthorization,
  type RoutingSourceAuthorization,
} from "./source-channel";
import { and, eq, inArray } from "drizzle-orm";
import type { ChannelSpec } from "@/server/db/json-types";
import { agents, taskChannels, taskSubscriptions, projects, tasks } from "@/server/db/schema";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { Tx } from "@/server/task-state/tx";
import {
  getIntegrationProvider,
  notifyTaskChannelLifecycle,
  scopedKey,
  type InboxOccurrence,
  type RoutingTask,
} from "./registry";
import {
  readTaskChannelDestination,
  isTaskChannelDestinationCompatible,
  type TaskChannelDestinationProof,
} from "./channel-destinations";
import { RoutingRefusal } from "./settlement";
import { lockRoutingKeys } from "./claims";

export function channelRoutingKey(
  accountId: string,
  channel: ChannelSpec,
): { scope: string; key: string } | null {
  const kind = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind];
  const key = kind?.conversationKey(channel.destination);
  const connectionKey = kind?.connectionKey(channel.destination);
  return key && connectionKey
    ? {
        scope: scopedKey(
          { accountId, provider: channel.provider, connectionKey },
          "conversation",
          channel.kind,
        ),
        key,
      }
    : null;
}
const attachmentProofBrand: unique symbol = Symbol("task-channel-attachment");
export interface TaskChannelAttachmentProof {
  readonly [attachmentProofBrand]: true;
  readonly kind: "source";
}
export interface TaskChannelAttachmentInput {
  task: RoutingTask;
  loopRevisionId: string | null;
  inbox: InboxOccurrence;
  authorization: { proof: RoutingSourceAuthorization; deliveryId: string };
  destination: TaskChannelDestinationProof;
}
const attachmentProofs = new WeakMap<
  TaskChannelAttachmentProof,
  TaskChannelAttachmentInput & { tx: Tx; projectId: string; logicalKey: string }
>();

/** Bind a fenced destination to the task and its current source authorization. */
export function createTaskChannelAttachmentProof(
  tx: Tx,
  input: TaskChannelAttachmentInput,
): TaskChannelAttachmentProof {
  assertRoutingSourceAuthorization(
    tx,
    input.task.id,
    input.authorization.deliveryId,
    input.authorization.proof,
  );
  const resolved = readTaskChannelDestination(tx, input.task.projectId, input.destination);
  if (resolved.accountId !== input.inbox.accountId) throw new RoutingRefusal("target_unauthorized");
  const proof: TaskChannelAttachmentProof = { [attachmentProofBrand]: true, kind: "source" };
  attachmentProofs.set(proof, {
    ...input,
    tx,
    projectId: input.task.projectId,
    logicalKey: resolved.logicalKey,
  });
  return proof;
}

export async function attachTaskChannel(
  tx: Tx,
  proof: TaskChannelAttachmentProof,
  options: { side: boolean; recipientAgentId?: number },
): Promise<{
  channelId: string;
  created: boolean;
  conversationClaimed: boolean;
  reason: "channel_identity_unknown" | "conversation_claimed" | null;
}> {
  const scope = attachmentProofs.get(proof);
  if (!scope || scope.tx !== tx || scope.projectId !== scope.task.projectId)
    throw new Error("task_channel_attachment_proof_missing");
  const task = scope.task;
  await assertNormalWorkProjectAuthorityHeld(tx, task.projectId);
  const resolved = readTaskChannelDestination(tx, task.projectId, scope.destination);
  const { channel, destination } = resolved;
  if (scope.logicalKey !== resolved.logicalKey)
    throw new Error("task_channel_attachment_proof_missing");
  if (options.side && resolved.stage !== "human_breakout")
    throw new Error("side_channel_requires_human_breakout");
  assertRoutingSourceAuthorization(
    tx,
    task.id,
    scope.authorization.deliveryId,
    scope.authorization.proof,
  );
  const accountId = scope.inbox.accountId;
  const loopRevisionId = scope.loopRevisionId;
  const [project] = await tx
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (!project || project.accountId !== accountId) throw new RoutingRefusal("target_unauthorized");
  const attachmentRevision = await readRoutingProfile(tx, loopRevisionId, task.projectId);
  if (loopRevisionId && !attachmentRevision)
    throw new RoutingRefusal("pending_root_profile_missing");
  if (options.recipientAgentId !== undefined) {
    const [recipient] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, options.recipientAgentId), eq(agents.taskId, task.id)));
    if (!options.side || !recipient) throw new RoutingRefusal("target_unauthorized");
  }
  const logicalKey = channelLogicalKey(channel);
  // The task fence serializes coordinate lookup with attachment and root confirmation.
  await tx.select().from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
  let [row] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, task.id), taskChannelIdentity(channel)))
    .limit(1);
  let created = false;
  if (!row) {
    [row] = await tx
      .insert(taskChannels)
      .values({
        taskId: task.id,
        loopRevisionId: attachmentRevision?.id ?? null,
        provider: channel.provider,
        kind: channel.kind,
        logicalKey,
        coordinates: destination.coordinates ?? channel.destination,
        result: channel.result,
        side: options.side,
        recipientAgentId: options.side ? (options.recipientAgentId ?? null) : null,
        status: getIntegrationProvider(channel.provider).channelKinds?.[
          channel.kind
        ]?.outbound?.rootRequired(channel.destination)
          ? "pending"
          : "active",
        ...destination,
      })
      .returning();
    created = true;
  }
  if (!isTaskChannelDestinationCompatible(row, destination, channel))
    throw new RoutingRefusal("channel_destination_changed");
  if (!row) throw new Error("task_channel_attachment_missing");
  if (
    !created &&
    row.manual &&
    row.status === "active" &&
    attachmentRevision &&
    (resolved.stage === "materialize" || resolved.stage === "followup")
  ) {
    const [adopted] = await tx
      .update(taskChannels)
      .set({
        manual: false,
        loopRevisionId: attachmentRevision.id,
        result: channel.result,
        coordinates: destination.coordinates ?? channel.destination,
        accessRevision: destination.accessRevision,
        bindingRevision: destination.bindingRevision,
      })
      .where(eq(taskChannels.id, row.id))
      .returning();
    if (!adopted) throw new RoutingRefusal("target_missing");
    row = adopted;
    // Adoption changes roster ownership without creating a new channel.
    await declareTaskEntitySources(tx, task.id, ["task_channels"]);
  }
  if (created)
    await notifyTaskChannelLifecycle(tx, {
      reason: "attach",
      taskId: task.id,
      before: null,
      after: row,
    });
  if (
    row.status === "closed" &&
    row.closedReason === "legacy_retired" &&
    resolved.stage === "followup" &&
    (await isAuthorizedAddress(tx, task.projectId, scope.inbox, "channel_attachment"))
  ) {
    const before = row;
    const [reactivated] = await tx
      .update(taskChannels)
      .set({
        status: "active",
        closedAt: null,
        closedReason: null,
        loopRevisionId: attachmentRevision?.id ?? null,
        coordinates: destination.coordinates ?? channel.destination,
        accessRevision: destination.accessRevision,
        bindingRevision: destination.bindingRevision,
        statusSnapshot: null,
        rootGeneration: row.rootGeneration + 1,
      })
      .where(eq(taskChannels.id, row.id))
      .returning();
    if (!reactivated) throw new RoutingRefusal("target_missing");
    row = reactivated;
    created = true;
    await notifyTaskChannelLifecycle(tx, { reason: "attach", taskId: task.id, before, after: row });
  }
  const attachment = { channelId: row.id, created };
  if (row.status === "closed") return { ...attachment, conversationClaimed: false, reason: null };
  const attachedChannel = { ...channel, destination: row.coordinates };
  const key = channelRoutingKey(project.accountId, attachedChannel);
  if (!key)
    return { ...attachment, conversationClaimed: false, reason: "channel_identity_unknown" };
  if (!row.loopRevisionId) return { ...attachment, conversationClaimed: false, reason: null };
  await lockRoutingKeys(tx, [key]);
  const [existing] = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.purpose, "continuation"),
        eq(taskSubscriptions.keyScope, key.scope),
        eq(taskSubscriptions.key, key.key),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    )
    .limit(1);
  if (existing)
    return {
      ...attachment,
      conversationClaimed: existing.taskId !== task.id,
      reason: existing.taskId !== task.id ? "conversation_claimed" : null,
    };
  const revision = await readRoutingProfile(tx, row.loopRevisionId, task.projectId);
  if (!revision) throw new Error("Channel revision is missing");
  const connectionKey = getIntegrationProvider(channel.provider).channelKinds?.[
    channel.kind
  ]?.connectionKey(row.coordinates);
  if (!connectionKey) throw new RoutingRefusal("pending_root_connection_mismatch");
  await tx.insert(taskSubscriptions).values({
    accountId: project.accountId,
    projectId: task.projectId,
    taskId: task.id,
    loopId: revision.loopId,
    loopRevisionId: revision.id,
    triggerProvider: channel.provider,
    triggerConnectionKey: connectionKey,
    triggerEventTypes: revision.config.trigger.eventTypes,
    purpose: "continuation",
    followupRow: "replies",
    keyScope: key.scope,
    key: key.key,
    channelId: row.id,
    acceptance: {
      eventTypes:
        getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]?.replyEventTypes ??
        [],
    },
  });
  return { ...attachment, conversationClaimed: false, reason: null };
}

/** Durable announcement for attachment paths without an ordinary owner-delivery message. */
export async function announceChannelAttached(
  tx: Tx,
  task: Pick<RoutingTask, "id">,
  channelId: string,
): Promise<void> {
  const channel = (await listTaskChannelDescriptions(tx, task.id)).find(
    (item) => item.id === channelId,
  );
  if (!channel) return;
  const [row] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, channelId), eq(taskChannels.taskId, task.id)));
  if (!row) return;
  await announceChannelNotice(
    tx,
    task.id,
    row.recipientAgentId,
    `channel-attached:${channelId}`,
    renderChannelAttachedBlock(channel),
  );
}

export function announceChannelDetached(tx: Tx, taskId: string, channelId: string) {
  return announceChannelNotice(
    tx,
    taskId,
    null,
    `channel-detached:${channelId}`,
    renderChannelDetachedNotice(channelId),
  );
}

async function announceChannelNotice(
  tx: Tx,
  taskId: string,
  recipientAgentId: number | null,
  key: string,
  payload: string,
): Promise<void> {
  const recipient = recipientAgentId ?? (await getCoordinatorAgentForTask(tx, taskId))?.id;
  if (recipient === undefined) return;
  const notice = await insertTaskEventRowIfAbsent(tx, {
    taskId,
    agentId: recipient,
    eventType: "SystemInput",
    source: "system",
    dedupeKey: key,
    payload: buildSystemInputPayload({
      kind: "channel_attached_notice",
      text: payload,
      commandId: key,
    }),
  });
  if (!notice.inserted) return;
  await insertPendingAgentInput(
    tx,
    {
      id: ulid(),
      taskId,
      targetAgentId: recipient,
      kind: "channel_attached_notice",
      payload,
      notificationId: key,
    },
    { coveredByEventId: notice.row.id },
  );
  await collectTaskEventPublication(tx, notice.row);
}
