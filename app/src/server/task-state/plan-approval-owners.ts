import { OwnerContext } from "./owner-context";
import {
  collectNotificationPublicationKeys,
  resolveNotificationSubjects,
} from "@/server/notifications/notifications";
import { and, eq, or, sql } from "drizzle-orm";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { events, pendingAgentInputs, pendingAgentInputKindEnum, plans } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

import { ExactPlanApprovalOwnerConflictError } from "@/server/engine/validation-rounds";

/** Approve only the exact pending Plan row locked by the approval transaction. */
export async function approveExactPlanOwner(
  tx: Tx,
  input: {
    taskId: string;
    planId: string;
    expectedUpdatedAt: Date;
    updatedAt: Date;
  },
): Promise<void> {
  const updated = await tx
    .update(plans)
    .set({ approvalStatus: "approved", updatedAt: input.updatedAt })
    .where(
      and(
        eq(plans.id, input.planId),
        eq(plans.taskId, input.taskId),
        eq(plans.approvalStatus, "pending"),
        eq(plans.updatedAt, input.expectedUpdatedAt),
      ),
    )
    .returning({ id: plans.id });
  if (updated.length !== 1) {
    throw new ExactPlanApprovalOwnerConflictError("plan", input.planId, input.taskId);
  }
  collectNotificationPublicationKeys(
    tx,
    await resolveNotificationSubjects(tx, [`plan:${input.planId}`]),
  );
}

/** Create the coordinator verdict input inside the execution-release transaction. */
export async function createExactPlanApprovalInput(
  tx: Tx,
  input: {
    taskId: string;
    planId: string;
    eventId: string;
    coordinatorAgentId: number;
    coordinatorExecutionGeneration: number;
    payload: string;
  },
): Promise<typeof events.$inferSelect | undefined> {
  const inputId = `plan-approval:${input.planId}`;
  const inserted = await insertPendingAgentInput(
    tx,
    {
      id: inputId,
      taskId: input.taskId,
      targetAgentId: input.coordinatorAgentId,
      payload: input.payload,
      kind: "plan_verdict",
      refId: input.planId,
      triggeringEventId: input.eventId,
      notificationId: inputId,
    },
    // Release publishes the verdict under its postcommit session authority.
    { emit: { kind: "plan_verdict", publication: "caller" } },
    { ignoreConflict: true, owners: OwnerContext.bound(tx) },
  );
  if (inserted.row === undefined) {
    const existingRows = await tx
      .select()
      .from(pendingAgentInputs)
      .where(or(eq(pendingAgentInputs.id, inputId), eq(pendingAgentInputs.notificationId, inputId)))
      .for("update");
    const existing = existingRows[0];
    if (
      existingRows.length !== 1 ||
      existing?.notificationId !== inputId ||
      existing.taskId !== input.taskId ||
      existing.targetAgentId !== input.coordinatorAgentId ||
      existing.refId !== input.planId ||
      existing.payload !== input.payload
    ) {
      throw new ExactPlanApprovalOwnerConflictError("pending_input", inputId, input.taskId);
    }
    if (existing.kind !== "plan_verdict") {
      const activeKinds: ReadonlySet<string> = new Set(pendingAgentInputKindEnum);
      if (activeKinds.has(existing.kind)) {
        throw new ExactPlanApprovalOwnerConflictError("pending_input", inputId, input.taskId);
      }
      // Unknown row kinds may retain an exact verdict's durable ownership.
      // Emitted notices bind through pendingInputId; covered notices bind by event id.
      const [covering] = await tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.taskId),
            eq(events.agentId, input.coordinatorAgentId),
            eq(events.eventType, "SystemInput"),
            eq(events.source, "system"),
            sql`${events.payload}->>'type' = 'SystemInput'`,
            sql`${events.payload}->>'kind' = 'plan_verdict'`,
            sql`${events.payload}->>'text' = ${existing.payload}`,
            or(
              sql`${events.payload}->>'pendingInputId' = ${existing.id}`,
              existing.triggeringEventId === null
                ? undefined
                : eq(events.id, existing.triggeringEventId),
            ),
          ),
        )
        .limit(1);
      if (!covering) {
        throw new ExactPlanApprovalOwnerConflictError("pending_input", inputId, input.taskId);
      }
    }
    // The exact notice retains its delivery claim and transcript across release retries.
    return undefined;
  }
  return inserted.event;
}
