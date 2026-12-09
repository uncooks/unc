import { TRPCError } from "@trpc/server";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { tasks, integrationInboxDeliveries, integrationOutbox } from "@/server/db/schema";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { claimDueRows, executeDueWorkItem } from "@/server/scheduler/due-work";
import { conversationRetentionColumns } from "@/server/scheduler/due-work-jobs";

/** Wait for a competing task writer before testing the production lease eligibility. */
export function claimConversationRetentionForE2e(db: AppDb, taskId: string, now: Date) {
  return db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
    return claimDueRows(tx, {
      ...conversationRetentionColumns,
      limit: 1,
      now,
      leaseMs: 600_000,
      extraPredicate: eq(tasks.id, taskId),
    });
  });
}

const INTEGRATION_DELIVERY_DECISION_TIMEOUT_MS = 30_000;

/** Observe the exact delivery, including when the scheduler owns its live lease. */
export async function waitForIntegrationDeliveryDecisionForE2e(
  db: AppDb,
  deliveryId: string,
  options: { now?: () => number; wait?: () => Promise<void> } = {},
) {
  const now = options.now ?? Date.now;
  const deadline = now() + INTEGRATION_DELIVERY_DECISION_TIMEOUT_MS;
  const wait = options.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  for (;;) {
    const [delivery] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, deliveryId));
    if (delivery?.decision) return delivery;
    if (!delivery || now() >= deadline)
      throw new TRPCError({
        code: "TIMEOUT",
        message: `Integration delivery ${deliveryId} did not settle (status=${delivery?.status ?? "missing"})`,
      });
    await wait();
  }
}

/** Bound on waiting for a foreign worker's live claim on a task's outbox rows. */
export const TASK_OUTBOX_SETTLE_MS = 30_000;

/**
 * Drain due outbox rows, then observe the task's rows another worker (the
 * background scheduler) holds until that claim is released; never steals it.
 */
export async function drainTaskOutboxForE2e(
  db: AppDb,
  taskId: string,
  options: { now?: () => number; wait?: () => Promise<void> } = {},
) {
  const now = options.now ?? Date.now;
  const deadline = now() + TASK_OUTBOX_SETTLE_MS;
  const wait = options.wait ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
  const job = createIntegrationOutboxDispatchJob(db);
  for (;;) {
    for (let pass = 0; pass < 4; pass++)
      for (const row of await job.claim(db, { limit: 16 })) await executeDueWorkItem(job, row);
    const inFlight = await db
      .select({ id: integrationOutbox.id })
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.taskId, taskId),
          isNotNull(integrationOutbox.claimToken),
          inArray(integrationOutbox.status, ["pending", "sending"]),
        ),
      );
    if (inFlight.length === 0) return;
    if (now() >= deadline)
      throw new TRPCError({
        code: "TIMEOUT",
        message: `Task ${taskId} outbox rows stayed claimed: ${inFlight.map((row) => row.id).join(", ")}`,
      });
    await wait();
  }
}
