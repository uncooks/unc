"use client";

import { useCallback, useSyncExternalStore } from "react";
import {
  hashKey,
  CancelledError,
  useQueryClient,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { clientCacheGeneration, onClientCacheReset } from "@/lib/client-cache/generation";
import { subscribeWhileAlive } from "@/lib/owned-subscription";
import {
  readRepositorySignal,
  subscribeRepositorySignal,
} from "@/lib/repository-signal-generation";
import {
  branchCheckEvidence,
  repositoryDataOutcome,
  repositoryErrorCode,
  repositoryErrorOutcome,
  type BranchCheckEvidence,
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

/**
 * What every scoped branch check of one pair says, whichever asked it (the
 * row, Retry or Go). Each dimension follows the latest-asked check carrying
 * it: `exists` expires with grants at a repository signal; `signing` is a
 * veto (the signed-commit error) or a clear (an observed `false`), and only a
 * newer clear lifts a veto. Like a grant, a clear asked before the pair's
 * latest refusal says nothing. `attempt` is the latest-asked check: pending,
 * answered or failed. `failure` is the latest failed check's error until a
 * newer check answers: a recoverable one (a timeout), which changes no
 * dimension, or a refusal, which also holds Go back when `failureBlocks`.
 */
export interface RepositoryPairVerdict {
  exists: boolean | null;
  signing: "veto" | "clear" | null;
  attempt: "pending" | "answered" | "failed" | null;
  failure: string | null;
  failureBlocks: boolean;
}

/** Check refusals that hold Go back, whatever access says since. */
const BLOCKING_CHECK_CODES = new Set(["BAD_REQUEST", "PRECONDITION_FAILED"]);

const UNKNOWN: RepositoryAccess = { state: "unknown", message: null };
const NO_VERDICT: RepositoryPairVerdict = {
  exists: null,
  signing: null,
  attempt: null,
  failure: null,
  failureBlocks: false,
};

interface PairRecord {
  projectId: string;
  /** The latest grant: when it was asked, and under which signal. */
  grant: { ask: number; signal: number } | null;
  /** The latest refusal: when it arrived, and what it said. */
  refusal: { at: number; message: string } | null;
  snapshot: RepositoryAccess;
  existence: { ask: number; signal: number; exists: boolean } | null;
  signing: { ask: number; value: "veto" | "clear" } | null;
  attempt: { ask: number; status: "pending" | "answered" | "failed" } | null;
  failure: { ask: number; message: string; blocks: boolean } | null;
  verdict: RepositoryPairVerdict;
}

interface ReadRecord {
  pair: string;
  projectId: string;
  branch: string;
  scopedPair: RepositoryPair;
  /** Whether this is a branch check, whose answers feed the pair's verdict. */
  check: boolean;
  ask: { seq: number; signal: number; auth: number } | null;
  outcome: { kind: "grant"; ask: number; signal: number } | { kind: "refusal"; at: number } | null;
  /** What this read's latest answer said, and when it was asked. */
  evidence: { ask: number; value: BranchCheckEvidence } | null;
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
): Pick<ReadRecord, "pair" | "projectId" | "branch" | "scopedPair" | "check"> | null {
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
    check: procedure === "checkBranchExists",
  };
}

function verdictOf(record: PairRecord): RepositoryPairVerdict {
  const { existence, signing, refusal } = record;
  return {
    exists: existence && (!refusal || existence.ask > refusal.at) ? existence.exists : null,
    signing: signing?.value ?? null,
    attempt: record.attempt?.status ?? null,
    failure: record.failure?.message ?? null,
    failureBlocks: record.failure?.blocks ?? false,
  };
}

function sameVerdict(a: RepositoryPairVerdict, b: RepositoryPairVerdict) {
  return (
    a.exists === b.exists &&
    a.signing === b.signing &&
    a.attempt === b.attempt &&
    a.failure === b.failure &&
    a.failureBlocks === b.failureBlocks
  );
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
    subscribeWhileAlive(this, subscribeRepositorySignal, (ledger) => {
      ledger.expireGrants();
    });
    subscribeWhileAlive(this, onClientCacheReset, (ledger) => {
      ledger.pairs.clear();
      ledger.reads.clear();
      ledger.notify();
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

  /** What every scoped branch check of the pair `key` names says, now; a stable snapshot. */
  verdict(key: string): RepositoryPairVerdict {
    return this.pairs.get(key)?.verdict ?? NO_VERDICT;
  }

  /** What the scoped read of `procedure` with `input` last answered about its pair. */
  evidence(procedure: RepositoryReadProcedure, input: object): BranchCheckEvidence | null {
    return this.reads.get(hashKey(readQueryKey(procedure, input)))?.evidence?.value ?? null;
  }

  /**
   * Whether a newer-asked check of the same pair answered otherwise on a
   * dimension this read's own answer carries.
   */
  superseded(procedure: RepositoryReadProcedure, input: object): boolean {
    const read = this.reads.get(hashKey(readQueryKey(procedure, input)));
    const evidence = read?.evidence;
    if (!read || !evidence) return false;
    const pair = this.pairs.get(read.pair);
    if (!pair) return false;
    const { exists, signing } = evidence.value;
    return (
      (exists !== undefined &&
        pair.existence !== null &&
        pair.existence.ask > evidence.ask &&
        pair.existence.exists !== exists) ||
      (signing !== undefined &&
        pair.signing !== null &&
        pair.signing.ask > evidence.ask &&
        pair.signing.value !== signing)
    );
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
      record = {
        projectId,
        grant: null,
        refusal: null,
        snapshot: UNKNOWN,
        existence: null,
        signing: null,
        attempt: null,
        failure: null,
        verdict: NO_VERDICT,
      };
      this.pairs.set(key, record);
    }
    return record;
  }

  /** Recompute a pair's snapshots; true when what they say changed. */
  private settle(record: PairRecord): boolean {
    const verdict = verdictOf(record);
    const verdictChanged = !sameVerdict(verdict, record.verdict);
    if (verdictChanged) record.verdict = verdict;
    const next = accessOf(record);
    if (next.state === record.snapshot.state && next.message === record.snapshot.message)
      return verdictChanged;
    record.snapshot = next;
    return true;
  }

  /** Feed one branch check's answer into its pair's verdict dimensions. */
  private observeCheck(
    pair: PairRecord,
    read: ReadRecord,
    asked: { seq: number; signal: number },
    answer: { data: object | undefined } | { error: Error },
  ) {
    const ask = asked.seq;
    const evidence = branchCheckEvidence(answer, read.scopedPair);
    read.evidence = { ask, value: evidence };
    const current = asked.signal === readRepositorySignal(read.projectId);
    if (evidence.exists !== undefined && current && (!pair.existence || ask > pair.existence.ask))
      pair.existence = { ask, signal: asked.signal, exists: evidence.exists };
    // Restoring contents access cannot clear a signing veto. Only trust a
    // clear asked under the current authority after the latest refusal.
    if (
      evidence.signing !== undefined &&
      current &&
      (evidence.signing === "veto" || !pair.refusal || ask > pair.refusal.at) &&
      (!pair.signing || ask > pair.signing.ask)
    )
      pair.signing = { ask, value: evidence.signing };
    const error = "error" in answer ? answer.error : null;
    const code = error ? repositoryErrorCode(error) : undefined;
    // A policy is the signing dimension; a stale revision reads the setup
    // again on its own.
    const failed = error !== null && evidence.signing === undefined && code !== "CONFLICT";
    if (failed) {
      if (!pair.failure || ask > pair.failure.ask)
        pair.failure = {
          ask,
          message: error.message,
          blocks: code !== undefined && BLOCKING_CHECK_CODES.has(code),
        };
    } else if (pair.failure && ask > pair.failure.ask) pair.failure = null;
    if (pair.attempt?.ask === ask) pair.attempt = { ask, status: failed ? "failed" : "answered" };
  }

  private expireGrants() {
    for (const record of this.pairs.values()) {
      const signal = readRepositorySignal(record.projectId);
      if (record.existence && record.existence.signal < signal) {
        record.existence = null;
        this.settle(record);
      }
      if (!record.grant || record.grant.signal >= signal) continue;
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
        evidence: existing?.evidence ?? null,
        ask: {
          seq: this.seq,
          signal: readRepositorySignal(scoped.projectId),
          auth: clientCacheGeneration(),
        },
      });
      if (scoped.check) {
        const pair = this.record(scoped.pair, scoped.projectId);
        pair.attempt = { ask: this.seq, status: "pending" };
        if (this.settle(pair)) this.notify();
      }
      return;
    }
    const read = this.reads.get(query.queryHash);
    // An answer this ledger did not see asked (restored, set by hand, or
    // asked before a sign-out) says nothing.
    if (!read?.ask || read.ask.auth !== clientCacheGeneration()) return;
    const error = action.type === "error" ? (action.error as Error) : null;
    // A canceled read was replaced or dropped: it answered nothing.
    if (error instanceof CancelledError) return;
    const pair = this.record(read.pair, read.projectId);
    if (read.check)
      this.observeCheck(
        pair,
        read,
        read.ask,
        error ? { error } : { data: answerData(query as Query) },
      );
    const outcome = error
      ? repositoryErrorOutcome(error, read.branch)
      : repositoryDataOutcome(answerData(query as Query), read.scopedPair);
    if (outcome === null) {
      if (action.type === "success") read.outcome = null;
      this.settle(pair);
      this.notify();
      return;
    }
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

/** The verdict of the pair `key` names, re-rendering as the ledger changes. */
export function useRepositoryPairVerdict(key: string | null): RepositoryPairVerdict {
  const client = useQueryClient();
  return useSyncExternalStore(
    useLedgerSubscribe(client),
    () => (key === null ? NO_VERDICT : repositoryAccessLedger(client).verdict(key)),
    () => NO_VERDICT,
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
