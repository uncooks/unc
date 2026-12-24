import { unresolvedRemoteSendSql } from "./forge-lane";
import { retainOutboundNoticeForCleanup } from "./notice-kinds";
import { listIntegrationProviders } from "../routing/registry";
import { and, asc, eq, lt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationOutbox, taskChannels, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import { outboxWorkerBoundary } from "./errors";

export const OUTBOX_RETENTION_MS = 30 * 86400000;
function compactionPredicate(cutoff: Date) {
  return and(
    sql`${integrationOutbox.taskId} IS NOT NULL AND
      (${integrationOutbox.status} IN ('sent', 'superseded') OR ${integrationOutbox.resolvedAt} IS NOT NULL)`,
    sql`not ${unresolvedRemoteSendSql}`,
    lt(integrationOutbox.updatedAt, cutoff),
  );
}

function compactionCandidates(db: AppDb, cutoff: Date, limit: number) {
  return db
    .select()
    .from(integrationOutbox)
    .where(compactionPredicate(cutoff))
    .orderBy(asc(integrationOutbox.updatedAt), asc(integrationOutbox.id))
    .limit(limit);
}

/** Compact durable channel receipts; unresolved outcomes remain repairable indefinitely. */
export async function pruneIntegrationOutbox(
  db: AppDb,
  options: { now?: Date; limit?: number; signal?: AbortSignal } = {},
): Promise<void> {
  await outboxWorkerBoundary(async () => {
    const cutoff = new Date((await dueWorkTime(db, options.now)).getTime() - OUTBOX_RETENTION_MS);
    if (options.signal?.aborted) return;
    const expired = compactionPredicate(cutoff);
    const rows = await compactionCandidates(db, cutoff, options.limit ?? 32);
    for (const row of rows) {
      if (options.signal?.aborted) return;
      await db.transaction(async (tx) => {
        if (row.taskId)
          await tx.select().from(tasks).where(eq(tasks.id, row.taskId)).for(TASK_ROW_LOCK);
        if (row.channelId)
          await tx
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, row.channelId))
            .for("update");
        const [live] = await tx
          .select()
          .from(integrationOutbox)
          .where(and(eq(integrationOutbox.id, row.id), expired))
          .for("update", { skipLocked: true });
        if (!live) return;
        // Its exact frozen destination and DTO remain cleanup authority, not a second send ledger.
        if (await retainOutboundNoticeForCleanup(tx, live)) return;
        const dependents = await tx
          .select({ id: integrationOutbox.id })
          .from(integrationOutbox)
          .where(eq(integrationOutbox.dependsOnOpId, live.id))
          .limit(1);
        // Determine the newest status by its lane sequence, not scheduler completion order.
        const statuses =
          live.channelId && live.op === "status"
            ? await tx
                .select({ id: integrationOutbox.id, seq: integrationOutbox.lifecycleSeq })
                .from(integrationOutbox)
                .where(
                  and(
                    eq(integrationOutbox.channelId, live.channelId),
                    eq(integrationOutbox.op, "status"),
                  ),
                )
            : [];
        const latestStatus =
          statuses.sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))[0]?.id === live.id;
        const retain =
          Boolean(live.disclosureGrantId) ||
          Boolean(live.userNoticeId) ||
          Boolean(
            live.channelId &&
            (["create_root", "result_card", "upload"].includes(live.op) || latestStatus),
          ) ||
          dependents.length > 0;
        if (retain) {
          await tx
            .update(integrationOutbox)
            .set({
              payload: { compacted: true },
              actor: null,
              providerCheckpoint: null,
              receipt: live.receipt?.coordinates ? { coordinates: live.receipt.coordinates } : null,
              updatedAt: dbNow(),
            })
            .where(eq(integrationOutbox.id, live.id));
        } else {
          await tx.delete(integrationOutbox).where(eq(integrationOutbox.id, live.id));
        }
      });
    }
    for (const provider of listIntegrationProviders()) {
      if (options.signal?.aborted) return;
      await provider.pruneOutboundProjections?.(db, {
        cutoff,
        limit: options.limit ?? 32,
        signal: options.signal,
      });
    }
  });
}
export function createIntegrationOutboxRetentionJob(db: AppDb): DueWorkJob<never> {
  return {
    planCases: () => [
      {
        key: "integration-outbox-retention:claim",
        build: (db) =>
          compactionCandidates(db, new Date(Date.now() - OUTBOX_RETENTION_MS), 32).getSQL(),
        selectiveOn: ["updated_at"],
        exactEligibilityIndex: "integration_outbox_compaction_idx",
      },
    ],
    name: "integration-outbox-retention",
    pollMs: 60000,
    concurrency: 1,
    claim: async (_db, options, signal) => {
      await pruneIntegrationOutbox(db, { ...options, signal });
      return [];
    },
    run: () => Promise.resolve({ next: null }),
    complete: () => Promise.resolve(),
  };
}
