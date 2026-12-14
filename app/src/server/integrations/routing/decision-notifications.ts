import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { settleDecisionRuntimeInput } from "./decision-runtime-order";
import { and, eq, isNull, or } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  taskInputMailbox,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { dbNow } from "@/server/db/sql-clock";
import { assertDecisionGroupLocked } from "./decision-lock";
import { decisionMembersWhere, finishedDecisionGroupDemand } from "./decision-group-state";
import { getIntegrationProvider, type InboxDelivery } from "./registry";

/** Mutation callers already own the common gate and the sorted group rows. */
export async function notifyDecisionMutation(tx: Tx, mutation: InboxDelivery): Promise<void> {
  const [event] = await tx
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, mutation.inboxId));
  if (event?.eventClass !== "input_mutation" || !mutation.canonicalDeliveryId) return;
  const [original] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, mutation.canonicalDeliveryId));
  if (!original?.decisionKey || !original.decisionSequence) return;
  assertDecisionGroupLocked(tx, original.decisionKey);
  const members = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(decisionMembersWhere(original.decisionGroupId ?? original.id));
  let root = members.find((row) => row.id === (original.decisionGroupId ?? original.id));
  if (!root?.decisionState) return;
  // A materialized leader owns an initial assignment even before first start.
  // Deletion appends a correction; only assignment acceptance/removal settles its sequence.
  if (event.isDelete && original.taskId && original.decision !== "created") {
    const [pending] = await tx
      .select({ id: pendingAgentInputs.id })
      .from(pendingAgentInputs)
      .where(
        or(
          eq(pendingAgentInputs.integrationDeliveryId, original.id),
          original.pendingInputId ? eq(pendingAgentInputs.id, original.pendingInputId) : undefined,
        ),
      );
    const [mailbox] = await tx
      .select({ id: taskInputMailbox.id })
      .from(taskInputMailbox)
      .where(and(eq(taskInputMailbox.deliveryId, original.id), isNull(taskInputMailbox.drainedAt)));
    if (!pending && !mailbox)
      await settleDecisionRuntimeInput(tx, {
        taskId: original.taskId,
        integrationDeliveryId: original.id,
        notificationId: null,
      });
  }
  const [updatedRoot] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, root.id));
  if (!updatedRoot?.decisionState) return;
  root = updatedRoot;
  const state = updatedRoot.decisionState;
  const allDeleted = members.every((row) => row.reason === "deleted_before_decision");
  if (!allDeleted) {
    const rearm = state.outcome && state.phase !== "active";
    await tx
      .update(integrationInboxDeliveries)
      .set({
        decisionState: {
          ...state,
          renderRevision: state.renderRevision + 1,
        },
        ...(rearm ? { activationGate: null, decisionDueAt: dbNow() } : {}),
      })
      .where(eq(integrationInboxDeliveries.id, root.id));
    if (rearm) wakeDueWorkJobs(["integration-decision-group"]);
  }
  if (allDeleted)
    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: "settled",
        settledAt: dbNow(),
        dueAt: null,
        decisionReserved: false,
        ...finishedDecisionGroupDemand,
        decisionState: {
          ...state,
          phase: "settled",
          renderRevision: state.renderRevision + 1,
          drainedThrough: state.nextSequence - 1,
          runtimeThrough: state.nextSequence - 1,
        },
      })
      .where(eq(integrationInboxDeliveries.id, root.id));
  const [inbox] = await tx
    .select()
    .from(integrationInbox)
    .where(eq(integrationInbox.id, root.inboxId));
  if (inbox)
    await getIntegrationProvider(inbox.provider).eventTypes[
      inbox.eventType
    ]?.decisionGroup?.notify?.(tx, { root, inbox, reason: allDeleted ? "deleted" : "mutation" });
}
