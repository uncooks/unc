import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { replicaPublicationRecoveries } from "@/server/db/schema";
import {
  appendMembershipFanoutFinal,
  withMembershipFanoutBatch,
} from "@/server/ui/membership-authority";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const lifetimeMs = 10_000;
const refreshMarginMs = 1000;

export type PublicationMemoValue = object | string | null;

interface PublicationTail {
  readonly state: object;
  readonly run: () => Promise<void>;
}

/**
 * One commit's publication group; never reuse after rollback or completion.
 *
 * A root transaction owns its batch from entry. Until that transaction
 * commits the batch is `uncommitted`: its marker exists only inside the open
 * transaction, so no ambient lookup returns it and no broadcast runs under it.
 */
export interface PublicationBatch {
  readonly markerIds: string[];
  deadline: number;
  failed: boolean;
  sealed: boolean;
  uncommitted: boolean;
  preparing?: Promise<void>;
  readonly pending: Set<Promise<void>>;
  /** Immutable lookups shared by this group's publications (task → project → account). */
  readonly memo: Map<string, Promise<PublicationMemoValue>>;
  /** Coalesced continuations (one per key), drained before the marker DELETE. */
  readonly tails: Map<string, PublicationTail>;
  /** Keys whose tail already ran: a later append for one publishes on its own. */
  readonly tailsRan: Set<string>;
  /** Merges waiting for their key's tail; dropped when the group creates none. */
  readonly joins: Map<string, ((state: object) => void)[]>;
}
const registry = globalThis as typeof globalThis & {
  __unc_publicationBatches?: AsyncLocalStorage<PublicationBatch | undefined>;
};
const batches = (registry.__unc_publicationBatches ??= new AsyncLocalStorage<
  PublicationBatch | undefined
>());

/** `uncommitted` for a root transaction's own batch, whose marker commits with it. */
export function createPublicationBatch(opts?: { uncommitted?: boolean }): PublicationBatch {
  return {
    markerIds: [],
    deadline: 0,
    failed: false,
    sealed: false,
    uncommitted: opts?.uncommitted === true,
    pending: new Set(),
    memo: new Map(),
    tails: new Map(),
    tailsRan: new Set(),
    joins: new Map(),
  };
}
/** The ambient batch a publication may join: live and with committed markers only. */
export function currentPublicationBatch(): PublicationBatch | undefined {
  const batch = batches.getStore();
  return batch?.sealed || batch?.uncommitted ? undefined : batch;
}
/** Explicit re-entry lets receipt effects share their successful attempt's batch. */
export function runInPublicationBatch<T>(batch: PublicationBatch, run: () => T): T {
  return batches.run(batch.sealed ? undefined : batch, run);
}
/** The owning root transaction committed: its prepared markers are durable now. */
export function commitPublicationBatch(batch: PublicationBatch): void {
  batch.uncommitted = false;
}
/**
 * Facts the root transaction read under its own locks, keyed like the group's
 * memoized lookups: the group's publications reuse them instead of reading.
 */
export function seedPublicationBatchMemo(
  batch: PublicationBatch,
  seeds: ReadonlyMap<string, PublicationMemoValue>,
): void {
  for (const [key, value] of seeds) batch.memo.set(key, Promise.resolve(value));
}
/**
 * Memoize an immutable lookup for the rest of the ambient batch. Outside a
 * batch the lookup runs uncached.
 */
export function memoizeInPublicationBatch<T extends PublicationMemoValue>(
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const batch = currentPublicationBatch();
  if (!batch) return load();
  const cached = batch.memo.get(key) as Promise<T> | undefined;
  if (cached) return cached;
  const loaded = load();
  batch.memo.set(key, loaded);
  loaded.catch(() => batch.memo.delete(key));
  return loaded;
}
/**
 * Coalesce a continuation into the ambient committed group: every append for
 * one key merges into one state, and the group runs it once, after its
 * entries and before its marker DELETE. Returns false outside a group, or
 * when the key's tail already ran; the caller then publishes on its own.
 */
export function appendPublicationTail<S extends object>(
  key: string,
  create: () => S,
  merge: (state: S) => void,
  run: (state: S) => Promise<void>,
): boolean {
  const batch = currentPublicationBatch();
  if (!batch || batch.tailsRan.has(key)) return false;
  let tail = batch.tails.get(key);
  if (!tail) {
    const state = create();
    tail = { state, run: () => run(state) };
    batch.tails.set(key, tail);
    for (const join of batch.joins.get(key) ?? []) join(state);
    batch.joins.delete(key);
  }
  merge(tail.state as S);
  return true;
}

/**
 * Merge into the key's tail in the ambient group without creating one: the
 * merge waits for the group's own append of that key, and is dropped when
 * the group appends none. False outside a group, or after the tail ran.
 */
export function joinPublicationTail(key: string, merge: (state: never) => void): boolean {
  const batch = currentPublicationBatch();
  if (!batch || batch.tailsRan.has(key)) return false;
  const tail = batch.tails.get(key);
  if (tail) {
    merge(tail.state as never);
    return true;
  }
  const waiting = batch.joins.get(key) ?? [];
  waiting.push(merge as (state: object) => void);
  batch.joins.set(key, waiting);
  return true;
}

/** True while the batch still owes a coalesced continuation. */
export function hasPublicationTails(batch: PublicationBatch): boolean {
  return batch.tails.size > 0;
}

async function drainPublicationTails(batch: PublicationBatch): Promise<void> {
  while (batch.tails.size > 0) {
    const round = [...batch.tails];
    batch.tails.clear();
    for (const [key, tail] of round) {
      batch.tailsRan.add(key);
      try {
        await runInPublicationBatch(batch, tail.run);
      } catch (error) {
        failPublicationBatch(batch);
        console.warn("[replica] coalesced publication failed:", error);
      }
    }
  }
}

export function discardPublicationBatch(batch: PublicationBatch): void {
  batch.failed = true;
  batch.sealed = true;
}
export function failPublicationBatch(batch: PublicationBatch): void {
  batch.failed = true;
}

/** May run on the root mutation transaction, before COMMIT, or lazily before first broadcast. */
export async function preparePublicationBatch(
  db: AppDbOrTx,
  batch: PublicationBatch,
): Promise<void> {
  if (batch.preparing) await batch.preparing;
  if (batch.deadline > Date.now() + refreshMarginMs) return;
  const prepare = async () => {
    const id = randomUUID();
    const deadline = Date.now() + lifetimeMs;
    // A new id survives a sweep which has already selected an older expired marker.
    await db.insert(replicaPublicationRecoveries).values({ id, deadline: new Date(deadline) });
    batch.markerIds.push(id);
    batch.deadline = deadline;
  };
  batch.preparing = prepare();
  try {
    await batch.preparing;
  } finally {
    batch.preparing = undefined;
  }
}

/** Transport errors are sticky even when the caller deliberately tolerates publication loss. */
export async function publishInPublicationBatch(
  db: AppDb,
  broadcast: (deadline: number) => Promise<void>,
): Promise<void> {
  const inherited = currentPublicationBatch();
  const batch = inherited ?? createPublicationBatch();
  const publication = (async () => {
    try {
      await preparePublicationBatch(db, batch);
      await broadcast(batch.deadline);
    } catch (error) {
      failPublicationBatch(batch);
      // Preparation must succeed before sending; transport failures leave the durable marker.
      if (batch.markerIds.length === 0) throw error;
    }
  })();
  batch.pending.add(publication);
  try {
    await publication;
  } finally {
    batch.pending.delete(publication);
    if (!inherited) await finishPublicationBatch(db, batch);
  }
}

/**
 * Until sealed, in-flight publications may append tails and detached
 * continuations may start broadcasts in this group: drain until both are
 * quiet, so a late failure still finds the marker.
 */
async function drainPublicationBatch(batch: PublicationBatch): Promise<void> {
  do {
    await drainPublicationTails(batch);
    await Promise.allSettled([...batch.pending]);
  } while (batch.tails.size > 0 || batch.pending.size > 0);
}

/**
 * Sealing prevents detached continuations from borrowing an already-cleaned
 * marker. The group's membership fanouts authorize and send together, and the
 * marker DELETE is the last statement of that scope's outermost flush
 * transaction, which an enclosing scope (the root commit's publication group)
 * may own: it commits only with every send before it, so a failed send or
 * commit, or an exit before the flush, leaves the marker for recovery.
 */
export async function finishPublicationBatch(db: AppDb, batch: PublicationBatch): Promise<void> {
  try {
    await withMembershipFanoutBatch(db, async () => {
      await drainPublicationBatch(batch);
      batch.sealed = true;
      await appendMembershipFanoutFinal(db, {
        statement: () =>
          batch.failed || batch.markerIds.length === 0
            ? null
            : async (tx) => {
                await tx
                  .delete(replicaPublicationRecoveries)
                  .where(inArray(replicaPublicationRecoveries.id, batch.markerIds));
              },
        settled: (flushed) => {
          if (!flushed) batch.failed = true;
        },
      });
    });
  } catch (error) {
    batch.failed = true;
    console.warn("[replica] publication batch fanout failed:", error);
  }
  batch.sealed = true;
}

/** Reuse a live outer receipt batch, otherwise own and seal this publication group. */
export async function withPublicationBatch<T>(db: AppDb, run: () => Promise<T>): Promise<T> {
  if (currentPublicationBatch()) return run();
  const batch = createPublicationBatch();
  try {
    return await runInPublicationBatch(batch, run);
  } catch (error) {
    failPublicationBatch(batch);
    throw error;
  } finally {
    await finishPublicationBatch(db, batch);
  }
}
