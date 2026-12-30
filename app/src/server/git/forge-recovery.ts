import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type SQL } from "drizzle-orm";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import type { AppDb } from "@/server/db/client";
import { describeDbError } from "@/server/db/error";
import { contentionRetryClock, startContentionRetry } from "@/server/db/retry";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import type { Tx } from "@/server/task-state/tx";
import { withExpectedLockContention } from "@/server/tracing/expected-contention";
import { CoverageChangedError } from "./coverage-changed-error";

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
  live?: (marginMs: number) => SQL;
}
const recovery = new AsyncLocalStorage<Attempt>();
export const restarting = () => recovery.getStore() !== undefined;
export const restartDeferral = (error: Parameters<typeof describeDbError>[0]) =>
  restarting() && (busy(error) || retired(error) || error instanceof UnsentDispatchContentionError);

/** Confirm a negative owner read in a fresh transaction, so each attempt
 * takes coverage, attachment and work locks in order. */
export async function withForgeOwnerCheck<T>(
  runTransaction: (phase: "check" | "reader") => Promise<T>,
  canConfirm = () => true,
): Promise<T> {
  try {
    return await runTransaction("check");
  } catch (error) {
    if (!(error instanceof CoverageChangedError) || !canConfirm()) throw error;
  }
  return runTransaction("reader");
}

// Serial until a captured response needs DB-only retries. Let later items
// progress at that point, and join all continuations before returning.
// Reports whether an item gave way to a busy local lock and can try again.
export async function restartBatch(enumerate: () => Promise<void>, signal?: AbortSignal) {
  const failures: Error[] = [];
  const pending: Promise<void>[] = [];
  const group: RecoveryGroup = { pending, failures, contended: false, signal };
  await batch.run(group, async () => {
    try {
      await enumerate();
    } catch (error) {
      if (!signal?.aborted)
        failures.push(
          error instanceof Error ? error : Error("Forge restart failed", { cause: error }),
        );
    }
    await Promise.all(pending);
  });
  if (failures.length) throw new AggregateError(failures, "Forge restart failed");
  return { contended: group.contended, taskLocks: group.taskLocks };
}
export interface RecoveryGroup {
  pending: Promise<void>[];
  failures: Error[];
  contended: boolean;
  taskLocks?: TaskLockHint[] | null;
  signal?: AbortSignal;
}
const batch = new AsyncLocalStorage<RecoveryGroup>();
export function throwIfForgeBatchAborted() {
  batch.getStore()?.signal?.throwIfAborted();
}

// Standalone recovery reports counters. Restart reports admission errors
// after every independent owner and sent continuation has had a turn.
export function recordReplayFailure(error: Error) {
  const group = batch.getStore();
  if (group && !group.signal?.aborted) group.failures.push(error);
}

/** Report a busy lock whose handler restored the work, so the batch can tell it from finished work. */
export function recordContention(
  error: Parameters<typeof describeDbError>[0],
  group = batch.getStore(),
) {
  if (
    !group ||
    group.signal?.aborted ||
    !(busy(error) || error instanceof UnsentDispatchContentionError)
  )
    return;
  group.contended = true;
  const hint = error instanceof Error ? taskLocksByError.get(error) : undefined;
  if (!hint?.exactTask) group.taskLocks = null;
  else if (group.taskLocks !== null) (group.taskLocks ??= []).push(hint);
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
        group.signal?.throwIfAborted();
        await withExpectedLockContention(run);
      } catch (error) {
        if (group.signal?.aborted) return;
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
  throwIfForgeBatchAborted();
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
    throwIfForgeBatchAborted();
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

export function bindClaim(current: NonNullable<Attempt["current"]>, live?: Attempt["live"]) {
  const item = recovery.getStore();
  if (item) {
    item.current = current;
    item.live = live;
  }
}

interface TaskLockHint {
  ids: readonly string[];
  excludeClosed: boolean;
  exactTask: boolean;
}

const taskLocksByError = new WeakMap<object, TaskLockHint>();

export async function withForgeTaskLock<T>(hint: TaskLockHint, lock: () => PromiseLike<T>) {
  try {
    return await lock();
  } catch (error) {
    if (error instanceof Error && hint.ids.length && busy(error)) taskLocksByError.set(error, hint);
    throw error;
  }
}

/** Advisory only: release task locks before the authoritative transaction takes its prefix. */
export async function probeForgeTaskLocks(
  db: AppDb,
  hints: readonly TaskLockHint[],
  live?: SQL,
): Promise<boolean> {
  const byId = new Map<string, boolean>();
  for (const hint of hints)
    for (const id of hint.ids) byId.set(id, (byId.get(id) ?? true) && hint.excludeClosed);
  if (!byId.size) return false;
  const ids = [...byId].map(([id, exclude_closed]) => ({ id, exclude_closed }));
  try {
    return await withExpectedLockContention(() =>
      db.transaction(async (tx) => {
        await boundWait(tx);
        const { rows } = await tx.execute<{ waiting: boolean }>(sql`
          WITH requested AS MATERIALIZED (
            SELECT t.id,
              EXISTS (SELECT 1 FROM projects p
                WHERE p.id = t.project_id AND p.canvas_deletion_started_at IS NOT NULL) AS deleting,
              (r.exclude_closed AND EXISTS (SELECT 1 FROM task_states s
                WHERE s.task_id = t.id AND s.phase = 'closed')) AS excluded
            FROM tasks t
            JOIN jsonb_to_recordset(${JSON.stringify(ids)}::jsonb) AS r(id text, exclude_closed boolean)
              ON r.id = t.id
          ), locked AS MATERIALIZED (
            SELECT t.id FROM tasks t JOIN requested r ON r.id = t.id
            WHERE NOT r.deleting AND NOT r.excluded
            FOR NO KEY UPDATE OF t SKIP LOCKED
          )
          SELECT (${live ?? sql`true`})
            AND NOT EXISTS (SELECT 1 FROM requested WHERE deleting)
            AND EXISTS (SELECT 1 FROM requested r WHERE NOT r.excluded
              AND NOT EXISTS (SELECT 1 FROM locked l WHERE l.id = r.id)) AS waiting
        `);
        return rows[0]?.waiting === true;
      }),
    );
  } catch (error) {
    if (error instanceof Error && busy(error)) return false;
    throw error;
  }
}

const FULL_SETTLEMENT_INTERVAL_MS = 5_000;

// Never wrap provider I/O or publication. Each attempt starts after rollback
// and revalidates the live lease. The database clock determines lease expiry.
export async function settleResponse<T>(db: AppDb, run: (tx: Tx) => Promise<T>) {
  const item = recovery.getStore();
  throwIfForgeBatchAborted();
  if (!item?.current) return db.transaction(run);
  const retry = startContentionRetry({ budgetMs: Infinity });
  for (;;) {
    let taskLock: TaskLockHint | undefined;
    let failedAt: number;
    try {
      return await machineTransaction(db, async (tx) => {
        await item.current?.(tx);
        return run(tx);
      });
    } catch (error) {
      throwIfForgeBatchAborted();
      if (!busy(error)) throw error;
      taskLock = error instanceof Error ? taskLocksByError.get(error) : undefined;
      failedAt = taskLock ? contentionRetryClock.now() : 0;
      item.yield();
    }
    const fullAttemptDue = () =>
      contentionRetryClock.now() - failedAt >= FULL_SETTLEMENT_INTERVAL_MS;
    for (;;) {
      await retry.next();
      throwIfForgeBatchAborted();
      if (!taskLock || fullAttemptDue()) break;
      const waiting = await probeForgeTaskLocks(
        db,
        [taskLock],
        item.live?.(FULL_SETTLEMENT_INTERVAL_MS),
      );
      throwIfForgeBatchAborted();
      if (!waiting || fullAttemptDue()) break;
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
