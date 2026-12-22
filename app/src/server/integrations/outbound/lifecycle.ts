import { remoteCoordinates } from "./forge-lane";
import type { NoticeRef } from "./notice-kinds";
import { enqueueOutboxOp, enqueueLifecycleOutboxOp, OUTBOX_TEXT_LIMIT } from "./enqueue";
import type { loadTaskChannelInventory } from "@/server/engine/messages/channels";
import { automaticDeliveryChannels, resultDeliveryChannels } from "./channels";
import { armResultNotice } from "./result-notices";
import { and, asc, eq, ne } from "drizzle-orm";
import type { OutboxResultSnapshot } from "@/server/db/json-types";
import { integrationOutbox, taskChannels } from "@/server/db/schema";
import type { RoutingTask } from "../routing/registry";
import { listIntegrationProviders } from "../routing/registry";
import type { Tx } from "@/server/task-state/tx";

export { registerOutboundNoticeKind, registerOutboundNoticeRenderer } from "./notice-kinds";

function terminalResultSnapshot(result: OutboxResultSnapshot): OutboxResultSnapshot {
  let summary = result.summary.replace(/\u0000|[\uD800-\uDFFF]/gu, "�");
  if (summary.length > OUTBOX_TEXT_LIMIT) {
    let prefix = summary.slice(0, OUTBOX_TEXT_LIMIT - 1);
    const last = prefix.charCodeAt(prefix.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
    summary = `${prefix}…`;
  }
  return { status: result.status, summary: summary || "Task closed." };
}

async function resultChannels(
  tx: Tx,
  taskId: string,
  prepared?: Awaited<ReturnType<typeof loadTaskChannelInventory>>,
) {
  if (prepared && (prepared.transaction !== tx || prepared.taskId !== taskId))
    throw new Error("Channel inventory does not match this transaction and task");
  const channels = prepared
    ? prepared.channels
        .filter((channel) => channel.status !== "closed")
        .toSorted((a, b) => a.id.localeCompare(b.id))
    : await tx
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, taskId), ne(taskChannels.status, "closed")))
        .orderBy(asc(taskChannels.id));
  return resultDeliveryChannels(tx, taskId, channels);
}

function channelOutboundSpec(channel: typeof taskChannels.$inferSelect) {
  return listIntegrationProviders().find((provider) => provider.id === channel.provider)
    ?.channelKinds?.[channel.kind]?.outbound;
}

export async function armChannelTerminalResult(
  tx: Tx,
  task: RoutingTask,
  terminalEventId: string,
  result: OutboxResultSnapshot,
  options?: { hasResult: boolean; attemptId?: string },
): Promise<void> {
  result = terminalResultSnapshot(result);
  if (result.status === "failed" && task.integrationOriginChannelKey) {
    const [origin] = await tx
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.taskId, task.id),
          eq(taskChannels.logicalKey, task.integrationOriginChannelKey),
          ne(taskChannels.status, "closed"),
        ),
      );
    if (
      origin &&
      origin.provider !== "github" &&
      origin.provider !== "gitlab" &&
      !remoteCoordinates(origin.coordinates) &&
      channelOutboundSpec(origin)?.supportedOps.includes("post")
    ) {
      await enqueueOutboxOp(tx, {
        subject: { taskId: task.id, channelId: origin.id },
        op: "post",
        payload: { op: "post", text: `Task failed: ${result.summary}` },
        actor: { kind: "system" },
        idempotencyKey: `task-error:${task.id}:${terminalEventId}:${origin.id}`,
      });
    }
  }
  const channels = await resultChannels(tx, task.id);
  for (const channel of channels) {
    const spec = channelOutboundSpec(channel);
    const ops = spec?.supportedOps ?? [];
    const resultCard =
      result.status === "completed" && options?.hasResult !== false && ops.includes("result_card");
    const idempotencyKey = `result:${task.id}:${terminalEventId}:${channel.id}`;
    if (
      (channel.provider === "outgoing_webhook" ||
        (channel.provider === "slack" &&
          channel.logicalKey === task.integrationOriginChannelKey)) &&
      ops.includes("status") &&
      (!resultCard || spec?.inPlaceStatus)
    ) {
      await enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: task.id, channelId: channel.id },
        op: "status",
        laneRole: "terminal",
        payload: {
          op: "status",
          state: "closed",
          text: channel.provider === "slack" ? "" : result.summary,
          outcome:
            result.status === "completed"
              ? "success"
              : result.status === "cancelled"
                ? "abandoned"
                : "error",
        },
        actor: { kind: "system" },
        idempotencyKey: resultCard ? `${idempotencyKey}:status` : idempotencyKey,
      });
    }
    if (resultCard && spec?.armResultNotice && options?.attemptId) continue;
    if (resultCard) {
      await enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: task.id, channelId: channel.id },
        op: "result_card",
        laneRole: "terminal",
        payload: {
          op: "result_card",
          text: result.summary,
          result,
          ...(options?.attemptId ? { attemptId: options.attemptId } : {}),
        },
        actor: { kind: "system" },
        idempotencyKey,
      });
    }
  }
  if (result.status === "completed" && options?.hasResult !== false && options?.attemptId) {
    await armResultNotice(
      tx,
      { attemptId: options.attemptId },
      channels.filter((channel) =>
        channelOutboundSpec(channel)?.supportedOps.includes("result_card"),
      ),
    );
  }
}

/** Registered notice facts use source origin + Result recipients, never side-channel fanout. */
export async function armTaskNotice(
  tx: Tx,
  input: {
    taskId: string;
    originLogicalKey: string | null;
    notice: NoticeRef;
    transitionId: string;
    previousTransitionId?: string;
  },
): Promise<number> {
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, input.taskId),
        eq(taskChannels.side, false),
        ne(taskChannels.status, "closed"),
      ),
    )
    .orderBy(asc(taskChannels.id));
  const selected = channels.filter(
    (channel) => channel.result || channel.logicalKey === input.originLogicalKey,
  );
  let enqueued = 0;
  for (const channel of await automaticDeliveryChannels(tx, input.taskId, selected)) {
    const spec = channelOutboundSpec(channel);
    const op = spec?.supportedOps.includes("post")
      ? "post"
      : spec?.supportedOps.includes("callback")
        ? "callback"
        : null;
    if (!op) continue;
    const [previous] = input.previousTransitionId
      ? await tx
          .select({ id: integrationOutbox.id })
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.taskId, input.taskId),
              eq(
                integrationOutbox.idempotencyKey,
                `notice:${input.previousTransitionId}:${channel.id}`,
              ),
            ),
          )
      : [];
    await enqueueOutboxOp(tx, {
      ...(previous ? { dependsOnOpId: previous.id } : {}),
      subject: { taskId: input.taskId, channelId: channel.id },
      op,
      payload: { op, text: "Task update.", notice: input.notice },
      actor: { kind: "system" },
      idempotencyKey: `notice:${input.transitionId}:${channel.id}`,
    });
    enqueued += 1;
  }
  return enqueued;
}
