import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import type { AppDb } from "@/server/db/client";
import { runInBackground } from "@/server/engine/background";
import { sharedStore } from "@/server/engine/commit-collector-registry";
import type { ArmedAgentSpawnRepair } from "@/server/engine/spawn-repair";

/**
 * The commit-effects collector.
 *
 * Every root transaction (`withDispatchCollection`) and every explicit scope
 * (`withDeferredSpawnDispatch`: the MCP fences, `add_worker`, the fork loop,
 * runtime receipts, chat) runs its body inside one collector. Producers register
 * their post-commit demand here instead of acting before the commit:
 * - armed spawn claims (`deferArmedSpawn`): converting one and sending
 *   `SpawnAgent` takes `runtimes FOR NO KEY UPDATE` after the task row, the
 *   inverse of every runtime-signal transaction;
 * - pending-input drain targets (`deferPendingInputDrain`);
 * - background work on the root handle (`runAfterCommit`, `deferAfterCommit`);
 * - UI/task publications (`deferPublication`): a frame sent before commit
 *   announces rows a rollback can take back;
 * - discard hooks (`onCollectorDiscard`), run when the work they guard rolls back.
 *
 * After commit the owner flushes once (`flushCommitEffects`), by priority
 * rather than by waiting on ACKs: spawns, one single-flight drain request per
 * agent, background work, then publications. A commit's publications form one
 * group with one recovery marker, registered by its writer inside the
 * transaction; a gated group waits for its admitted row's frame first. A root transaction that commits
 * inside an explicit scope hands its effects to that scope instead, marked
 * committed so a later throw in the scope keeps them. A rollback or failed
 * savepoint discards what it queued. Without an active collector the helpers
 * act immediately.
 *
 * The stores are process-global (`sharedStore`) so the native server and the
 * Next.js bundle, which load separate copies of this module, share one
 * collector.
 */
export const deferredArmedSpawns = sharedStore<ArmedAgentSpawnRepair[]>("armedSpawns");
export const deferredPendingInputTargets = sharedStore<Set<number>>("pendingInputTargets");

/** Background work that reads or writes through the root handle once the fence commits. */
export interface DeferredPostCommitWork {
  label: string;
  run: (db: AppDb) => Promise<void>;
}
export const deferredPostCommitWork = sharedStore<DeferredPostCommitWork[]>("postCommitWork");

/** A UI/task publication re-run on the root handle once the fence commits. */
export interface DeferredPublication {
  label: string;
  run: (db: AppDb) => Promise<void>;
  /** Handed over by a committed root transaction: a later throw keeps it. */
  committed?: boolean;
  /** Row gates this commit's publication group waits on (`replica/publication-gate.ts`). */
  gates?: readonly string[];
}

/** Effects a committed root transaction handed to the surrounding scope. */
export interface CommittedEffects {
  spawns: ArmedAgentSpawnRepair[];
  targets: Set<number>;
  work: DeferredPostCommitWork[];
}

/**
 * Publications queued by one collector. `open` turns false before the flush
 * runs the entries, so an entry that re-runs its publisher, or a late
 * continuation that still sees this store, publishes immediately.
 *
 * `kind` tells a root transaction that commits inside the body whether to hand
 * its effects over (`scope`) or flush them itself (`root`: an independent
 * transaction on another connection must not hand committed work to a
 * transaction that can still roll back). Stores without a kind are partial
 * captures (tests) and receive what they capture.
 */
export interface DeferredPublicationStore {
  open: boolean;
  entries: DeferredPublication[];
  kind?: "scope" | "root";
  committed?: CommittedEffects;
}
export const deferredPublications = sharedStore<DeferredPublicationStore>("publications");

interface CollectorDiscards {
  hooks: (() => void)[];
}
const deferredDiscards = sharedStore<CollectorDiscards>("discards");

/** Everything one collector gathered, as handed to `flushCommitEffects`. */
export interface CommitEffects {
  spawns: ArmedAgentSpawnRepair[];
  targets: Set<number>;
  work: DeferredPostCommitWork[];
  publications: DeferredPublication[];
}

/** Run `fn` with no collector store active, so the helpers act immediately. */
export function outsideCommitCollector<T>(fn: () => T): T {
  if (
    deferredArmedSpawns.getStore() === undefined &&
    deferredPendingInputTargets.getStore() === undefined &&
    deferredPostCommitWork.getStore() === undefined &&
    deferredPublications.getStore() === undefined &&
    deferredDiscards.getStore() === undefined
  ) {
    return fn();
  }
  return deferredDiscards.exit(() =>
    deferredPublications.exit(() =>
      deferredPostCommitWork.exit(() =>
        deferredPendingInputTargets.exit(() => deferredArmedSpawns.exit(fn)),
      ),
    ),
  );
}

/** True while a collector (root transaction or explicit scope) is active. */
export function hasCommitCollector(): boolean {
  return deferredArmedSpawns.getStore() !== undefined;
}

/**
 * Run `fn` inside a fresh collector. On success the returned effects are what
 * the body queued (committed hand-overs first). On a throw everything the body
 * queued is discarded, except hand-overs from committed root transactions,
 * which are returned with the error.
 */
export async function collectCommitEffects<T>(
  kind: "scope" | "root",
  fn: () => Promise<T>,
): Promise<
  | { ok: true; value: T; effects: CommitEffects }
  | { ok: false; rethrow: () => never; effects: CommitEffects }
> {
  const spawns: ArmedAgentSpawnRepair[] = [];
  const targets = new Set<number>();
  const work: DeferredPostCommitWork[] = [];
  const committed: CommittedEffects = { spawns: [], targets: new Set(), work: [] };
  const publications: DeferredPublicationStore = { open: true, entries: [], kind, committed };
  const discards: CollectorDiscards = { hooks: [] };
  const run = () =>
    deferredDiscards.run(discards, () =>
      deferredPublications.run(publications, () =>
        deferredPostCommitWork.run(work, () =>
          deferredPendingInputTargets.run(targets, () => deferredArmedSpawns.run(spawns, fn)),
        ),
      ),
    );
  try {
    const value = await run();
    publications.open = false;
    return {
      ok: true,
      value,
      effects: {
        spawns: [...committed.spawns, ...spawns],
        targets: new Set([...committed.targets, ...targets]),
        work: [...committed.work, ...work],
        publications: publications.entries,
      },
    };
  } catch (error) {
    publications.open = false;
    runDiscards(discards, 0);
    return {
      ok: false,
      rethrow: () => {
        throw error;
      },
      effects: {
        spawns: committed.spawns,
        targets: committed.targets,
        work: committed.work,
        publications: publications.entries.filter((entry) => entry.committed === true),
      },
    };
  }
}

function runDiscards(discards: CollectorDiscards, mark: number): void {
  const dropped = discards.hooks.splice(mark);
  for (const hook of dropped.reverse()) {
    try {
      hook();
    } catch (error) {
      console.error("[post-commit discard]", error);
    }
  }
}

/** Whether a collector gathered anything to flush. */
export function hasCommitEffects(effects: CommitEffects): boolean {
  return (
    effects.spawns.length > 0 ||
    effects.targets.size > 0 ||
    effects.work.length > 0 ||
    effects.publications.length > 0
  );
}

/**
 * Hand the effects of a committed root transaction to the collector of the
 * current context, and return what nothing captured: the caller flushes that.
 * A `root` collector captures nothing, since it can still roll back.
 */
export function handOffCommittedEffects(effects: CommitEffects): CommitEffects {
  const publicationStore = deferredPublications.getStore();
  if (publicationStore?.kind === "root") return effects;
  const bucket = publicationStore?.committed;
  const left: CommitEffects = { spawns: [], targets: new Set(), work: [], publications: [] };
  const spawnStore = bucket?.spawns ?? deferredArmedSpawns.getStore();
  if (spawnStore) spawnStore.push(...effects.spawns);
  else left.spawns = effects.spawns;
  const targetStore = bucket?.targets ?? deferredPendingInputTargets.getStore();
  if (targetStore) for (const agentId of effects.targets) targetStore.add(agentId);
  else left.targets = effects.targets;
  const workStore = bucket?.work ?? deferredPostCommitWork.getStore();
  if (workStore) workStore.push(...effects.work);
  else left.work = effects.work;
  if (publicationStore?.open === true) {
    for (const entry of effects.publications) {
      publicationStore.entries.push({ ...entry, committed: true });
    }
  } else {
    left.publications = effects.publications;
  }
  return left;
}

/**
 * Register `hook` to run if the work queued so far by the active collector is
 * discarded (root rollback, failed savepoint, throwing scope). Returns false
 * when no collector is active.
 */
export function onCollectorDiscard(hook: () => void): boolean {
  const discards = deferredDiscards.getStore();
  if (discards === undefined) return false;
  discards.hooks.push(hook);
  return true;
}

/**
 * Queue a publication for the post-commit flush, which passes `run` the root
 * handle. Returns false when no open store is active, in which case the caller
 * publishes now.
 */
export function deferPublication(label: string, run: (db: AppDb) => Promise<void>): boolean {
  const store = deferredPublications.getStore();
  if (store === undefined || !store.open) return false;
  store.entries.push({ label, run });
  return true;
}

/**
 * Run `run` in the background once the surrounding collector commits, on the
 * root handle. A handle the fence passed into a tool body is its transaction,
 * and a background closure that keeps it outlives the commit: its next query
 * lands on a released client, and `db.transaction` there issues a savepoint
 * Postgres refuses with 25P01. Without an active collector `db` is already a
 * root handle, so the work starts now.
 */
export function runAfterCommit(db: AppDb, label: string, run: (db: AppDb) => Promise<void>): void {
  const backgroundRun = withoutAdmission(run);
  const store = deferredPostCommitWork.getStore();
  if (store === undefined) {
    runInBackground(label, () => backgroundRun(db));
    return;
  }
  store.push({ label, run: backgroundRun });
}

/**
 * Post-commit work runs outside the scheduler pass that queued it.
 */
function withoutAdmission(run: (db: AppDb) => Promise<void>): (root: AppDb) => Promise<void> {
  return async (root) => {
    await run(withoutSchedulerAdmission(root));
  };
}

/**
 * Queue `run` for the surrounding collector's post-commit flush. Returns false
 * when no collector is active, in which case nothing is queued.
 */
export function deferAfterCommit(label: string, run: (db: AppDb) => Promise<void>): boolean {
  const store = deferredPostCommitWork.getStore();
  if (store === undefined) return false;
  store.push({ label, run: withoutAdmission(run) });
  return true;
}

/**
 * Queue a claim for the post-commit flush. Returns false when no collector is
 * active, in which case the caller performs the work itself.
 */
export function deferArmedSpawn(claim: ArmedAgentSpawnRepair): boolean {
  const store = deferredArmedSpawns.getStore();
  if (store === undefined) return false;
  store.push(claim);
  return true;
}

/** Queue one target for a post-commit drain request. */
export function deferPendingInputDrain(agentId: number): boolean {
  const store = deferredPendingInputTargets.getStore();
  if (store === undefined) return false;
  store.add(agentId);
  return true;
}

/**
 * Run `fn` so that work it queues is dropped again when it throws. A worker
 * savepoint that rolls back has also rolled back the effect row it armed; the
 * flush must not publish or dispatch a claim for a row that no longer exists.
 * Hand-overs from root transactions that committed meanwhile survive.
 */
export async function withDeferredSpawnScope<T>(fn: () => Promise<T>): Promise<T> {
  const spawns = deferredArmedSpawns.getStore();
  const spawnMark = spawns?.length ?? 0;
  const targets = deferredPendingInputTargets.getStore();
  const targetMark = targets === undefined ? undefined : new Set(targets);
  const work = deferredPostCommitWork.getStore();
  const workMark = work?.length ?? 0;
  const publications = deferredPublications.getStore();
  const publicationMark = publications?.entries.length ?? 0;
  const discards = deferredDiscards.getStore();
  const discardMark = discards?.hooks.length ?? 0;
  try {
    return await fn();
  } catch (error) {
    if (spawns !== undefined) spawns.length = Math.min(spawns.length, spawnMark);
    if (work !== undefined) work.length = Math.min(work.length, workMark);
    if (publications?.open === true) {
      const later = publications.entries.splice(publicationMark);
      publications.entries.push(...later.filter((entry) => entry.committed === true));
    }
    if (targets !== undefined && targetMark !== undefined) {
      targets.clear();
      for (const agentId of targetMark) targets.add(agentId);
    }
    if (discards !== undefined) runDiscards(discards, Math.min(discardMark, discards.hooks.length));
    throw error;
  }
}
