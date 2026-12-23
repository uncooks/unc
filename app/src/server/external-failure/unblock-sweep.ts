import { dbNow } from "@/server/db/sql-clock";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { externalMutationTransaction } from "./mutation-fence";
import { type SQL, and, asc, eq, isNotNull, isNull, lte } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  externalFailureBlockedWork as links,
  externalFailureCauses as causes,
} from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { DueWorkJob } from "@/server/scheduler/due-work";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  hasExternalWorkHook,
  isRetiredExternalWorkKind,
  externalWorkRegistration,
  type BlockedExternalWork,
} from "./registry";
import { clearExternalFailureCauses, lockExternalCauseForUnblock } from "./cause";
import { blockedWorkIdentity, markUnblockPending } from "./locking";

/** Short link claims commit before acquiring any owner prefix. Duplicate claims are harmless. */
function unblockCandidatesQuery(db: AppDbOrTx, now: Date | SQL, limit: number, lock = true) {
  const query = db
    .select()
    .from(links)
    .where(and(isNotNull(links.unblockPendingAt), lte(links.unblockPendingAt, now)))
    .orderBy(
      asc(links.unblockPendingAt),
      asc(links.causeId),
      asc(links.workKind),
      asc(links.workId),
    )
    .limit(limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

export function createExternalFailureUnblockSweepJob(db: AppDb): DueWorkJob<BlockedExternalWork> {
  return {
    planCases: () => [
      {
        key: "external-failure-unblock-sweep:claim",
        selectiveOn: ["unblock_pending_at"],
        build: (db) => unblockCandidatesQuery(db, new Date(), 4).getSQL(),
      },
      {
        key: "external-failure-unblock-sweep:candidate",
        selectiveOn: ["unblock_pending_at"],
        build: (db) => unblockCandidatesQuery(db, new Date(), 1, false).getSQL(),
      },
    ],
    name: "external-failure-unblock-sweep",
    pollMs: 1000,
    concurrency: 8,
    claim: async (connection, options, signal) => {
      if (
        idleClaimProbe(connection) &&
        !(await unblockCandidatesQuery(connection, options.now ?? dbNow(), 1, false)).length
      )
        return [];
      signal?.throwIfAborted();
      return connection.transaction(async (tx) => {
        const now = await dueWorkTime(tx, options.now);
        const selected = await unblockCandidatesQuery(tx, now, Math.min(options.limit, 100));
        for (const link of selected)
          await tx
            .update(links)
            .set({ unblockPendingAt: new Date(now.getTime() + 1000) })
            .where(blockedWorkIdentity(link));
        return selected;
      });
    },
    run: async (snapshot) => {
      await externalMutationTransaction(
        db,
        async (tx) => {
          const [causeSnapshot] = await tx
            .select()
            .from(causes)
            .where(eq(causes.id, snapshot.causeId));
          if (!causeSnapshot) return;
          // Retired work has no owner to lock or revive; clear its cause and obsolete links.
          if (isRetiredExternalWorkKind(causeSnapshot.workKind)) {
            await clearExternalFailureCauses(
              tx,
              { accountId: causeSnapshot.accountId, causeId: causeSnapshot.id },
              "obsolete",
            );
            return;
          }
          if (
            !hasExternalWorkHook(causeSnapshot.workKind, "lockUnblockOwners") ||
            !hasExternalWorkHook(causeSnapshot.workKind, "unblock")
          )
            return;
          const work = externalWorkRegistration(causeSnapshot.workKind);
          // These are logical owners (task + state + effect, for example), not just the leaf table.
          const owners = await work.lockUnblockOwners(tx, [snapshot]);
          if (
            !owners.locked.some(
              (link) =>
                link.causeId === snapshot.causeId &&
                link.workKind === snapshot.workKind &&
                link.workId === snapshot.workId,
            )
          )
            return;
          const cause = await lockExternalCauseForUnblock(tx, causeSnapshot);
          if (!cause) return;
          const [link] = await tx
            .select()
            .from(links)
            .where(and(blockedWorkIdentity(snapshot), isNotNull(links.unblockPendingAt)))
            .for("update", { skipLocked: true });
          if (!link) return;
          const now = await dueWorkTime(tx);
          if (
            cause.blockedAt ||
            (cause.firstFailedAt &&
              now.getTime() >= cause.firstFailedAt.getTime() + RETRY_GIVE_UP_MS)
          ) {
            await tx
              .update(links)
              .set({ unblockPendingAt: null, unblockEpisode: null })
              .where(blockedWorkIdentity(link));
            return;
          }
          if (link.unblockEpisode !== cause.episode) {
            await markUnblockPending(tx, [link], now);
            return;
          }
          await tx
            .update(links)
            .set({ unblockPendingAt: null, unblockEpisode: null })
            .where(blockedWorkIdentity(link));
          await work.unblock(tx, [link]);
          await tx
            .delete(links)
            .where(and(blockedWorkIdentity(link), isNull(links.unblockPendingAt)));
        },
        async (tx) => {
          const [cause] = await tx
            .select({ accountId: causes.accountId })
            .from(causes)
            .where(eq(causes.id, snapshot.causeId));
          return cause ? [cause.accountId] : [];
        },
      );
      return { next: null };
    },
    complete: () => Promise.resolve(),
  };
}
