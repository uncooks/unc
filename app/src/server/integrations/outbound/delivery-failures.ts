import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  integrationDeliveryFailures,
  integrationOutbox,
  resultAttempts,
  taskStates,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { collectTaskEventPublication, insertTaskEventRowIfAbsent } from "@/server/engine/events";
import {
  runGuardedTerminalCommand,
  TerminalPreconditionFailedError,
} from "@/server/task-state/terminal-writers";
import type { DueWorkJob } from "@/server/scheduler/due-work";

type Failure = typeof integrationDeliveryFailures.$inferSelect;

/** Demand and event identities survive retries and replica races. */
export async function processDeliveryFailure(db: AppDb, failure: Failure): Promise<void> {
  const [op] = await db
    .select()
    .from(integrationOutbox)
    .where(eq(integrationOutbox.id, failure.outboxId));
  if (!op) return;
  await db.transaction(async (tx) => {
    const event = await insertTaskEventRowIfAbsent(tx, {
      taskId: failure.taskId,
      agentId: null,
      eventType: "TaskChannelDeliveryFailed",
      source: "system",
      dedupeKey: `channel-delivery-failed:${failure.outboxId}`,
      payload: {
        type: "TaskChannelDeliveryFailed",
        outboxId: op.id,
        channelId: op.channelId,
        operation: op.op,
        errorCode: failure.errorCode,
      },
    });
    if (event.inserted) await collectTaskEventPublication(tx, event.row);
  });
  // A Result delivery failure belongs to its attempt: a withdrawn attempt no longer fails the task.
  const attemptId = "attemptId" in op.payload ? op.payload.attemptId : undefined;
  const attempt = { withdrawn: false };
  if (failure.class !== "system" && failure.taskCycle !== null) {
    for (;;) {
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, failure.taskId));
      if (!state || state.phase === "closed" || state.cycle !== failure.taskCycle) break;
      try {
        await runGuardedTerminalCommand(db, {
          taskId: failure.taskId,
          commandId: `channel-delivery-failed:${failure.outboxId}`,
          ingress: "scheduler",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: {
            type: "close",
            fromPhase: state.phase,
            closure: { outcome: "error", cause: "runtime" },
          },
          failureReason: "channel_delivery_failed",
          precondition: async (tx, locked) => {
            if (locked.state.cycle !== failure.taskCycle || locked.state.phase !== state.phase)
              return false;
            if (!attemptId) return true;
            const [row] = await tx
              .select({ state: resultAttempts.state })
              .from(resultAttempts)
              .where(
                and(eq(resultAttempts.id, attemptId), eq(resultAttempts.taskId, failure.taskId)),
              );
            attempt.withdrawn = row?.state !== "submitted" && row?.state !== "accepted";
            return !attempt.withdrawn;
          },
        });
        break;
      } catch (error) {
        if (!(error instanceof TerminalPreconditionFailedError)) throw error;
        if (attempt.withdrawn) break;
      }
    }
  }
  await db
    .update(integrationDeliveryFailures)
    .set({ processedAt: dbNow() })
    .where(eq(integrationDeliveryFailures.outboxId, failure.outboxId));
}

function deliveryFailureCandidatesQuery(db: AppDb, limit: number) {
  // Seek from the oldest pending failure. A plain LIMIT can pick a bitmap
  // scan plus sort of the entire pending index when planner statistics are sparse.
  const oldestPending = db
    .select({ createdAt: integrationDeliveryFailures.createdAt })
    .from(integrationDeliveryFailures)
    .where(isNull(integrationDeliveryFailures.processedAt))
    .orderBy(asc(integrationDeliveryFailures.createdAt))
    .limit(1);
  return db
    .select()
    .from(integrationDeliveryFailures)
    .where(
      and(
        isNull(integrationDeliveryFailures.processedAt),
        sql`${integrationDeliveryFailures.createdAt} >= ${oldestPending}`,
      ),
    )
    .orderBy(asc(integrationDeliveryFailures.createdAt))
    .limit(limit);
}

export function createIntegrationDeliveryFailuresJob(db: AppDb): DueWorkJob<Failure> {
  return {
    planCases: () => [
      {
        key: "integration-delivery-failures:claim",
        selectiveOn: ["integration_delivery_failures.created_at"],
        exactEligibilityIndex: "integration_delivery_failures_pending_idx",
        build: (db) => deliveryFailureCandidatesQuery(db, 4).getSQL(),
      },
    ],
    name: "integration-delivery-failures",
    pollMs: 1000,
    concurrency: 4,
    claim: (connection, { limit }) => deliveryFailureCandidatesQuery(connection, limit),
    async run(failure) {
      await processDeliveryFailure(db, failure);
      return { next: null };
    },
    async complete() {
      /* Demand is acknowledged in run after terminal publication. */
    },
  };
}
