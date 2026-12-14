import { InMemoryTaskEntityStore, type TaskEntitySnapshot } from "@/server/task-state/entity-store";

/**
 * `server.ts` (tsx) and the Next route bundle load separate copies of every
 * server module. One store on `globalThis` gives every mutation boundary in the
 * process the same resident pre-images, so a frame published by one copy
 * starts at the version the other copy last published.
 */
const STORE_KEY = Symbol.for("unc.task-entity-store");

const holder = globalThis as typeof globalThis & { [STORE_KEY]?: InMemoryTaskEntityStore };

export function getTaskEntityStore(): InMemoryTaskEntityStore {
  return (holder[STORE_KEY] ??= new InMemoryTaskEntityStore());
}

export function getResidentTaskEntity(taskId: string): TaskEntitySnapshot | null {
  return getTaskEntityStore().get(taskId);
}

export function resetTaskStateStoreForTests(): void {
  getTaskEntityStore().clear();
}
