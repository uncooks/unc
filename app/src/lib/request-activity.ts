import type { QueryClient } from "@tanstack/react-query";

/** Tracks the combined request state for one QueryClient. */
export class RequestActivity {
  private queries = new Set<object>();
  private mutations = new Set<object>();
  private knownQueries = new WeakSet<object>();
  private knownMutations = new WeakSet<object>();
  private listeners = new Set<() => void>();
  private stops: (() => void)[] = [];
  private queued = false;
  private emitted = false;

  constructor(private client: QueryClient) {
    this.seed();
  }

  private seed() {
    const queries = this.client.getQueryCache().getAll();
    const mutations = this.client.getMutationCache().getAll();
    this.knownQueries = new WeakSet(queries);
    this.knownMutations = new WeakSet(mutations);
    this.queries = new Set<object>(
      queries.filter((query) => query.state.fetchStatus === "fetching"),
    );
    this.mutations = new Set<object>(
      mutations.filter((mutation) => mutation.state.status === "pending"),
    );
    this.emitted = this.getSnapshot();
  }

  getSnapshot = () => this.queries.size + this.mutations.size > 0;

  private update<T>(set: Set<T>, item: T, active: boolean) {
    const before = this.getSnapshot();
    if (active) set.add(item);
    else set.delete(item);
    if (before === this.getSnapshot() || this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      const busy = this.getSnapshot();
      if (busy === this.emitted) return;
      this.emitted = busy;
      for (const listener of this.listeners) listener();
    });
  }

  subscribe = (listener: () => void) => {
    if (this.listeners.size === 0) {
      this.seed();
      this.stops = [
        this.client.getQueryCache().subscribe((event) => {
          if (event.type !== "added" && event.type !== "updated" && event.type !== "removed")
            return;
          if (event.type === "added") this.knownQueries.add(event.query);
          if (event.type === "removed") this.knownQueries.delete(event.query);
          if (event.type === "updated" && !this.knownQueries.has(event.query)) return;
          this.update(
            this.queries,
            event.query,
            event.type !== "removed" && event.query.state.fetchStatus === "fetching",
          );
        }),
        this.client.getMutationCache().subscribe((event) => {
          if (event.type !== "added" && event.type !== "updated" && event.type !== "removed")
            return;
          if (event.type === "added") this.knownMutations.add(event.mutation);
          if (event.type === "removed") this.knownMutations.delete(event.mutation);
          if (event.type === "updated" && !this.knownMutations.has(event.mutation)) return;
          this.update(
            this.mutations,
            event.mutation,
            event.type !== "removed" && event.mutation.state.status === "pending",
          );
        }),
      ];
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        for (const stop of this.stops) stop();
        this.stops = [];
        this.queries.clear();
        this.mutations.clear();
      }
    };
  };
}

const stores = new WeakMap<QueryClient, RequestActivity>();
export function getRequestActivity(client: QueryClient): RequestActivity {
  let store = stores.get(client);
  if (!store) {
    store = new RequestActivity(client);
    stores.set(client, store);
  }
  return store;
}
