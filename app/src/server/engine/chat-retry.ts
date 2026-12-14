import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
} from "@/server/engine/user-signals";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { events, pendingAgentInputs, tasks, taskEffects, taskStates } from "@/server/db/schema";
import { projectChatAttemptState } from "@/lib/chat-attempt-state";
import { browserCommandMetadata } from "@/server/task-state/browser-command-context";
import { CommandRefusedError, findCommittedCommand } from "@/server/task-state/command-outcome";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { reviveFailedTaskInTransaction } from "@/server/engine/review";
import { resetCounterForUserActionInTransaction } from "@/server/engine/system-input-counter";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { insertTaskEventRowIfAbsent } from "@/server/engine/events";
import { terminallyRemovePendingInputsMatching } from "@/server/engine/pending-input-outbox";
import { resolveTaskState } from "@/server/task-state/resolve";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { chatMentionWitness } from "@/server/engine/validator-mention";
import { formatUserChatInput } from "@/server/engine/messages";
import { formatUserWire } from "@/server/ids/wire";

export interface ChatRetryInput {
  projectId: string;
  taskId: string;
  eventId: string;
  commandId: string;
}

function refuse(message: string): never {
  throw new CommandRefusedError(message);
}
async function lockChat(
  tx: Tx,
  input: { projectId: string; taskId: string; eventId: string },
  userId: string,
) {
  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  await tx
    .select({ id: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, task.id))
    .for("update");
  const [chat] = await tx
    .select()
    .from(events)
    .where(and(eq(events.id, input.eventId), eq(events.taskId, task.id)))
    .limit(1);
  if (chat?.payload.type !== "UserChat")
    throw new TRPCError({ code: "NOT_FOUND", message: "UserChat not found" });
  if (chat.payload.userId !== userId) refuse("Only the message author may retry or discard it");
  return { task, chat, payload: chat.payload };
}
async function attemptState(tx: Tx, taskId: string, eventId: string) {
  const history = await tx
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        or(eq(events.id, eventId), sql`${events.payload}->>'triggeringEventId' = ${eventId}`),
      ),
    )
    .orderBy(events.id);
  return projectChatAttemptState(
    eventId,
    history.flatMap((row) => {
      const wire = uiEventWireFromRowOrNull(row);
      return wire ? [wire] : [];
    }),
  );
}

/** Retry owns a new attempt and its obligation before any dispatch. */
export async function retryChat(
  db: AppDb,
  input: ChatRetryInput,
  actor: { id: string; name: string },
  kind: "retryChatDelivery" | "retryChatRouting",
) {
  return db.transaction(async (tx) => {
    const { task, chat } = await lockChat(tx, input, actor.id);
    const metadata = browserCommandMetadata(input.commandId);
    if (!metadata) throw new Error("Retry requires browser command metadata");
    const replay = await findCommittedCommand(tx, { ...metadata, ...input, kind });
    if (replay) return { replayed: true, eventId: replay.eventId };
    const current = await attemptState(tx, task.id, chat.id);
    if (current.cancelled) refuse("This message was discarded");
    if (task.errorArchivedAt !== null)
      refuse("This task was archived after it failed. Duplicate it to continue.");
    const state = await resolveTaskState(tx, task.id);
    if (!state) refuse("Task state is unavailable");
    if (
      kind === "retryChatDelivery"
        ? !current.deliveryFailure
        : current.routingRetryPending || current.recipientFailures.length === 0
    )
      refuse("The latest message attempt has no failed delivery to retry");
    await reviveFailedTaskInTransaction(tx, task, {
      userId: actor.id,
      participantUserId: actor.id,
      source: "user",
      commandId: `chat-retry-revive:${input.commandId}`,
    });
    const freshState = await resolveTaskState(tx, task.id);
    if (!freshState || freshState.phase === "closed")
      refuse("This task cannot receive the message");
    const coordinator = await getCoordinatorAgentForTask(tx, task.id);
    if (!coordinator) refuse("The task has no coordinator");
    await productionTaskEntityMutationBoundary(db).mutateInTransaction(
      tx,
      task.id,
      async (ownerTx) => {
        await recordHumanTaskAction(ownerTx, { taskId: task.id, userId: actor.id });
        return { value: undefined, sources: [] };
      },
    );
    const common = { triggeringEventId: chat.id, attemptId: input.commandId, command: metadata };
    if (kind === "retryChatDelivery") {
      await resetCounterForUserActionInTransaction(tx, coordinator, {
        commandId: `chat-retry:${input.commandId}`,
      });
      const notificationId = `chat-retry:${chat.id}:${input.commandId}`;
      await insertPendingAgentInput(
        tx,
        {
          id: notificationId,
          taskId: task.id,
          targetAgentId: coordinator.id,
          payload: formatUserChatInput(chat, formatUserWire(actor.name)),
          kind: "user_chat",
          notificationId,
          chatOrigin: { userChatEventId: chat.id, recipient: null, attemptId: input.commandId },
        },
        { coveredByEventId: chat.id },
      );
      const recorded = await insertTaskEventRowIfAbsent(tx, {
        taskId: task.id,
        agentId: coordinator.id,
        eventType: "UserChatDeliveryRetried",
        source: "user",
        dedupeKey: `chat-delivery-retry:${input.commandId}`,
        payload: { type: "UserChatDeliveryRetried", ...common },
      });
      return {
        replayed: false,
        eventId: recorded.row?.id,
        notificationId,
        targetAgentId: coordinator.id,
      };
    }
    const [originalEffect] = await tx
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, task.id),
          eq(taskEffects.effectKind, "chat_mention_route"),
          eq(taskEffects.target, chat.id),
        ),
      )
      .orderBy(taskEffects.id)
      .limit(1);
    if (!originalEffect) refuse("This message has no retained routing operation");
    const original = EFFECT_INTENT_SPECS.chat_mention_route.payloadSchema.parse(
      originalEffect.payload,
    );
    const recipients = current.recipientFailures.map((f) => f.recipient);
    const recorded = await insertTaskEventRowIfAbsent(tx, {
      taskId: task.id,
      agentId: coordinator.id,
      eventType: "UserChatRouteRetried",
      source: "user",
      dedupeKey: `chat-routing-retry:${input.commandId}`,
      payload: { type: "UserChatRouteRetried", ...common, recipients },
    });
    const witness = await chatMentionWitness(tx, task.id);
    const { witness: retainedWitness, ...operation } = original;
    void retainedWitness;
    const effects = await armOriginKeyEffects(
      tx,
      {
        taskId: task.id,
        originKey: stableTaskEffectOriginKey("chat_retry", input.commandId),
        originCycle: freshState.cycle,
      },
      preallocateEffectIntents([
        {
          kind: "chat_mention_route",
          target: chat.id,
          payload: {
            ...operation,
            attemptId: input.commandId,
            retryRecipients: recipients,
            ...(witness ? { witness } : {}),
          },
        },
      ]),
    );
    return { replayed: false, eventId: recorded.row?.id, effectId: effects[0]?.id };
  });
}

/**
 * Discard is one author-owned intent, regardless of transport progress, until the chat is
 * delivered with nothing left to retract: then a racing discard commits without a
 * cancellation and the delivered bubble stays.
 */
export async function discardChat(
  db: AppDb,
  input: { projectId: string; taskId: string; eventId: string },
  userId: string,
) {
  const boundary = productionTaskEntityMutationBoundary(db);
  const settlement = await boundary.settleForPublication(
    db.transaction((tx) =>
      boundary.mutateInTransaction(tx, input.taskId, async (tx) => {
        const { chat } = await lockChat(tx, input, userId);
        const current = await attemptState(tx, input.taskId, chat.id);
        if (current.cancelled) return { value: { alreadyDelivered: false }, sources: [] };
        const killed = await tx
          .update(taskEffects)
          .set({
            state: "dead",
            lastError: "Message discarded",
            leaseToken: null,
            leaseExpiresAt: null,
            attemptState: null,
          })
          .where(
            and(
              eq(taskEffects.taskId, input.taskId),
              eq(taskEffects.effectKind, "chat_mention_route"),
              sql`${taskEffects.payload}->>'eventId' = ${chat.id}`,
              inArray(taskEffects.state, ["pending", "leased"]),
            ),
          )
          .returning({ id: taskEffects.id });
        const removed = await terminallyRemovePendingInputsMatching(tx, {
          where: and(
            eq(pendingAgentInputs.taskId, input.taskId),
            or(
              eq(pendingAgentInputs.triggeringEventId, chat.id),
              sql`${pendingAgentInputs.chatOrigin}->>'userChatEventId' = ${chat.id}`,
            ),
          ),
          reason: "dropped",
          cause: "refused",
          restoreCoveredNotices: true,
        });
        if (killed.length === 0 && removed.length === 0) {
          // Consumption evidence commits with its input's removal, so it is visible here.
          const settled = await attemptState(tx, input.taskId, chat.id);
          if (
            settled.deliveredAt !== undefined &&
            !settled.routingPending &&
            settled.deliveryFailure === undefined &&
            settled.recipientFailures.length === 0
          )
            return { value: { alreadyDelivered: true }, sources: [] };
        }
        await insertTaskEventRowIfAbsent(tx, {
          taskId: input.taskId,
          agentId: null,
          eventType: "UserChatCancelled",
          source: "user",
          dedupeKey: `chat-discard:${chat.id}`,
          payload: { type: "UserChatCancelled", userId, triggeringEventId: chat.id },
        });
        await recordHumanTaskAction(tx, { taskId: input.taskId, userId: userId });
        return { value: { alreadyDelivered: false }, sources: ["task_effects"] };
      }),
    ),
    [input.taskId],
  );
  await publishCommittedTaskMutation(db, {
    taskId: input.taskId,
    signals: [{ tag: "taskChanged" }],
    settlement,
  });
  return settlement.value;
}
