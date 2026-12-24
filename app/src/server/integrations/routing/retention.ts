import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationOutbox, sessions, taskSubscriptions, tasks } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import {
  pruneTaskCardDeleteMarkers,
  taskCardDeleteCandidatesSql,
} from "@/server/task-state/card-cursor";
import { lockRoutingKeys } from "./claims";

const RETENTION_MS = 30 * 86400000;

const unpinnedRootClaim = sql`NOT EXISTS (SELECT 1 FROM ${integrationOutbox}
  WHERE ${integrationOutbox.rootClaimId} = ${taskSubscriptions.id}
    AND (${integrationOutbox.channelId} IS NOT NULL OR ${integrationOutbox.status} IN ('pending','sending','unconfirmed'))) `;

function closedClaims(db: AppDb, cutoff: Date, limit: number) {
  return db
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.status, "closed"),
        lt(taskSubscriptions.closedAt, cutoff),
        unpinnedRootClaim,
      ),
    )
    .orderBy(asc(taskSubscriptions.closedAt), asc(taskSubscriptions.id))
    .limit(limit);
}
function expiredSessions(db: AppDb, now: Date, limit: number) {
  return db
    .select({ id: sessions.id })
    .from(sessions)
    .where(lt(sessions.expiresAt, now))
    .orderBy(asc(sessions.expiresAt), asc(sessions.id))
    .limit(limit);
}

export async function pruneRoutingMetadata(
  db: AppDb,
  options: { now?: Date; limit?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const now = await dueWorkTime(db, options.now);
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  const limit = Math.max(1, Math.min(options.limit ?? 32, 100));
  const expired = expiredSessions(db, now, limit);
  options.signal?.throwIfAborted();
  await db.delete(sessions).where(and(inArray(sessions.id, expired), lt(sessions.expiresAt, now)));
  options.signal?.throwIfAborted();
  await pruneTaskCardDeleteMarkers(db, { now, limit, signal: options.signal });
  options.signal?.throwIfAborted();
  const claims = await closedClaims(db, cutoff, limit);
  for (const claim of claims) {
    options.signal?.throwIfAborted();
    await db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, claim.taskId))
        .for(TASK_ROW_LOCK, { skipLocked: true });
      if (!owner) return;
      await lockRoutingKeys(tx, [{ scope: claim.keyScope, key: claim.key }]);
      await tx
        .delete(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.id, claim.id),
            eq(taskSubscriptions.status, "closed"),
            lt(taskSubscriptions.closedAt, cutoff),
            unpinnedRootClaim,
          ),
        );
    });
  }
}

export function createIntegrationRetentionJob(db: AppDb): DueWorkJob<never> {
  return {
    planCases: () => [
      {
        key: "integration-inbox-retention:closed-claims",
        build: (owner) => sql`${closedClaims(owner, new Date(Date.now() - RETENTION_MS), 32)}`,
        selectiveOn: ["task_subscriptions.closed_at"],
      },
      {
        key: "integration-inbox-retention:expired-sessions",
        build: (owner) => sql`${expiredSessions(owner, new Date(), 32)}`,
        selectiveOn: ["sessions.expires_at"],
      },
      {
        key: "integration-inbox-retention:card-delete-markers",
        build: () => taskCardDeleteCandidatesSql({ now: new Date(), limit: 32 }),
        selectiveOn: ["task_card_changes.created_at"],
      },
      {
        key: "integration-inbox-retention:candidate",
        build: () => taskCardDeleteCandidatesSql({ now: new Date(), limit: 1 }, false),
      },
    ],
    name: "integration-inbox-retention",
    pollMs: 60000,
    concurrency: 32,
    claim: async (_db, options, signal) => {
      await pruneRoutingMetadata(db, { ...options, signal });
      return [];
    },
    run: () => Promise.resolve({ next: null }),
    complete: async () => {
      /* The DB-only claim callback commits the bounded purge. */
    },
  };
}
