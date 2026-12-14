import {
  onlineManager,
  partialMatchKey,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { onClientCacheReset } from "@/lib/client-cache/generation";

const PROJECT_LIST_KEY: QueryKey = [["project", "list"]];
const DONE_KEYS: readonly QueryKey[] = [[["task", "countDone"]], [["task", "listDone"]]];

/** True for the queries whose refresh order this gate owns. */
export function isProjectMembershipGatedQuery(queryKey: QueryKey): boolean {
  return partialMatchKey(queryKey, PROJECT_LIST_KEY) || isDoneQuery(queryKey);
}

function isDoneQuery(queryKey: QueryKey): boolean {
  return DONE_KEYS.some((key) => partialMatchKey(queryKey, key));
}

function doneQueryProjectId(queryKey: QueryKey): string | undefined {
  const second = queryKey[1] as { input?: { projectId?: string } } | undefined;
  return second?.input?.projectId;
}

/**
 * Orders per-project Done reads (`task.countDone`, `task.listDone`) behind
 * project membership. A mounted sidebar section of a project that left
 * `project.list` would refetch into `NOT_FOUND`, so Done reads refetch only
 * for projects in a `project.list` result whose fetch started after the
 * latest membership change. Until such a result lands, Done invalidations are
 * owed: one filtered invalidation runs for every owed caller on the next
 * confirming list success. A failed or paused list fetch releases waiting
 * callers and keeps the debt.
 *
 * A paused Done fetch would resume by itself when connectivity returns,
 * before any list refresh, so it is cancelled back to its prior state and
 * owed instead, including one already paused when the gate is installed.
 * Coming back online with debt refreshes membership first.
 */
class ProjectMembershipDoneGate {
  private seq = 0;
  /** Sequence of the latest membership change; only a later list fetch confirms. */
  private markSeq = 0;
  private readonly fetchStarts = new WeakMap<object, number>();
  private owed = false;
  private waiters: (() => void)[] = [];

  constructor(private readonly queryClient: QueryClient) {
    queryClient.getQueryCache().subscribe((event) => {
      const queryKey = event.query.queryKey as QueryKey;
      if (isDoneQuery(queryKey)) {
        if (event.type === "updated" && event.query.state.fetchStatus === "paused")
          this.owePausedDoneRead(event.query as Query);
        return;
      }
      if (!partialMatchKey(queryKey, PROJECT_LIST_KEY)) return;
      if (event.type === "removed") {
        this.release();
        return;
      }
      if (event.type !== "updated") return;
      if (event.action.type === "fetch") this.fetchStarts.set(event.query, ++this.seq);
      this.evaluate();
    });
    // Outgoing-session debt must not invalidate the incoming session's queries.
    onClientCacheReset(() => {
      this.release();
    });
    onlineManager.subscribe((online) => {
      if (online && this.owed) void this.refresh();
    });
    // Sidebar observers can mount, and pause, before the provider installs the gate.
    const pausedDoneReads = queryClient.getQueryCache().findAll({
      predicate: (query) => isDoneQuery(query.queryKey) && query.state.fetchStatus === "paused",
    });
    for (const query of pausedDoneReads) this.owePausedDoneRead(query);
  }

  mark(): Promise<void> {
    this.markSeq = ++this.seq;
    return this.queryClient.invalidateQueries({ queryKey: PROJECT_LIST_KEY, refetchType: "none" });
  }

  invalidateDoneReads(): Promise<void> {
    const list = this.listQuery();
    if (list === undefined) return this.invalidate(undefined);
    const ids = this.confirmedIds(list);
    if (ids !== undefined) return this.owed ? this.run(ids) : this.invalidate(ids);
    this.owed = true;
    if (list.state.fetchStatus !== "fetching") return Promise.resolve();
    return this.wait();
  }

  async refresh(): Promise<void> {
    await this.mark();
    this.owed = true;
    const done = this.wait();
    // A request that pauses mid-flight keeps `refetchQueries` pending until
    // connectivity returns; the pause event releases `done` instead.
    void this.queryClient
      .refetchQueries({ queryKey: PROJECT_LIST_KEY, type: "active" })
      .catch(() => undefined)
      .then(() => {
        this.evaluate();
      });
    await done;
  }

  private owePausedDoneRead(query: Query): void {
    this.owed = true;
    // Cancel outside the cache notification that reported the pause.
    queueMicrotask(() => {
      if (query.state.fetchStatus === "paused") void query.cancel({ revert: true });
    });
  }

  /** The list judging membership; undefined when no list is on screen. */
  private listQuery(): Query | undefined {
    const list = this.queryClient
      .getQueryCache()
      .find({ queryKey: PROJECT_LIST_KEY, exact: false });
    if (list === undefined || list.state.data === undefined || list.getObserversCount() === 0)
      return undefined;
    return list;
  }

  private confirmedIds(list: Query): Set<string> | undefined {
    const { state } = list;
    if (state.status !== "success" || state.isInvalidated || state.fetchStatus !== "idle") return;
    if (this.markSeq > 0 && (this.fetchStarts.get(list) ?? 0) <= this.markSeq) return;
    return new Set((state.data as readonly { id: string }[]).map((project) => project.id));
  }

  private evaluate(): void {
    const list = this.listQuery();
    if (this.owed) {
      if (list === undefined) {
        void this.run(undefined);
        return;
      }
      const ids = this.confirmedIds(list);
      if (ids !== undefined) {
        void this.run(ids);
        return;
      }
    }
    if (list?.state.fetchStatus !== "fetching") this.releaseWaiters();
  }

  private run(ids: Set<string> | undefined): Promise<void> {
    this.owed = false;
    const waiters = this.waiters;
    this.waiters = [];
    return this.invalidate(ids).then(() => {
      for (const resolve of waiters) resolve();
    });
  }

  private invalidate(ids: Set<string> | undefined): Promise<void> {
    const predicate =
      ids === undefined
        ? undefined
        : (query: Query) => {
            const projectId = doneQueryProjectId(query.queryKey);
            return projectId === undefined || ids.has(projectId);
          };
    return Promise.allSettled(
      DONE_KEYS.map((queryKey) => this.queryClient.invalidateQueries({ queryKey, predicate })),
    ).then(() => undefined);
  }

  private wait(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private releaseWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }

  private release(): void {
    this.owed = false;
    this.releaseWaiters();
  }
}

const gates = new WeakMap<QueryClient, ProjectMembershipDoneGate>();

/** Start observing before any Done read can pause; idempotent per QueryClient. */
export function installProjectMembershipDoneGate(queryClient: QueryClient): void {
  gateFor(queryClient);
}

function gateFor(queryClient: QueryClient): ProjectMembershipDoneGate {
  const existing = gates.get(queryClient);
  if (existing) return existing;
  const gate = new ProjectMembershipDoneGate(queryClient);
  gates.set(queryClient, gate);
  return gate;
}

/** Project membership changed: hold Done reads until a later `project.list` fetch lands. */
export function markProjectMembershipChanged(queryClient: QueryClient): Promise<void> {
  return gateFor(queryClient).mark();
}

/**
 * Refetch Done reads of listed projects only. Owed while membership is
 * unconfirmed; resolves once they ran or the pending list fetch ended unconfirmed.
 */
export function invalidateListedProjectDoneReads(queryClient: QueryClient): Promise<void> {
  return gateFor(queryClient).invalidateDoneReads();
}

/** Refetch `project.list` first, then the Done reads of projects it still lists. */
export function refreshProjectMembershipThenDoneReads(queryClient: QueryClient): Promise<void> {
  return gateFor(queryClient).refresh();
}
