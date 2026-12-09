import { and, asc, eq, notInArray, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { runtimes } from "@/server/db/schema";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { lockRuntimeAuthorityGates } from "./authority-gate";
import { runtimeLeaseDeadlineSql, runtimeSessionExpiredSql } from "./connection-lease";
import { sessionAuthority } from "./session-authority";
import { closeRuntimeSession } from "./signals";

/** A runtime whose row names a connection with a stale or missing lease. */
export interface ExpiredRuntimeConnection {
  runtimeId: string;
  connectionId: string;
  /** The claimed session sequence; a row may carry none. */
  seq: number | null;
  /** Injected clock of the claiming pass; the DB clock when absent. */
  now?: Date;
}

/** A runtime whose release failed is left alone this long before another attempt. */
export const LEASE_EXPIRY_FAILURE_BACKOFF_MS = 60_000;

/** Runtime ids whose release runs in this process. */
const releasing = new Set<string>();
/** Runtime id → epoch ms before which this process does not retry its release. */
const failedUntil = new Map<string, number>();

function backedOffRuntimeIds(): string[] {
  const now = Date.now();
  const ids: string[] = [];
  for (const [runtimeId, until] of failedUntil) {
    if (until > now) ids.push(runtimeId);
    else failedUntil.delete(runtimeId);
  }
  return ids;
}

export function expiredRuntimeConnectionsQuery(
  db: AppDb,
  options: { limit: number; now?: Date },
  skipped: string[],
) {
  const lease = sql`coalesce(${runtimes.connectionLeaseAt}, '-infinity'::timestamptz)`;
  return db
    .select({
      runtimeId: runtimes.id,
      connectionId: runtimes.activeConnectionId,
      seq: runtimes.activeConnectionSeq,
    })
    .from(runtimes)
    .where(
      and(
        sql`${runtimes.activeConnectionId} IS NOT NULL AND ${lease} <= ${runtimeLeaseDeadlineSql(options.now)}`,
        skipped.length > 0 ? notInArray(runtimes.id, skipped) : undefined,
      ),
    )
    .orderBy(lease, asc(runtimes.id))
    .limit(options.limit);
}

/**
 * Reads up to `limit` runtimes holding an expired connection, oldest lease
 * first (a missing lease sorts first). Skips runtimes this process is already
 * releasing or backing off. Writes nothing: a claim the runner discards leaves
 * no reservation behind.
 */
export async function claimExpiredRuntimeConnections(
  db: AppDb,
  options: { limit: number; now?: Date },
): Promise<ExpiredRuntimeConnection[]> {
  const skipped = [...releasing, ...backedOffRuntimeIds()];
  const rows = await expiredRuntimeConnectionsQuery(db, options, skipped);
  const items: ExpiredRuntimeConnection[] = [];
  for (const row of rows) {
    if (row.connectionId === null) continue;
    items.push({
      runtimeId: row.runtimeId,
      connectionId: row.connectionId,
      seq: row.seq,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }
  return items;
}

/**
 * Ends the claimed session's authority under the runtime's authority gate:
 * rechecks that the same connection still holds the row with an expired
 * lease, then advances the sequence and clears the lease. Every token of the
 * old session is stale from this commit on. Returns the new sequence, or null
 * when the session refreshed, was replaced, or the signal aborted.
 */
async function supersedeExpiredSession(
  db: AppDb,
  item: ExpiredRuntimeConnection,
  signal: AbortSignal | undefined,
): Promise<number | null> {
  return db.transaction(async (tx) => {
    // A runtime without its gate has no session any fence can hold.
    const gates = await lockRuntimeAuthorityGates(tx, [item.runtimeId], "update");
    if (!gates.includes(item.runtimeId)) return null;
    const [row] = await tx
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(
        and(
          eq(runtimes.id, item.runtimeId),
          eq(runtimes.activeConnectionId, item.connectionId),
          sql`${runtimes.activeConnectionSeq} IS NOT DISTINCT FROM ${item.seq}`,
          runtimeSessionExpiredSql({ now: item.now }),
        ),
      )
      .for("update");
    if (!row) return null;
    if (signal?.aborted) return null;
    const [bumped] = await tx
      .update(runtimes)
      .set({
        activeConnectionSeq: sql`coalesce(${runtimes.activeConnectionSeq}, 0) + 1`,
        connectionLeaseAt: null,
      })
      .where(eq(runtimes.id, item.runtimeId))
      .returning({ seq: runtimes.activeConnectionSeq });
    return bumped?.seq ?? null;
  });
}

/**
 * Releases one expired connection: supersede its session, then close the
 * session under the new sequence so its agents park and the row turns
 * disconnected. A failure backs the runtime off for
 * {@link LEASE_EXPIRY_FAILURE_BACKOFF_MS}.
 */
export async function releaseExpiredRuntimeConnection(
  db: AppDb,
  item: ExpiredRuntimeConnection,
  signal?: AbortSignal,
): Promise<DueWorkOutcome> {
  if (releasing.has(item.runtimeId)) return { next: null };
  releasing.add(item.runtimeId);
  try {
    if (signal?.aborted) return { next: null };
    const seq = await supersedeExpiredSession(db, item, signal);
    // An abort between the phases leaves a lease-less row the next pass finishes.
    if (seq === null || signal?.aborted) return { next: null };
    const result = await closeRuntimeSession(
      db,
      item.runtimeId,
      sessionAuthority(item.runtimeId, item.connectionId, seq),
      { signal, retainOnOwnerConflict: true },
    );
    if (result === "released") {
      console.info(
        `[lease-expiry] released runtime ${item.runtimeId} connection ${item.connectionId} seq ${String(seq)}`,
      );
    } else if (result === "incomplete") {
      // The row keeps its connection with no lease, so a later pass retries.
      failedUntil.set(item.runtimeId, Date.now() + LEASE_EXPIRY_FAILURE_BACKOFF_MS);
      console.warn(
        `[lease-expiry] runtime ${item.runtimeId} connection ${item.connectionId} seq ${String(seq)} kept: an agent's disconnect conflicted`,
      );
      return { next: null };
    } else {
      console.info(
        `[lease-expiry] runtime ${item.runtimeId} connection ${item.connectionId} seq ${String(seq)} ${result} before release`,
      );
    }
    failedUntil.delete(item.runtimeId);
    return { next: null };
  } catch (error) {
    failedUntil.set(item.runtimeId, Date.now() + LEASE_EXPIRY_FAILURE_BACKOFF_MS);
    console.warn(`[lease-expiry] release runtime ${item.runtimeId} failed:`, error);
    return { next: null };
  } finally {
    releasing.delete(item.runtimeId);
  }
}

/** Forget this process's in-flight and backoff state. Test isolation only. */
export function resetLeaseExpiryStateForTests(): void {
  releasing.clear();
  failedUntil.clear();
}
