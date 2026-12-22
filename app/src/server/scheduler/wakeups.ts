import { WakeupLeaseLostError } from "./wakeup-lease-lost-error";
export { WakeupLeaseLostError } from "./wakeup-lease-lost-error";
import {
  collectDispatch,
  flushDispatch,
  hasDispatchCollection,
  type DispatchDemand,
} from "./dispatch-collection";
import { and, eq, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { withReadConnection } from "@/server/db/read-connection";
import { runtimes, schedulerWakeups, schedulerServiceWakeups } from "@/server/db/schema";
import { sanitizeEffectDiagnostic } from "@/server/task-state/effects/sanitize";
import { retryAfterFailure } from "@/server/retry-policy";
import { dueWorkTime } from "./due-work-time";
import { dbNow } from "@/server/db/sql-clock";
import { runtimeConnectedSql } from "@/server/runtime/presence";
import { sessionAuthority, type AppDbOrTx } from "@/server/runtime/session-authority";
import type { LocalReadySession } from "@/server/runtime/connection";

export const WAKEUP_LEASE_MS = 60_000;
export const WAKEUP_RENEW_INTERVAL_MS = 20_000;
export const SELF_REARM_ERROR = "runtime pass re-armed itself";
/** The retry policy reaches its 300 s cap on this attempt. */
const SELF_REARM_CAP_ATTEMPTS = 10;
export type SchedulerWakeupLane = "normal" | "service";
export const wakeupTable = (lane: SchedulerWakeupLane) =>
  lane === "service" ? schedulerServiceWakeups : schedulerWakeups;

export type SchedulerWakeup = typeof schedulerWakeups.$inferSelect;
export interface ClaimedWakeup extends SchedulerWakeup {
  lane: SchedulerWakeupLane;
  leaseToken: string;
  leaseUntil: Date;
  claimedAt: Date;
  claimedSeq: number;
  claimedConnectionId: string;
  claimedConnectionSeq: number;
}

const clockSql = (now?: Date): SQL => (now ? sql`${now}::timestamptz` : dbNow());

/** Call with the producer's transaction; all wakeup row locks use ascending ids. */
export async function requestDispatch(
  tx: AppDbOrTx,
  runtimeIds: string | null | undefined | readonly (string | null | undefined)[],
  options: { lane?: SchedulerWakeupLane; dueAt?: Date; now?: Date } = {},
): Promise<void> {
  const ids = [
    ...new Set(
      (typeof runtimeIds === "string" || runtimeIds == null ? [runtimeIds] : runtimeIds).filter(
        (id): id is string => id != null,
      ),
    ),
  ].sort();
  const now = clockSql(options.now);
  const due = options.dueAt ? sql`${options.dueAt}::timestamptz` : now;
  const immediate = !options.dueAt || options.dueAt <= (options.now ?? new Date());
  const demands = ids.map((runtimeId) => ({
    runtimeId,
    lane: options.lane ?? "normal",
    seq: 1,
    dueAt: due,
    immediate,
    createdAt: now,
    updatedAt: now,
  }));
  if (!collectDispatch(tx, demands)) await writeDispatchBatch(tx, demands);
}

/** Missing rows and conflict updates acquire locks in runtime-id, then lane order. */
export async function writeDispatchBatch(
  tx: AppDbOrTx,
  demands: readonly DispatchDemand[],
  options: { existingRuntimeOnly?: boolean } = {},
): Promise<void> {
  // A sole lease identity is locked by the assertion immediately after this flush.
  if (demands.length === 1 && demands[0]?.seq === 0) return;
  const sorted = [...demands].sort((a, b) =>
    a.runtimeId < b.runtimeId
      ? -1
      : a.runtimeId > b.runtimeId
        ? 1
        : (a.lane ?? "normal") === (b.lane ?? "normal")
          ? 0
          : (a.lane ?? "normal") === "normal"
            ? -1
            : 1,
  );
  // Only adjacent same-lane identities can share an INSERT without crossing
  // another lane's row in the global runtime-id, then lane lock order.
  const groups: DispatchDemand[][] = [];
  for (const demand of sorted) {
    const last = groups.at(-1);
    if (last && (last[0]?.lane ?? "normal") === (demand.lane ?? "normal")) last.push(demand);
    else groups.push([demand]);
  }
  for (const group of groups)
    await writeLaneDispatchBatch(tx, group, group[0]?.lane ?? "normal", options);
}

async function writeLaneDispatchBatch(
  tx: AppDbOrTx,
  demands: readonly DispatchDemand[],
  lane: SchedulerWakeupLane,
  options: { existingRuntimeOnly?: boolean },
): Promise<void> {
  if (demands.every((demand) => demand.seq === 0)) {
    const table = wakeupTable(lane);
    for (const demand of demands)
      await tx
        .select({ runtimeId: table.runtimeId })
        .from(table)
        .where(eq(table.runtimeId, demand.runtimeId))
        .for("share");
    return;
  }
  const schedulerWakeups = wakeupTable(lane);
  // Runtime deletion cascades its wakeups in the same owner transaction.
  const existing = options.existingRuntimeOnly
    ? sql`INNER JOIN ${runtimes} ON ${runtimes.id} = demand.runtime_id`
    : sql``;
  await tx.execute(sql`insert into ${schedulerWakeups} (runtime_id, seq, due_at, created_at, updated_at)
    SELECT demand.runtime_id, demand.seq, demand.due_at, demand.created_at, demand.updated_at
    FROM (VALUES ${sql.join(
      demands.map(
        (demand) =>
          sql`(${demand.runtimeId}::text, ${demand.seq}::integer, ${demand.dueAt}, ${demand.createdAt}, ${demand.updatedAt})`,
      ),
      sql`, `,
    )})
      AS demand(runtime_id, seq, due_at, created_at, updated_at)
    ${existing}
    ORDER BY demand.runtime_id
    ON CONFLICT (runtime_id) DO UPDATE SET
      seq = ${schedulerWakeups.seq} + excluded.seq,
      due_at = CASE WHEN least(${schedulerWakeups.dueAt}, excluded.due_at) IS NULL THEN NULL ELSE greatest(least(${schedulerWakeups.dueAt}, excluded.due_at), ${schedulerWakeups.retryNotBefore}) END,
      updated_at = excluded.updated_at
    WHERE excluded.seq > 0
  `);
}

/** Register a capacity/presence dependency without creating dispatch demand. */
export async function addWaitingRuntime(
  tx: AppDbOrTx,
  runtimeId: string,
  waitingRuntimeIds: string | readonly string[],
  options: { now?: Date } = {},
): Promise<void> {
  const ids = [
    ...new Set(typeof waitingRuntimeIds === "string" ? [waitingRuntimeIds] : waitingRuntimeIds),
  ]
    .filter((id) => id !== runtimeId)
    .sort();
  if (ids.length === 0) return;
  const now = clockSql(options.now);
  await tx
    .insert(schedulerWakeups)
    .values({ runtimeId, waitingRuntimeIds: ids, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: schedulerWakeups.runtimeId,
      set: {
        waitingRuntimeIds: sql`ARRAY(SELECT DISTINCT id FROM unnest(${schedulerWakeups.waitingRuntimeIds} || ARRAY[${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )}]::text[]) AS ids(id) ORDER BY id)`,
        updatedAt: now,
      },
    });
}

export async function claimDueWakeups(
  db: AppDb,
  options: {
    lane?: SchedulerWakeupLane;
    excludeActive?: ReadonlySet<string>;
    localSessions: readonly LocalReadySession[];
    signal?: AbortSignal;
    limit: number;
    now?: Date;
  },
): Promise<ClaimedWakeup[]> {
  const lane = options.lane ?? "normal";
  const schedulerWakeups = wakeupTable(lane);
  if (!Number.isInteger(options.limit) || options.limit <= 0)
    throw new RangeError("invalid wakeup claim limit");
  options.signal?.throwIfAborted();
  if (options.localSessions.length === 0) return [];
  const now = clockSql(options.now);
  const matches = options.localSessions
    .filter((session) => !options.excludeActive?.has(`${session.runtimeId}:${lane}`))
    .map((session) =>
      and(
        eq(runtimes.id, session.runtimeId),
        eq(runtimes.activeConnectionId, session.connectionId),
        eq(runtimes.activeConnectionSeq, session.activeConnectionSeq),
      ),
    );
  if (matches.length === 0) return [];
  const joinRuntime = eq(runtimes.id, schedulerWakeups.runtimeId);
  const ready = and(
    or(...matches),
    runtimeConnectedSql(options.now),
    or(isNull(schedulerWakeups.retryNotBefore), lte(schedulerWakeups.retryNotBefore, now)),
    or(
      and(lte(schedulerWakeups.dueAt, now), isNull(schedulerWakeups.leaseToken)),
      lt(schedulerWakeups.leaseUntil, now),
      and(
        sql`${schedulerWakeups.leaseToken} IS NOT NULL`,
        or(
          ne(schedulerWakeups.claimedConnectionId, runtimes.activeConnectionId),
          ne(schedulerWakeups.claimedConnectionSeq, runtimes.activeConnectionSeq),
        ),
      ),
    ),
  );
  // Keep the possible claim on the probe's checkout without opening a transaction on a miss.
  return withReadConnection(db, async (connection) => {
    const candidate = await connection
      .select({ id: schedulerWakeups.runtimeId })
      .from(schedulerWakeups)
      .innerJoin(runtimes, joinRuntime)
      .where(ready)
      .limit(1);
    if (!candidate.length) return [];

    options.signal?.throwIfAborted();
    return connection.transaction(async (tx) => {
      options.signal?.throwIfAborted();
      const rows = await tx
        .select({
          wakeup: schedulerWakeups,
          runtime: runtimes,
          at: now.mapWith(schedulerWakeups.updatedAt),
        })
        .from(schedulerWakeups)
        .innerJoin(runtimes, joinRuntime)
        .where(ready)
        .orderBy(sql`${schedulerWakeups.dueAt} ASC NULLS FIRST`, schedulerWakeups.runtimeId)
        .limit(options.limit)
        .for("update", { of: schedulerWakeups, skipLocked: true });
      const claimed: ClaimedWakeup[] = [];
      for (const row of rows) {
        options.signal?.throwIfAborted();
        const at = row.at;
        const connectionId = row.runtime.activeConnectionId;
        const seq = row.runtime.activeConnectionSeq;
        if (connectionId === null || seq === null) continue;
        const sameSession =
          row.wakeup.claimedConnectionId === connectionId &&
          row.wakeup.claimedConnectionSeq === seq;
        if (
          row.wakeup.leaseToken &&
          sameSession &&
          row.wakeup.leaseUntil &&
          row.wakeup.leaseUntil < at
        ) {
          const retry = retryAfterFailure(
            { attempts: row.wakeup.attempts, firstFailedAt: null },
            at,
            { giveUp: false },
          );
          await tx
            .update(schedulerWakeups)
            .set({
              attempts: retry.attempts,
              retryNotBefore: retry.notBefore,
              retryLastError: "wakeup lease expired before completion",
              dueAt: sql`greatest(least(${schedulerWakeups.dueAt}, ${retry.notBefore}::timestamptz), ${retry.notBefore}::timestamptz)`,
              leaseToken: null,
              leaseUntil: null,
              claimedSeq: null,
              claimedConnectionId: null,
              claimedConnectionSeq: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(schedulerWakeups.runtimeId, row.wakeup.runtimeId),
                eq(schedulerWakeups.leaseToken, row.wakeup.leaseToken),
              ),
            );
          continue;
        }
        const [updated] = await tx
          .update(schedulerWakeups)
          .set({
            leaseToken: ulid(),
            leaseUntil: sql`${now} + make_interval(secs => ${WAKEUP_LEASE_MS / 1000})`,
            claimedSeq: row.wakeup.seq,
            claimedConnectionId: connectionId,
            claimedConnectionSeq: seq,
            dueAt: null,
            updatedAt: now,
          })
          .where(eq(schedulerWakeups.runtimeId, row.wakeup.runtimeId))
          .returning();
        if (updated)
          claimed.push({
            ...updated,
            lane,
            waitingRuntimeIds: "waitingRuntimeIds" in updated ? updated.waitingRuntimeIds : [],
            claimedAt: updated.updatedAt,
          } as ClaimedWakeup);
      }
      return claimed;
    });
  });
}

export async function renewWakeupLease(
  db: AppDb,
  runtimeId: string,
  token: string,
  options: { lane?: SchedulerWakeupLane; now?: Date } = {},
): Promise<boolean> {
  const lane = options.lane ?? "normal";
  const schedulerWakeups = wakeupTable(lane);
  const [row] = await db
    .select()
    .from(schedulerWakeups)
    .where(and(eq(schedulerWakeups.runtimeId, runtimeId), eq(schedulerWakeups.leaseToken, token)))
    .limit(1);
  if (row?.claimedConnectionId == null || row.claimedConnectionSeq == null) return false;
  const now = clockSql(options.now);
  const authority = sessionAuthority(runtimeId, row.claimedConnectionId, row.claimedConnectionSeq);
  const renewed = await authority.runFenced(db, async (tx) => {
    const [updated] = await tx
      .update(schedulerWakeups)
      .set({
        leaseUntil: sql`${now} + make_interval(secs => ${WAKEUP_LEASE_MS / 1000})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(schedulerWakeups.runtimeId, runtimeId),
          eq(schedulerWakeups.leaseToken, token),
          sql`${schedulerWakeups.leaseUntil} > ${now}`,
          sql`EXISTS (SELECT 1 FROM ${runtimes} WHERE ${runtimes.id} = ${runtimeId} AND ${runtimeConnectedSql(options.now)})`,
        ),
      )
      .returning({ runtimeId: schedulerWakeups.runtimeId });
    return updated !== undefined;
  });
  return renewed === true;
}

/**
 * Lock last, after the admission transaction's runtime and subsystem owner locks.
 * Returns the injected clock, else the transaction's database clock.
 */
export async function assertWakeupLease(
  tx: AppDbOrTx,
  runtimeId: string,
  token: string,
  options: { lane?: SchedulerWakeupLane; now?: Date } = {},
): Promise<Date> {
  const lane = options.lane ?? "normal";
  const schedulerWakeups = wakeupTable(lane);
  if (hasDispatchCollection(tx)) await flushDispatch(tx, [{ runtimeId, lane }], options.now);
  const [row] = await tx
    .select({
      runtimeId: schedulerWakeups.runtimeId,
      now: sql`now()`.mapWith(schedulerWakeups.updatedAt),
    })
    .from(schedulerWakeups)
    .where(
      and(
        eq(schedulerWakeups.runtimeId, runtimeId),
        eq(schedulerWakeups.leaseToken, token),
        sql`${schedulerWakeups.leaseUntil} > ${clockSql(options.now)}`,
      ),
    )
    .limit(1)
    .for("share");
  if (!row) throw new WakeupLeaseLostError(runtimeId);
  if (options.now) return options.now;
  if (!(row.now instanceof Date))
    throw new Error("database timestamp decoder did not return a Date");
  return row.now;
}

export async function completeWakeup(
  db: AppDbOrTx,
  runtimeId: string,
  token: string,
  options: {
    lane?: SchedulerWakeupLane;
    nextDueAt: Date | null;
    failed: boolean;
    /** A successful pass asked to run again now; consecutive ones back off like failures. */
    selfRearm?: boolean;
    /** Positive bounded progress yields immediately; zero-progress retries still back off. */
    continuation?: boolean;
    /** Also self-rearm when `nextDueAt` is due by this transaction's clock. */
    selfRearmWhenDue?: boolean;
    interrupted?: boolean;
    error?: string;
    now?: Date;
  },
): Promise<boolean> {
  const lane = options.lane ?? "normal";
  const schedulerWakeups = wakeupTable(lane);
  const now = clockSql(options.now);
  const complete = async (tx: AppDbOrTx) => {
    const [row] = await tx
      .select()
      .from(schedulerWakeups)
      .where(and(eq(schedulerWakeups.runtimeId, runtimeId), eq(schedulerWakeups.leaseToken, token)))
      .limit(1)
      .for("update");
    if (!row) return false;
    if (
      !options.failed &&
      !options.interrupted &&
      !options.selfRearm &&
      row.seq === row.claimedSeq &&
      options.nextDueAt === null &&
      (!("waitingRuntimeIds" in row) || row.waitingRuntimeIds.length === 0)
    ) {
      await tx
        .delete(schedulerWakeups)
        .where(
          and(eq(schedulerWakeups.runtimeId, runtimeId), eq(schedulerWakeups.leaseToken, token)),
        );
      return true;
    }
    const at = await dueWorkTime(tx, options.now);
    const selfRearm =
      options.selfRearm === true ||
      (options.selfRearmWhenDue === true &&
        options.nextDueAt !== null &&
        options.nextDueAt.getTime() <= at.getTime());
    const rearmed = !options.failed && !options.interrupted && selfRearm;
    const retry =
      (options.failed || (rearmed && !options.continuation)) && !options.interrupted
        ? retryAfterFailure({ attempts: row.attempts, firstFailedAt: null }, at, { giveUp: false })
        : null;
    if (rearmed && retry?.attempts === SELF_REARM_CAP_ATTEMPTS)
      console.warn(
        `[scheduler] runtime ${runtimeId}: ${SELF_REARM_ERROR} ${retry.attempts} times in a row`,
      );
    const next = options.interrupted
      ? sql`${at}::timestamptz`
      : retry
        ? sql`${retry.notBefore}::timestamptz`
        : options.nextDueAt
          ? sql`${options.nextDueAt}::timestamptz`
          : sql`NULL::timestamptz`;
    const gate = options.interrupted ? row.retryNotBefore : (retry?.notBefore ?? null);
    await tx
      .update(schedulerWakeups)
      .set({
        dueAt: sql`CASE WHEN least(${schedulerWakeups.dueAt}, ${next}) IS NULL THEN NULL ELSE greatest(least(${schedulerWakeups.dueAt}, ${next}), ${gate}::timestamptz) END`,
        attempts: options.interrupted ? row.attempts : (retry?.attempts ?? 0),
        retryNotBefore: gate,
        retryLastError: options.interrupted
          ? row.retryLastError
          : rearmed && retry
            ? SELF_REARM_ERROR
            : retry
              ? sanitizeEffectDiagnostic(options.error ?? "runtime pass failed")
              : null,
        leaseToken: null,
        leaseUntil: null,
        claimedSeq: null,
        claimedConnectionId: null,
        claimedConnectionSeq: null,
        updatedAt: now,
      })
      .where(
        and(eq(schedulerWakeups.runtimeId, runtimeId), eq(schedulerWakeups.leaseToken, token)),
      );
    return true;
  };
  return "$client" in db ? db.transaction(complete) : complete(db);
}
