/**
 * Durable input for the cross-task question bridge (`ask_child` and its answer).
 *
 * A parent's question to a child coordinator, and the child's answer back to
 * the asking parent, are each one pending input on a coordinator of another
 * task than the writer's. A raw `insertPendingAgentInput` is dropped by the
 * drain when its recipient is finally stopped (completed shutdown, user Stop,
 * retirement), while the bridge todos stay open. So the reservation applies the
 * stopped-target table of `todo-target-revival.ts`: a finally stopped recipient
 * with no process is revived in this transaction and its input reserved with
 * the spawn owner that starts it. Unlike a same-task todo, it never leaves
 * Result review: the bridge must not invalidate a submitted Result.
 */
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, type events } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  deliverOrQueueToAgent,
  requestPendingInputDrain,
  reserveRevivedTargetInputInTransaction,
  type DeliverOpts,
} from "./delivery";
import { ensureAgentRunningForPendingInput } from "./dormancy-wake";
import { publishInsertedTaskEvent } from "./events";
import {
  insertPendingAgentInput,
  type InsertPendingAgentInputOptions,
  type PendingInputTranscript,
} from "./pending-input-insert";
import { prepareNewTodoTargetInTransaction } from "./todo-target-revival";

type BridgeDelivery = DeliverOpts & { notificationId: string };

export interface BridgeInputReservation {
  delivery: BridgeDelivery;
  /** The recipient was revived: the reserved row is adopted by `deliverOrQueueToAgent`. */
  reserved: boolean;
  pendingInputId: string | null;
  /** The input's SystemInput row, when one was written. */
  inputEvent: typeof events.$inferSelect | undefined;
  /** Events the stopped-target check wrote. */
  targetEvents: (typeof events.$inferSelect)[];
  /** The recipient's agent row changed (revival or cancelled queued shutdown). */
  agentChanged: boolean;
}

/**
 * Reserve a bridge input for `delivery.targetAgentId` on `delivery.taskId`.
 * The caller holds that task's row lock; this locks its `task_states` and the
 * recipient. Refusals (shutting down with a live process, invalidated
 * repository, loop breaker) throw `McpToolError` and roll the caller back.
 */
export async function reserveBridgeInputInTransaction(
  tx: Tx,
  delivery: BridgeDelivery,
  transcript: PendingInputTranscript,
  insertOptions?: InsertPendingAgentInputOptions,
): Promise<BridgeInputReservation> {
  const outcome = await prepareNewTodoTargetInTransaction(tx, {
    taskId: delivery.taskId,
    agentId: delivery.targetAgentId,
    notificationId: delivery.notificationId,
    actor: "agent",
    preserveAssessment: true,
  });
  if (outcome.write === "cancel_queued_shutdown") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Callers run this inside their task boundary callback and declare the agents sources.
    await tx
      .update(agents)
      .set({ dreamingQueuedAt: null })
      .where(eq(agents.id, delivery.targetAgentId));
  } else if (outcome.write === "clear_stop") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Callers run this inside their task boundary callback and declare the agents sources.
    await tx
      .update(agents)
      .set({
        intentionalStopAt: null,
        stopReason: null,
        workspaceCleanedAt: null,
        workspaceCleanClaimId: null,
        workspaceCleanClaimedAt: null,
        shutdownRequestedAt: null,
        dreamingQueuedAt: null,
        dreamingRequestedAt: null,
      })
      .where(eq(agents.id, delivery.targetAgentId));
  }
  if (outcome.reserve) {
    const reserved = await reserveRevivedTargetInputInTransaction(tx, delivery, transcript);
    return {
      delivery,
      reserved: true,
      pendingInputId: null,
      inputEvent: reserved.event,
      targetEvents: outcome.events,
      agentChanged: outcome.agentChanged,
    };
  }
  const queued = await insertPendingAgentInput(
    tx,
    {
      id: delivery.pendingInputId ?? ulid(),
      taskId: delivery.taskId,
      targetAgentId: delivery.targetAgentId,
      payload: delivery.payload,
      kind: delivery.kind,
      refId: delivery.refId ?? null,
      triggeringEventId: null,
      notificationId: delivery.notificationId,
    },
    transcript,
    insertOptions,
  );
  return {
    delivery,
    reserved: false,
    pendingInputId: queued.row?.id ?? null,
    inputEvent: queued.event,
    targetEvents: outcome.events,
    agentChanged: outcome.agentChanged,
  };
}

/**
 * After commit: publish what the reservation wrote and route the input. A
 * failed wake leaves the committed row to ordinary pending-input recovery.
 */
export async function deliverBridgeInput(
  db: AppDb,
  reservation: BridgeInputReservation,
  options: { publishInputEvent: boolean },
): Promise<void> {
  for (const event of reservation.targetEvents) await publishInsertedTaskEvent(db, event);
  if (options.publishInputEvent && reservation.inputEvent)
    await publishInsertedTaskEvent(db, reservation.inputEvent);
  try {
    if (reservation.reserved) {
      await deliverOrQueueToAgent(db, {
        ...reservation.delivery,
        reservedNotificationId: reservation.delivery.notificationId,
        assessmentOwnershipPrepared: true,
      });
      return;
    }
    if (reservation.pendingInputId)
      await ensureAgentRunningForPendingInput(db, reservation.pendingInputId);
    await requestPendingInputDrain(db, reservation.delivery.targetAgentId, { kind: "dispatch" });
  } catch (error) {
    console.warn(
      `[bridge-input] ${reservation.delivery.notificationId} remains durably queued:`,
      error,
    );
  }
}
