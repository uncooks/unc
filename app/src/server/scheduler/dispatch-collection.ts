import type { SchedulerWakeupLane } from "./wakeups";
import { runtimes, tasks } from "@/server/db/schema";
import { wakeDueWorkColumns } from "./due-work-poke";
import { browserCommandCheckpoint } from "@/server/task-state/browser-command-context";
import { flushCommitEffects } from "@/server/engine/spawn-repair";
import { inheritTaskOwnerAcquisitions } from "@/server/task-state/entry-lock-order";
import type { Tx } from "@/server/task-state/tx";
import { withMembershipFanoutBatch } from "@/server/ui/membership-authority";
import { browserPublications } from "@/server/replica/browser";
import {
  type PublicationBatch,
  type PublicationMemoValue,
  commitPublicationBatch,
  createPublicationBatch,
  discardPublicationBatch,
  failPublicationBatch,
  finishPublicationBatch,
  preparePublicationBatch,
  runInPublicationBatch,
  seedPublicationBatchMemo,
} from "@/server/replica/publication-batch";
import {
  armPublicationGates,
  publicationGateKey,
  type PendingInputGateRow,
} from "@/server/replica/publication-gate";
import {
  attachTaskDueWorkCollection,
  detachTaskDueWorkCollection,
  flushTaskDueWork,
  type TaskDueWorkCollection,
} from "./due-work-producers";
import {
  installTransactionSqlSeal,
  registerReleasedSavepoint,
  registerTransactionParent,
  withTransactionScope,
} from "@/server/db/transaction-scope";
export { registerRootFinalCheck } from "@/server/task-state/card-cursor-intents";
import { executeFinalCardCursorStatement } from "@/server/task-state/card-cursor";
import {
  assertCardRegistrationOpen,
  attachCardCursorCollection,
  bindCardCursorResults,
  createCardCursorCollection,
  detachCardCursorCollection,
  discardCardCursorIntents,
  restoreCardCursorIntents,
  type CardCursorCollection,
} from "@/server/task-state/card-cursor-intents";
import {
  collectCommitEffects,
  deferAfterCommit,
  handOffCommittedEffects,
  hasCommitEffects,
  withDeferredSpawnScope,
  type CommitEffects,
} from "@/server/task-state/effects/deferred-dispatch";
import {
  attachDocumentSyncCollection,
  detachDocumentSyncCollection,
  flushDocumentSyncDrains,
  type DocumentSyncCollection,
} from "@/server/integrations/slack/due-work/document-sync-collection";
import { asc, inArray, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import { writeDispatchBatch } from "./wakeups";

/**
 * Each root transaction collects demand and flushes ascending lane batches
 * after its body. Savepoints share demand and restore it on rollback.
 * Lease assertions include their own row in that batch and seal the collector.
 * Plain database requests write immediately. Collection is keyed by handle.
 */
export interface DispatchDemand {
  lane?: SchedulerWakeupLane;
  runtimeId: string;
  seq: number;
  dueAt: SQL;
  /** The producer asked to run the runtime at or before its own clock. */
  immediate: boolean;
  createdAt: SQL;
  updatedAt: SQL;
}
interface DispatchCollection {
  cards: CardCursorCollection;
  demands: Map<string, DispatchDemand>;
  sealed: boolean;
  wakeAfterCommit: boolean;
  documentSync: DocumentSyncCollection;
  taskDueWork: TaskDueWorkCollection;
  publications: Map<string, (db: AppDb) => Promise<void>>;
  preparations: Map<string, (tx: AppDbOrTx, root: AppDb) => Promise<void>>;
  receiptFinalizations: Map<string, (tx: AppDbOrTx) => Promise<void>>;
  publicationAuthority?: SessionAuthority;
  /** Task entity sources declared by owner writes, keyed by task id. */
  taskEntitySources: Map<string, Set<string>>;
  /** Tasks whose owner wrote a card cursor that its post-commit refill publishes. */
  ownerCursorTasks: Set<string>;
  /** Rows whose frame releases this commit's publications (`replica/publication-gate.ts`). */
  publicationGates: Set<string>;
  /** Commit-time facts seeding this commit's publication memo (`seedPublicationMemo`). */
  memoSeeds: Map<string, PublicationMemoValue>;
}
const dispatchCollectionKey = Symbol.for("unc.scheduler.dispatch-collection.state");
function collectionFor(handle: object): DispatchCollection | undefined {
  return Reflect.get(handle, dispatchCollectionKey) as DispatchCollection | undefined;
}

export function collectDispatch(tx: AppDbOrTx, demands: readonly DispatchDemand[]): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  if (collection.sealed) throw new Error("Dispatch requested after final wakeup lock");
  for (const demand of demands) {
    const previous = collection.demands.get(dispatchKey(demand.runtimeId, demand.lane));
    collection.demands.set(
      dispatchKey(demand.runtimeId, demand.lane),
      previous
        ? {
            ...demand,
            seq: previous.seq + demand.seq,
            dueAt: sql`least(${previous.dueAt}, ${demand.dueAt})`,
            immediate: previous.immediate || demand.immediate,
            createdAt: previous.createdAt,
          }
        : demand,
    );
  }
  return true;
}

/**
 * Human mutations that hold a membership can race offboarding's runtime-first
 * locks. The committed owner demand still drives the runtime safety check if
 * this post-commit poke is lost. Scheduler lease holders must flush in place.
 */
export function deferDispatchUntilCommit(tx: Tx): void {
  const collection = collectionFor(tx);
  if (!collection || collection.sealed)
    throw new Error("Post-commit wakeups require an open collecting transaction");
  collection.wakeAfterCommit = true;
}

async function writeCommittedWakeups(db: AppDb, demands: readonly DispatchDemand[]): Promise<void> {
  await db.transaction(async (tx) => {
    // No producer locks survive into this transaction. Wait out concurrent
    // deletion before taking wakeup row locks, and skip runtimes it retired.
    const rows = await tx
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(inArray(runtimes.id, [...new Set(demands.map(({ runtimeId }) => runtimeId))]))
      .orderBy(asc(runtimes.id))
      .for("key share");
    const existing = new Set(rows.map(({ id }) => id));
    await writeDispatchBatch(
      tx,
      demands.filter(({ runtimeId }) => existing.has(runtimeId)),
    );
  });
}

/** Prepare final owner snapshots after all root writes, before commit. Savepoint rollback discards work. */
export function collectPrecommitPreparation(
  tx: AppDbOrTx,
  key: string,
  prepare: (tx: AppDbOrTx, root: AppDb) => Promise<void>,
): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  if (!collection.preparations.has(key)) {
    const authority = collection.publicationAuthority;
    collection.preparations.set(key, (ownerTx, root) =>
      authority
        ? withPostcommitPublicationAuthority(ownerTx, authority, () => prepare(ownerTx, root))
        : prepare(ownerTx, root),
    );
  }
  return true;
}

/**
 * Complete receipts only after owner/card preparations and due-work drains.
 * Global late-lock order: owner/task/agent/chat + project card counter, then
 * receipt retention (ascending runtime/signal key), then scheduler wakeups.
 * A finalizer may touch only receipt completion/retention; it cannot acquire
 * owner/card/chat locks or register preparation/demand. Publication recovery
 * markers follow, without acquiring those owner locks. Root failure rolls back
 * all phases; savepoints restore the queued finalizers.
 */
export function collectReceiptFinalization(
  tx: AppDbOrTx,
  runtimeId: string,
  signalId: string,
  finalize: (tx: AppDbOrTx) => Promise<void>,
): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  if (collection.sealed) throw new Error("Receipt finalization requested after final wakeup lock");
  collection.receiptFinalizations.set(JSON.stringify([runtimeId, signalId]), finalize);
  return true;
}

/**
 * Seed this commit's publication group with a fact the transaction read under
 * the locks it holds, keyed like the group's memoized lookup of it (for
 * example `task-owner:<taskId>`). The group's publications reuse the seed
 * instead of reading after COMMIT. A savepoint rollback drops its seeds.
 */
export function seedPublicationMemo(
  tx: AppDbOrTx,
  key: string,
  value: PublicationMemoValue,
): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  collection.memoSeeds.set(key, value);
  return true;
}

/** Check whether this root transaction already owns a keyed preparation. */
export function hasPrecommitPreparation(tx: AppDbOrTx, key: string): boolean {
  return collectionFor(tx)?.preparations.has(key) ?? false;
}

/** Register committed side effects on the outer transaction, including nested savepoints. */
export function collectPostcommitPublication(
  tx: AppDbOrTx,
  key: string,
  publish: (db: AppDb, authority?: SessionAuthority) => Promise<void>,
): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  if (!collection.publications.has(key)) {
    const authority = collection.publicationAuthority;
    collection.publications.set(key, (db) => (authority ? publish(db, authority) : publish(db)));
  }
  return true;
}

/**
 * Hold this commit's publication group until the admitted row's frame is
 * written (or the row settles otherwise; see `replica/publication-gate.ts`).
 * A savepoint rollback drops the gate with the savepoint's publications.
 */
export function collectPublicationGate(tx: AppDbOrTx, row: PendingInputGateRow): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  const key = publicationGateKey(row);
  collection.publicationGates.add(key);
  // Armed now so a frame written right after COMMIT, before the flush, still counts.
  armPublicationGates([key]);
  return true;
}

/**
 * Record dependency sources an owner write changed for a task. A task entity
 * mutation that locks the task later in the same root transaction takes them
 * into its frame; `publishRemaining` runs after commit for the rest. When the
 * task's owner card cursor refills the entity instead, `joinOwnerRefill` adds
 * the rest to that refill's coalesced capture in this commit's group (its
 * frame then carries their lazy slices); a refill outside the group reads
 * every field anyway.
 */
export function collectTaskEntitySources<S extends string>(
  tx: AppDbOrTx,
  taskId: string,
  sources: readonly S[],
  publishRemaining: (
    db: AppDb,
    sources: readonly S[],
    authority?: SessionAuthority,
  ) => Promise<void>,
  joinOwnerRefill?: (sources: readonly S[]) => boolean,
): boolean {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  if (!collection) return false;
  const declared = collection.taskEntitySources.get(taskId) ?? new Set<string>();
  for (const source of sources) declared.add(source);
  collection.taskEntitySources.set(taskId, declared);
  collectPostcommitPublication(tx, `task-entity:${taskId}:zz-declared`, async (db, authority) => {
    const remaining = collection.taskEntitySources.get(taskId);
    collection.taskEntitySources.delete(taskId);
    if (remaining === undefined || remaining.size === 0) return;
    // The owner's own post-commit refill reads every field, under its own fence.
    if (collection.ownerCursorTasks.has(taskId)) {
      joinOwnerRefill?.([...remaining] as S[]);
      return;
    }
    await publishRemaining(db, [...remaining] as S[], authority);
  });
  return true;
}

/**
 * Note an owner card cursor for a task. The owner publishes it after commit by
 * refilling the whole entity, which also covers sources declared in the same
 * transaction, so their separate fallback publication is skipped.
 */
export function noteOwnerCardCursor(tx: AppDbOrTx, taskId: string): void {
  assertCardRegistrationOpen(tx);
  const collection = collectionFor(tx);
  collection?.ownerCursorTasks.add(taskId);
  if (collection)
    collection.cards.ownerEpochs.set(taskId, (collection.cards.ownerEpochs.get(taskId) ?? 0) + 1);
}

/** Take the sources declared for a task so far in this transaction. */
export function takeTaskEntitySources(tx: AppDbOrTx, taskId: string): readonly string[] {
  const collection = collectionFor(tx);
  const declared = collection?.taskEntitySources.get(taskId);
  if (!collection || declared === undefined) return [];
  collection.taskEntitySources.delete(taskId);
  return [...declared];
}

/** Retain the admitting session on publications registered in its fenced write. */
export async function withPostcommitPublicationAuthority<T>(
  tx: AppDbOrTx,
  authority: SessionAuthority,
  run: () => Promise<T>,
): Promise<T> {
  const collection = collectionFor(tx);
  if (!collection) return run();
  const previous = collection.publicationAuthority;
  collection.publicationAuthority = authority;
  try {
    return await run();
  } finally {
    collection.publicationAuthority = previous;
  }
}

const dispatchKey = (runtimeId: string, lane: SchedulerWakeupLane = "normal") =>
  `${runtimeId}:${lane}`;

export async function flushDispatch(
  tx: AppDbOrTx,
  lockRuntimeIds: readonly (string | { runtimeId: string; lane: SchedulerWakeupLane })[] = [],
  now?: Date,
): Promise<void> {
  const collection = collectionFor(tx);
  if (!collection) throw new Error("Wakeup flush requires a collecting transaction");
  if (collection.wakeAfterCommit && lockRuntimeIds.length > 0)
    throw new Error("Cannot defer wakeups while asserting a scheduler lease");
  await flushTaskDueWork(tx);
  await flushDocumentSyncDrains(tx);
  if (collection.sealed) {
    for (const identity of lockRuntimeIds) {
      const id =
        typeof identity === "string"
          ? dispatchKey(identity)
          : dispatchKey(identity.runtimeId, identity.lane);
      if (!collection.demands.has(id)) throw new Error("Wakeup lease row omitted from final batch");
    }
    return;
  }
  for (const [key, finalize] of [...collection.receiptFinalizations].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    await finalize(tx);
    collection.receiptFinalizations.delete(key);
  }
  const clock = now ? sql`${now}::timestamptz` : dbNow();
  for (const identity of lockRuntimeIds) {
    const { runtimeId, lane } =
      typeof identity === "string" ? { runtimeId: identity, lane: "normal" as const } : identity;
    const key = dispatchKey(runtimeId, lane);
    if (!collection.demands.has(key)) {
      collection.demands.set(key, {
        runtimeId,
        lane,
        seq: 0,
        dueAt: sql`NULL::timestamptz`,
        immediate: false,
        createdAt: clock,
        updatedAt: clock,
      });
    }
  }
  collection.sealed = true;
  const demands = [...collection.demands.values()];
  if (collection.wakeAfterCommit) {
    if (
      demands.length > 0 &&
      !deferAfterCommit("scheduler wakeups", (db) => writeCommittedWakeups(db, demands))
    )
      throw new Error("Post-commit wakeups require a commit-effects collector");
  } else {
    await writeDispatchBatch(tx, demands, { existingRuntimeOnly: true });
  }
}

const collectionInstalled = Symbol.for("unc.scheduler.dispatch-collection.installed");

/** Install once on each root or savepoint handle; transparent proxies share the marker. */
export function withDispatchCollection<T extends AppDbOrTx>(db: T): T {
  if (Reflect.get(db, collectionInstalled) === true) return db;
  Reflect.set(db, collectionInstalled, true);
  const transaction = db.transaction.bind(db);
  const runTransaction = <R>(
    callback: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<R>,
    config?: Parameters<AppDb["transaction"]>[1],
  ): Promise<R> => {
    const parent = collectionFor(db);
    const restoreBrowserCommand = browserCommandCheckpoint();
    const snapshot = parent ? new Map(parent.demands) : undefined;
    const sealed = parent?.sealed ?? false;
    const wakeAfterCommit = parent?.wakeAfterCommit ?? false;
    const cardSnapshot = parent
      ? {
          ownerEpochs: new Map(parent.cards.ownerEpochs),
          ownerCards: new Map(parent.cards.ownerCards),
          entityStages: new Map(parent.cards.entityStages),
          entityInstalls: new Map(parent.cards.entityInstalls),
          intents: [...parent.cards.intents],
          bindings: [...parent.cards.bindings],
          checks: [...parent.cards.checks],
        }
      : undefined;
    const taskDueSnapshot = parent ? new Map(parent.taskDueWork.demands) : undefined;
    const taskDueArmed = parent ? new Set(parent.taskDueWork.armed) : undefined;
    const documentSnapshot = parent ? new Map(parent.documentSync.demands) : undefined;
    const documentSealed = parent?.documentSync.sealed ?? false;
    const publicationSnapshot = parent ? new Map(parent.publications) : undefined;
    const preparationSnapshot = parent ? new Map(parent.preparations) : undefined;
    const finalizationSnapshot = parent ? new Map(parent.receiptFinalizations) : undefined;
    const ownerCursorSnapshot = parent ? new Set(parent.ownerCursorTasks) : undefined;
    const gateSnapshot = parent ? new Set(parent.publicationGates) : undefined;
    const memoSeedSnapshot = parent ? new Map(parent.memoSeeds) : undefined;
    const taskEntitySourceSnapshot = parent
      ? new Map(
          [...parent.taskEntitySources].map(([taskId, sources]) => [taskId, new Set(sources)]),
        )
      : undefined;
    const collection: DispatchCollection = parent ?? {
      cards: createCardCursorCollection(),
      demands: new Map<string, DispatchDemand>(),
      sealed: false,
      wakeAfterCommit: false,
      documentSync: { demands: new Map(), sealed: false },
      taskDueWork: { demands: new Map(), armed: new Set() },
      publications: new Map(),
      preparations: new Map(),
      receiptFinalizations: new Map(),
      taskEntitySources: new Map(),
      ownerCursorTasks: new Set(),
      publicationGates: new Set(),
      memoSeeds: new Map(),
    };
    // A root owns its batch from entry and never joins an ambient one: each
    // commit is its own publication group with its own recovery marker.
    const batch = parent ? undefined : createPublicationBatch({ uncommitted: true });
    let effects: CommitEffects | undefined;
    let nestedTx: Tx | undefined;
    const run = () =>
      withTransactionScope(() =>
        transaction(async (tx) => {
          // Chronology survives savepoints even before any goal entry is acquired.
          if (parent) {
            nestedTx = tx;
            registerTransactionParent(db as Tx, tx);
            inheritTaskOwnerAcquisitions(db as Tx, tx);
          }
          Reflect.set(tx, dispatchCollectionKey, collection);
          attachCardCursorCollection(tx, collection.cards);
          const sqlSeal = parent ? undefined : installTransactionSqlSeal(tx);
          attachDocumentSyncCollection(tx, collection.documentSync);
          attachTaskDueWorkCollection(tx, collection.taskDueWork);
          withDispatchCollection(tx);
          try {
            // A savepoint shares its root's collector and drops what it queued on rollback.
            if (parent) return await withDeferredSpawnScope(() => callback(tx));
            const collected = await collectCommitEffects("root", async () => {
              const result = await callback(tx);
              for (const prepare of collection.preparations.values())
                await prepare(tx, db as AppDb);
              await flushDispatch(tx);
              // The final card statement runs after collection closes, but still inside this commit.
              if (
                collection.cards.intents.some(
                  (intent) => intent.kind === "upsert" && intent.options.armDueWork !== false,
                )
              )
                wakeDueWorkColumns([tasks.reviewNotifyDueAt, tasks.conditionCheckDueAt]);
              return result;
            });
            if (!collected.ok) return collected.rethrow();
            effects = collected.effects;
            if (
              batch &&
              (collection.publications.size > 0 || effects.publications.length > 0) &&
              browserPublications().enabled
            ) {
              await preparePublicationBatch(tx, batch);
            }
            collection.cards.phase = "checking";
            for (const check of collection.cards.checks) await check(tx);
            if (!sqlSeal) throw new Error("Root transaction is missing its SQL seal");
            const values = await sqlSeal.runFinalStatement(() =>
              executeFinalCardCursorStatement(tx, collection.cards.intents),
            );
            bindCardCursorResults(collection.cards, values);
            exhaustionCommitChecks.get(tx)?.();
            return collected.value;
          } finally {
            sqlSeal?.handToDriver();
            detachCardCursorCollection(tx);
            Reflect.deleteProperty(tx, dispatchCollectionKey);
            detachDocumentSyncCollection(tx);
            detachTaskDueWorkCollection(tx);
          }
        }, config),
      )
        .catch((error: Error) => {
          restoreBrowserCommand?.();
          if (batch) {
            discardPublicationBatch(batch);
            discardCardCursorIntents(collection.cards.intents);
          }
          if (parent && cardSnapshot) {
            discardCardCursorIntents(
              parent.cards.intents.filter((intent) => !cardSnapshot.intents.includes(intent)),
            );
            restoreCardCursorIntents(cardSnapshot.intents);
            parent.cards.ownerEpochs = cardSnapshot.ownerEpochs;
            parent.cards.ownerCards = cardSnapshot.ownerCards;
            parent.cards.entityStages = cardSnapshot.entityStages;
            parent.cards.entityInstalls = cardSnapshot.entityInstalls;
            parent.cards.intents = cardSnapshot.intents;
            parent.cards.bindings = cardSnapshot.bindings;
            parent.cards.checks = cardSnapshot.checks;
          }
          if (parent && snapshot) {
            parent.demands = snapshot;
            parent.sealed = sealed;
            parent.wakeAfterCommit = wakeAfterCommit;
            if (taskDueSnapshot) parent.taskDueWork.demands = taskDueSnapshot;
            if (taskDueArmed) parent.taskDueWork.armed = taskDueArmed;
            if (documentSnapshot) parent.documentSync.demands = documentSnapshot;
            parent.documentSync.sealed = documentSealed;
            if (publicationSnapshot) parent.publications = publicationSnapshot;
            if (preparationSnapshot) parent.preparations = preparationSnapshot;
            if (taskEntitySourceSnapshot) parent.taskEntitySources = taskEntitySourceSnapshot;
            if (finalizationSnapshot) parent.receiptFinalizations = finalizationSnapshot;
            if (ownerCursorSnapshot) parent.ownerCursorTasks = ownerCursorSnapshot;
            if (gateSnapshot) parent.publicationGates = gateSnapshot;
            if (memoSeedSnapshot) parent.memoSeeds = memoSeedSnapshot;
          }
          throw error;
        })
        .then(async (result) => {
          if (nestedTx) registerReleasedSavepoint(nestedTx);
          if (batch) {
            commitPublicationBatch(batch);
            seedPublicationBatchMemo(batch, collection.memoSeeds);
            await flushRootCommit(db as AppDb, effects, collection, batch);
          }
          return result;
        });
    return batch ? runInPublicationBatch(batch, run) : run();
  };
  Reflect.set(db, "transaction", runTransaction);
  return db;
}

/**
 * After a root commit: the collector's publications in queue order, then the
 * keyed root publications, then the batch finish, as one entry: this commit's
 * publication group, snapshotted at COMMIT. The entry carries the commit's
 * publication gates, so the flush runs it after the gated rows' frames. An
 * enclosing explicit scope takes the effects as committed hand-overs;
 * otherwise they flush now (spawns, drain requests and work started,
 * publications awaited).
 *
 * A publication that re-publishes without a transaction joins this group (the
 * ambient batch) and runs before its marker DELETE. A publication that opens
 * its own root transaction is a commit of its own, with its own group.
 */
async function flushRootCommit(
  db: AppDb,
  effects: CommitEffects | undefined,
  collection: DispatchCollection,
  batch: PublicationBatch,
): Promise<void> {
  const deferred = effects?.publications ?? [];
  const keyed = [...collection.publications].sort(([left], [right]) => left.localeCompare(right));
  const gates = [...collection.publicationGates];
  const publish = async (root: AppDb) => {
    // The group's frames and tails authorize their membership fanouts in one
    // transaction, flushed when this scope closes; the group's finish defers
    // its marker DELETE until that flush succeeds.
    try {
      await withMembershipFanoutBatch(root, async () => {
        await publishGroup(root);
        await finishPublicationBatch(root, batch);
      });
    } catch {
      console.warn("[dispatch] committed publication failed", { stage: "fanout" });
    }
  };
  const publishGroup = async (root: AppDb) => {
    for (const publication of deferred) {
      try {
        await publication.run(root);
      } catch (err) {
        // Keep the recovery marker: this publication may be lost.
        failPublicationBatch(batch);
        console.error(`[post-commit publish] ${publication.label}:`, err);
      }
    }
    for (const [, publishKeyed] of keyed) {
      try {
        await publishKeyed(root);
      } catch {
        failPublicationBatch(batch);
        // The mutation is committed; retrying its receipt cannot repair publication loss.
        // Publication errors can contain provider payloads and query parameters.
        console.warn("[dispatch] committed publication failed", { stage: "postcommit" });
      }
    }
  };
  const hasPublications = deferred.length > 0 || keyed.length > 0;
  if (gates.length > 0) armPublicationGates(gates);
  const committed: CommitEffects = {
    spawns: effects?.spawns ?? [],
    targets: effects?.targets ?? new Set(),
    work: effects?.work ?? [],
    publications: hasPublications
      ? [
          {
            label: "root transaction publications",
            run: (root) => runInPublicationBatch(batch, () => publish(root)),
            ...(gates.length > 0 ? { gates } : {}),
          },
        ]
      : [],
  };
  if (!hasPublications) await finishPublicationBatch(db, batch);
  const left = handOffCommittedEffects(committed);
  if (!hasCommitEffects(left)) return;

  await flushCommitEffects(db, left, {
    awaitStarted: false,
    retainSettledConversationRevive: false,
  });
}

/** True when this transaction collected due-now demand for the runtime. */
export function hasImmediateDispatchDemand(
  tx: AppDbOrTx,
  runtimeId: string,
  lane: SchedulerWakeupLane = "normal",
): boolean {
  return collectionFor(tx)?.demands.get(dispatchKey(runtimeId, lane))?.immediate === true;
}

export function hasDispatchCollection(tx: AppDbOrTx): boolean {
  return Boolean(collectionFor(tx));
}

const exhaustionCommitChecks = new WeakMap<AppDbOrTx, () => void>();

/** Limit reconciliation through the final statement, including dispatch preparation. */
export function guardExhaustionCommit(tx: AppDbOrTx, check: () => void) {
  exhaustionCommitChecks.set(tx, check);
}
