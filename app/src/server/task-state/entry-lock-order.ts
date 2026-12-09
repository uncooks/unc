import type { Tx } from "./tx";

/** In-memory chronology at task-owner acquisition seams; never probes PostgreSQL. */
const owned = new WeakMap<Tx, Set<string>>();
const acquiring = new WeakMap<Tx, Set<string>>();

export function markTaskOwnerAcquisition(tx: Tx, taskId: string): void {
  if (acquiring.get(tx)?.has(taskId)) throw new Error("parent acquisition is still in progress");
  let tasks = owned.get(tx);
  if (!tasks) owned.set(tx, (tasks = new Set()));
  tasks.add(taskId);
}

export function beginParentAcquisition(tx: Tx, childTaskId: string): () => void {
  if (owned.get(tx)?.has(childTaskId) || acquiring.get(tx)?.has(childTaskId))
    throw new Error("parent acquisition must precede child ownership");
  let tasks = acquiring.get(tx);
  if (!tasks) acquiring.set(tx, (tasks = new Set()));
  tasks.add(childTaskId);
  return () => tasks.delete(childTaskId);
}

/** Called only at an actual child-savepoint callback, before handing it to writers. */
export function inheritTaskOwnerAcquisitions(parent: Tx, child: Tx): void {
  let stages = owned.get(parent);
  if (!stages) owned.set(parent, (stages = new Set()));
  // Ownership chronology is conservative across rollback; it is not a row cache.
  // Inheritance can only add stages, never erase ownership already recorded.
  for (const taskId of owned.get(child) ?? []) stages.add(taskId);
  owned.set(child, stages);
  let pending = acquiring.get(parent);
  if (!pending) acquiring.set(parent, (pending = new Set()));
  for (const taskId of acquiring.get(child) ?? []) pending.add(taskId);
  acquiring.set(child, pending);
}
