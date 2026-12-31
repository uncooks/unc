import { resolveFileLinkUrl } from "@/lib/repo-blob-url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import superjson from "superjson";
import type { EffectCallback } from "react";
import type { WsChannelOptions } from "@/lib/ws-channel";
import { WS_KEEPALIVE_FRAME } from "@/server/ws-heartbeat";
import type { UserSignal } from "@/lib/user-event-wire";
import {
  hashKey,
  onlineManager,
  QueryClient,
  QueryObserver,
  type QueryKey,
} from "@tanstack/react-query";
import { createTRPCQueryUtils, getQueryKey } from "@trpc/react-query";
import { createTRPCClient, TRPCClientError } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import type { AppRouter } from "@/server/trpc/router";
import { trpc } from "@/components/providers";
import { formatConnectionLabel, REMOTE_NO_CREDENTIAL_MESSAGE } from "@/lib/connection-label";
import {
  addRemote,
  readCurrentProject,
  readMoveDestination,
  setDefaultRemote,
  watchRetirement,
  type ProjectRemote,
  type RemoteTarget,
} from "@/lib/project-remote-writes";
import {
  defaultRepositoryPair,
  repositoryAccessProblem,
  savedRepositoryPair,
  type RepositorySetup,
} from "@/lib/task-repository-pair";
import { catchUpRepositoryReads, UserUiEventsProvider } from "@/contexts/user-ui-events";
import { useApplyTaskEntityFrame } from "@/hooks/use-apply-task-entity-frame";
import { existingTaskSliceFreshness } from "@/lib/task-slice-freshness";
import { startHistoricalBranchOpen } from "@/lib/historical-branch-open";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { readRepositorySignal } from "@/lib/repository-signal-generation";
import {
  uploadLinkCurrent,
  uploadRevision,
  uploadViewerKeyHash,
} from "@/lib/upload-link-authority";
import { RepositoryTreeBudget } from "@/lib/repository-tree-budget";
import { getSyncStatus, registerSyncSource } from "@/lib/sync-status";
import { ConnectionEdge } from "@/components/connection-edge";
import { renderToStaticMarkup } from "react-dom/server";
import { taskEntityFixture } from "../helpers/task-entity";
import {
  getTaskSliceInvalidationCoalescer,
  SLICE_INVALIDATION_DEBOUNCE_MS,
} from "@/lib/task-slice-invalidation-coalescer";
import {
  REPLAY_COMPLETE_FALLBACK_MS,
  useTaskUiEvents,
  type TaskVisitReplay,
} from "@/hooks/use-task-ui-events";
import { rememberTaskEvents, resetTaskEventCache } from "@/lib/task-event-cache";
import {
  UI_REPLAY_COMPLETE,
  UI_WIRE_CAPABILITY_PARAMS,
  uiWsMessageSchema,
} from "@/lib/ui-event-wire";

interface JournalRow {
  eventId: string;
  value: string;
}
/** What a mocked `useState` slot can hold. */
type StateValue = object | string | number | boolean | null | undefined;
const mocks = vi.hoisted(() => ({
  effects: [] as EffectCallback[],
  options: null as WsChannelOptions<WebSocket> | null,
  send: vi.fn<(frame: string) => void>(),
  reconnect: vi.fn(),
  dispose: vi.fn(),
  lastFrame: vi.fn(() => Date.now()),
  readyState: 1,
  policyClose: vi.fn(),
  queryClient: vi.fn<() => QueryClient>(),
  taskEntities: vi.fn<() => TaskEntityCache>(),
  utils: vi.fn(),
  appendTaskEvents: vi.fn(
    (_taskId: string, rows: JournalRow[], scope: { incarnation: string }): Promise<void> => {
      if (scope.incarnation !== mocks.journal.incarnation)
        return Promise.reject(new Error("journal replaced"));
      mocks.journal.rows.push(...rows);
      return Promise.resolve();
    },
  ),
  /** In-memory stand-in for one task's IndexedDB journal. */
  journal: {
    persists: true,
    incarnation: "inc-0",
    resumeAfter: null as string | null,
    rows: [] as JournalRow[],
  },
  openJournalSnapshot: vi.fn(() =>
    Promise.resolve({
      incarnation: mocks.journal.incarnation,
      resumeAfter: mocks.journal.resumeAfter,
      rows: [...mocks.journal.rows].sort((a, b) => (a.eventId < b.eventId ? -1 : 1)),
    }),
  ),
  commitTaskReplay: vi.fn(
    (
      _taskId: string,
      rows: JournalRow[],
      scope: { incarnation: string; previous: string | null; next: string },
    ): Promise<boolean> => {
      const journal = mocks.journal;
      if (scope.incarnation !== journal.incarnation || journal.resumeAfter !== scope.previous)
        return Promise.resolve(false);
      journal.rows.push(...rows);
      journal.resumeAfter =
        scope.previous !== null && scope.previous > scope.next ? scope.previous : scope.next;
      return Promise.resolve(true);
    },
  ),
  resetJournalIncarnation: vi.fn((_taskId: string, expected: string): Promise<string | null> => {
    if (expected !== mocks.journal.incarnation) return Promise.resolve(null);
    mocks.journal.incarnation = `${expected}+`;
    mocks.journal.rows = [];
    mocks.journal.resumeAfter = null;
    return Promise.resolve(mocks.journal.incarnation);
  }),
  /** `useState` slots in call order; a re-render resets `stateIndex` and reuses them. */
  states: [] as { value: StateValue }[],
  stateIndex: 0,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: EffectCallback) => {
    mocks.effects.push(effect);
  },
  useRef: <T>(current: T) => ({ current }),
  useState: <T extends StateValue>(initial: T | (() => T)) => {
    const index = mocks.stateIndex++;
    const slot = (mocks.states[index] ??= {
      value: typeof initial === "function" ? (initial as () => T)() : initial,
    });
    const set = (next: T | ((current: T) => T)) => {
      slot.value = typeof next === "function" ? (next as (current: T) => T)(slot.value as T) : next;
    };
    return [slot.value as T, set];
  },
  useMemo: <T>(make: () => T) => make(),
  useSyncExternalStore: <T>(_subscribe: () => void, snapshot: () => T) => snapshot(),
  useCallback: <T>(callback: T) => callback,
}));
vi.mock("@/lib/ws-channel", () => ({
  createWsChannel: (options: WsChannelOptions<WebSocket>) => {
    mocks.options = options;
    const socket = {
      get readyState() {
        return mocks.readyState;
      },
      send: mocks.send,
    };
    return {
      start: vi.fn(),
      forceReconnect: mocks.reconnect,
      dispose: mocks.dispose,
      lastFrameAt: mocks.lastFrame,
      socket: () => socket,
    };
  },
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: mocks.queryClient,
}));
vi.mock("@/components/providers", async () => {
  const { createTRPCReact } = await import("@trpc/react-query");
  return {
    trpc: new Proxy(createTRPCReact<AppRouter>(), {
      get(target, key) {
        return key === "useUtils" ? mocks.utils : target[key as keyof typeof target];
      },
    }),
  };
});
vi.mock("@/contexts/task-entity-cache", () => ({ useTaskEntityCache: mocks.taskEntities }));
vi.mock("@/contexts/notices", () => ({ useNoticesSink: () => vi.fn() }));
vi.mock("@/contexts/notification-cards", () => ({ useNotificationCardsSink: () => vi.fn() }));
vi.mock("@/lib/client-db/db", async (original) => ({
  ...(await original<typeof import("@/lib/client-db/db")>()),
  appendTaskEvents: mocks.appendTaskEvents,
  commitTaskReplay: mocks.commitTaskReplay,
  openJournalSnapshot: mocks.openJournalSnapshot,
  resetJournalIncarnation: mocks.resetJournalIncarnation,
  journalPersistenceAvailable: () => mocks.journal.persists,
}));
vi.mock("@/lib/auth-redirect", () => ({ handlePolicyClose: mocks.policyClose }));

import { resetClientCacheGeneration } from "@/lib/client-cache/generation";
import { useUserUiEvents } from "@/hooks/use-user-ui-events";
import { must } from "../helpers/assert";

let cleanups: ReturnType<EffectCallback>[];
class VisibilityDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = "hidden";
}
let document: VisibilityDocument;
beforeEach(() => {
  vi.useFakeTimers();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  mocks.effects = [];
  mocks.states = [];
  mocks.stateIndex = 0;
  mocks.journal = { persists: true, incarnation: "inc-0", resumeAfter: null, rows: [] };
  mocks.lastFrame.mockImplementation(() => Date.now());
  document = new VisibilityDocument();
  vi.stubGlobal("document", document);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { location: { protocol: "https:", host: "unc.test" } }),
  );
  vi.stubGlobal("WebSocket", { CONNECTING: 0, OPEN: 1 });
  mocks.readyState = WebSocket.OPEN;
  cleanups = [];
});
afterEach(() => {
  for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
  vi.unstubAllGlobals();
  resetTaskEventCache();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});
function SocketHarness() {
  const dispatch = vi.fn();
  const resync = vi.fn();
  const recover = vi.fn(() => Promise.resolve());
  useUserUiEvents(dispatch, true, resync, recover);
  cleanups = mocks.effects.map((effect) => effect());
  const options = must(mocks.options, "socket options");
  const send = (signal: UserSignal) => {
    options.onMessage(JSON.stringify(signal));
  };
  const visible = () => {
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  };
  return { dispatch, resync, recover, options, send, visible };
}

/** Recovery passes start after their `whenOnline` wait settles. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("user socket visibility catch-up", () => {
  it("coalesces compatibility cards and list signals, then recovers on a healthy socket", async () => {
    const f = SocketHarness();
    for (let i = 0; i < 1000; i++) {
      f.send({ type: "taskCardChanged", projectId: "p", taskId: "t", card: null });
      f.send({ type: "taskListChanged", projectId: "p" });
    }
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.resync).not.toHaveBeenCalled();
    f.visible();
    await settle();
    expect(f.recover).toHaveBeenCalledExactlyOnceWith({ projectId: "p", taskId: "t" });
    expect(f.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "taskListChanged", projectId: "p" });
    expect(f.resync).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    f.visible();
    await settle();
    expect(f.recover).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.resync).not.toHaveBeenCalled();
  });

  it("routes entity frames to the shared coalescer even while hidden", () => {
    const f = SocketHarness();
    const frame: UserSignal = {
      type: "TaskEntityChanged",
      taskId: "t",
      projectId: "p",
      fromVersion: 1,
      toVersion: 2,
      entity: { title: "new" },
      lazySlices: ["plans"],
      actions: [],
    };
    f.send(frame);
    expect(f.dispatch).toHaveBeenCalledExactlyOnceWith(frame);
  });

  it("defers hidden reconnect resync and scopes malformed-frame recovery", async () => {
    const f = SocketHarness();
    f.options.onOpen?.(false);
    f.options.onOpen?.(false);
    f.options.onMessage(
      JSON.stringify({ type: "TaskEntityChanged", projectId: "p", taskId: "t", entity: "bad" }),
    );
    expect(f.resync).not.toHaveBeenCalled();
    expect(f.recover).not.toHaveBeenCalled();
    f.visible();
    await settle();
    expect(f.resync).toHaveBeenCalledOnce();
    expect(f.recover).toHaveBeenCalledExactlyOnceWith({ projectId: "p", taskId: "t" });
  });

  it("leaves hidden list notices for reconnect catch-up when returning mid-handshake", () => {
    const f = SocketHarness();
    f.send({ type: "taskListChanged", projectId: "p" });
    f.options.onDisconnect(null);
    mocks.readyState = WebSocket.CONNECTING;
    f.options.onConnecting?.(false);
    f.visible();
    expect(mocks.reconnect).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.resync).not.toHaveBeenCalled();
    mocks.readyState = WebSocket.OPEN;
    f.options.onOpen?.(false);
    expect(f.resync).toHaveBeenCalledOnce();
    f.visible();
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.resync).toHaveBeenCalledOnce();
  });

  it("uses reconnect-open resync when the socket is silent and retains policy-close handling", () => {
    const f = SocketHarness();
    f.send({ type: "taskListChanged", projectId: "p" });
    mocks.lastFrame.mockReturnValue(0);
    f.visible();
    expect(mocks.reconnect).toHaveBeenCalledOnce();
    expect(f.resync).not.toHaveBeenCalled();
    f.options.onOpen?.(false);
    expect(f.resync).toHaveBeenCalledOnce();
    expect(f.options.onDisconnect(1008)).toBe(30_000);
    expect(mocks.policyClose).toHaveBeenCalledOnce();
  });

  it("clears deferred work and ignores stale ingress after auth reset", () => {
    const f = SocketHarness();
    f.send({ type: "taskCardChanged", projectId: "p", taskId: "t", card: null });
    f.send({ type: "taskListChanged", projectId: "p" });
    resetClientCacheGeneration();
    f.visible();
    f.send({ type: "taskListChanged", projectId: "p" });
    expect(f.recover).not.toHaveBeenCalled();
    expect(f.resync).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it("drops deferred recoveries and visibility listeners on unmount", () => {
    const f = SocketHarness();
    f.send({ type: "taskCardChanged", projectId: "p", taskId: "t", card: null });
    for (const cleanup of cleanups.splice(0)) if (typeof cleanup === "function") cleanup();
    f.visible();
    expect(f.recover).not.toHaveBeenCalled();
    expect(mocks.dispose).toHaveBeenCalledOnce();
  });
});

describe("connection edge during visibility catch-up", () => {
  const scope = { projectId: "p-1", taskId: "t" };
  function providerHarness(
    projectRead?: () => Promise<string>,
    workflowRead?: () => Promise<string[]>,
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const entity = taskEntityFixture(scope.taskId, { version: 3 });
    const cache = new TaskEntityCache();
    cache.hydrateEntity(scope.taskId, entity);
    const failedSearch = vi.fn();
    const setDefault = vi.fn();
    const entityAt = (version: number) => ({ ...entity, version });
    const fetchedEntity = vi.fn(() => entityAt(4));
    const client = createTRPCClient<AppRouter>({
      links: [
        () =>
          ({ op }) =>
            observable((observer) => {
              const destinationRead =
                op.path === "project.get"
                  ? projectRead
                  : op.path === "workflow.list"
                    ? workflowRead
                    : null;
              if (destinationRead) {
                void destinationRead().then(
                  (data) => {
                    observer.next({ result: { data } });
                    observer.complete();
                  },
                  (error: Error) => {
                    observer.error(TRPCClientError.from(error));
                  },
                );
                return;
              }
              if (op.path === "projectRemotes.setDefault" || op.path === "projectRemotes.add") {
                if (op.path === "projectRemotes.setDefault") setDefault(op.input);
                observer.next({ result: { data: { blockers: [], retirement: null } } });
                observer.complete();
                return;
              }
              if (op.path === "search.taskGroups") failedSearch();
              if (op.path !== "task.entity") {
                observer.error(new TRPCClientError<AppRouter>(`Unexpected RPC: ${op.path}`));
                return;
              }
              observer.next({ result: { data: fetchedEntity() } });
              observer.complete();
            }),
      ],
    });
    const utils = createTRPCQueryUtils({ queryClient, client });
    // The unbound helpers provide real tRPC invalidation; the direct query
    // client is part of the provider's bound utils.
    mocks.utils.mockReturnValue({
      ...utils,
      invalidate: (...args: Parameters<typeof utils.invalidate>) => utils.invalidate(...args),
      task: utils.task,
      project: utils.project,
      role: utils.role,
      user: utils.user,
      account: utils.account,
      playbook: utils.playbook,
      loop: utils.loop,
      memory: utils.memory,
      workflow: utils.workflow,
      runtime: utils.runtime,
      directory: utils.directory,
      projectRemotes: utils.projectRemotes,
      client,
    });
    mocks.queryClient.mockReturnValue(queryClient);
    mocks.taskEntities.mockReturnValue(cache);
    UserUiEventsProvider({ children: null });
    cleanups = mocks.effects.map((effect) => effect());
    cleanups.push(() => {
      getTaskSliceInvalidationCoalescer(queryClient).stop();
      queryClient.clear();
    });
    const socket = must(mocks.options, "user socket");
    socket.onOpen?.(true);

    function holdRead(queryKey: QueryKey) {
      const response = Promise.withResolvers<{ viewVersion: number }>();
      const read = vi.fn(() => response.promise);
      const observer = new QueryObserver(queryClient, {
        queryKey,
        initialData: { viewVersion: 3 },
        queryFn: read,
      });
      cleanups.push(observer.subscribe(() => undefined));
      return {
        read,
        release: () => {
          response.resolve({ viewVersion: 4 });
        },
      };
    }
    return {
      holdRead,
      setDefault,
      failedSearch,
      queryClient,
      cache,
      entityAt,
      fetchedEntity,
      version: () => cache.effectiveVersion(scope.taskId),
      send: (frame: UserSignal) => {
        socket.onMessage(JSON.stringify(frame));
      },
      visible: () => {
        document.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      },
    };
  }

  const expectEdge = (status: "live" | "updating" | "disconnected") => {
    expect(renderToStaticMarkup(ConnectionEdge())).toContain(`data-state="${status}"`);
  };

  const draft = (projectId: string) => ({ projectId, isDraft: true, taskId: null });

  it.each(["healthy", "reconnecting"])(
    "replaces a pending first Manager home read on %s tab return and waits for the fresh Tasks step",
    async (connection) => {
      const f = providerHarness();
      const { projectId } = scope;
      const before = Promise.withResolvers<boolean>();
      const after = Promise.withResolvers<boolean>();
      const read = vi.fn(() => after.promise).mockReturnValueOnce(before.promise);
      const home = new QueryObserver(f.queryClient, {
        queryKey: getQueryKey(trpc.project.managerHome, { projectId }, "query"),
        queryFn: read,
      });
      cleanups.push(home.subscribe(() => undefined));
      expect(read).toHaveBeenCalledOnce();
      f.send({ type: "taskListChanged", projectId });
      const socket = must(mocks.options, "user socket");
      if (connection === "reconnecting") {
        socket.onDisconnect(null);
        mocks.readyState = WebSocket.CONNECTING;
        socket.onConnecting?.(false);
      }
      f.visible();
      if (connection === "reconnecting") {
        await settle();
        expect(read).toHaveBeenCalledOnce();
        mocks.readyState = WebSocket.OPEN;
        socket.onOpen?.(false);
      }
      await settle();
      expect(read).toHaveBeenCalledTimes(2);
      before.resolve(false);
      await settle();
      expect(home.getCurrentResult().data).toBeUndefined();
      expectEdge("updating");
      after.resolve(true);
      await settle();
      expect(home.getCurrentResult().data).toBe(true);
      expectEdge("live");
    },
  );

  it("revokes only matching drafts and tracks deferred list reads through search failure", async () => {
    const f = providerHarness();
    f.send({ type: "runtimeChanged" });
    const { projectId } = scope;
    const done = f.holdRead(getQueryKey(trpc.task.listDone, { projectId }, "query"));
    const home = f.holdRead(getQueryKey(trpc.project.managerHome, { projectId }, "query"));
    f.holdRead(getQueryKey(trpc.search.everything, { query: "needle", projectId }, "query"));
    const unaffected = [
      draft("other"),
      { ...scope, isDraft: false },
      { ...scope, projectId: "other", isDraft: false },
      { ...draft(projectId), isDraft: false },
    ];
    const revisions = unaffected.map(uploadRevision);
    const issued = uploadRevision();
    f.send({ type: "taskListChanged", projectId });
    expect(uploadRevision()).toBe(issued);
    expect(uploadLinkCurrent(draft(projectId), issued)).toBe(false);
    expect(done.read).not.toHaveBeenCalled();
    f.visible();
    await settle();
    expect(f.failedSearch).toHaveBeenCalledOnce();
    expect(done.read).toHaveBeenCalledOnce();
    expectEdge("updating");
    done.release();
    await settle();
    expect(home.read).toHaveBeenCalledOnce();
    expectEdge("updating");
    home.release();
    await settle();
    expectEdge("live");
    f.visible();
    expectEdge("live");
    expect(unaffected.map(uploadRevision)).toEqual(revisions);
    expect(done.read).toHaveBeenCalledOnce();
  });

  it("keeps amber on tab return until a hidden validation-effort frame's taskMetaSlice lands", async () => {
    const f = providerHarness();
    const { read, release } = f.holdRead(getQueryKey(trpc.task.taskMetaSlice, scope, "query"));
    f.send({
      type: "TaskEntityChanged",
      ...scope,
      fromVersion: 3,
      toVersion: 4,
      entity: {},
      lazySlices: ["taskMeta"],
      actions: [],
    });
    expect(f.version()).toBe(3);
    expectEdge("live");
    f.visible();
    expectEdge("updating");
    await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(f.version()).toBe(4);
    expect(read).toHaveBeenCalledOnce();
    expectEdge("updating");
    release();
    await settle();
    expectEdge("live");

    const liveRead = Promise.withResolvers<{ viewVersion: number }>();
    read.mockImplementation(() => liveRead.promise);
    f.send({
      type: "TaskEntityChanged",
      ...scope,
      fromVersion: 4,
      toVersion: 5,
      entity: {},
      lazySlices: ["taskMeta"],
      actions: [],
    });
    await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expectEdge("live");
    liveRead.resolve({ viewVersion: 5 });
    await settle();
  });

  it("keeps amber across deferred taskCardChanged recovery and the downstream actions read", async () => {
    const f = providerHarness();
    const { read, release } = f.holdRead(getQueryKey(trpc.task.actions, scope, "query"));
    f.send({ type: "taskCardChanged", ...scope, card: null });
    expect(f.fetchedEntity).not.toHaveBeenCalled();
    expectEdge("live");
    f.visible();
    expectEdge("updating");
    await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(f.fetchedEntity).toHaveBeenCalledOnce();
    expect(f.version()).toBe(4);
    expect(read).toHaveBeenCalledOnce();
    expectEdge("updating");
    release();
    await settle();
    expectEdge("live");
  });

  it.each(["queued", "in flight"] as const)(
    "tracks a %s projectChanged batch on tab return until project.get lands",
    async (state) => {
      const f = providerHarness();
      const { read, release } = f.holdRead(
        getQueryKey(trpc.project.get, { id: scope.projectId }, "query"),
      );
      const list = f.holdRead(
        getQueryKey(trpc.playbook.listForProject, { projectId: scope.projectId }, "query"),
      );
      f.send({ type: "projectChanged", projectId: scope.projectId, slug: "renamed" });
      if (state === "in flight") await vi.advanceTimersByTimeAsync(200);
      expect(list.read).toHaveBeenCalledTimes(state === "queued" ? 0 : 1);
      expect(read).toHaveBeenCalledOnce();
      expectEdge("live");
      f.visible();
      expect(list.read).toHaveBeenCalledOnce();
      list.release();
      expect(read).toHaveBeenCalledOnce();
      expectEdge("updating");
      release();
      await vi.advanceTimersByTimeAsync(200);
      expectEdge("live");
      expect(read).toHaveBeenCalledOnce();
    },
  );

  it.each(["projectChanged", "local settlement"])(
    "cannot publish ready A from a cold project.get after %s while B is held",
    async (source) => {
      const f = providerHarness();
      const key = getQueryKey(trpc.project.get, { id: scope.projectId }, "query");
      const a = Promise.withResolvers<{ ready: boolean }>();
      const b = Promise.withResolvers<{ ready: boolean }>();
      const read = vi.fn(() => b.promise).mockReturnValueOnce(a.promise);
      const observer = new QueryObserver(f.queryClient, { queryKey: key, queryFn: read });
      const seen: boolean[] = [];
      cleanups.push(
        observer.subscribe((result) => {
          if (result.data) seen.push(result.data.ready);
        }),
      );
      expect(read).toHaveBeenCalledOnce();
      if (source === "projectChanged")
        f.send({ type: "projectChanged", projectId: scope.projectId, slug: "changed" });
      const write =
        source === "local settlement"
          ? setDefaultRemote(trpc.useUtils(), {
              accountId: "account",
              projectId: scope.projectId,
              remoteId: "B",
              version: "reviewed",
            })
          : null;
      await vi.advanceTimersByTimeAsync(200);
      a.resolve({ ready: true });
      await settle();
      expect(observer.getCurrentResult().data).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(2);
      b.resolve({ ready: false });
      await settle();
      if (write) await expect(write).resolves.toEqual({ kind: "done" });
      expect(seen).toEqual([false]);
    },
  );

  it.each([
    { warm: true, observed: false, fail: false },
    { warm: true, observed: true, fail: false },
    { warm: false, observed: false, fail: false },
    { warm: true, observed: false, fail: true },
    { warm: true, observed: true, fail: true },
  ])(
    "holds the destination across a signal and a local write: %o",
    async ({ warm, observed, fail }) => {
      const first = Promise.withResolvers<string>();
      const middle = Promise.withResolvers<string>();
      const last = Promise.withResolvers<string>();
      const read = vi
        .fn(() => last.promise)
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(middle.promise);
      const f = providerHarness(read);
      const id = scope.projectId;
      const key = getQueryKey(trpc.project.get, { id }, "query");
      if (warm) f.queryClient.setQueryData(key, "cached");
      if (observed) {
        const observer = new QueryObserver(f.queryClient, { queryKey: key, queryFn: read });
        cleanups.push(observer.subscribe(() => undefined));
      }
      const utils = trpc.useUtils();
      const create = vi.fn();
      const failed = vi.fn();
      const decision = readCurrentProject(utils, f.queryClient, id).then(create, failed);
      await settle();
      expect(read).toHaveBeenCalledOnce();
      f.send({ type: "projectChanged", projectId: id, slug: "changed" });
      await vi.advanceTimersByTimeAsync(200);
      expect(read).toHaveBeenCalledTimes(2);
      first.resolve("superseded");
      await settle();
      expect(create).not.toHaveBeenCalled();
      const write = setDefaultRemote(utils, {
        projectId: id,
        accountId: "account",
        remoteId: "B",
        version: "v",
      });
      await settle();
      middle.reject(new Error("superseded failure"));
      await settle();
      expect(read).toHaveBeenCalledTimes(3);
      expect(create).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      if (fail) last.reject(new Error("current failure"));
      else last.resolve("current");
      await Promise.all([decision, write]);
      if (fail) {
        expect(create).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: "current failure" }),
        );
      } else {
        expect(create).toHaveBeenCalledExactlyOnceWith("current");
        expect(failed).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["success", "failure", "before flush", "prior error"])(
    "replaces a warm unobserved workflow list mid-drag before deciding the move: %s",
    async (outcome) => {
      const projectId = scope.projectId;
      const previous = Promise.withResolvers<string[]>();
      const current = Promise.withResolvers<string[]>();
      const project = Promise.withResolvers<string>();
      const fetchWorkflows = vi.fn(() => current.promise).mockReturnValueOnce(previous.promise);
      const fetchProject = vi.fn(() => project.promise);
      const f = providerHarness(fetchProject, fetchWorkflows);
      const key = getQueryKey(trpc.workflow.list, { projectId }, "query");
      const warm = ["archived", "remaining"];
      f.queryClient.setQueryData(key, warm);
      if (outcome === "prior error") {
        await expect(
          f.queryClient.query({
            queryKey: key,
            queryFn: () => Promise.reject(new Error("prior failure")),
          }),
        ).rejects.toThrow("prior failure");
        expect(f.queryClient.getQueryData(key)).toEqual(warm);
      }
      const create = vi.fn();
      const refused = vi.fn();
      const decision = readMoveDestination(trpc.useUtils(), f.queryClient, projectId, create).catch(
        refused,
      );
      await settle();
      expect(f.queryClient.getQueryCache().find({ queryKey: key })?.getObserversCount()).toBe(0);
      expect(fetchWorkflows).toHaveBeenCalledOnce();
      f.send({ type: "workflowChanged", projectId });
      if (outcome === "success" || outcome === "failure") await vi.advanceTimersByTimeAsync(200);
      previous.resolve(warm);
      await settle();
      expect(fetchWorkflows).toHaveBeenCalledTimes(2);
      expect(fetchProject).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      if (outcome === "failure") {
        current.reject(new Error("Workflows unavailable"));
        await decision;
        expect(refused).toHaveBeenCalledOnce();
        expect(create).not.toHaveBeenCalled();
        return;
      }
      current.resolve(["remaining"]);
      await settle();
      expect(fetchProject).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
      project.resolve("attached");
      await decision;
      expect(create).toHaveBeenCalledExactlyOnceWith({
        workflows: ["remaining"],
        destinationProject: "attached",
      });
      expect(refused).not.toHaveBeenCalled();
    },
  );

  it.each(["success", "failure"])(
    "discards an invalidated background error while the companion project is held: %s",
    async (outcome) => {
      const projectId = scope.projectId;
      const project = Promise.withResolvers<string>();
      const replacement = Promise.withResolvers<string[]>();
      const workflows = vi
        .fn(() => replacement.promise)
        .mockResolvedValueOnce(["archived", "remaining"]);
      const f = providerHarness(() => project.promise, workflows);
      const key = getQueryKey(trpc.workflow.list, { projectId }, "query");
      const create = vi.fn();
      const refused = vi.fn();
      const decision = readMoveDestination(trpc.useUtils(), f.queryClient, projectId, create).catch(
        refused,
      );
      await settle();
      expect(
        f.queryClient.getQueryState(getQueryKey(trpc.project.get, { id: projectId }, "query"))
          ?.fetchStatus,
      ).toBe("fetching");
      await expect(
        f.queryClient.query({
          queryKey: key,
          queryFn: () => Promise.reject(new Error("background failure")),
        }),
      ).rejects.toThrow("background failure");
      f.send({ type: "workflowChanged", projectId });
      project.resolve("attached");
      await settle();
      expect(workflows).toHaveBeenCalledTimes(2);
      expect(refused).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      if (outcome === "failure") replacement.reject(new Error("current failure"));
      else replacement.resolve(["remaining"]);
      await decision;
      if (outcome === "failure") {
        expect(refused).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ message: "current failure" }),
        );
        expect(create).not.toHaveBeenCalled();
      } else {
        expect(create).toHaveBeenCalledExactlyOnceWith({
          workflows: ["remaining"],
          destinationProject: "attached",
        });
        expect(refused).not.toHaveBeenCalled();
      }
    },
  );

  it("replaces successive default replies before the flush", async () => {
    const id = scope.projectId;
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const third = Promise.withResolvers<string>();
    const read = vi
      .fn(() => third.promise)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const f = providerHarness(read, () => Promise.resolve(["workflow"]));
    f.queryClient.setQueryData(getQueryKey(trpc.project.get, { id }, "query"), "initial");
    const create = vi.fn();
    const decision = readMoveDestination(trpc.useUtils(), f.queryClient, id, create);
    await settle();
    expect(read).toHaveBeenCalledOnce();
    f.send({ type: "projectChanged", projectId: id, slug: "second" });
    first.resolve("superseded");
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    f.send({ type: "projectChanged", projectId: id, slug: "third" });
    second.resolve("also superseded");
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
    expect(create).not.toHaveBeenCalled();
    third.resolve("current");
    await decision;
    expect(create).toHaveBeenCalledExactlyOnceWith({
      workflows: ["workflow"],
      destinationProject: "current",
    });
  });

  it.each(["success", "failure"])(
    "rechecks both move inputs across alternating changes: %s",
    async (outcome) => {
      const projectId = scope.projectId;
      const project = Promise.withResolvers<string>();
      const workflow = Promise.withResolvers<string[]>();
      const readProject = vi
        .fn(() => Promise.resolve("attached"))
        .mockReturnValueOnce(project.promise);
      const readWorkflows = vi
        .fn(() => workflow.promise)
        .mockResolvedValueOnce(["archived", "remaining"]);
      const f = providerHarness(readProject, readWorkflows);
      const create = vi.fn();
      const refused = vi.fn();
      const decision = readMoveDestination(trpc.useUtils(), f.queryClient, projectId, create).catch(
        refused,
      );
      await settle();
      expect(readProject).toHaveBeenCalledOnce();
      f.send({ type: "workflowChanged", projectId });
      await vi.advanceTimersByTimeAsync(200);
      project.resolve("no Git");
      await settle();
      expect(readWorkflows).toHaveBeenCalledTimes(2);
      expect(create).not.toHaveBeenCalled();
      f.send({ type: "projectChanged", projectId, slug: "current" });
      await vi.advanceTimersByTimeAsync(200);
      expect(create).not.toHaveBeenCalled();
      if (outcome === "failure") workflow.reject(new Error("Cannot refresh workflows"));
      else workflow.resolve(["remaining"]);
      await decision;
      if (outcome === "failure") {
        expect(refused).toHaveBeenCalledOnce();
        expect(create).not.toHaveBeenCalled();
      } else {
        expect(create).toHaveBeenCalledExactlyOnceWith({
          workflows: ["remaining"],
          destinationProject: "attached",
        });
        expect(refused).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["workflow.list", "workflow.childConfigs"])(
    "replaces cold %s across an archive even when the warm peer lands first",
    async (cold) => {
      const f = providerHarness();
      const projectId = scope.projectId;
      const before = Promise.withResolvers<string[]>();
      const after = Promise.withResolvers<string[]>();
      const pair = [
        ["workflow.list", getQueryKey(trpc.workflow.list, { projectId }, "query")],
        [
          "workflow.childConfigs",
          getQueryKey(trpc.workflow.childConfigs, { projectId, includeGoal: true }, "query"),
        ],
      ] as const;
      const observers = pair.map(([name, queryKey]) => {
        const read = vi.fn(() => Promise.resolve(["retained"]));
        if (name === cold)
          read.mockReturnValueOnce(before.promise).mockReturnValueOnce(after.promise);
        else f.queryClient.setQueryData(queryKey, ["retained", "archived"]);
        const observer = new QueryObserver(f.queryClient, { queryKey, queryFn: read });
        cleanups.push(observer.subscribe(() => undefined));
        return { name, observer };
      });
      f.send({ type: "workflowChanged", projectId });
      await vi.advanceTimersByTimeAsync(200);
      before.resolve(["retained", "archived"]);
      await settle();
      for (const { name, observer } of observers)
        expect(observer.getCurrentResult().data).toEqual(name === cold ? undefined : ["retained"]);
      after.resolve(["retained"]);
      await settle();
      for (const { observer } of observers)
        expect(observer.getCurrentResult().data).toEqual(["retained"]);
    },
  );

  it.each(["projectChanged", "local settlement"])(
    "replaces cold child, library and coverage reads on %s",
    async (source) => {
      const f = providerHarness();
      const projectId = scope.projectId;
      const owner = { projectId, accountId: "account" };
      const before = Promise.withResolvers<string>();
      const after = Promise.withResolvers<string>();
      const queries = [
        getQueryKey(trpc.workflow.childConfigs, { projectId, includeGoal: true }, "query"),
        getQueryKey(trpc.playbook.listForProject, { projectId }, "query"),
        getQueryKey(
          trpc.projectRemotes.coverage,
          { ...owner, repoUrl: "https://github.com/org/demo" },
          "query",
        ),
        getQueryKey(trpc.projectRemotes.get, owner, "query"),
        getQueryKey(trpc.project.listForAccount, { accountId: owner.accountId }, "query"),
      ].map((queryKey) => {
        const read = vi.fn(() => after.promise).mockReturnValueOnce(before.promise);
        const observer = new QueryObserver(f.queryClient, { queryKey, queryFn: read });
        cleanups.push(observer.subscribe(() => undefined));
        expect(read).toHaveBeenCalledOnce();
        return observer;
      });
      if (source === "projectChanged")
        f.send({ type: "projectChanged", projectId, slug: "changed" });
      const write =
        source === "local settlement"
          ? addRemote(trpc.useUtils(), { ...owner, version: "v1", preview: {} as never })
          : null;
      await vi.advanceTimersByTimeAsync(200);
      before.resolve("no Git");
      await settle();
      for (const query of queries) expect(query.getCurrentResult().data).toBeUndefined();
      after.resolve("attached");
      await settle();
      if (write) await expect(write).resolves.toEqual({ kind: "done" });
      for (const query of queries) expect(query.getCurrentResult().data).toBe("attached");
    },
  );

  it.each([
    { source: "signal", inactive: false, priorError: false },
    { source: "signal", inactive: true, priorError: true },
    { source: "local", inactive: false, priorError: true },
    { source: "local", inactive: true, priorError: false },
  ])(
    "retires unobserved warm default branch reads: %o",
    async ({ source, inactive, priorError }) => {
      const f = providerHarness();
      const projectId = scope.projectId;
      const branch = { projectId, branch: "release" };
      const queryKey = getQueryKey(trpc.project.checkBranchExists, branch, "query");
      const a = Promise.withResolvers<boolean>();
      const b = Promise.withResolvers<boolean>();
      const c = Promise.withResolvers<boolean>();
      const queryFn = vi
        .fn(() => c.promise)
        .mockReturnValueOnce(a.promise)
        .mockReturnValueOnce(b.promise);
      const options = { queryKey, queryFn, staleTime: 10_000, refetchOnMount: true };
      f.queryClient.setQueryData(queryKey, true);
      if (priorError)
        await expect(
          f.queryClient.query({
            queryKey,
            queryFn: () => Promise.reject(new Error("prior failure")),
          }),
        ).rejects.toThrow("prior failure");
      const observer = new QueryObserver(f.queryClient, { ...options, enabled: false });
      if (!inactive) cleanups.push(observer.subscribe(() => undefined));
      const previous = f.queryClient.query({ ...options, staleTime: 0 });
      expect(queryFn).toHaveBeenCalledOnce();
      const signal = () => {
        f.send({ type: "projectChanged", projectId, slug: "current" });
      };
      if (source === "signal") signal();
      else
        await setDefaultRemote(trpc.useUtils(), {
          accountId: "account",
          projectId,
          remoteId: "B",
          version: "reviewed",
        });
      expect(f.queryClient.getQueryState(queryKey)).toMatchObject({
        fetchStatus: "idle",
        isInvalidated: true,
      });
      a.resolve(true);
      await previous;
      await settle();
      expect(f.queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
      if (inactive) cleanups.push(observer.subscribe(() => undefined));
      observer.setOptions({ ...options, enabled: true });
      expect(queryFn).toHaveBeenCalledTimes(2);
      signal();
      expect(queryFn).toHaveBeenCalledTimes(3);
      b.resolve(true);
      await settle();
      expect(observer.getCurrentResult().fetchStatus).toBe("fetching");
      c.reject(new Error("current failure"));
      await settle();
      expect(observer.getCurrentResult()).toMatchObject({ status: "error", fetchStatus: "idle" });
      queryFn.mockResolvedValueOnce(false);
      signal();
      await settle();
      expect(observer.getCurrentResult()).toMatchObject({ status: "success", data: false });
      queryFn.mockResolvedValueOnce(true);
      signal();
      await settle();
      expect(observer.getCurrentResult()).toMatchObject({ status: "success", data: true });
    },
  );

  it("keeps an open task Markdown pair until the next answer replaces or drops both coordinates", async () => {
    const f = providerHarness();
    f.visible();
    interface Meta {
      viewVersion: number;
      repository: { repoUrl: string; defaultBranch: string } | null;
    }
    const next = Promise.withResolvers<Meta>();
    const conflict = Promise.withResolvers<Meta>();
    const read = vi.fn(() => next.promise);
    const observer = new QueryObserver(f.queryClient, {
      queryKey: getQueryKey(trpc.task.taskMetaSlice, scope, "query"),
      initialData: {
        viewVersion: 3,
        repository: { repoUrl: "https://github.com/o/a", defaultBranch: "stable" },
      },
      queryFn: read,
    });
    cleanups.push(observer.subscribe(() => undefined));
    const link = () => {
      const pair = observer.getCurrentResult().data?.repository;
      return pair && resolveFileLinkUrl({ ...pair, path: "file.ts" });
    };
    expect(link()).toBe("https://github.com/o/a/blob/stable/file.ts");
    f.send({
      type: "TaskEntityChanged",
      ...scope,
      fromVersion: 3,
      toVersion: 4,
      entity: {},
      lazySlices: ["taskMeta"],
      actions: [],
    });
    await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(observer.getCurrentResult().isFetching).toBe(true);
    expect(link()).toBe("https://github.com/o/a/blob/stable/file.ts");
    next.resolve({
      viewVersion: 4,
      repository: { repoUrl: "https://github.com/o/b", defaultBranch: "release" },
    });
    await settle();
    expect(link()).toBe("https://github.com/o/b/blob/release/file.ts");
    read.mockReturnValue(conflict.promise);
    f.send({
      type: "projectChanged",
      projectId: scope.projectId,
      slug: "project",
      repositoryConflict: true,
    });
    await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(observer.getCurrentResult().isFetching).toBe(true);
    expect(link()).toBe("https://github.com/o/b/blob/release/file.ts");
    conflict.resolve({ viewVersion: 4, repository: null });
    await settle();
    expect(observer.getCurrentResult().data?.repository).toBeNull();
    expect(link()).toBeNull();
  });

  it("revokes upload links on conflict without running a branch check or file read on a healthy sibling", async () => {
    const f = providerHarness();
    const projectId = scope.projectId;
    const check = f.holdRead(
      getQueryKey(trpc.project.checkBranchExists, { projectId, branch: "main" }, "query"),
    );
    const files = f.holdRead(getQueryKey(trpc.project.listRepoFiles, { projectId }, "query"));
    const setup = f.holdRead(getQueryKey(trpc.task.repositorySetup, scope, "query"));
    const readiness = f.holdRead(getQueryKey(trpc.project.get, { id: projectId }, "query"));
    const links = f.holdRead(getQueryKey(trpc.task.taskMetaSlice, scope, "query"));
    const commits = f.holdRead(getQueryKey(trpc.task.artifactSlice, scope, "query"));
    f.visible();
    f.send({ type: "runtimeChanged" });
    const before = uploadRevision(draft(projectId));
    expect(uploadLinkCurrent(draft(projectId), before)).toBe(true);
    const other = uploadRevision(draft("other-project"));
    const checksBefore = readRepositorySignal(projectId);
    f.send({ type: "projectChanged", projectId, slug: "project", repositoryConflict: true });
    expect(uploadRevision(draft(projectId))).toBeGreaterThan(before);
    expect(uploadLinkCurrent(draft(projectId), before)).toBe(false);
    expect(uploadRevision(draft("other-project"))).toBe(other);
    await vi.advanceTimersByTimeAsync(200);
    expect(setup.read).toHaveBeenCalledOnce();
    expect(readiness.read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(commits.read).toHaveBeenCalledOnce();
    expect(readRepositorySignal(projectId)).toBe(checksBefore);
    expect(check.read).not.toHaveBeenCalled();
    expect(files.read).not.toHaveBeenCalled();
    setup.release();
    readiness.release();
    expect(links.read).toHaveBeenCalledOnce();
    links.release();
    commits.release();
    await settle();
  });

  it("refreshes coverage and branch checks at once and a task's file tree with the project's reset on projectChanged", async () => {
    const f = providerHarness();
    const projectId = scope.projectId;
    const branch = { projectId, branch: "release" };
    const check = f.holdRead(getQueryKey(trpc.project.checkBranchExists, branch, "query"));
    const pinned = f.holdRead(
      getQueryKey(
        trpc.project.listRepoFiles,
        {
          projectId,
          ref: "release",
          scope: { taskId: "task", remoteId: "remote", expectedCardChangeSeq: 1 },
        },
        "query",
      ),
    );
    const coverage = f.holdRead(
      getQueryKey(
        trpc.projectRemotes.coverage,
        { projectId, accountId: "account", repoUrl: "https://github.com/org/repo" },
        "query",
      ),
    );
    f.visible();
    f.send({ type: "projectChanged", projectId, slug: "project" });
    expect(check.read).toHaveBeenCalledOnce();
    expect(pinned.read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    // The reset reads the file tree again, and leaves the branch check to the
    // read the receipt already started.
    expect(check.read).toHaveBeenCalledOnce();
    expect(pinned.read).toHaveBeenCalledOnce();
    expect(coverage.read).toHaveBeenCalledOnce();
    check.release();
    pinned.release();
    coverage.release();
    await settle();
  });

  it("refreshes mounted artifact slices only in the changed project without dropping cached rows", async () => {
    const f = providerHarness();
    const key = getQueryKey(trpc.task.artifactSlice, scope, "query");
    const current = f.holdRead(key);
    const other = f.holdRead(
      getQueryKey(trpc.task.artifactSlice, { ...scope, projectId: "other-project" }, "query"),
    );
    const cached = { viewVersion: 3, artifacts: [{ id: "commit" }], commitCandidates: ["commit"] };
    f.queryClient.setQueryData(key, cached);
    f.visible();
    f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
    expect(f.queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    expect(f.queryClient.getQueryData(key)).toEqual(cached);
    // The signal's own flush adds more slices to the same window.
    await vi.advanceTimersByTimeAsync(200 + SLICE_INVALIDATION_DEBOUNCE_MS);
    expect(current.read).toHaveBeenCalledOnce();
    expect(other.read).not.toHaveBeenCalled();
    current.release();
    await settle();
    expect(f.queryClient.getQueryData(key)).toEqual({ viewVersion: 4 });
  });

  it("waits for subscription across initial connect, watchdog loss and replacement", async () => {
    const f = providerHarness();
    const socket = must(mocks.options, "user socket");
    const reserve = vi.fn(() => ({
      opener: null,
      closed: false,
      document: { URL: "about:blank" } as Document,
      close: vi.fn(),
    }));
    const resolve = vi.fn(() =>
      Promise.resolve("https://github.com/acme/api/commit/" + "a".repeat(40)),
    );
    const navigate = vi.fn();
    const click = () =>
      startHistoricalBranchOpen(
        { ...scope, artifactId: "commit", remoteId: "a", sha: "a".repeat(40) },
        scope.projectId,
        { reserve, resolve, navigate, isCurrent: () => true },
      ).outcome;
    expect(await click()).toBe("stale");
    f.send({ type: "runtimeChanged" });
    const revision = uploadRevision(draft(scope.projectId));
    expect(uploadLinkCurrent(draft(scope.projectId), revision)).toBe(true);
    expect(await click()).toBe("navigated");
    socket.onDisconnect(null);
    expect(uploadLinkCurrent(draft(scope.projectId), revision)).toBe(false);
    expect(await click()).toBe("stale");
    socket.onConnecting?.(false);
    socket.onOpen?.(false);
    socket.onMessage(WS_KEEPALIVE_FRAME);
    expect(await click()).toBe("stale");
    expect(reserve).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
    f.send({ type: "runtimeChanged" });
    expect(uploadLinkCurrent(draft(scope.projectId), revision)).toBe(false);
    expect(uploadLinkCurrent(draft(scope.projectId), uploadRevision(draft(scope.projectId)))).toBe(
      true,
    );
    expect(await click()).toBe("navigated");
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it.each(["projectChanged", "disconnect", "forced reconnect", "reconnect", "hidden reconnect"])(
    "discards a successful commit reply across %s before the artifact read settles",
    async (source) => {
      const f = providerHarness();
      const socket = must(mocks.options, "user socket");
      f.send({ type: "runtimeChanged" });
      if (source !== "hidden reconnect") f.visible();
      await settle();
      const slice = f.holdRead(getQueryKey(trpc.task.artifactSlice, scope, "query"));
      const sha = "a".repeat(40);
      const reply = Promise.withResolvers<string>();
      const navigate = vi.fn();
      const tab = {
        opener: null,
        closed: false,
        document: { URL: "about:blank" } as Document,
        close() {
          this.closed = true;
        },
      };
      const open = startHistoricalBranchOpen(
        { ...scope, artifactId: "commit", remoteId: "a", sha },
        scope.projectId,
        { reserve: () => tab, resolve: () => reply.promise, isCurrent: () => true, navigate },
      );
      try {
        if (source === "projectChanged")
          f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
        else if (source === "disconnect") socket.onDisconnect(1006);
        else if (source === "forced reconnect") socket.onConnecting?.(false);
        else socket.onOpen?.(false);
        const closedImmediately = tab.closed;
        reply.resolve("https://github.com/acme/api/commit/" + sha);
        await expect(open.outcome).resolves.toBe("stale");
        expect(closedImmediately).toBe(true);
        expect(navigate).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200 + SLICE_INVALIDATION_DEBOUNCE_MS);
        if (source === "projectChanged" || source === "reconnect")
          expect(slice.read).toHaveBeenCalledOnce();
        else expect(slice.read).not.toHaveBeenCalled();
      } finally {
        open.cancel();
        slice.release();
        await settle();
      }
    },
  );

  it.each(["projectChanged", "reconnect"])(
    "prevents a remounted drawer from joining a warm artifact read from before retirement on %s",
    async (source) => {
      const f = providerHarness();
      f.visible();
      await settle();
      const queryKey = getQueryKey(trpc.task.artifactSlice, scope, "query");
      const cached = {
        viewVersion: 3,
        artifacts: [{ id: "commit" }],
        commitCandidates: ["commit"],
      };
      const old = Promise.withResolvers<typeof cached>();
      const fresh = Promise.withResolvers<typeof cached>();
      const queryFn = vi.fn(() => fresh.promise).mockReturnValueOnce(old.promise);
      const options = { queryKey, queryFn, refetchOnMount: "always" as const };
      f.queryClient.setQueryData(queryKey, cached);
      const first = new QueryObserver(f.queryClient, options);
      const leave = first.subscribe(() => undefined);
      expect(queryFn).toHaveBeenCalledOnce();
      leave();
      expect(f.queryClient.getQueryState(queryKey)?.fetchStatus).toBe("fetching");

      if (source === "reconnect") must(mocks.options, "user socket").onOpen?.(false);
      else f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
      const drawer = new QueryObserver(f.queryClient, options);
      cleanups.push(drawer.subscribe(() => undefined));
      old.resolve(cached);
      await settle();
      expect(drawer.getCurrentResult()).toMatchObject({
        data: cached,
        isFetchedAfterMount: false,
        fetchStatus: "fetching",
      });
      expect(queryFn).toHaveBeenCalledTimes(2);
      const retired = { ...cached, commitCandidates: [] };
      fresh.resolve(retired);
      await settle();
      expect(drawer.getCurrentResult()).toMatchObject({
        data: retired,
        isFetchedAfterMount: true,
        fetchStatus: "idle",
      });
    },
  );

  describe("slice refetches through the shared batching", () => {
    type Slice = "agentSlice" | "artifactSlice" | "childrenSlice" | "planSlice";
    /** A mounted query whose reads the test answers one by one. */
    function mounted(f: ReturnType<typeof providerHarness>, queryKey: QueryKey) {
      const respond = async (data: object, duration = 0) => {
        await vi.advanceTimersByTimeAsync(duration);
        opens.shift()?.resolve(data);
        await settle();
      };
      const opens: PromiseWithResolvers<object>[] = [];
      const aborts = vi.fn();
      const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
        signal.addEventListener("abort", aborts);
        const open = Promise.withResolvers<object>();
        opens.push(open);
        return open.promise;
      });
      const observer = new QueryObserver(f.queryClient, {
        queryKey,
        queryFn: read,
        staleTime: Infinity,
      });
      cleanups.push(observer.subscribe(() => undefined));
      return {
        read,
        aborts,
        state: () => f.queryClient.getQueryState(queryKey),
        respond,
        answer: (viewVersion: number, duration = 0) => respond({ viewVersion }, duration),
      };
    }
    const slice = (name: Slice, input = scope) => getQueryKey(trpc.task[name], input, "query");
    /** Does not start at the resident version 3, so the page heals to version 4. */
    const gap: UserSignal = {
      type: "TaskEntityChanged",
      ...scope,
      fromVersion: 2,
      toVersion: 4,
      entity: {},
      lazySlices: [],
      actions: [],
    };
    const reconnect = () => {
      must(mocks.options, "user socket").onOpen?.(false);
    };
    async function opened(f: ReturnType<typeof providerHarness>) {
      f.visible();
      await vi.advanceTimersByTimeAsync(1000);
    }
    /** One batch of memory descriptions, as an open transcript holds it. */
    const descriptions = (
      f: ReturnType<typeof providerHarness>,
      seqs: number[],
      projectId = "p1",
    ) => mounted(f, getQueryKey(trpc.memory.descriptionsBySeqs, { projectId, seqs }, "query"));
    const described = (description: string) => [{ seq: 1, description }];
    const flush = () => vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
    /** The hub's first frame on a connection, sent once the socket is registered. */
    const registered = { type: "runtimeChanged" } satisfies UserSignal;

    it("rereads each description batch of a project once when a shared memory changed", async () => {
      const f = providerHarness();
      await opened(f);
      f.send(registered);
      const batches = [descriptions(f, [1, 4]), descriptions(f, [7])];
      const linked = descriptions(f, [1], "p2");
      for (const batch of [...batches, linked]) await batch.respond(described("old"));
      f.send({ type: "memoryChanged", projectId: "p1", taskId: scope.taskId });
      f.send({ type: "projectChanged", projectId: "p1", slug: "unc" });
      await vi.advanceTimersByTimeAsync(6000);
      for (const batch of batches) expect(batch.read).toHaveBeenCalledTimes(1);
      // What an edit in settings publishes before its own response arrives.
      f.send({ type: "projectMemoryChanged", projectId: "p1" });
      f.send({ type: "projectChanged", projectId: "p1", slug: "unc" });
      await flush();
      for (const batch of batches) {
        expect(batch.read).toHaveBeenCalledTimes(2);
        await batch.respond(described("new"));
        expect(batch.state()?.data).toEqual(described("new"));
      }
      await vi.advanceTimersByTimeAsync(6000);
      for (const batch of batches) expect(batch.read).toHaveBeenCalledTimes(2);
      expect(linked.read).toHaveBeenCalledTimes(1);
    });

    it.each(["taskChanges", "taskChangeSummaries"] as const)(
      "follows a slow memory.%s read once for the writes that arrive during it",
      async (name) => {
        const f = providerHarness();
        await opened(f);
        const [own, other] = [scope, { ...scope, taskId: "other" }].map((input) =>
          mounted(f, getQueryKey(trpc.memory[name], input, "query")),
        );
        await must(own, "own").respond({ entries: [] });
        await must(other, "other").respond({ entries: [] });
        const write = () => {
          f.send({ type: "memoryChanged", projectId: scope.projectId, taskId: scope.taskId });
        };
        write();
        await flush();
        const { read, aborts, respond, state } = must(own, "own");
        expect(read).toHaveBeenCalledTimes(2);
        write();
        await vi.advanceTimersByTimeAsync(1000);
        write();
        await respond({ entries: ["older"] }, 1000);
        await vi.advanceTimersByTimeAsync(2000);
        expect(read).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(300);
        expect(read).toHaveBeenCalledTimes(3);
        await respond({ entries: ["newest"] });
        await vi.advanceTimersByTimeAsync(6000);
        expect(state()?.data).toEqual({ entries: ["newest"] });
        expect(read).toHaveBeenCalledTimes(3);
        expect(aborts).not.toHaveBeenCalled();
        expect(must(other, "other").read).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      ["a memory change", { type: "projectMemoryChanged", projectId: "p1" }],
      ["the socket's registration", registered],
    ] satisfies [string, UserSignal][])(
      "follows a first description read once when %s falls into it",
      async (_name, signal) => {
        const f = providerHarness();
        await opened(f);
        if (signal !== registered) f.send(registered);
        const batch = descriptions(f, [1]);
        f.send(signal);
        await vi.advanceTimersByTimeAsync(600);
        expect(batch.read).toHaveBeenCalledTimes(1);
        await batch.respond(described("old"));
        expect(batch.read).toHaveBeenCalledTimes(2);
        await batch.respond(described("new"));
        await vi.advanceTimersByTimeAsync(6000);
        expect(batch.state()?.data).toEqual(described("new"));
        expect(batch.read).toHaveBeenCalledTimes(2);
      },
    );

    it("rereads descriptions once per connection, after the socket is registered", async () => {
      const f = providerHarness();
      await opened(f);
      const batch = descriptions(f, [1]);
      // Edited after the socket opened and before the hub could signal it.
      await batch.respond(described("old"));
      f.send(registered);
      f.send(registered);
      await flush();
      expect(batch.read).toHaveBeenCalledTimes(2);
      await batch.respond(described("new"));
      expect(batch.state()?.data).toEqual(described("new"));
      must(mocks.options, "user socket").onConnecting?.(false);
      reconnect();
      await vi.advanceTimersByTimeAsync(6000);
      expect(batch.read).toHaveBeenCalledTimes(2);
      f.send(registered);
      await flush();
      await batch.respond(described("newer"));
      await vi.advanceTimersByTimeAsync(6000);
      expect(batch.read).toHaveBeenCalledTimes(3);
      expect(batch.state()?.data).toEqual(described("newer"));
    });

    /** The open task page's own socket, on the frame queue the user socket shares. */
    function TaskPageRender(f: ReturnType<typeof providerHarness>) {
      const view = useTaskUiEvents(scope.taskId, "concise", () => Promise.resolve());
      const { applyTaskEntityFrame, healTaskEntity, reachTaskVersion } = useApplyTaskEntityFrame();
      cleanups.push(...mocks.effects.map((effect) => effect()));
      view.setOnTaskEntityFrame(applyTaskEntityFrame);
      view.setOnResync((target) => healTaskEntity(target ?? scope));
      view.setOnReplayVersion((version, heal) => {
        reachTaskVersion(scope, version, heal);
      });
      // A list row keeps the entity resident, as in the open project's sidebar.
      f.cache.hydrateQuery(
        [["task", "list"], { input: { projectId: scope.projectId } }],
        [f.entityAt(3)],
      );
      must(existingTaskSliceFreshness(f.queryClient), "freshness").confirmTask(scope);
    }
    async function taskPage() {
      const f = providerHarness();
      await opened(f);
      mocks.effects = [];
      TaskPageRender(f);
      await settle();
      const socket = must(mocks.options, "task socket");
      socket.url();
      socket.onOpen?.(true);
      const artifacts = mounted(f, slice("artifactSlice"));
      await artifacts.answer(3);
      return {
        ...f,
        artifacts,
        receive: async (...frames: object[]) => {
          for (const frame of frames) socket.onMessage(JSON.stringify(frame));
          await vi.advanceTimersByTimeAsync(16);
        },
      };
    }
    const artifactCreated = {
      type: "EventBatch",
      events: [
        {
          id: "01M00000000000000000000001",
          taskId: scope.taskId,
          agentId: null,
          source: "system",
          createdAt: "2026-11-19T12:00:00.000Z",
          eventType: "ArtifactCreated",
          payload: {
            type: "ArtifactCreated",
            artifactType: "commit",
            title: "commit",
            artifactId: "artifact",
          },
        },
      ],
    };
    /** The change frame of an artifact write, as either socket delivers it. */
    const artifactFrame = {
      type: "TaskEntityChanged",
      ...scope,
      fromVersion: 3,
      toVersion: 4,
      entity: {},
      lazySlices: ["artifacts"],
      actions: [],
    } satisfies UserSignal;

    it.each([
      ["above the page's entity", 4, 1],
      ["equal to it", 3, 0],
      ["below it", 2, 0],
      ["missing", undefined, 0],
    ])(
      "reads the task and its artifacts once for a replay version %s",
      async (_name, version, reads) => {
        const page = await taskPage();
        await page.receive(artifactCreated, { ...UI_REPLAY_COMPLETE, version });
        await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
        expect(page.fetchedEntity).toHaveBeenCalledTimes(reads);
        expect(page.artifacts.read).toHaveBeenCalledTimes(1 + reads);
        await page.artifacts.answer(4);
        await vi.advanceTimersByTimeAsync(6000);
        expect(page.fetchedEntity).toHaveBeenCalledTimes(reads);
        expect(page.artifacts.read).toHaveBeenCalledTimes(1 + reads);
      },
    );

    it("reads no artifacts for a live event and its frame after a response that includes both", async () => {
      const page = await taskPage();
      await page.receive({ ...UI_REPLAY_COMPLETE, version: 3 });
      void page.queryClient.refetchQueries({ queryKey: slice("artifactSlice") });
      await page.artifacts.answer(4);
      expect(page.artifacts.read).toHaveBeenCalledTimes(2);
      page.send(artifactFrame);
      await page.receive(artifactCreated, artifactFrame);
      await vi.advanceTimersByTimeAsync(6000);
      expect(page.version()).toBe(4);
      expect(page.artifacts.read).toHaveBeenCalledTimes(2);
    });

    it("reads artifacts once when the other socket delivered the frame of a held replay", async () => {
      const page = await taskPage();
      page.send(artifactFrame);
      await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
      await page.artifacts.answer(4);
      expect(page.artifacts.read).toHaveBeenCalledTimes(2);
      // The socket dropped its own copy of the frame while the replay ran.
      await page.receive(artifactCreated, { ...UI_REPLAY_COMPLETE, version: 3, resync: true });
      await vi.advanceTimersByTimeAsync(6000);
      expect(page.fetchedEntity).toHaveBeenCalledOnce();
      expect(page.artifacts.read).toHaveBeenCalledTimes(2);
    });

    it("reads the task and its artifacts once when the server could not send a frame", async () => {
      const page = await taskPage();
      await page.receive({ ...UI_REPLAY_COMPLETE, version: 3 });
      page.send(artifactFrame);
      await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
      await page.artifacts.answer(4);
      expect(page.artifacts.read).toHaveBeenCalledTimes(2);
      page.fetchedEntity.mockImplementation(() => page.entityAt(5));
      await page.receive(artifactCreated, { type: "TaskEntityChanged", taskId: scope.taskId });
      await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
      expect(page.fetchedEntity).toHaveBeenCalledOnce();
      expect(page.artifacts.read).toHaveBeenCalledTimes(3);
      await page.artifacts.answer(5);
      await vi.advanceTimersByTimeAsync(6000);
      expect(page.fetchedEntity).toHaveBeenCalledOnce();
      expect(page.artifacts.read).toHaveBeenCalledTimes(3);
    });

    it("refetches after a reconnect right after the window, or after the pause of a slow read", async () => {
      const f = providerHarness();
      await opened(f);
      const fast = mounted(f, slice("planSlice"));
      await fast.answer(3);
      const slow = mounted(f, slice("agentSlice"));
      await slow.answer(3, 2000);
      reconnect();
      expect(fast.state()?.isInvalidated).toBe(true);
      expect(slow.state()?.isInvalidated).toBe(true);
      await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
      expect(fast.read).toHaveBeenCalledTimes(2);
      expect(slow.read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2049 - SLICE_INVALIDATION_DEBOUNCE_MS);
      expect(slow.read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(slow.read).toHaveBeenCalledTimes(2);
    });

    it("reads each slice once when a heal follows the reconnect", async () => {
      const f = providerHarness();
      await opened(f);
      const plan = mounted(f, slice("planSlice"));
      await plan.answer(3);
      reconnect();
      f.send(gap);
      await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
      expect(f.fetchedEntity).toHaveBeenCalled();
      expect(plan.read).toHaveBeenCalledTimes(2);
      await plan.answer(4);
      await vi.advanceTimersByTimeAsync(6000);
      expect(plan.read).toHaveBeenCalledTimes(2);
    });

    it("sends one follow-up for a role change during a running read", async () => {
      const f = providerHarness();
      await opened(f);
      const agents = mounted(f, slice("agentSlice"));
      f.send({ type: "roleChanged", projectId: scope.projectId });
      await vi.advanceTimersByTimeAsync(600);
      expect(agents.state()?.isInvalidated).toBe(true);
      expect(agents.read).toHaveBeenCalledTimes(1);
      expect(agents.aborts).not.toHaveBeenCalled();
      await agents.answer(3);
      expect(agents.read).toHaveBeenCalledTimes(2);
      await agents.answer(3);
      await vi.advanceTimersByTimeAsync(6000);
      expect(agents.read).toHaveBeenCalledTimes(2);
    });

    it("skips slices a heal already read at its version, and rereads the ones without a version", async () => {
      const f = providerHarness();
      await opened(f);
      const plan = mounted(f, slice("planSlice"));
      await plan.answer(4);
      const agents = mounted(f, slice("agentSlice"));
      await agents.answer(3);
      const cards = mounted(f, getQueryKey(trpc.task.findingDecisionCards, scope, "query"));
      await cards.answer(4);
      f.send(gap);
      await vi.advanceTimersByTimeAsync(SLICE_INVALIDATION_DEBOUNCE_MS);
      expect(f.version()).toBe(4);
      expect(plan.read).toHaveBeenCalledTimes(1);
      expect(agents.read).toHaveBeenCalledTimes(2);
      expect(cards.read).toHaveBeenCalledTimes(2);
    });

    it("follows a running child-list read once, without canceling it, and leaves another goal's list out of it", async () => {
      const f = providerHarness();
      await opened(f);
      const own = mounted(f, slice("childrenSlice"));
      const other = mounted(f, slice("childrenSlice", { ...scope, taskId: "goal-a" }));
      await own.answer(3);
      f.send(gap);
      await settle();
      // The heal rereads the idle list at once; the running one waits for its answer.
      expect(own.read).toHaveBeenCalledTimes(2);
      expect(other.read).toHaveBeenCalledTimes(1);
      await own.answer(4);
      await other.answer(3, 500);
      expect(own.read).toHaveBeenCalledTimes(2);
      expect(other.read).toHaveBeenCalledTimes(2);
      await other.answer(3);
      await vi.advanceTimersByTimeAsync(6000);
      expect(own.read).toHaveBeenCalledTimes(2);
      expect(other.read).toHaveBeenCalledTimes(2);
      expect(other.aborts).not.toHaveBeenCalled();
    });
  });

  it("refreshes the open workflow library only for the changed project", async () => {
    const f = providerHarness();
    const library = f.holdRead(
      getQueryKey(trpc.playbook.listForProject, { projectId: scope.projectId }, "query"),
    );
    const otherLibrary = f.holdRead(
      getQueryKey(trpc.playbook.listForProject, { projectId: "other-project" }, "query"),
    );
    f.visible();
    f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
    await vi.advanceTimersByTimeAsync(200);
    expect(library.read).toHaveBeenCalledOnce();
    expect(otherLibrary.read).not.toHaveBeenCalled();
    library.release();
    await settle();
  });

  it.each(["project signals", "socket reopen"])(
    "updates mounted repository settings and task choices through %s",
    async (source) => {
      const f = providerHarness();
      f.visible();
      await settle();
      const { projectId } = scope;
      const account = { accountId: "account" };
      const owner = { ...account, projectId };
      const target = { ...owner, remoteId: "A" };
      const url = { ...account, repoUrl: "https://github.com/org/A" };
      const signal = () => {
        f.send({ type: "projectChanged", projectId, slug: "project" });
      };
      const socket = must(mocks.options, "user socket");
      function mount<T extends object>(queryKey: QueryKey, read: () => T) {
        f.queryClient.setQueryData(queryKey, read());
        const observer = new QueryObserver(f.queryClient, {
          queryKey,
          queryFn: () => Promise.resolve(read()),
        });
        cleanups.push(observer.subscribe(() => undefined));
        return () => must(observer.getCurrentResult().data, "mounted repository answer");
      }

      let primary = "A";
      let ready = true;
      let credential = "token";
      let pendingOnB = false;
      const taskRemotes = () =>
        ["A", "B"].map((id) => ({
          id,
          name: id,
          isDefault: primary === id,
          defaultBranch: id === "A" ? "main" : "trunk",
          ready: id !== "A" || ready,
          problem: null,
          webUrl: "https://github.com/org/" + id,
        }));
      function connection(id: string): NonNullable<ProjectRemote["connection"]> {
        const connected = id !== "A" || ready;
        return {
          ready: connected,
          kind: connected ? "pat" : null,
          integrationId: connected ? (id === "A" ? credential : "other-token") : null,
          label: formatConnectionLabel(connected ? { kind: "pat" } : null),
          problems: connected
            ? []
            : [{ code: "no_credential", message: REMOTE_NO_CREDENTIAL_MESSAGE }],
          warnings: [],
          branchRules: "unchecked",
          sshReady: true,
        };
      }
      const view = () => ({
        projectId,
        defaultRemoteId: primary,
        remotes: ["A", "B"].map((id) => ({
          id,
          isDefault: primary === id,
          state: "attached",
          connection: connection(id),
        })),
      });
      const setup = (pinned: boolean): RepositorySetup => ({
        local: false,
        fixed: false,
        cardChangeSeq: 3,
        identity: {
          kind: "regular",
          deliveryCode: pinned ? "required" : "not_required",
          workflowId: null,
        },
        remoteId: pinned ? "A" : null,
        baseBranch: pinned ? "release" : null,
        remotes: taskRemotes(),
      });
      const list = mount(getQueryKey(trpc.projectRemotes.list, account, "query"), () => [view()]);
      const detail = mount(getQueryKey(trpc.projectRemotes.get, owner, "query"), view);
      const choice = mount(getQueryKey(trpc.task.repositorySetup, scope, "query"), () =>
        setup(false),
      );
      const pin = mount(
        getQueryKey(trpc.task.repositorySetup, { projectId, taskId: "pinned" }, "query"),
        () => setup(true),
      );
      const coverage = mount(
        getQueryKey(trpc.projectRemotes.coverage, { ...url, projectId }, "query"),
        () => connection("A"),
      );
      // An admin's Register control on A does not depend on PAT coverage.
      // A separate registration attempt on B changes the webhook status.
      function webhook(remoteId: string) {
        return mount(
          getQueryKey(trpc.projectRemotes.hookStatus, { ...owner, remoteId }, "query"),
          () => {
            const registrationPending = remoteId === "B" && pendingOnB;
            return {
              canManage: true,
              isSet: false,
              source: null,
              registrationPending,
              canRegister: !registrationPending,
            };
          },
        );
      }
      const hookA = webhook("A");
      const hookB = webhook("B");
      const forge = mount(
        getQueryKey(trpc.projectRemotes.forgeAutomation, target, "query"),
        () => ({ status: { ready } }),
      );
      function expectSettings(id: string) {
        expect(list()[0]?.remotes.find((r) => r.isDefault)?.id).toBe(id);
        expect(detail().defaultRemoteId).toBe(id);
      }
      function expectChoice(id: string) {
        expect(defaultRepositoryPair(choice())?.remoteId).toBe(id);
        expect(savedRepositoryPair(pin())).toEqual({ remoteId: "A", baseBranch: "release" });
      }
      function expectAccess(integrationId: string | null) {
        const allowed = integrationId !== null;
        for (const settings of [list()[0], detail()]) {
          expect(settings?.remotes.find((r) => r.id === "A")?.connection).toMatchObject({
            ready: allowed,
            label: allowed ? "Personal access token (fallback)" : "Not connected",
            kind: allowed ? "pat" : null,
            integrationId,
          });
        }
        expect(coverage()).toMatchObject({ ready: allowed, integrationId });
        expect(repositoryAccessProblem(pin(), pin().remoteId)).toBe(allowed ? null : "not_ready");
        expect(hookA()).toMatchObject({ registrationPending: false, canRegister: true });
        expect(forge().status.ready).toBe(allowed);
      }
      expectSettings("A");
      expectChoice("A");
      expectAccess("token");
      expect(hookB()).toMatchObject({ registrationPending: false, canRegister: true });

      if (source === "project signals") {
        const other = mount(
          getQueryKey(trpc.task.repositorySetup, { projectId: "other", taskId: "other" }, "query"),
          () => setup(false),
        );
        const request = { ...owner, remoteId: "B", version: "v1" };
        f.setDefault.mockImplementation((input: RemoteTarget) => {
          expect(input).toEqual({ ...owner, remoteId: "B", version: "v1" });
          primary = input.remoteId;
        });
        // A different PAT integration takes over coverage. Replacing a token in place keeps its integration ID.
        credential = "replacement";
        await expect(setDefaultRemote(trpc.useUtils(), request)).resolves.toEqual({ kind: "done" });
        expect(f.setDefault).toHaveBeenCalledExactlyOnceWith(request);
        expectSettings("B");
        expect(coverage().integrationId).toBe("replacement");
        expectChoice("A");
        signal();
        await vi.advanceTimersByTimeAsync(200);
        expectChoice("B");
        expectAccess("replacement");
        ready = false;
        signal();
        await vi.advanceTimersByTimeAsync(200);
        expectAccess(null);
        expect(hookB().canRegister).toBe(true);
        pendingOnB = true;
        signal();
        await vi.advanceTimersByTimeAsync(200);
        expect(defaultRepositoryPair(other())?.remoteId).toBe("A");
      } else {
        const integrationId = "token";
        const creation = mount(getQueryKey(trpc.projectRemotes.coverage, url, "query"), () => ({
          ready,
        }));
        const tokens = mount(getQueryKey(trpc.accountGitPat.list, account, "query"), () => [
          { id: integrationId, status: ready ? "verified" : "unhealthy" },
        ]);
        const token = mount(
          getQueryKey(trpc.accountGitPat.get, { ...account, integrationId }, "query"),
          () => ({ grantedProjectIds: ready ? [projectId] : [] }),
        );
        expect(creation().ready).toBe(true);
        expect(tokens()[0]?.status).toBe("verified");
        expect(token().grantedProjectIds).toEqual([projectId]);
        socket.onDisconnect(null);
        pendingOnB = true;
        primary = "B";
        ready = false;
        socket.onOpen?.(false);
        f.send({ type: "taskChanged", ...scope });
        await settle();
        expect(creation().ready).toBe(false);
        expect(tokens()[0]?.status).toBe("unhealthy");
        expect(token().grantedProjectIds).toEqual([]);
      }
      expectSettings("B");
      expectChoice("B");
      expectAccess(null);
      expect(hookB()).toMatchObject({ registrationPending: true, canRegister: false });
    },
  );

  it.each([true, false])(
    "catches up committed grant loss between open and subscription (initial: %s)",
    async (initial) => {
      const f = providerHarness();
      const socket = must(mocks.options, "user socket");
      f.visible();
      if (!initial) {
        f.send({ type: "taskChanged", ...scope });
        socket.onDisconnect(null);
      }
      const accountId = "a";
      let ready = true;
      const keys = [
        getQueryKey(
          trpc.projectRemotes.coverage,
          { accountId, repoUrl: "https://github.com/org/repo" },
          "query",
        ),
        getQueryKey(trpc.accountGitPat.list, { accountId }, "query"),
        getQueryKey(trpc.accountGitPat.get, { accountId, integrationId: "pat" }, "query"),
      ];
      const read = vi.fn(() => Promise.resolve(ready));
      for (const queryKey of keys) {
        const observer = new QueryObserver(f.queryClient, {
          queryKey,
          initialData: true,
          queryFn: read,
        });
        cleanups.push(observer.subscribe(() => undefined));
      }
      if (!initial) socket.onOpen?.(false);
      socket.onMessage(WS_KEEPALIVE_FRAME);
      await settle();
      expect(read).not.toHaveBeenCalled();
      ready = false;
      f.send({ type: "taskChanged", ...scope });
      await settle();
      expect(keys.map((key) => f.queryClient.getQueryData(key))).toEqual([false, false, false]);
      expect(read).toHaveBeenCalledTimes(3);
    },
  );

  it("replaces cold account coverage and matching PAT reads without touching other scopes", async () => {
    const f = providerHarness();
    f.send({ type: "taskChanged", ...scope });
    f.visible();
    const accountId = "a",
      integrationId = "pat";
    const url = { accountId, repoUrl: "https://github.com/org/repo" };
    const before = Promise.withResolvers<string>();
    const observe = (queryKey: QueryKey) => {
      const read = vi.fn(() => Promise.resolve("new")).mockReturnValueOnce(before.promise);
      const observer = new QueryObserver(f.queryClient, { queryKey, queryFn: read });
      cleanups.push(observer.subscribe(() => undefined));
      return () => observer.getCurrentResult().data;
    };
    const creation = observe(getQueryKey(trpc.projectRemotes.coverage, url, "query"));
    const project = observe(
      getQueryKey(trpc.projectRemotes.coverage, { ...url, projectId: "p" }, "query"),
    );
    const other = observe(
      getQueryKey(trpc.projectRemotes.coverage, { ...url, accountId: "b" }, "query"),
    );
    const pat = (id: string) =>
      observe(getQueryKey(trpc.accountGitPat.get, { accountId, integrationId: id }, "query"));
    const token = pat(integrationId),
      sibling = pat("sibling");
    const signal = { type: "repositoryCoverageChanged", accountId } as const;
    f.send(signal);
    await settle();
    expect(creation()).toBe("new");
    expect(token()).toBeUndefined();
    f.send({ ...signal, patId: integrationId });
    await settle();
    before.resolve("old");
    await settle();
    expect([creation(), token(), project(), other(), sibling()]).toEqual([
      "new",
      "new",
      "old",
      "old",
      "old",
    ]);
  });

  it("stales a closed token list without fetching, even with an older response pending", async () => {
    const f = providerHarness();
    f.send({ type: "taskChanged", ...scope });
    f.visible();
    const accountId = "a";
    const queryKey = getQueryKey(trpc.accountGitPat.list, { accountId }, "query");
    const before = Promise.withResolvers<string[]>();
    const read = vi.fn(() => Promise.resolve<string[]>([])).mockReturnValueOnce(before.promise);
    const observer = new QueryObserver(f.queryClient, {
      queryKey,
      initialData: ["old"],
      queryFn: read,
      staleTime: 10000,
      refetchOnMount: true,
    });
    const close = observer.subscribe(() => undefined);
    void observer.refetch();
    close();
    f.send({ type: "repositoryCoverageChanged", accountId, patId: "old" });
    before.resolve(["old"]);
    await settle();
    expect(read).toHaveBeenCalledOnce();
    expect(f.queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    cleanups.push(observer.subscribe(() => undefined));
    await settle();
    expect(observer.getCurrentResult().data).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("refreshes only affected PAT grants through deletion and final removal", async () => {
    const f = providerHarness();
    f.send({ type: "taskChanged", ...scope });
    f.visible();
    const accountId = "a",
      projectId = "p";
    const initialData = {
      grantedProjectIds: [projectId],
      unavailableGrants: [] as { projectId: string }[],
      impact: [],
    };
    const unavailable = {
      ...initialData,
      grantedProjectIds: [],
      unavailableGrants: [{ projectId }],
    };
    const removed = { ...initialData, grantedProjectIds: [] };
    const mount = (account: string, integrationId: string, data: typeof initialData) => {
      const read = vi.fn(() => Promise.resolve(removed)).mockResolvedValueOnce(unavailable);
      const observer = new QueryObserver(f.queryClient, {
        queryKey: getQueryKey(
          trpc.accountGitPat.get,
          { accountId: account, integrationId },
          "query",
        ),
        initialData: data,
        queryFn: read,
      });
      cleanups.push(observer.subscribe(() => undefined));
      return { data: () => observer.getCurrentResult().data, read };
    };
    const own = mount(accountId, "token", initialData);
    const unrelated = mount(accountId, "other", removed);
    const foreign = mount("b", "token", initialData);
    for (const expected of [unavailable, removed]) {
      f.send({ type: "projectDeletionChanged", accountId, projectId });
      await settle();
      expect(own.data()).toEqual(expected);
    }
    expect(unrelated.read).not.toHaveBeenCalled();
    expect(foreign.read).not.toHaveBeenCalled();
  });

  it("refreshes retirement cleanup on each project signal even during a pending settings read", async () => {
    const f = providerHarness();
    f.visible();
    f.send({ type: "taskChanged", ...scope });
    const { projectId } = scope;
    const view = f.holdRead(
      getQueryKey(trpc.projectRemotes.get, { projectId, accountId: "account" }, "query"),
    );
    let cleanup = "pending";
    const answers: string[] = [];
    cleanups.push(
      watchRetirement(f.queryClient, projectId, () => {
        answers.push(cleanup);
        return Promise.resolve();
      }),
    );
    f.send({ type: "projectChanged", projectId, slug: "project" });
    await vi.advanceTimersByTimeAsync(200);
    expect(view.read).toHaveBeenCalledOnce();
    expect(answers).toEqual(["pending"]);
    cleanup = "complete";
    f.send({ type: "projectChanged", projectId, slug: "project" });
    expect(answers).toEqual(["pending", "complete"]);
    const socket = must(mocks.options, "socket");
    const closed = vi.fn(() => Promise.resolve());
    watchRetirement(f.queryClient, projectId, closed)();
    socket.onDisconnect(null);
    socket.onOpen?.(false);
    socket.onMessage(WS_KEEPALIVE_FRAME);
    expect(answers).toEqual(["pending", "complete"]);
    cleanup = "settled during handshake";
    f.send({ type: "taskChanged", ...scope });
    f.send({ type: "taskChanged", ...scope });
    expect(answers).toEqual(["pending", "complete", "settled during handshake"]);
    expect(closed).not.toHaveBeenCalled();
    view.release();
    await vi.advanceTimersByTimeAsync(200);
  });

  it("advances the repository signal on receipt and resets that project's repository reads", async () => {
    const f = providerHarness();
    const queryClient = mocks.queryClient();
    const own = { projectId: scope.projectId };
    const pairScope = { taskId: scope.taskId, expectedCardChangeSeq: 3, remoteId: "another" };
    const reads = [
      getQueryKey(trpc.task.repositorySetup, { ...own, taskId: scope.taskId }, "query"),
      getQueryKey(trpc.project.checkBranchExists, { ...own, branch: "main" }, "query"),
      getQueryKey(trpc.project.listRepoFiles, own, "query"),
      getQueryKey(
        trpc.project.listRepoFiles,
        { ...own, ref: "release/next", scope: pairScope },
        "query",
      ),
    ];
    const otherProject = getQueryKey(
      trpc.project.listRepoFiles,
      { projectId: "other-project" },
      "query",
    );
    const upload = getQueryKey(trpc.upload.viewer, { id: "upload" }, "query");
    const otherUpload = getQueryKey(trpc.upload.viewer, { id: "other-upload" }, "query");
    queryClient.setQueryData(upload, own);
    queryClient.setQueryData(otherUpload, { projectId: "other-project" });
    for (const key of [...reads, otherProject]) queryClient.setQueryData(key, { cached: true });
    const before = readRepositorySignal(scope.projectId);
    const otherBefore = readRepositorySignal("other-project");

    // A readiness change carries no card and no pair: only the signal says
    // that an answer read before it may be stale.
    f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
    expect(readRepositorySignal(scope.projectId)).toBe(before + 1);
    expect(readRepositorySignal("other-project")).toBe(otherBefore);
    expect(queryClient.getQueryData(reads[0] ?? [])).toEqual({ cached: true });

    await vi.advanceTimersByTimeAsync(200);
    // The branch check is refreshed on receipt instead: kept, marked stale.
    const [setupRead, branchCheck, ...trees] = reads;
    for (const key of [setupRead ?? [], ...trees])
      expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryState(branchCheck ?? [])).toMatchObject({
      data: { cached: true },
      isInvalidated: true,
    });
    expect(queryClient.getQueryData(otherProject)).toEqual({ cached: true });
    expect(queryClient.getQueryData(upload)).toBeUndefined();
    expect(queryClient.getQueryData(otherUpload)).toEqual({ projectId: "other-project" });

    f.send({ type: "projectListChanged" });
    expect(readRepositorySignal("other-project")).toBe(otherBefore + 1);
    expect(readRepositorySignal(scope.projectId)).toBe(before + 2);
    await vi.advanceTimersByTimeAsync(200);
    expect(queryClient.getQueryData(otherProject)).toBeUndefined();
    expect(queryClient.getQueryData(otherUpload)).toBeUndefined();
    await settle();
  });

  it("reads a mounted setup once for a settings batch covering the list and project", async () => {
    const f = providerHarness();
    const setup = f.holdRead(getQueryKey(trpc.task.repositorySetup, scope, "query"));
    f.visible();
    f.send({ type: "projectListChanged" });
    f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
    await vi.advanceTimersByTimeAsync(200);
    expect(setup.read).toHaveBeenCalledOnce();
    setup.release();
    await settle();
    expect(setup.read).toHaveBeenCalledOnce();
  });

  it("on reconnect, unconfirms every repository read and drops it", async () => {
    const queryClient = new QueryClient();
    const reads = [
      getQueryKey(trpc.task.repositorySetup, { ...scope }, "query"),
      getQueryKey(trpc.upload.viewer, { id: "upload" }, "query"),
      getQueryKey(trpc.project.listRepoFiles, { projectId: "other-project" }, "query"),
    ];
    const kept = getQueryKey(trpc.task.taskMetaSlice, scope, "query");
    for (const key of [...reads, kept]) queryClient.setQueryData(key, { cached: true });
    const before = readRepositorySignal(scope.projectId);
    const otherBefore = readRepositorySignal("other-project");
    const done = catchUpRepositoryReads(queryClient);
    // Before any read settles: an answer from before the reconnect is not current.
    expect(readRepositorySignal(scope.projectId)).toBe(before + 1);
    expect(readRepositorySignal("other-project")).toBe(otherBefore + 1);
    await done;
    for (const key of reads) expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryData(kept)).toEqual({ cached: true });
  });

  it("on reconnect, lets the open picker's one warm-tree recovery finish", async () => {
    const f = providerHarness();
    f.visible();
    await settle();
    const { queryClient } = f;
    const queryKey = getQueryKey(
      trpc.project.listRepoFiles,
      {
        projectId: scope.projectId,
        ref: "main",
        scope: { taskId: scope.taskId, remoteId: "origin", expectedCardChangeSeq: 5 },
      },
      "query",
    );
    const hash = hashKey(queryKey);
    queryClient.setQueryData(queryKey, { files: ["old"] });
    const budget = new RepositoryTreeBudget(queryClient);
    cleanups.push(budget.observe());
    budget.sync(hash, true);
    const fresh = Promise.withResolvers<{ files: string[] }>();
    const aborted = vi.fn();
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => {
      signal.addEventListener("abort", aborted);
      return fresh.promise;
    });
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: read,
      staleTime: Infinity,
      ...budget.queryOptions(hash, true),
    });
    cleanups.push(observer.subscribe(() => undefined));
    expect(read).not.toHaveBeenCalled();
    must(mocks.options, "user socket").onOpen?.(false);
    await settle();
    expect(read).toHaveBeenCalledOnce();
    expect(queryClient.getQueryData(queryKey)).toBeUndefined();
    fresh.resolve({ files: ["fresh"] });
    await settle();
    expect(aborted).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(queryKey)).toEqual({ files: ["fresh"] });
    expect(budget.mayRead(hash)).toBe(false);
  });

  it("rechecks open memory refs of the changed project, which settings deletes signal", async () => {
    const f = providerHarness();
    const live = f.holdRead(
      getQueryKey(trpc.memory.getBySeq, { projectId: scope.projectId, seq: 9 }, "query"),
    );
    const other = f.holdRead(
      getQueryKey(trpc.memory.getBySeq, { projectId: "other-project", seq: 9 }, "query"),
    );
    f.visible();
    f.send({ type: "projectChanged", projectId: scope.projectId, slug: "project" });
    await vi.advanceTimersByTimeAsync(200);
    expect(live.read).toHaveBeenCalledOnce();
    expect(other.read).not.toHaveBeenCalled();
    live.release();
    await settle();
  });

  it("refreshes open runtime-name readers on runtimeChanged", async () => {
    const f = providerHarness();
    const readers = [
      f.holdRead(
        getQueryKey(
          trpc.directory.listProjectIntegrations,
          { projectId: scope.projectId },
          "query",
        ),
      ),
      f.holdRead(getQueryKey(trpc.directory.getAccountIntegration, { id: "integration" }, "query")),
      f.holdRead(getQueryKey(trpc.runtime.slotUsage, { runtimeId: "runtime" }, "query")),
    ];
    f.visible();
    f.send({ type: "runtimeChanged" });
    await vi.advanceTimersByTimeAsync(200);
    for (const reader of readers) {
      expect(reader.read).toHaveBeenCalledOnce();
      reader.release();
    }
    await settle();
  });

  it("renders the disconnect data-state and status announcement", () => {
    const task = registerSyncSource("task");
    try {
      task.report("reconnecting");
      const html = renderToStaticMarkup(ConnectionEdge());
      expect(html).toContain('data-state="disconnected"');
      expect(html).toContain('role="status">Disconnected — retrying…</span>');
    } finally {
      task.dispose();
    }
  });
});

describe("upload viewer cache identity", () => {
  it("answers only its own key and keeps openings of one upload apart", () => {
    const queryClient = new QueryClient();
    const cache = queryClient.getQueryCache();
    const viewerKey = getQueryKey(trpc.upload.viewer, { id: "" }, "query");
    const viewer = (opening: number | null, issued: number) =>
      cache.build(queryClient, {
        queryKey: viewerKey,
        queryKeyHashFn: uploadViewerKeyHash(opening, issued),
      });
    const closed = viewer(null, 0);
    const workflowKey = getQueryKey(trpc.workflow.list, { projectId: "project" }, "query");
    expect(cache.find({ queryKey: workflowKey })).toBeUndefined();
    queryClient.setQueryData(workflowKey, []);
    expect(cache.find({ queryKey: workflowKey })?.queryKey).toEqual(workflowKey);
    expect(cache.find({ queryKey: viewerKey })).toBe(closed);
    expect(new Set([closed, viewer(1, 0), viewer(2, 0), viewer(1, 1)]).size).toBe(4);
    expect(viewer(1, 0)).toBe(viewer(1, 0));
    queryClient.clear();
  });
});

describe("task socket replay catch-up", () => {
  /** Render `useTaskUiEvents` again with the slots of the last render, as a task switch does. */
  /** Render `useTaskUiEvents` for `taskId` once, as a task switch does. */
  function TaskSwitchRender(taskId: string) {
    for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
    mocks.effects = [];
    mocks.stateIndex = 0;
    mocks.options = null;
    rememberTaskEvents(taskId, {
      events: [],
      resumeAfter: "01LZZZZZZZZZZZZZZZZZZZZZZZ",
      verbosity: "concise",
    });
    const view = useTaskUiEvents(taskId, "concise", () => Promise.resolve());
    cleanups = mocks.effects.map((effect) => effect());
    view.setOnResync(vi.fn(() => Promise.resolve()));
  }
  async function TaskSwitchHarness(taskId: string) {
    TaskSwitchRender(taskId);
    // Every visit opens its journal snapshot before it connects.
    await settle();
    return currentSocket();
  }
  const currentSocket = () => must(mocks.options, "task socket");
  /** The latest written visit replay state, whatever render it was read in. */
  const visitReplay = () =>
    must(
      mocks.states.find(
        (slot): slot is { value: TaskVisitReplay } =>
          typeof slot.value === "object" && slot.value !== null && "visit" in slot.value,
      ),
      "visit replay state",
    ).value;
  const replayMarker = async (socket: WsChannelOptions<WebSocket>) => {
    socket.onMessage(JSON.stringify(UI_REPLAY_COMPLETE));
    await vi.advanceTimersByTimeAsync(16);
  };

  it("completes the visit on the initial socket's marker after an empty flush", async () => {
    const f = await TaskSocketHarness();
    await settle();
    expect(visitReplay()).toMatchObject({ taskId: "t", done: false });
    f.socket.onOpen?.(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(visitReplay().done).toBe(false);
    await replayMarker(f.socket);
    expect(visitReplay()).toMatchObject({ taskId: "t", done: true });
  });

  it("completes the visit on a stalled first socket's marker without waiting on its heal", async () => {
    const f = await TaskSocketHarness();
    const heal = Promise.withResolvers<undefined>();
    f.resync.mockReturnValueOnce(heal.promise);
    await settle();
    f.socket.onOpen?.(false);
    expect(f.resync).toHaveBeenCalledOnce();
    await replayMarker(f.socket);
    expect(visitReplay()).toMatchObject({ taskId: "t", done: true });
  });

  it("keeps the visit pending across a recoverable disconnect, with no timeout, until a later marker", async () => {
    const f = await TaskSocketHarness();
    await settle();
    f.socket.onOpen?.(true);
    f.socket.onDisconnect(1006);
    await vi.advanceTimersByTimeAsync(REPLAY_COMPLETE_FALLBACK_MS + 1);
    expect(visitReplay().done).toBe(false);
    f.socket.onOpen?.(false);
    await vi.advanceTimersByTimeAsync(REPLAY_COMPLETE_FALLBACK_MS + 1);
    expect(visitReplay().done).toBe(false);
    await replayMarker(f.socket);
    expect(visitReplay()).toMatchObject({ taskId: "t", done: true });
  });

  it("completes the visit on a policy close", async () => {
    const f = await TaskSocketHarness();
    await settle();
    f.socket.onOpen?.(true);
    f.socket.onDisconnect(1008);
    expect(visitReplay()).toMatchObject({ taskId: "t", done: true });
  });

  it("starts each visit pending, and only the revisit's own marker settles a return before B replayed", async () => {
    const a = await TaskSwitchHarness("a");
    await settle();
    a.onOpen?.(true);
    await replayMarker(a);
    expect(visitReplay()).toMatchObject({ taskId: "a", done: true });
    const first = visitReplay().visit;
    const b = await TaskSwitchHarness("b");
    await settle();
    expect(visitReplay()).toMatchObject({ taskId: "b", done: false });
    b.onOpen?.(true);
    // Back to A while B's replay is still outstanding.
    const revisit = await TaskSwitchHarness("a");
    await settle();
    expect(visitReplay()).toMatchObject({ taskId: "a", done: false });
    expect(visitReplay().visit).toBeGreaterThan(first);
    // B's late marker belongs to the abandoned visit and settles nothing.
    await replayMarker(b);
    expect(visitReplay()).toMatchObject({ taskId: "a", done: false });
    revisit.onOpen?.(true);
    await replayMarker(revisit);
    expect(visitReplay()).toMatchObject({ taskId: "a", done: true });
    expect(visitReplay().visit).toBeGreaterThan(first);
  });

  function TaskSocketRender() {
    const waitForSlices = Promise.withResolvers<undefined>();
    const whenIdle = vi.fn(() => waitForSlices.promise);
    rememberTaskEvents("t", {
      events: [],
      resumeAfter: "01LZZZZZZZZZZZZZZZZZZZZZZZ",
      verbosity: "concise",
    });
    const view = useTaskUiEvents("t", "concise", whenIdle);
    cleanups = mocks.effects.map((effect) => effect());
    const resync = vi.fn(() => Promise.resolve());
    view.setOnResync(resync);
    return { resync, whenIdle, waitForSlices, provideFeedback: view.provideFeedback };
  }
  async function TaskSocketHarness() {
    const rendered = TaskSocketRender();
    await vi.advanceTimersByTimeAsync(0);
    return { ...rendered, socket: must(mocks.options, "task socket") };
  }

  it("sends and acknowledges feedback on plain HTTP without randomUUID", async () => {
    const { socket, provideFeedback } = await TaskSocketHarness();
    socket.onOpen?.(true);
    const input = {
      agentId: "7",
      option: "3",
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    mocks.send.mockClear();
    const outcome = provideFeedback(input);
    expect(mocks.send).toHaveBeenCalledOnce();
    const [frame] = must(mocks.send.mock.calls[0], "feedback frame");
    const message = uiWsMessageSchema.parse(JSON.parse(frame));
    if (message.type !== "provideFeedback") throw new Error("Missing feedback");
    expect(message).toMatchObject(input);
    socket.onMessage(
      JSON.stringify({
        type: "ProvideFeedbackAck",
        requestId: message.requestId,
        outcome: "submitted",
      }),
    );
    await expect(outcome).resolves.toBe("submitted");
  });

  it("matches parallel feedback replies and releases failed sends and disconnected attempts", async () => {
    const { socket, provideFeedback } = await TaskSocketHarness();
    socket.onOpen?.(true);
    const submit = (agentId: string) =>
      provideFeedback({
        agentId,
        option: "3",
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
      });
    mocks.send.mockImplementationOnce(() => {
      throw new Error("closed");
    });
    await expect(submit("1")).resolves.toBe("retry");
    mocks.send.mockClear();
    const first = submit("1");
    const second = submit("2");
    const [one, two] = mocks.send.mock.calls.map(
      ([raw]) => (JSON.parse(raw) as { requestId: string }).requestId,
    );
    socket.onMessage(
      JSON.stringify({ type: "ProvideFeedbackAck", requestId: two, outcome: "submitted" }),
    );
    socket.onMessage(
      JSON.stringify({ type: "ProvideFeedbackAck", requestId: one, outcome: "cancelled" }),
    );
    expect(await Promise.all([first, second])).toEqual(["cancelled", "submitted"]);
    const lost = submit("1");
    socket.onDisconnect(1006);
    await expect(lost).resolves.toBe("retry");
  });

  it("waits for delivery of the buffered replay marker and downstream slices, without a malformed resync", async () => {
    const f = await TaskSocketHarness();
    f.whenIdle.mockResolvedValueOnce(undefined);
    // Feedback binding is negotiated for the whole replay and live stream.
    expect([...new URL(f.socket.url()).searchParams.keys()].sort()).toEqual([
      "boundFeedback",
      "crossTaskKinds",
      "rowTargets",
      "taskId",
      "verbose",
    ]);
    f.socket.onOpen?.(true);
    f.socket.onMessage(JSON.stringify(UI_REPLAY_COMPLETE));
    await vi.advanceTimersByTimeAsync(16);
    expect(f.resync).not.toHaveBeenCalled();
    expect(f.whenIdle).not.toHaveBeenCalled();
    expect(getSyncStatus().status).toBe("live");

    f.socket.onDisconnect(1006);
    expect(getSyncStatus()).toEqual({ status: "disconnected", reason: "reconnecting" });
    f.socket.onOpen?.(false);
    expect(getSyncStatus().status).toBe("updating");
    f.socket.onMessage(
      JSON.stringify({
        id: "01M00000000000000000000000",
        taskId: "t",
        agentId: null,
        source: "system",
        createdAt: "2026-11-19T12:00:00.000Z",
        eventType: "ConversationReset",
        payload: { type: "ConversationReset" },
      }),
    );
    f.socket.onMessage(JSON.stringify(UI_REPLAY_COMPLETE));

    // The reconnect heal already finished; only the replay delivery is held.
    await vi.advanceTimersByTimeAsync(15);
    expect(f.resync).toHaveBeenCalledOnce();
    expect(f.whenIdle).toHaveBeenCalledOnce();
    expect(mocks.appendTaskEvents).not.toHaveBeenCalled();
    expect(getSyncStatus().status).toBe("updating");
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.appendTaskEvents).toHaveBeenCalledOnce();
    expect(f.whenIdle).toHaveBeenCalledTimes(2);
    expect(f.resync).toHaveBeenCalledOnce();
    expect(getSyncStatus().status).toBe("updating");
    f.waitForSlices.resolve(undefined);
    await settle();
    expect(getSyncStatus().status).toBe("live");
  });

  describe("certified resume cursor", () => {
    const ID = (n: number) => `01M${String(n).padStart(23, "0")}`;
    const chat = (n: number) => ({
      id: ID(n),
      taskId: "t",
      agentId: null,
      source: "user",
      createdAt: "2026-11-19T12:00:00.000Z",
      eventType: "UserChat",
      payload: { type: "UserChat", userId: "user-1", text: `m${String(n)}` },
    });
    const reset = (n: number) => ({
      id: ID(n),
      taskId: "t",
      agentId: null,
      source: "system",
      createdAt: "2026-11-19T12:00:00.000Z",
      eventType: "ConversationReset",
      payload: { type: "ConversationReset" },
    });
    const batchFrame = (...events: object[]) => JSON.stringify({ type: "EventBatch", events });
    const markerFrame = (
      horizon: string | null,
      head: string | null,
      resync = false,
      capabilities: readonly string[] = Object.keys(UI_WIRE_CAPABILITY_PARAMS),
    ) =>
      JSON.stringify({
        ...UI_REPLAY_COMPLETE,
        horizon,
        head,
        capabilities,
        ...(resync ? { resync } : {}),
      });
    const flush = () => vi.advanceTimersByTimeAsync(16);
    /** Mounts a fresh visit of task `t` and waits for its journal snapshot. */
    function VisitRender() {
      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup();
      mocks.effects = [];
      mocks.stateIndex = 0;
      mocks.options = null;
      const view = useTaskUiEvents("t", "concise", () => Promise.resolve());
      cleanups = mocks.effects.map((effect) => effect());
      const resync = vi.fn(() => Promise.resolve());
      view.setOnResync(resync);
      return { resync };
    }
    async function visit() {
      const rendered = VisitRender();
      await settle();
      return rendered;
    }
    /** A new socket of the visit: the `after` it resumes from. */
    const connect = () => new URL(currentSocket().url()).searchParams.get("after");
    const send = (frame: string) => {
      currentSocket().onMessage(frame);
    };
    const slot = <T extends StateValue>(match: (value: StateValue) => value is T) =>
      mocks.states.map((entry) => entry.value).find(match);
    const receivedHead = () =>
      slot(
        (value: StateValue): value is { taskId: string; id: string } =>
          typeof value === "object" &&
          value !== null &&
          Object.keys(value).sort().join() === "id,taskId",
      )?.id ?? null;
    const renderedIds = () =>
      (
        slot(
          (value: StateValue): value is { id: string }[] =>
            Array.isArray(value) &&
            value.length > 0 &&
            value.every(
              (event: StateValue) =>
                typeof event === "object" &&
                event !== null &&
                "id" in event &&
                typeof event.id === "string",
            ),
        ) ?? []
      ).map((event) => event.id);

    it("resumes only from a marker-certified cursor", async () => {
      await visit();
      expect(connect()).toBeNull();
      send(batchFrame(chat(1), chat(2)));
      await flush();
      // A batch without its marker certifies nothing, even within the visit.
      expect(connect()).toBeNull();
      send(batchFrame(chat(3)));
      send(markerFrame(ID(3), ID(3)));
      await flush();
      expect(mocks.journal.resumeAfter).toBe(ID(3));
      expect(connect()).toBe(ID(3));
      send(JSON.stringify(chat(4)));
      await flush();
      expect(connect()).toBe(ID(3));
      // A reload resumes from the stored cursor, not the newest stored row.
      resetTaskEventCache();
      await visit();
      expect(connect()).toBe(ID(3));
    });

    it("certifies R only from a replay that applied every requested capability", async () => {
      mocks.journal.resumeAfter = ID(1);
      await visit();
      expect(connect()).toBe(ID(1));
      // A rolled-back server omits the cross-task row and echoes no capability.
      send(batchFrame(chat(3)));
      send(markerFrame(ID(3), ID(3), false, []));
      await flush();
      expect(mocks.journal.resumeAfter).toBe(ID(1));
      expect(connect()).toBe(ID(1));
      // The upgraded server replays the omitted row and certifies its horizon.
      const crossTaskAnswer = {
        id: ID(2),
        taskId: "t",
        agentId: 7,
        source: "system",
        createdAt: "2026-11-19T12:00:00.000Z",
        eventType: "SystemInput",
        payload: {
          type: "SystemInput",
          kind: "cross_task_answer",
          text: "Use REST.",
          senderWire: "child #2",
          todoSeq: 1,
          body: "Use REST.",
        },
      };
      send(batchFrame(crossTaskAnswer, chat(3)));
      send(markerFrame(ID(3), ID(3)));
      await flush();
      expect(mocks.journal.resumeAfter).toBe(ID(3));
      expect(mocks.journal.rows.map((row) => row.eventId)).toContain(ID(2));
      expect(connect()).toBe(ID(3));
    });

    it("keeps R when an earlier append of a multi-chunk replay rejects", async () => {
      mocks.journal.resumeAfter = ID(1);
      await visit();
      expect(connect()).toBe(ID(1));
      mocks.appendTaskEvents.mockRejectedValueOnce(new Error("quota"));
      send(batchFrame(chat(2)));
      await flush();
      send(batchFrame(chat(3)));
      send(markerFrame(ID(3), ID(3)));
      await flush();
      expect(mocks.commitTaskReplay).not.toHaveBeenCalled();
      expect(mocks.journal.resumeAfter).toBe(ID(1));
      expect(connect()).toBe(ID(1));
    });

    it("persists R from an empty replay", async () => {
      await visit();
      connect();
      send(markerFrame(ID(5), ID(5)));
      await flush();
      expect(mocks.commitTaskReplay).toHaveBeenCalledWith(
        "t",
        [],
        expect.objectContaining({ previous: null, next: ID(5) }),
      );
      expect(connect()).toBe(ID(5));
    });

    it("counts the marker head as received and never lowers it or R for an older live frame", async () => {
      await visit();
      connect();
      send(markerFrame(ID(5), ID(9)));
      await flush();
      expect(receivedHead()).toBe(ID(9));
      send(JSON.stringify(chat(2)));
      await flush();
      expect(receivedHead()).toBe(ID(9));
      expect(mocks.journal.resumeAfter).toBe(ID(5));
      expect(connect()).toBe(ID(5));
    });

    it("refuses the marker when another tab cleared and recreated the journal mid-replay", async () => {
      await visit();
      connect();
      send(batchFrame(chat(1)));
      await flush();
      mocks.journal = { persists: true, incarnation: "inc-other", resumeAfter: null, rows: [] };
      send(batchFrame(chat(2)));
      send(markerFrame(ID(2), ID(2)));
      await flush();
      expect(mocks.journal.resumeAfter).toBeNull();
      expect(mocks.journal.rows).toEqual([]);
      expect(connect()).toBeNull();
    });

    it("keeps a live chat flushed before a replayed batch holding an older ConversationReset", async () => {
      await visit();
      connect();
      send(JSON.stringify(chat(10)));
      await flush();
      send(batchFrame(chat(4), reset(5), chat(6)));
      await flush();
      expect(renderedIds()).toEqual([ID(5), ID(6), ID(10)]);
    });

    it("connects a memo hit with no after when the stored journal was replaced", async () => {
      rememberTaskEvents("t", { events: [], resumeAfter: ID(3), verbosity: "concise" });
      mocks.journal = { persists: true, incarnation: "inc-fresh", resumeAfter: null, rows: [] };
      await visit();
      expect(connect()).toBeNull();
      send(batchFrame(chat(4)));
      send(markerFrame(ID(4), ID(4)));
      await flush();
      expect(mocks.journal.resumeAfter).toBe(ID(4));
      resetTaskEventCache();
      await visit();
      expect(connect()).toBe(ID(4));
    });

    it("uses the memo's cursor when nothing persists", async () => {
      mocks.journal.persists = false;
      rememberTaskEvents("t", { events: [], resumeAfter: ID(3), verbosity: "concise" });
      await visit();
      expect(mocks.openJournalSnapshot).not.toHaveBeenCalled();
      expect(connect()).toBe(ID(3));
      send(markerFrame(ID(6), ID(6)));
      await flush();
      expect(connect()).toBe(ID(6));
    });

    it("keeps R when a replay batch fails the strict schema before a valid marker", async () => {
      mocks.journal.resumeAfter = ID(1);
      await visit();
      expect(connect()).toBe(ID(1));
      send(JSON.stringify({ type: "EventBatch", events: [{ id: ID(2), unknown: true }] }));
      send(batchFrame(chat(3)));
      send(markerFrame(ID(3), ID(3)));
      await flush();
      expect(mocks.journal.resumeAfter).toBe(ID(1));
      expect(connect()).toBe(ID(1));
    });

    it.each([
      ["unparseable", "{corrupt"],
      [
        "structurally malformed",
        superjson.stringify({
          ...chat(2),
          eventType: "AgentResponseDelta",
          source: "runtime",
          payload: null,
        }),
      ],
    ])("re-stamps a journal with an %s row and replays it in full", async (_kind, value) => {
      mocks.journal.resumeAfter = ID(3);
      mocks.journal.rows = [
        { eventId: ID(1), value: superjson.stringify(chat(1)) },
        { eventId: ID(2), value },
      ];
      await visit();
      expect(mocks.resetJournalIncarnation).toHaveBeenCalledWith(
        "t",
        "inc-0",
        expect.objectContaining({ verbosity: "concise" }),
      );
      expect(connect()).toBeNull();
      send(batchFrame(chat(1), chat(3)));
      send(markerFrame(ID(3), ID(3)));
      await flush();
      expect(mocks.journal).toMatchObject({ incarnation: "inc-0+", resumeAfter: ID(3) });
      resetTaskEventCache();
      await visit();
      expect(mocks.resetJournalIncarnation).toHaveBeenCalledOnce();
      expect(connect()).toBe(ID(3));
    });

    it("resyncs entity state once when the marker reports dropped frames, initial connect included", async () => {
      const { resync } = await visit();
      connect();
      currentSocket().onOpen?.(true);
      expect(resync).not.toHaveBeenCalled();
      send(markerFrame(ID(1), ID(1), true));
      await flush();
      expect(resync).toHaveBeenCalledOnce();
    });
  });

  it("uses the bounded replay fallback for a peer that sends no marker", async () => {
    const f = await TaskSocketHarness();
    f.socket.onOpen?.(false);
    f.waitForSlices.resolve(undefined);
    await vi.advanceTimersByTimeAsync(REPLAY_COMPLETE_FALLBACK_MS - 1);
    expect(getSyncStatus().status).toBe("updating");
    expect(f.whenIdle).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(getSyncStatus().status).toBe("live");
    expect(f.resync).toHaveBeenCalledOnce();
    expect(f.whenIdle).toHaveBeenCalledTimes(2);
  });
});
