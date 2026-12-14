import { enqueueLifecycleOutboxOp } from "./enqueue";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { ChannelStatusSnapshot, OutboxOpPayload } from "@/server/db/json-types";
import {
  agents,
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  taskChannels,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { getIntegrationProvider } from "../routing/registry";
import { markOutboxBearingTx } from "./errors";
import { demandChannelStatusSettlement } from "@/server/task-state/owner-settlement";

type Channel = typeof taskChannels.$inferSelect;

/** Caller holds the task and channel; phase is always read from the current projection. */
export async function completeChannelStatusSnapshot(
  tx: Tx,
  channel: Channel,
  payload?: Extract<OutboxOpPayload, { op: "status" }>,
): Promise<ChannelStatusSnapshot> {
  const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, channel.taskId));
  const workers = await tx
    .select({ state: agents.state, stopReason: agents.stopReason })
    .from(agents)
    .where(eq(agents.taskId, channel.taskId));
  const [pending] = await tx
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, channel.taskId))
    .limit(1);
  const previous = payload?.snapshot ?? channel.statusSnapshot;
  const workingDeliveries = (previous?.targets ?? []).flatMap((target) =>
    !target.answered && target.state === "working" && target.deliveryId ? [target.deliveryId] : [],
  );
  const [accepted] = workingDeliveries.length
    ? await tx
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, channel.taskId),
            inArray(pendingAgentInputs.integrationDeliveryId, workingDeliveries),
          ),
        )
        .limit(1)
    : [];
  const phase = state?.phase ?? "setup";
  const outcome = state?.outcome ?? null;
  const assessMode = state?.assessMode ?? null;
  const activity =
    phase === "closed"
      ? outcome === "error"
        ? "failed"
        : "rest"
      : assessMode === "dormant"
        ? "rest"
        : accepted ||
            workers.some((worker) => worker.state === "working" && worker.stopReason !== "idle_ttl")
          ? "working"
          : pending || phase === "setup"
            ? "queued"
            : "rest";
  const composer = previous?.composer;
  const now = await dueWorkTime(tx);
  return {
    phase,
    outcome,
    activity,
    messageText: null,
    targets: (previous?.targets ?? []).map((target) => ({
      ...target,
      answered: target.answered || phase === "closed",
    })),
    composer:
      composer &&
      phase === "execute" &&
      activity !== "rest" &&
      channel.status !== "closed" &&
      channel.privacy === "private" &&
      channel.ownerUserId === composer.ownerUserId &&
      channel.rootGeneration === composer.rootGeneration &&
      new Date(composer.expiresAt) > now
        ? composer
        : null,
  };
}

/**
 * Task owner writers mark the task's channel status dirty; one precommit
 * settlement per task refreshes it from the final state. A handle without a
 * dispatch collection refreshes inline.
 */
export async function markChannelStatusDirty(
  tx: Tx,
  taskId: string,
  options: { refreshReceipts?: boolean } = {},
): Promise<void> {
  if (demandChannelStatusSettlement(tx, taskId, options)) return;
  await refreshChannelStatusSnapshots(tx, taskId, options);
}

/** Task owner tx only. Side and DM routes participate without public fanout. */
export async function refreshChannelStatusSnapshots(
  tx: Tx,
  taskId: string,
  options: { refreshReceipts?: boolean } = {},
): Promise<void> {
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, taskId), ne(taskChannels.status, "closed")))
    .orderBy(asc(taskChannels.id));
  const candidates = channels.filter(
    (channel) =>
      channel.result ||
      (channel.statusSnapshot?.targets.length ?? 0) > 0 ||
      channel.statusSnapshot?.composer != null,
  );
  if (candidates.length === 0) return;
  const [owner] = await tx
    .select({
      integrationOriginChannelKey: tasks.integrationOriginChannelKey,
      phase: taskStates.phase,
    })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, taskId));
  const originKey = owner?.integrationOriginChannelKey;
  const phase = owner?.phase;
  for (const channel of candidates) {
    const lifecycle = channel.result && channel.logicalKey === originKey;
    const terminalReceipt =
      phase === "closed" && channel.statusSnapshot?.targets.some((target) => !target.answered);
    const receiptRefresh = options.refreshReceipts && channel.statusSnapshot?.targets.length;
    // A stored demand participates even when expired, so completion can enqueue its clear.
    const composerRefresh = channel.statusSnapshot?.composer != null;
    if (!lifecycle && !terminalReceipt && !receiptRefresh && !composerRefresh) continue;
    const spec = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]?.outbound;
    if (!spec?.inPlaceStatus || !spec.supportedOps.includes("status")) continue;
    const snapshot = await completeChannelStatusSnapshot(tx, channel);
    if (!lifecycle) snapshot.messageText = null;
    await writeSnapshot(tx, channel, snapshot);
  }
}

async function writeSnapshot(
  tx: Tx,
  channel: Channel,
  snapshot: ChannelStatusSnapshot,
): Promise<void> {
  markOutboxBearingTx(tx);
  snapshot.messageText = null;
  if (channel.provider !== "slack") return;
  await enqueueLifecycleOutboxOp(tx, {
    subject: { taskId: channel.taskId, channelId: channel.id },
    op: "status",
    actor: { kind: "system" },
    payload: {
      op: "status",
      state: snapshot.phase === "closed" ? "closed" : "started",
      text: "",
      snapshot,
    },
    idempotencyKey: `status-snapshot:${channel.id}:${randomUUID()}`,
  });
}

/** Admitted source ids come from the routing source proof, never from message prose. */
export async function recordChannelInputStatus(
  tx: Tx,
  taskId: string,
  deliveryId: string,
  channelIds: string[],
): Promise<void> {
  const [inbox] = await tx
    .select({ inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(eq(integrationInboxDeliveries.id, deliveryId));
  if (!inbox || inbox.inbox.actor.isBot || inbox.inbox.actor.machine) return;
  const source = getIntegrationProvider(inbox.inbox.provider).statusTarget?.(inbox.inbox);
  if (!source) return;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, taskId));
  for (const channelId of [...channelIds].sort()) {
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(and(eq(taskChannels.id, channelId), eq(taskChannels.taskId, taskId)))
      .for("update");
    if (!channel || channel.status === "closed") continue;
    const origin = task?.inboxDeliveryId === deliveryId;
    if (!origin && !source.addressed) continue;
    const snapshot = await completeChannelStatusSnapshot(tx, channel);
    const target = snapshot.targets.find((item) => item.messageId === source.messageId);
    if (!target)
      snapshot.targets.push({
        messageId: source.messageId,
        deliveryId,
        role: origin ? "origin" : "addressed",
        answered: false,
        state: "queued",
      });
    await writeSnapshot(tx, channel, snapshot);
  }
}

/** Runtime accepted an input; this is not an answer and retains its receipt glyph. */
export async function markChannelInputWorking(
  tx: Tx,
  deliveryId: string | null,
  desired: "working" | "queued" = "working",
): Promise<void> {
  if (!deliveryId) return;
  const [inbox] = await tx
    .select({ inbox: integrationInbox, taskId: integrationInboxDeliveries.taskId })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(eq(integrationInboxDeliveries.id, deliveryId));
  if (!inbox?.taskId) return;
  const source = getIntegrationProvider(inbox.inbox.provider).statusTarget?.(inbox.inbox);
  if (!source) return;
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.taskId, inbox.taskId))
    .orderBy(asc(taskChannels.id));
  for (const channel of channels) {
    if (
      channel.status === "closed" ||
      !channel.statusSnapshot?.targets.some(
        (target) => target.messageId === source.messageId && !target.answered,
      )
    )
      continue;
    const snapshot = await completeChannelStatusSnapshot(tx, channel);
    snapshot.targets = snapshot.targets.map((target) =>
      target.messageId === source.messageId ? { ...target, state: desired } : target,
    );
    await writeSnapshot(tx, channel, snapshot);
  }
}

/** Confirmed agent posts clear progress and answer only targets frozen at admission. */
export async function markChannelAddressedAnswered(
  tx: Tx,
  channelId: string,
  messageIds: readonly string[],
  composerRevision?: number | null,
): Promise<void> {
  const answered = new Set(messageIds);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.id, channelId))
    .for("update");
  const currentComposerRevision = channel?.statusSnapshot?.composer?.revision;
  const clearComposer =
    composerRevision != null &&
    currentComposerRevision !== undefined &&
    currentComposerRevision <= composerRevision;
  if (
    !channel ||
    (!clearComposer &&
      !channel.statusSnapshot?.targets.some(
        (target) => !target.answered && answered.has(target.messageId),
      ))
  )
    return;
  const snapshot = await completeChannelStatusSnapshot(tx, channel);
  if (clearComposer) snapshot.composer = null;
  snapshot.targets = snapshot.targets.map((target) =>
    answered.has(target.messageId) ? { ...target, answered: true } : target,
  );
  if (channel.status === "closed") {
    // Already-admitted posts retain their confirmed outcome without reopening or enqueueing a route.
    await tx
      .update(taskChannels)
      .set({ statusSnapshot: { ...snapshot, composer: null } })
      .where(eq(taskChannels.id, channel.id));
    return;
  }
  await writeSnapshot(tx, channel, snapshot);
}

export async function demandChannelComposer(
  tx: Tx,
  input: { taskId: string; channelId: string; text: string },
): Promise<void> {
  markOutboxBearingTx(tx);
  await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, input.taskId)))
    .for("update");
  if (
    channel?.kind !== "dm" ||
    channel.privacy !== "private" ||
    !channel.ownerUserId ||
    channel.status === "closed"
  )
    throw new Error("composer_unavailable");
  const text = input.text.trim();
  if (
    text !== text.toLowerCase() ||
    !/^[a-z][^<>\n\r\x00-\x1f\x7f]{0,99}$/.test(text) ||
    /^unc(?:\s|$)/i.test(text)
  )
    throw new Error("invalid_progress_status");
  if (
    !getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]?.outbound?.composerStatus
  )
    throw new Error("composer_unavailable");
  const snapshot = await completeChannelStatusSnapshot(tx, channel);
  if (snapshot.phase !== "execute") throw new Error("composer_unavailable");
  snapshot.composer = {
    text,
    revision: channel.lifecycleSeq + 1,
    ownerUserId: channel.ownerUserId,
    rootGeneration: channel.rootGeneration,
    expiresAt: new Date((await dueWorkTime(tx)).getTime() + 120_000).toISOString(),
  };
  await writeSnapshot(tx, channel, snapshot);
}

export async function refreshChannelStatuses(db: AppDb, taskId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.select().from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
    await refreshChannelStatusSnapshots(tx, taskId);
  });
}
