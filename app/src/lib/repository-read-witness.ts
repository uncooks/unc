"use client";

import {
  hashKey,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { onClientCacheReset } from "@/lib/client-cache/generation";
import { subscribeWhileAlive } from "@/lib/owned-subscription";
import { readRepositorySignal } from "@/lib/repository-signal-generation";

/**
 * What the query cache proves about each repository read (the task setup,
 * branch checks and file trees), shared by every consumer of one cache:
 * - the repository signal generation each fetch was asked under, recorded
 *   when the cache starts it;
 * - the newest generation a real answer confirms: a non-manual `success` of
 *   a fetch confirms the generation that fetch was asked under, so a request
 *   in flight at a signal confirms only the earlier one;
 * - how many real answers arrived, so a caller can tell an answer from a
 *   canceled read resolving with the cached data.
 * Mounting a reader never certifies anything: only a fetch this witness saw
 * started and answered does. Repository reads are never restored from
 * persistence, so every cached answer is one the witness saw.
 */
const WITNESSED_PATHS = new Set([
  "task.repositorySetup",
  "project.checkBranchExists",
  "project.listRepoFiles",
]);

interface WitnessedRead {
  projectId: string;
  /** The generation the latest started fetch was asked under. */
  asked: number | null;
  /** The newest generation a real answer confirms; -1 before any. */
  confirmed: number;
  /** Real answers seen so far. */
  successes: number;
  /** The card revision a refetch was last requested for. */
  requestedCard: number | null;
}

/** The project a witnessed read's key names, or null for any other query. */
function witnessedProject(queryKey: QueryKey): string | null {
  const [path, rest] = queryKey;
  if (!Array.isArray(path) || !WITNESSED_PATHS.has(path.join("."))) return null;
  const projectId = (
    rest as { input?: { projectId?: string | number | boolean | object | null } } | undefined
  )?.input?.projectId;
  return typeof projectId === "string" ? projectId : null;
}

export class RepositoryReadWitness {
  private reads = new Map<string, WitnessedRead>();
  private listeners = new Set<() => void>();

  constructor(client: QueryClient) {
    client.getQueryCache().subscribe((event) => {
      this.observe(event);
    });
    subscribeWhileAlive(this, onClientCacheReset, (witness) => {
      witness.reads.clear();
      witness.notify();
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The newest signal generation a real answer for `hash` was asked under. */
  confirmedGen(hash: string): number {
    return this.reads.get(hash)?.confirmed ?? -1;
  }

  /** How many real answers for `hash` arrived. */
  successSeq(hash: string): number {
    return this.reads.get(hash)?.successes ?? 0;
  }

  /** The card revision a refetch of `hash` was last requested for. */
  requestedCard(hash: string): number | null {
    return this.reads.get(hash)?.requestedCard ?? null;
  }

  /** Record that `hash` is refetched for `card`; one consumer asks per revision. */
  requestCard(hash: string, projectId: string, card: number) {
    this.record(hash, projectId).requestedCard = card;
  }

  private record(hash: string, projectId: string): WitnessedRead {
    let read = this.reads.get(hash);
    if (!read) {
      read = { projectId, asked: null, confirmed: -1, successes: 0, requestedCard: null };
      this.reads.set(hash, read);
    }
    return read;
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private observe(event: QueryCacheNotifyEvent) {
    if (event.type === "removed") {
      // A query dropped from the cache is read anew when used again.
      if (this.reads.delete(event.query.queryHash)) this.notify();
      return;
    }
    if (event.type !== "updated") return;
    const { action, query } = event;
    if (action.type !== "fetch" && action.type !== "success") return;
    const projectId = witnessedProject(query.queryKey as QueryKey);
    if (projectId === null) return;
    const read = this.record(query.queryHash, projectId);
    if (action.type === "fetch") {
      // A fetch that silently replaces one in flight starts no `fetch`
      // action: it keeps the older generation, which only under-confirms.
      read.asked = readRepositorySignal(projectId);
      return;
    }
    // An answer written by hand was not read: it proves nothing.
    if (action.manual) return;
    read.successes += 1;
    if (read.asked !== null) read.confirmed = Math.max(read.confirmed, read.asked);
    this.notify();
  }
}

const witnesses = new WeakMap<QueryClient, RepositoryReadWitness>();

/** The witness of `client`'s cache, created on first use. */
export function repositoryReadWitness(client: QueryClient): RepositoryReadWitness {
  let witness = witnesses.get(client);
  if (!witness) {
    witness = new RepositoryReadWitness(client);
    witnesses.set(client, witness);
  }
  return witness;
}

/** The query key tRPC gives the repository read at `path` with `input`. */
export function repositoryReadQueryKey(
  path: "task.repositorySetup" | "project.checkBranchExists" | "project.listRepoFiles",
  input: object,
): QueryKey {
  return [path.split("."), { input, type: "query" }];
}

/** The hash a query key is cached under. */
export function repositoryReadHash(queryKey: QueryKey): string {
  return hashKey(queryKey);
}
