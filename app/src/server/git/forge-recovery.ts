import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { startContentionRetry } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import type { Tx } from "@/server/task-state/tx";
import { withExpectedLockContention } from "@/server/tracing/expected-contention";

export class RetiredOwner extends Error {}
export const retired = (error: Parameters<typeof describeDbError>[0]) =>
  error instanceof RetiredOwner || error instanceof AccountDeletionStartedError;
export const busy = (error: Parameters<typeof describeDbError>[0]) =>
  error instanceof RowLockBusyError ||
  error instanceof ExternalCauseBusyError ||
  (!(error instanceof UnsentDispatchContentionError) && describeDbError(error)?.code === "55P03");

interface Attempt {
  yield: () => void;
  current?: (tx: Tx) => Promise<void>;
}
const recovery = new AsyncLocalStorage<Attempt>();
export const restarting = () => recovery.getStore() !== undefined;
export const restartDeferral = (error: Parameters<typeof describeDbError>[0]) =>
  restarting() && (busy(error) || retired(error) || error instanceof UnsentDispatchContentionError);

// Serial until a captured response needs DB-only retries. Let later items
// progress at that point, and join all continuations before returning.
// Resolves true when an item gave way to a busy local lock and can try again.
export async function restartBatch(enumerate: () => Promise<void>) {
  const failures: Error[] = [];
  const pending: Promise<void>[] = [];
  const group: RecoveryGroup = { pending, failures, contended: false };
  await batch.run(group, async () => {
    try {
      await enumerate();
    } catch (error) {
      failures.push(
        error instanceof Error ? error : Error("Forge restart failed", { cause: error }),
      );
    }
    await Promise.all(pending);
  });
  if (failures.length) throw new AggregateError(failures, "Forge restart failed");
  return group.contended;
}
export interface RecoveryGroup {
  pending: Promise<void>[];
  failures: Error[];
  contended: boolean;
}
const batch = new AsyncLocalStorage<RecoveryGroup>();
// Standalone recovery reports counters. Restart reports admission errors
// after every independent owner and sent continuation has had a turn.
export function recordReplayFailure(error: Error) {
  batch.getStore()?.failures.push(error);
}

/** Report a busy lock whose handler restored the work, so the batch can tell it from finished work. */
export function recordContention(
  error: Parameters<typeof describeDbError>[0],
  group = batch.getStore(),
) {
  if (group && (busy(error) || error instanceof UnsentDispatchContentionError))
    group.contended = true;
}

export async function restartItem<T>(run: () => Promise<T>, group = batch.getStore()) {
  if (!group || restarting()) {
    await run();
    return;
  }
  const yielded = Promise.withResolvers<boolean>();
  const done = recovery.run(
    {
      yield: () => {
        yielded.resolve(true);
      },
    },
    async () => {
      try {
        await withExpectedLockContention(run);
      } catch (error) {
        if (restartDeferral(error)) recordContention(error, group);
        else
          group.failures.push(
            error instanceof Error ? error : Error("Forge restart failed", { cause: error }),
          );
      }
    },
  );
  group.pending.push(done);
  await Promise.race([done, yielded.promise]);
}

export async function boundWait(tx: Tx) {
  // PostgreSQL's smallest positive lock_timeout is one millisecond.
  await tx.execute(sql`set local lock_timeout = '1ms'`);
}
export function machineTransaction<T>(db: AppDb, run: (tx: Tx) => Promise<T>) {
  return db.transaction(async (tx) => {
    if (restarting()) await boundWait(tx);
    return run(tx);
  });
}

export async function recoverRow(db: AppDb, run: (tx: Tx) => Promise<void>) {
  try {
    await withExpectedLockContention(() =>
      recovery.run({ yield: () => undefined }, () => machineTransaction(db, run)),
    );
  } catch (error) {
    if (busy(error) || retired(error)) {
      recordContention(error);
      return;
    }
    const group = batch.getStore();
    if (!group) throw error;
    group.failures.push(
      error instanceof Error ? error : Error("Forge replay failed", { cause: error }),
    );
  }
}

export async function checkClaim(tx: Tx) {
  await recovery.getStore()?.current?.(tx);
}

export function bindClaim(current: NonNullable<Attempt["current"]>) {
  const item = recovery.getStore();
  if (item) item.current = current;
}

// Never wrap provider I/O or publication. Each attempt starts after rollback
// and revalidates the live lease. The database clock determines lease expiry.
export async function settleResponse<T>(db: AppDb, run: (tx: Tx) => Promise<T>) {
  const item = recovery.getStore();
  if (!item?.current) return db.transaction(run);
  const retry = startContentionRetry({ budgetMs: Infinity });
  for (;;) {
    try {
      return await machineTransaction(db, async (tx) => {
        await item.current?.(tx);
        return run(tx);
      });
    } catch (error) {
      if (!busy(error)) throw error;
      item.yield();
      await retry.next();
    }
  }
}

export async function lockLiveProjects(tx: Tx, account: string, ids: string[], terminal = false) {
  const locked = await tx.execute(sql`select id from accounts where id=${account}
    and deletion_started_at is null for share nowait`);
  if (!locked.rows.length) throw new RetiredOwner();
  const projects = [...new Set(ids)];
  if (!projects.length) return;
  const rows = await tx.execute(sql`select id from projects where account_id=${account}
    and id in (${sql.join(
      projects.map((id) => sql`${id}`),
      sql`,`,
    )}) and canvas_deletion_started_at is null
    order by id for ${terminal ? sql`no key update` : sql`share`} nowait`);
  if (rows.rows.length !== projects.length) throw new RetiredOwner();
}

export async function lockForgeIdentity(tx: Tx, key: string, nonWaiting = restarting()) {
  if (!nonWaiting) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
    return;
  }
  const result = await tx.execute(
    sql`select pg_try_advisory_xact_lock(hashtextextended(${key},0)) ok`,
  );
  if (!result.rows[0]?.ok) throw new RowLockBusyError("forge.identity");
}
