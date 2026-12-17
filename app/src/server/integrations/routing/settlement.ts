import { hasRetraction } from "./mutation-origin";
import { finishHeldWriter, isHeldRoute } from "../forge/held-route";
import { retireParkedInput } from "./owed-input";
import { commitForgeRoutingWinner } from "../forge/remote-routing";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { setDeliveryTask } from "./delivery-owner";
import { RoutingRefusal, RoutingRetry } from "./settlement-errors";
import { notifyDecisionMutation } from "./decision-notifications";
import { and, asc, eq, gt, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  type IntegrationDecision,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import type { InboxDelivery, InboxOccurrence } from "./registry";
import { declareCiHandoffSettled } from "../forge/ci-handoff";
/** Inactive automation is an intentional no-op, including revocation during materialization. */
export function routingRefusalDecision(reason: string): "ignored" | "refused" {
  return reason === "context_only" || reason === "forge_automation_not_configured"
    ? "ignored"
    : "refused";
}
export { RoutingRetry, RoutingDeferred, RoutingRefusal } from "./settlement-errors";
export async function lockRoutingDelivery(
  tx: Tx,
  delivery: InboxDelivery,
  options: { allowMissingReceipt?: boolean } = {},
): Promise<InboxDelivery> {
  const [row] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        delivery.claimToken
          ? eq(integrationInboxDeliveries.claimToken, delivery.claimToken)
          : undefined,
      ),
    )
    .limit(1)
    .for("update");
  if (
    !row ||
    !delivery.claimToken ||
    row.claimToken !== delivery.claimToken ||
    !row.claimUntil ||
    row.status === "settled"
  )
    throw new RoutingRetry("lost_lease");
  const [live] = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.id, row.id),
        /* Database clock, not the worker's wall clock. */ gt(
          integrationInboxDeliveries.claimUntil,
          dbNow(),
        ),
      ),
    )
    .limit(1);
  if (!live) throw new RoutingRetry("lost_lease");
  if (!row.receiptId && !options.allowMissingReceipt) throw new RoutingRefusal("receipt_expired");
  return row;
}

export const IDENTITY_POLL_MS = 60_000;

/** The signed deletion worker owns both receipts until acceptance. Do not spend
 * the original's retry budget or extend its deadline while admission retries. */
export async function deferHeldWithdrawal(tx: Tx, d: InboxDelivery, inbox?: InboxOccurrence) {
  if (
    !isHeldRoute(d) ||
    d.taskId ||
    !d.identityExpiresAt ||
    !d.claimToken ||
    (d.status !== "pending" && d.status !== "awaiting_identity")
  )
    return false;
  const i =
    inbox ??
    (await tx.select().from(integrationInbox).where(eq(integrationInbox.id, d.inboxId)))[0];
  if (!i || !(await hasRetraction(tx, { i, d }))) return false;
  await tx
    .update(integrationInboxDeliveries)
    .set({
      dueAt: sql`least(${integrationInboxDeliveries.identityExpiresAt},clock_timestamp()+${IDENTITY_POLL_MS} * interval '1 millisecond')`,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, d.id),
        eq(integrationInboxDeliveries.claimToken, d.claimToken),
      ),
    );
  return true;
}

export async function settleRoutingDelivery(
  tx: Tx,
  delivery: InboxDelivery,
  decision: IntegrationDecision,
  reason: string | null,
  extra: Partial<
    Pick<
      InboxDelivery,
      | "appliedRevision"
      | "canonicalDeliveryId"
      | "taskId"
      | "destinationProjectId"
      | "pendingInputId"
      | "selectedSubscriptionId"
      | "selectedLoopId"
      | "selectedRevisionId"
      | "subscriptionSnapshot"
      | "renderedIntent"
      | "routingTrace"
      | "retryGaveUpAt"
    >
  > & { requireLiveClaim?: boolean } = {},
): Promise<void> {
  if (!delivery.claimToken) throw new RoutingRetry("lost_lease");
  // Recheck after contention, including the refusal path when a locked writer
  // finds a tombstone between its initial route decision and materialization.
  if (
    decision !== "created" &&
    decision !== "followup" &&
    (await deferHeldWithdrawal(tx, delivery))
  )
    return;
  const { taskId, requireLiveClaim, ...fields } = extra;
  const [settled] = await tx
    .update(integrationInboxDeliveries)
    .set({
      status: "settled",
      identityHoldActive: false,
      decision,
      reason,
      settledAt: dbNow(),
      inputRearmedAt: null,
      failureOwnerTaskId: null,
      dueAt: null,
      appliedRevision: delivery.appliedRevision,
      canonicalDeliveryId: delivery.canonicalDeliveryId,
      ...fields,
      ...(reason === "dead_letter" ? { retryGaveUpAt: dbNow() } : {}),
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        eq(integrationInboxDeliveries.claimToken, delivery.claimToken),
        requireLiveClaim
          ? gt(integrationInboxDeliveries.claimUntil, sql`clock_timestamp()`)
          : undefined,
      ),
    )
    .returning(settlementColumns);
  if (!settled) throw new RoutingRetry("lost_lease");
  if (delivery.inputRearmedAt && delivery.decisionSequence) {
    const d = integrationInboxDeliveries;
    await tx
      .update(d)
      .set({ decisionDueAt: dbNow() })
      .where(
        and(
          eq(d.id, delivery.decisionGroupId ?? delivery.id),
          sql`${d.decisionState}->>'phase'='failed'`,
        ),
      );
    wakeDueWorkJobs(["integration-decision-group"]);
  }
  if (delivery.inputRearmedAt && decision !== "followup")
    await retireParkedInput(tx, delivery.id, delivery.taskId);
  const projectId = fields.destinationProjectId ?? delivery.destinationProjectId;
  if (
    !delivery.inputRearmedAt &&
    (decision === "created" || decision === "followup") &&
    taskId &&
    projectId
  )
    await commitForgeRoutingWinner(tx, delivery, taskId, projectId);
  if (taskId !== undefined) await setDeliveryTask(tx, delivery.id, taskId);
  await afterRoutingSettlement(tx, settled);
  if (delivery.receiptId)
    await tx
      .update(integrationReceipts)
      .set({ decision, reason, taskId: taskId ?? null, updatedAt: dbNow() })
      .where(eq(integrationReceipts.id, delivery.receiptId));
  await notifyDecisionMutation(tx, { ...delivery, ...extra });
  if (taskId && (decision === "created" || decision === "followup"))
    await finishHeldWriter(tx, delivery);
}

const settlementColumns = {
  id: integrationInboxDeliveries.id,
  admittedAt: integrationInboxDeliveries.admittedAt,
  decisionIntakeKey: integrationInboxDeliveries.decisionIntakeKey,
  decisionSequence: integrationInboxDeliveries.decisionSequence,
  // Qualified by hand: RETURNING renders drizzle columns unqualified.
  ciOutcome: sql<boolean>`EXISTS (
    SELECT 1 FROM forge_ci_head_states outcome_head
    WHERE outcome_head.outcome_delivery_id = integration_inbox_deliveries.id
  )`,
};

async function afterRoutingSettlement(
  tx: Tx,
  delivery: Pick<InboxDelivery, "id" | "admittedAt" | "decisionIntakeKey" | "decisionSequence"> & {
    ciOutcome: boolean;
  },
) {
  if (delivery.ciOutcome) await declareCiHandoffSettled(tx, delivery.id);
  if (delivery.decisionSequence === null) await wakeNextIntake(tx, delivery);
}

/** Expiry owns a locked delivery, but not a worker's claim token. */
export async function expireRoutingDelivery(
  tx: Tx,
  delivery: InboxDelivery,
  now: SQL,
  reason: "expired" | "deletion_cancelled" = "expired",
): Promise<boolean> {
  if (delivery.status === "settled") return true;
  const [settled] = await tx
    .update(integrationInboxDeliveries)
    .set({
      status: "settled",
      identityHoldActive: false,
      decision: "refused",
      reason,
      settledAt: dbNow(),
      inputRearmedAt: null,
      failureOwnerTaskId: null,
      dueAt: null,
      claimToken: null,
      claimUntil: null,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        ne(integrationInboxDeliveries.status, "settled"),
        or(
          isNull(integrationInboxDeliveries.claimToken),
          lt(integrationInboxDeliveries.claimUntil, now),
        ),
      ),
    )
    .returning(settlementColumns);
  if (!settled) return false;
  if (delivery.inputRearmedAt) await retireParkedInput(tx, delivery.id, delivery.taskId);
  await afterRoutingSettlement(tx, settled);
  if (delivery.receiptId)
    await tx
      .update(integrationReceipts)
      .set({ decision: "refused", reason, taskId: null, updatedAt: dbNow() })
      .where(eq(integrationReceipts.id, delivery.receiptId));
  return true;
}

/**
 * A delivery that leaves decision intake (joins a group or settles) makes the next delivery
 * of its conversation due now, so a successor deferred behind it does not wait out its
 * retry backoff. Only the next one: it wakes its own successor in turn.
 */
export async function wakeNextIntake(
  tx: Tx,
  delivery: Pick<InboxDelivery, "id" | "admittedAt" | "decisionIntakeKey">,
): Promise<void> {
  if (!delivery.decisionIntakeKey) return;
  const [next] = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.decisionIntakeKey, delivery.decisionIntakeKey),
        isNull(integrationInboxDeliveries.decisionSequence),
        ne(integrationInboxDeliveries.status, "settled"),
        isNull(integrationInboxDeliveries.retryGaveUpAt),
        sql`(${integrationInboxDeliveries.admittedAt}, ${integrationInboxDeliveries.id}) > (${delivery.admittedAt}, ${delivery.id})`,
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.admittedAt), asc(integrationInboxDeliveries.id))
    .limit(1);
  if (next) {
    await tx
      .update(integrationInboxDeliveries)
      .set({ dueAt: dbNow(), retryNotBefore: null })
      .where(eq(integrationInboxDeliveries.id, next.id));
    wakeDueWorkJobs(["integration-inbox-delivery"]);
  }
}
