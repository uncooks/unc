import { SessionSupersededError } from "./session-superseded-error";
export { SessionSupersededError } from "./session-superseded-error";
/**
 * Runtime-session authority must be fenced by a real lock, never by an
 * uncorrelated `EXISTS` predicate on an owner-row UPDATE. Under READ COMMITTED,
 * Postgres evaluates such a subquery once as an InitPlan. If the UPDATE blocks
 * on its owner row while authority changes, EvalPlanQual rechecks the updated
 * owner tuple but reuses the cached, now-stale InitPlan result. The old session
 * can therefore commit after the takeover.
 *
 * Lock ordering is part of the contract: lock the runtime authority gate FIRST,
 * before runtime row locks and agent/task/event/input ("owner") rows.
 * Canvas-first SHARE callers acquire the task Canvas advisory locks before
 * gates. Gate UPDATE writers acquire any Canvas locks first too: member
 * revocation prelocks and revalidates its task set. Handshake, disconnect,
 * connection allocation and runtime deletion take no Canvas locks. Deletion's
 * validation settlement and FK cascades only lock rows after the gate.
 * Domain runtimes FOR SHARE callers protect scope/membership. They either
 * already hold the gate, or never acquire it after the runtime row lock.
 * Every fenced write follows that order through `runFenced`, or calls `assertHeld` at the very top
 * of an existing transaction. The shared authority lock conflicts with the
 * takeover's exclusive update lock, so either the write commits before the
 * flip or it re-reads the replacement connection and aborts.
 *
 * Authority follows the runtime that owns the fenced work, not the runtime
 * whose signal or disconnect happened to trigger the surrounding flow. Before
 * passing a token into work that selects an agent/runtime dynamically, resolve
 * the selected runtime and use that runtime's current session authority. A
 * token for runtime A must never fence mutations or command dispatch for
 * runtime B.
 */
import { withPostcommitPublicationAuthority } from "@/server/scheduler/dispatch-collection";
import { lockRuntimeAuthorityGates } from "./authority-gate";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  runtimes,
  runtimeSignalReceiptRetention,
  runtimeStateStreamCursors,
} from "@/server/db/schema";
import { logStateDecision } from "@/server/logging/state-decisions";

export type AppDbOrTx = AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface RuntimeAuthoritySnapshot {
  epoch: string | null;
  sequence: number;
  /** High-water of the last accepted ActiveAgents snapshot. */
  snapshotSequence: number;
  receiptCounterInitialized?: boolean;
}

export interface RuntimeSessionAdmission {
  readonly runtimeId: string;
  readonly connectionId: string;
  readonly activeConnectionSeq: number;
}

const snapshots = new WeakMap<AppDbOrTx, Map<string, RuntimeAuthoritySnapshot>>();
const admissions = new WeakMap<AppDbOrTx, Map<SessionAuthority, RuntimeSessionAdmission>>();

/** Exact transaction-local proof from real authority admission; never a root-handle cache. */
export function getRuntimeSessionAdmission(
  tx: AppDbOrTx,
  authority: SessionAuthority,
): RuntimeSessionAdmission | undefined {
  if ("$client" in tx) return undefined;
  return admissions.get(tx)?.get(authority);
}

export interface SessionAuthority {
  readonly runtimeId: string;
  readonly connectionId: string;
  readonly activeConnectionSeq: number;
  /** FOR SHARE re-read; call before taking any owner-row lock in a transaction. */
  assertHeld(
    tx: AppDbOrTx,
    options?: { readReceiptCounter?: true; nonWaiting?: true },
  ): Promise<RuntimeAuthoritySnapshot> | Promise<void>;
  /** Short transaction wrapper that locks authority before invoking the write. */
  runFenced<T>(
    db: AppDb,
    fn: (tx: AppDbOrTx) => Promise<T>,
    options?: { nonWaiting?: true },
  ): Promise<T | undefined>;
}

export function sessionAuthority(
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
): SessionAuthority {
  const superseded = () =>
    new SessionSupersededError(
      `Runtime ${runtimeId} connection does not match expected session: ${connectionId}/${String(activeConnectionSeq)}`,
    );

  const authority: SessionAuthority = {
    runtimeId,
    connectionId,
    activeConnectionSeq,
    async assertHeld(tx, options) {
      const key = `${runtimeId}:${connectionId}:${String(activeConnectionSeq)}`;
      const held = snapshots.get(tx)?.get(key);
      if (held) {
        const admitted = admissions.get(tx) ?? new Map<SessionAuthority, RuntimeSessionAdmission>();
        admitted.set(authority, Object.freeze({ runtimeId, connectionId, activeConnectionSeq }));
        admissions.set(tx, admitted);
        return held;
      }
      const gates = await lockRuntimeAuthorityGates(
        tx,
        [runtimeId],
        "share",
        options?.nonWaiting ? { noWait: true } : undefined,
      );
      if (!gates.includes(runtimeId)) throw superseded();
      // A separate statement observes a takeover committed while gate acquisition waited.
      const rows = await tx
        .select({
          id: runtimes.id,
          epoch: runtimeStateStreamCursors.epoch,
          sequence: sql<number>`coalesce(${runtimeStateStreamCursors.sequence}, 0)`.mapWith(Number),
          snapshotSequence:
            sql<number>`coalesce(${runtimeStateStreamCursors.snapshotSequence}, 0)`.mapWith(Number),
          ...(options?.readReceiptCounter
            ? {
                receiptCounterInitialized: sql<boolean>`EXISTS (
                  SELECT 1 FROM ${runtimeSignalReceiptRetention}
                  WHERE ${runtimeSignalReceiptRetention.runtimeId} = ${runtimeId}
                    AND ${runtimeSignalReceiptRetention.completedCount} IS NOT NULL
                )`,
              }
            : {}),
        })
        .from(runtimes)
        .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
        .where(
          and(
            eq(runtimes.id, runtimeId),
            eq(runtimes.activeConnectionId, connectionId),
            eq(runtimes.activeConnectionSeq, activeConnectionSeq),
          ),
        )
        .limit(1);
      if (!rows[0]) throw superseded();
      const snapshot = {
        epoch: rows[0].epoch,
        sequence: rows[0].sequence,
        snapshotSequence: rows[0].snapshotSequence,
        ...(rows[0].receiptCounterInitialized === undefined
          ? {}
          : { receiptCounterInitialized: rows[0].receiptCounterInitialized }),
      };
      if (!("$client" in tx)) {
        const held = snapshots.get(tx) ?? new Map<string, RuntimeAuthoritySnapshot>();
        held.set(key, snapshot);
        snapshots.set(tx, held);
        const admitted = admissions.get(tx) ?? new Map<SessionAuthority, RuntimeSessionAdmission>();
        admitted.set(authority, Object.freeze({ runtimeId, connectionId, activeConnectionSeq }));
        admissions.set(tx, admitted);
      }
      return snapshot;
    },
    async runFenced<T>(
      db: AppDb,
      fn: (tx: AppDbOrTx) => Promise<T>,
      options?: { nonWaiting?: true },
    ): Promise<T | undefined> {
      try {
        return await db.transaction(async (tx) => {
          await authority.assertHeld(tx, options);
          return withPostcommitPublicationAuthority(tx, authority, () => fn(tx));
        });
      } catch (error) {
        if (error instanceof SessionSupersededError) {
          // Returning `undefined` here is indistinguishable at the call site
          // from a write that simply matched no rows, and callers routinely
          // treat both as "nothing to do". Record which one it was.
          logStateDecision({
            subject: "runtime",
            subjectId: runtimeId,
            decision: "obsolete",
            reason: "session_superseded",
            site: "session-authority.run-fenced",
            runtimeId,
            detail: {
              connection_id: connectionId,
              active_connection_seq: activeConnectionSeq,
            },
          });
          return undefined;
        }
        throw error;
      }
    },
  };
  return authority;
}
