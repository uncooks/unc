import { eq } from "drizzle-orm";
import { agents } from "@/server/db/schema";
import { hasDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { inheritTaskOwnerAcquisitions } from "@/server/task-state/entry-lock-order";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import type { Tx } from "@/server/task-state/tx";
import { beginParentAcquisition } from "@/server/task-state/entry-lock-order";
import { lockTaskParentRows } from "./goal-child-locks";

const brand = Symbol("goal-child-entry");
export interface GoalChildEntry {
  readonly [brand]: true;
  readonly transaction: Tx;
  readonly childTaskId: string;
  readonly parentTaskId: string;
  readonly locked: Awaited<ReturnType<typeof lockTaskParentRows>>;
}
const entries = new WeakMap<Tx, Map<string, GoalChildEntry>>();
const savepointOpen = new WeakSet<Tx>();
const revoked = new WeakSet<Tx>();
const wrapped = new WeakSet<Tx>();
const ancestors = new WeakMap<GoalChildEntry, GoalChildEntry>();

function trackSavepoints(tx: Tx): void {
  if (wrapped.has(tx)) return;
  wrapped.add(tx);
  const transaction = tx.transaction.bind(tx) as <T>(
    callback: (child: Tx) => Promise<T>,
  ) => Promise<T>;
  // Inheritance happens only here, around the driver's actual child transaction.
  // A pre-savepoint lock receipt survives rollback; child receipts never escape.
  const wrappedTransaction = async <T>(callback: (child: Tx) => Promise<T>): Promise<T> => {
    if (revoked.has(tx) || savepointOpen.has(tx) || !hasDispatchCollection(tx))
      throw new Error("entry transaction is not live");
    savepointOpen.add(tx);
    let child: Tx | undefined;
    try {
      return await transaction(async (savepoint) => {
        child = savepoint;
        inheritTaskOwnerAcquisitions(tx, savepoint);
        const inherited = new Map<string, GoalChildEntry>();
        for (const [id, parent] of entries.get(tx) ?? []) {
          const entry: GoalChildEntry = {
            ...parent,
            transaction: savepoint,
            locked: {
              ...parent.locked,
              prefix: lifecycleTaskPrefixFromLockedRows(
                savepoint,
                { id: parent.parentTaskId },
                { taskId: parent.parentTaskId },
              ),
            },
          };
          ancestors.set(entry, parent);
          inherited.set(id, entry);
        }
        entries.set(savepoint, inherited);
        trackSavepoints(savepoint);
        return callback(savepoint);
      });
    } finally {
      if (child) {
        revoked.add(child);
        entries.delete(child);
      }
      savepointOpen.delete(tx);
    }
  };
  Reflect.set(tx, "transaction", wrappedTransaction);
}

/** Only this acquiring routine mints receipts; already-owned children cannot enter. */
export async function acquireGoalChildEntry(
  tx: Tx,
  childTaskId: string,
  parentTaskId: string | null,
  goalieAgentId: number | null = null,
  options: { noWait?: boolean } = {},
): Promise<GoalChildEntry | undefined> {
  if (parentTaskId === null) return undefined;
  if (!hasDispatchCollection(tx) || revoked.has(tx) || savepointOpen.has(tx))
    throw new Error("entry transaction is not live");
  trackSavepoints(tx);
  const existing = entries.get(tx)?.get(childTaskId);
  if (existing) {
    assertGoalChildEntry(tx, childTaskId, parentTaskId, existing);
    if (goalieAgentId !== null && existing.locked.goalie?.id !== goalieAgentId) {
      if (existing.locked.goalie) throw new Error("entry already owns a different goalie");
      const release = beginParentAcquisition(tx, childTaskId);
      try {
        const [goalie] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, goalieAgentId))
          .for("update", options.noWait ? { noWait: true } : undefined);
        if (!goalie || goalie.taskId !== parentTaskId)
          throw new Error("requested goalie is missing");
        // Extend only while the child is unowned; retain the acquiring receipt identity.
        existing.locked.goalie = goalie;
      } finally {
        release();
      }
    }
    return existing;
  }
  const release = beginParentAcquisition(tx, childTaskId);
  try {
    const locked = await lockTaskParentRows(
      tx,
      { parentTaskId, coordinatorAgentId: goalieAgentId },
      options,
    );
    if (!locked.prefix) throw new Error("goal parent is missing");
    const entry: GoalChildEntry = {
      [brand]: true,
      transaction: tx,
      childTaskId,
      parentTaskId,
      locked,
    };
    let registered = entries.get(tx);
    if (!registered) entries.set(tx, (registered = new Map<string, GoalChildEntry>()));
    registered.set(childTaskId, entry);
    return entry;
  } finally {
    release();
  }
}

export function goalChildEntry(tx: Tx, childTaskId: string): GoalChildEntry | undefined {
  return entries.get(tx)?.get(childTaskId);
}

/** Verification never acquires a lock and cannot adopt a caller-asserted prefix. */
export function assertGoalChildEntry(
  tx: Tx,
  childTaskId: string,
  parentTaskId: string | null,
  entry: GoalChildEntry | undefined = goalChildEntry(tx, childTaskId),
): void {
  if (parentTaskId === null && !entry) return;
  if (
    !hasDispatchCollection(tx) ||
    revoked.has(tx) ||
    savepointOpen.has(tx) ||
    !entry ||
    entries.get(tx)?.get(childTaskId) !== entry ||
    entry.transaction !== tx ||
    entry.childTaskId !== childTaskId ||
    entry.parentTaskId !== parentTaskId
  )
    throw new Error("missing exact parent-first entry receipt");
}

/** Resolve only a receipt inherited by an actual, currently executing savepoint. */
export function inheritedGoalChildEntry(tx: Tx, ancestor: GoalChildEntry): GoalChildEntry {
  const entry = goalChildEntry(tx, ancestor.childTaskId);
  assertGoalChildEntry(tx, ancestor.childTaskId, ancestor.parentTaskId, entry);
  if (!entry) throw new Error("missing parent-first entry receipt");
  for (let current: GoalChildEntry | undefined = entry; current; current = ancestors.get(current)) {
    if (current === ancestor) return entry;
  }
  throw new Error("entry is not from this transaction lineage");
}

/** Acquire each parent once and issue exact child receipts before any child ownership. */
export async function acquireGoalChildEntries(
  tx: Tx,
  parents: readonly {
    parentTaskId: string;
    goalieAgentId: number | null;
    childTaskIds: string[];
  }[],
): Promise<void> {
  if (!hasDispatchCollection(tx) || revoked.has(tx) || savepointOpen.has(tx))
    throw new Error("entry transaction is not live");
  trackSavepoints(tx);
  for (const parent of [...parents].sort((a, b) => a.parentTaskId.localeCompare(b.parentTaskId))) {
    const releases = parent.childTaskIds.map((id) => beginParentAcquisition(tx, id));
    try {
      const locked = await lockTaskParentRows(tx, {
        parentTaskId: parent.parentTaskId,
        coordinatorAgentId: parent.goalieAgentId,
      });
      if (!locked.prefix) throw new Error("goal parent is missing");
      let registered = entries.get(tx);
      if (!registered) entries.set(tx, (registered = new Map<string, GoalChildEntry>()));
      for (const childTaskId of parent.childTaskIds) {
        if (registered.has(childTaskId)) throw new Error("child entry already acquired");
        registered.set(childTaskId, {
          [brand]: true,
          transaction: tx,
          childTaskId,
          parentTaskId: parent.parentTaskId,
          locked,
        });
      }
    } finally {
      for (const release of releases.reverse()) release();
    }
  }
}
