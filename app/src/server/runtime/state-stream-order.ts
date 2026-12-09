import { signalExecution } from "./signal-execution";
import { and, eq, lt, lte, or, sql } from "drizzle-orm";
import { runtimes, runtimeStateStreamCursors } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import type { OrderedProjectionStateSignal, RuntimeSignal } from "@/server/runtime/protocol";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";

export type OrderedActiveAgentsSnapshot = Extract<RuntimeSignal, { type: "ActiveAgents" }> & {
  streamEpoch: string;
  stateSequenceHighWater: number;
};

export type StateStreamAdmission =
  | { accepted: true }
  | { accepted: false; reason: "epoch_not_installed" | "stale_or_duplicate" };

/**
 * Why an ordered CAS lost. The distinction is load-bearing, not diagnostic:
 *
 * - `sequence_superseded` — the fact this signal carries is at or below the
 *   high-water an accepted `ActiveAgents` snapshot installed, so the snapshot
 *   already recorded it. The signal is **obsolete** and must be acknowledged,
 *   or the runtime keeps it in its delivery window forever. Only the snapshot
 *   decides this: the runtime delivers each task's frames in order, but frames
 *   of different tasks overtake each other, so a higher sequence applied for
 *   one task says nothing about a lower one of another.
 * - `epoch_not_installed` / `authority_moved` / `runtime_missing` — the signal
 *   was **not applied** and the fact it carries is still unrecorded.
 */
export type OrderedStateAdvanceFailure =
  | "sequence_superseded"
  | "epoch_not_installed"
  | "authority_moved"
  | "runtime_missing";

export type OrderedStateAdvance =
  | { advanced: true }
  | { advanced: false; reason: OrderedStateAdvanceFailure };

export type ActiveAgentsInstall =
  | { installed: true }
  | { installed: false; reason: "connection_mismatch" | "high_water_regressed" };

/**
 * Classify a lost CAS by re-reading the row the caller already holds locked.
 * Ordered so the first true predicate is the most specific cause.
 */
async function classifyAdvanceFailure(
  tx: AppDbOrTx,
  authority: SessionAuthority,
  signal: OrderedProjectionStateSignal,
): Promise<OrderedStateAdvanceFailure> {
  const [row] = await tx
    .select({
      connectionId: runtimes.activeConnectionId,
      connectionSeq: runtimes.activeConnectionSeq,
      epoch: runtimeStateStreamCursors.epoch,
      sequence: sql<number>`coalesce(${runtimeStateStreamCursors.sequence}, 0)`.mapWith(Number),
    })
    .from(runtimes)
    .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
    .where(eq(runtimes.id, authority.runtimeId))
    .limit(1);
  if (!row) return "runtime_missing";
  if (
    row.connectionId !== authority.connectionId ||
    row.connectionSeq !== authority.activeConnectionSeq
  ) {
    return "authority_moved";
  }
  if (row.epoch !== signal.streamEpoch) return "epoch_not_installed";
  // The CAS requires only the epoch and a sequence above the snapshot floor.
  return "sequence_superseded";
}

async function readStreamOrder(tx: AppDbOrTx, authority: SessionAuthority) {
  const held = await authority.assertHeld(tx);
  if (held) return held;
  return (
    await tx
      .select({
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
        snapshotSequence: runtimeStateStreamCursors.snapshotSequence,
      })
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, authority.runtimeId))
      .limit(1)
  )[0];
}

/**
 * Read-only guard used before legacy owner writers run. The durable advance is
 * intentionally separate and happens only after those writers finish. Once
 * runtime projection writes move into the task-state kernel, callers must use
 * {@link advanceOrderedStateSignal} inside that same owner transaction.
 */
export async function inspectOrderedStateSignal(
  db: AppDb,
  authority: SessionAuthority,
  signal: OrderedProjectionStateSignal,
): Promise<StateStreamAdmission> {
  const result = await authority.runFenced(db, async (tx) => {
    const order = await readStreamOrder(tx, authority);
    if (order?.epoch !== signal.streamEpoch) {
      return { accepted: false, reason: "epoch_not_installed" } as const;
    }
    if (signal.stateSequence <= order.snapshotSequence) {
      return { accepted: false, reason: "stale_or_duplicate" } as const;
    }
    return { accepted: true } as const;
  });
  return result ?? { accepted: false, reason: "epoch_not_installed" };
}

/**
 * Advance the persisted state-stream high-water in an existing transaction.
 * The update is a CAS on the epoch and the snapshot floor, and the high-water
 * never moves backwards. Receipts, not this CAS, keep a duplicate envelope
 * from applying twice.
 * Projection writers call this in the same transaction as the owner mutation.
 */
export async function advanceOrderedStateSignal(
  tx: AppDbOrTx,
  authority: SessionAuthority,
  signal: OrderedProjectionStateSignal,
): Promise<boolean> {
  await authority.assertHeld(tx);
  return (await advanceOrderedStateSignalAfterRuntimeLock(tx, authority, signal)).advanced;
}

/**
 * Advance while the caller already owns the runtime row's capacity/update
 * lock and has validated the exact authority tuple from that row. This avoids
 * a late authority-lock acquisition after projection owner locks while keeping
 * the identical epoch/sequence CAS used by the ordinary fenced path.
 */
export async function advanceOrderedStateSignalAfterRuntimeLock(
  tx: AppDbOrTx,
  authority: SessionAuthority,
  signal: OrderedProjectionStateSignal,
): Promise<OrderedStateAdvance> {
  if (signalExecution.getStore()) {
    const order = await readStreamOrder(tx, authority);
    if (order?.epoch !== signal.streamEpoch)
      return { advanced: false, reason: "epoch_not_installed" };
    return signal.stateSequence > order.snapshotSequence
      ? { advanced: true }
      : { advanced: false, reason: "sequence_superseded" };
  }
  const advanced = await tx
    .update(runtimeStateStreamCursors)
    .set({
      sequence: sql`greatest(${runtimeStateStreamCursors.sequence}, ${signal.stateSequence})`,
    })
    .where(
      and(
        eq(runtimeStateStreamCursors.runtimeId, authority.runtimeId),
        sql`exists (select 1 from ${runtimes} where ${runtimes.id} = ${authority.runtimeId}
          and ${runtimes.activeConnectionId} = ${authority.connectionId}
          and ${runtimes.activeConnectionSeq} = ${authority.activeConnectionSeq})`,
        eq(runtimeStateStreamCursors.epoch, signal.streamEpoch),
        lt(runtimeStateStreamCursors.snapshotSequence, signal.stateSequence),
      ),
    )
    .returning();
  if (advanced.length === 1) return { advanced: true };
  return { advanced: false, reason: await classifyAdvanceFailure(tx, authority, signal) };
}

/** Commit a settled arrived prefix without claiming any outstanding frame. */
export async function advanceRuntimeSignalPrefix(
  db: AppDb,
  authority: SessionAuthority,
  epoch: string,
  sequence: number,
  isValid: () => boolean = () => true,
): Promise<void> {
  if (!isValid()) return;
  await authority.runFenced(db, async (tx) => {
    if (!isValid()) return;
    await tx
      .update(runtimeStateStreamCursors)
      .set({ sequence: sql`greatest(${runtimeStateStreamCursors.sequence}, ${sequence})` })
      .where(
        and(
          eq(runtimeStateStreamCursors.runtimeId, authority.runtimeId),
          eq(runtimeStateStreamCursors.epoch, epoch),
        ),
      );
  });
}

/** Legacy-writer bridge. Owner mutation commits first; takeover then forces a snapshot. */
export async function commitOrderedStateSignal(
  db: AppDb,
  authority: SessionAuthority,
  signal: OrderedProjectionStateSignal,
): Promise<boolean> {
  return (
    (await authority.runFenced(db, (tx) => advanceOrderedStateSignal(tx, authority, signal))) ??
    false
  );
}

/** A lower high-water in the same process epoch is an old snapshot and loses. */
export async function inspectActiveAgentsSnapshot(
  db: AppDb,
  authority: SessionAuthority,
  signal: OrderedActiveAgentsSnapshot,
): Promise<StateStreamAdmission> {
  if (signal.connectionId !== authority.connectionId) {
    return { accepted: false, reason: "epoch_not_installed" };
  }
  const result = await authority.runFenced(db, async (tx) => {
    const order = await readStreamOrder(tx, authority);
    if (order?.epoch === signal.streamEpoch && signal.stateSequenceHighWater < order.sequence) {
      return { accepted: false, reason: "stale_or_duplicate" } as const;
    }
    return { accepted: true } as const;
  });
  return result ?? { accepted: false, reason: "epoch_not_installed" };
}

/**
 * Install current truth. A different epoch is accepted only through this
 * ActiveAgents-only API and only for the current durable session authority.
 */
export async function installActiveAgentsSnapshot(
  tx: AppDbOrTx,
  authority: SessionAuthority,
  signal: OrderedActiveAgentsSnapshot,
): Promise<boolean> {
  if (signal.connectionId !== authority.connectionId) return false;
  await authority.assertHeld(tx);
  return (await installActiveAgentsSnapshotAfterRuntimeLock(tx, authority, signal)).installed;
}

/** Install a snapshot after the caller locked and validated the runtime row. */
export async function installActiveAgentsSnapshotAfterRuntimeLock(
  tx: AppDbOrTx,
  authority: SessionAuthority,
  signal: OrderedActiveAgentsSnapshot,
): Promise<ActiveAgentsInstall> {
  if (signal.connectionId !== authority.connectionId) {
    return { installed: false, reason: "connection_mismatch" };
  }
  const installed = await tx
    .insert(runtimeStateStreamCursors)
    .select(sql`select ${runtimes.id}, ${signal.streamEpoch}::text,
      ${signal.stateSequenceHighWater}::bigint, ${signal.stateSequenceHighWater}::bigint
      from ${runtimes}
      where ${runtimes.id} = ${authority.runtimeId}
        and ${runtimes.activeConnectionId} = ${authority.connectionId}
        and ${runtimes.activeConnectionSeq} = ${authority.activeConnectionSeq}`)
    .onConflictDoUpdate({
      target: runtimeStateStreamCursors.runtimeId,
      set: {
        epoch: signal.streamEpoch,
        sequence: signal.stateSequenceHighWater,
        snapshotSequence: signal.stateSequenceHighWater,
      },
      setWhere: or(
        sql`${runtimeStateStreamCursors.epoch} IS DISTINCT FROM ${signal.streamEpoch}`,
        and(
          eq(runtimeStateStreamCursors.epoch, signal.streamEpoch),
          lte(runtimeStateStreamCursors.sequence, signal.stateSequenceHighWater),
        ),
      ),
    })
    .returning();
  if (installed.length === 1) return { installed: true };
  // The authority tuple was validated by the caller under the runtime lock, so
  // a loss here means the same-epoch high-water already sits above this
  // snapshot's: an older snapshot arriving after a newer one.
  return { installed: false, reason: "high_water_regressed" };
}
