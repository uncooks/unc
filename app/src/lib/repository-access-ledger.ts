"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
  hashKey,
  useQueryClient,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { clientCacheGeneration, onClientCacheReset } from "@/lib/client-cache/generation";
import {
  readRepositorySignal,
  subscribeRepositorySignal,
} from "@/lib/repository-signal-generation";
import {
  repositoryDataOutcome,
  repositoryErrorOutcome,
  type RepositoryPair,
} from "@/lib/task-repository-pair";

/**
 * Access to a task's repository pair, adjudicated from every scoped branch
 * check and file tree the query cache runs for it, in the order the cache
 * sees them, before any render:
 * - a refusal counts from when it arrives;
 * - a grant (an answer for the pair, or the signed-commit policy) counts
 *   from when its read was asked, so a read asked before a refusal arrived
 *   never lifts it, whatever order the two are delivered in;
 * - a timeout, a stale card revision, an unexpected failure, a cancel or a
 *   reset says nothing, and leaves the verdict as it was.
 * A repository signal (reconnect, project or project list change) expires
 * the project's grants: a granted pair becomes unknown, a denied one stays
 * denied. Signing out or in forgets everything.
 */
export type RepositoryAccessState = "granted" | "denied" | "unknown";

export interface RepositoryAccess {
  state: RepositoryAccessState;
  /** The refusal's message while denied. */
  message: string | null;
}

/**
 * What one read's own answer is worth now: `usable` is a grant asked after
 * the pair's latest refusal and under the current repository signal;
 * `stale` is a grant that is not; `refused` is a refusal; `none` is no
 * answer this ledger saw asked.
 */
export type RepositoryReadFreshness = "usable" | "stale" | "refused" | "none";

export type RepositoryReadProcedure = "checkBranchExists" | "listRepoFiles";

const UNKNOWN: RepositoryAccess = { state: "unknown", message: null };

interface PairRecord {
  projectId: string;
  /** The latest grant: when it was asked, and under which signal. */
  grant: { ask: number; signal: number } | null;
  /** The latest refusal: when it arrived, and what it said. */
  refusal: { at: number; message: string } | null;
  snapshot: RepositoryAccess;
}

interface ReadRecord {
  pair: string;
  projectId: string;
  branch: string;
  scopedPair: RepositoryPair;
  ask: { seq: number; signal: number; auth: number } | null;
  outcome: { kind: "grant"; ask: number; signal: number } | { kind: "refusal"; at: number } | null;
}

/** One key per task pair: project, task, remote and branch. */
export function repositoryAccessKey(projectId: string, taskId: string, pair: RepositoryPair) {
  return JSON.stringify([projectId, taskId, pair.remoteId, pair.baseBranch]);
}

/** The query key tRPC gives a scoped read of `procedure` with `input`. */
function readQueryKey(procedure: RepositoryReadProcedure, input: object) {
  return [["project", procedure], { input, type: "query" }];
}

/** The input of a scoped read, as its query key carries it. */
interface ScopedInput {
  projectId?: string | number | boolean | object | null;
  branch?: string | number | boolean | object | null;
  ref?: string | number | boolean | object | null;
  scope?: {
    taskId?: string | number | boolean | object | null;
    remoteId?: string | number | boolean | object | null;
  } | null;
}

/** The task pair a scoped read's key names, or null for an unscoped read. */
function scopedRead(
  queryKey: QueryKey,
): Pick<ReadRecord, "pair" | "projectId" | "branch" | "scopedPair"> | null {
  const [path, rest] = queryKey;
  if (!Array.isArray(path) || path.length !== 2 || path[0] !== "project") return null;
  const procedure = path[1] as string;
  if (procedure !== "checkBranchExists" && procedure !== "listRepoFiles") return null;
  const input = (rest as { input?: ScopedInput } | undefined)?.input;
  const scope = input?.scope;
  if (!input || !scope) return null;
  const branch = procedure === "checkBranchExists" ? input.branch : input.ref;
  const { projectId } = input;
  const { taskId, remoteId } = scope;
  if (
    typeof projectId !== "string" ||
    typeof taskId !== "string" ||
    typeof remoteId !== "string" ||
    typeof branch !== "string"
  )
    return null;
  const scopedPair = { remoteId, baseBranch: branch };
  return {
    pair: repositoryAccessKey(projectId, taskId, scopedPair),
    projectId,
    branch,
    scopedPair,
  };
}

function accessOf(record: PairRecord): RepositoryAccess {
  const { grant, refusal } = record;
  if (refusal && (!grant || refusal.at > grant.ask))
    return { state: "denied", message: refusal.message };
  return grant ? { state: "granted", message: null } : UNKNOWN;
}

export class RepositoryAccessLedger {
  private seq = 0;
  private pairs = new Map<string, PairRecord>();
  private reads = new Map<string, ReadRecord>();
  private listeners = new Set<() => void>();

  constructor(client: QueryClient) {
    client.getQueryCache().subscribe((event) => {
      this.observe(event);
    });
    subscribeRepositorySignal(() => {
      this.expireGrants();
    });
    onClientCacheReset(() => {
      this.pairs.clear();
      this.reads.clear();
      this.notify();
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Access to a pair now, by `repositoryAccessKey`; a stable snapshot. */
  pair(key: string): RepositoryAccess {
    return this.pairs.get(key)?.snapshot ?? UNKNOWN;
  }

  /** What the scoped read of `procedure` with `input` answered, now. */
  read(procedure: RepositoryReadProcedure, input: object): RepositoryReadFreshness {
    const record = this.reads.get(hashKey(readQueryKey(procedure, input)));
    const outcome = record?.outcome;
    if (!record || !outcome) return "none";
    if (outcome.kind === "refusal") return "refused";
    const pair = this.pairs.get(record.pair);
    const current = outcome.signal === readRepositorySignal(record.projectId);
    const afterRefusal = !pair?.refusal || outcome.ask > pair.refusal.at;
    return current && afterRefusal ? "usable" : "stale";
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private record(key: string, projectId: string): PairRecord {
    let record = this.pairs.get(key);
    if (!record) {
      record = { projectId, grant: null, refusal: null, snapshot: UNKNOWN };
      this.pairs.set(key, record);
    }
    return record;
  }

  /** Recompute a pair's snapshot; true when what it says changed. */
  private settle(record: PairRecord): boolean {
    const next = accessOf(record);
    if (next.state === record.snapshot.state && next.message === record.snapshot.message)
      return false;
    record.snapshot = next;
    return true;
  }

  private expireGrants() {
    for (const record of this.pairs.values()) {
      if (!record.grant || record.grant.signal >= readRepositorySignal(record.projectId)) continue;
      // A refusal the grant had lifted stays lifted; one still standing stays.
      if (record.snapshot.state === "granted") record.refusal = null;
      record.grant = null;
      this.settle(record);
    }
    // Reads keep their outcomes, which `read` now rates stale: always notify.
    this.notify();
  }

  private observe(event: QueryCacheNotifyEvent) {
    const { query } = event;
    if (event.type === "removed") {
      this.reads.delete(query.queryHash);
      return;
    }
    if (event.type !== "updated") return;
    const { action } = event;
    if (action.type !== "fetch" && action.type !== "success" && action.type !== "error") return;
    // An answer written by hand was not read: it says nothing.
    if (action.type === "success" && action.manual) return;
    const scoped = scopedRead(query.queryKey as QueryKey);
    if (!scoped) return;
    if (action.type === "fetch") {
      const existing = this.reads.get(query.queryHash);
      this.seq += 1;
      this.reads.set(query.queryHash, {
        ...scoped,
        outcome: existing?.outcome ?? null,
        ask: {
          seq: this.seq,
          signal: readRepositorySignal(scoped.projectId),
          auth: clientCacheGeneration(),
        },
      });
      return;
    }
    const read = this.reads.get(query.queryHash);
    // An answer this ledger did not see asked (restored, set by hand, or
    // asked before a sign-out) says nothing.
    if (!read?.ask || read.ask.auth !== clientCacheGeneration()) return;
    const error = action.type === "error" ? (action.error as Error) : null;
    const outcome = error
      ? repositoryErrorOutcome(error, read.branch)
      : repositoryDataOutcome(answerData(query as Query), read.scopedPair);
    if (outcome === null) {
      if (action.type === "success") read.outcome = null;
      this.notify();
      return;
    }
    const pair = this.record(read.pair, read.projectId);
    if (outcome === "grant") {
      read.outcome = { kind: "grant", ask: read.ask.seq, signal: read.ask.signal };
      const current = read.ask.signal === readRepositorySignal(read.projectId);
      if (current && (!pair.grant || read.ask.seq > pair.grant.ask))
        pair.grant = { ask: read.ask.seq, signal: read.ask.signal };
    } else {
      this.seq += 1;
      read.outcome = { kind: "refusal", at: this.seq };
      pair.refusal = { at: this.seq, message: error?.message ?? "" };
    }
    this.settle(pair);
    this.notify();
  }
}

function answerData(query: Query): object | undefined {
  const { data } = query.state;
  return typeof data === "object" && data !== null ? data : undefined;
}

const ledgers = new WeakMap<QueryClient, RepositoryAccessLedger>();

/** The ledger of `client`'s cache, created on first use. */
export function repositoryAccessLedger(client: QueryClient): RepositoryAccessLedger {
  let ledger = ledgers.get(client);
  if (!ledger) {
    ledger = new RepositoryAccessLedger(client);
    ledgers.set(client, ledger);
  }
  return ledger;
}

/** The ledger's subscribe for `client`, created on the client only. */
function useLedgerSubscribe(client: QueryClient) {
  return useCallback(
    (listener: () => void) => repositoryAccessLedger(client).subscribe(listener),
    [client],
  );
}

/** Access to the pair `key` names, re-rendering as the ledger changes. */
export function useRepositoryAccess(key: string | null): RepositoryAccess {
  const client = useQueryClient();
  return useSyncExternalStore(
    useLedgerSubscribe(client),
    () => (key === null ? UNKNOWN : repositoryAccessLedger(client).pair(key)),
    () => UNKNOWN,
  );
}

/** What one scoped read answered, re-rendering as the ledger changes. */
export function useRepositoryReadFreshness(
  procedure: RepositoryReadProcedure,
  input: object | null,
): RepositoryReadFreshness {
  const client = useQueryClient();
  return useSyncExternalStore(
    useLedgerSubscribe(client),
    () => (input === null ? "none" : repositoryAccessLedger(client).read(procedure, input)),
    () => "none",
  );
}
