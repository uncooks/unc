import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Process-global state of the commit-effects collector and the per-agent drain
 * lanes. The native server and the Next.js bundle load separate copies of the
 * modules that use it; both must queue into the same collector and serialize
 * on the same lane, so every store lives on one `globalThis` entry.
 *
 * Stores and states are created lazily by their owning modules, which keeps
 * the types here free of imports.
 */
export interface CommitCollectorRegistry {
  stores: Map<string, AsyncLocalStorage<object>>;
  /** Module state such as the drain lanes, keyed by owner. */
  states: Map<string, object>;
  /** The agent whose drain pass the current async context runs inside. */
  activePass: AsyncLocalStorage<number>;
}

const registryKey = Symbol.for("unc.commitCollector");
const globalRegistry = globalThis as typeof globalThis & {
  [registryKey]?: CommitCollectorRegistry;
};

export const commitCollectorRegistry: CommitCollectorRegistry = (globalRegistry[registryKey] ??= {
  stores: new Map(),
  states: new Map(),
  activePass: new AsyncLocalStorage<number>(),
});

/** One named `AsyncLocalStorage`, shared by every module copy. */
export function sharedStore<T extends object>(name: string): AsyncLocalStorage<T> {
  let store = commitCollectorRegistry.stores.get(name);
  if (store === undefined) {
    store = new AsyncLocalStorage<object>();
    commitCollectorRegistry.stores.set(name, store);
  }
  return store as AsyncLocalStorage<T>;
}

/** One named state object, created once and shared by every module copy. */
export function sharedState<T extends object>(name: string, init: () => T): T {
  let state = commitCollectorRegistry.states.get(name);
  if (state === undefined) {
    state = init();
    commitCollectorRegistry.states.set(name, state);
  }
  return state as T;
}

/** Run `fn` outside any drain pass, so detached work never counts as part of one. */
export function outsideDrainPass<T>(fn: () => T): T {
  const activePass = commitCollectorRegistry.activePass;
  return activePass.getStore() === undefined ? fn() : activePass.exit(fn);
}
