"use client";

import type { QueryCacheNotifyEvent, QueryClient } from "@tanstack/react-query";
import { retryRepositoryRead } from "@/lib/task-repository-pair";

interface Opening {
  /** The tree the opening began on. */
  hash: string;
  /** It began with no cached answer for that tree. */
  cold: boolean;
  /** Its first read of that tree was sent. */
  coldSent: boolean;
  /** Its single recovery request was sent. */
  recoverySent: boolean;
}

/**
 * The scoped file tree requests one opening of `#` may send, checked before
 * any is sent:
 * - an opening that began with no cached answer for its tree sends its first
 *   read of that tree with transient retries, as any first read;
 * - every other read in the opening (a manual recovery of an outdated tree,
 *   or the query's own read after a reset, invalidation or re-enable on a new
 *   key) shares one request, sent without retries;
 * - once spent, nothing more is sent until `#` opens again.
 * A read sent keeps its retry policy until it settles, even if `#` closes
 * first. Requests are counted from the cache's `fetch` actions for the tree
 * the picker reads; nothing is sent while a tree read is in flight, so no
 * refetch replaces one uncounted.
 */
export class RepositoryTreeBudget {
  private opening: Opening | null = null;
  /** The tree the picker reads now. */
  private tree: string | null = null;
  /** The policy each tree read in flight was sent under. */
  private inFlight = new Map<string, "cold" | "recovery">();

  constructor(private readonly client: QueryClient) {}

  /** Follow the cache's tree reads; returns the unsubscribe. */
  observe(): () => void {
    return this.client.getQueryCache().subscribe((event) => {
      this.onEvent(event);
    });
  }

  /**
   * The picker reads the tree `hash` (null for none), `#` open or not. The
   * first call with `#` open starts an opening on the tree it reads then;
   * a call with `#` closed ends it.
   */
  sync(hash: string | null, open: boolean) {
    this.tree = hash;
    if (!open) this.opening = null;
    else if (!this.opening && hash !== null)
      this.opening = {
        hash,
        cold: this.client.getQueryCache().get(hash)?.state.data === undefined,
        coldSent: false,
        recoverySent: false,
      };
  }

  /** The `enabled` and `retry` options of the query reading the tree `hash`. */
  queryOptions(hash: string, open: boolean) {
    return {
      enabled: (query: { queryHash: string }) => open && this.mayRead(query.queryHash),
      retry: (failures: number, error: object) => this.retries(hash, failures, error),
    };
  }

  /** Read an outdated tree again, if the opening's budget allows. */
  recover(hash: string, refetch: () => Promise<object>) {
    if (this.mayRead(hash)) void refetch();
  }

  /**
   * Whether a read of `hash` may be sent now. Before the opening is recorded
   * (its first render), it may: a new opening has its whole budget.
   */
  mayRead(hash: string): boolean {
    if ((this.client.getQueryCache().get(hash)?.state.fetchStatus ?? "idle") !== "idle")
      return false;
    const opening = this.opening;
    if (!opening) return true;
    return this.coldRead(opening, hash) || !opening.recoverySent;
  }

  /** Whether the failed read of `hash` retries: only an opening's cold read does. */
  retries(hash: string, failures: number, error: object): boolean {
    return this.inFlight.get(hash) === "cold" && retryRepositoryRead(failures, error);
  }

  private coldRead(opening: Opening, hash: string) {
    return opening.cold && !opening.coldSent && hash === opening.hash;
  }

  private onEvent(event: QueryCacheNotifyEvent) {
    if (event.type !== "updated") return;
    const { action } = event;
    const { query } = event;
    if (action.type !== "fetch") {
      if (query.state.fetchStatus === "idle") this.inFlight.delete(query.queryHash);
      return;
    }
    if (query.queryHash !== this.tree) return;
    const opening = this.opening;
    const kind = opening && this.coldRead(opening, query.queryHash) ? "cold" : "recovery";
    if (opening) {
      if (kind === "cold") opening.coldSent = true;
      else opening.recoverySent = true;
    }
    this.inFlight.set(query.queryHash, kind);
  }
}
