import type { SetStateAction } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useHistoricalBranchOpen } from "@/hooks/use-historical-branch-open";
import {
  cancelAllHistoricalBranchOpens,
  cancelHistoricalBranchOpensForProject,
  closeHistoricalBranchOpens,
  HISTORICAL_BRANCH_OPEN_DEADLINE_MS,
  historicalBranchItemKey,
  navigateReservedTab,
  reopenHistoricalBranchOpens,
  setHistoricalCommitSocket,
  startHistoricalBranchOpen,
  type HistoricalBranchItem,
  type HistoricalBranchOpenDeps,
  type ReservedTab,
} from "@/lib/historical-branch-open";

const URL_A = "https://github.com/acme/api/tree/fix/retry%2Bmetrics";
const SIDEBAR: HistoricalBranchItem = { taskId: "task-a", artifactId: "artifact-a" };
const EVENT: HistoricalBranchItem = { taskId: "task-a", eventId: "event-a" };
const COMMIT = {
  projectId: "p",
  taskId: "a",
  artifactId: "commit-a",
  remoteId: "original",
  sha: "a".repeat(40),
};

interface FakeTab extends ReservedTab {
  closed: boolean;
  closes: number;
  /** The user may take the tab elsewhere. */
  document: Document;
}

function fakeTab(document = { URL: "about:blank" } as Document): FakeTab {
  const tab: FakeTab = {
    opener: { app: true },
    closed: false,
    closes: 0,
    close() {
      tab.closes += 1;
      tab.closed = true;
    },
    document,
  };
  return tab;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(overrides: Partial<HistoricalBranchOpenDeps> = {}) {
  const tabs: FakeTab[] = [];
  const replies: ReturnType<typeof deferred<string | null>>[] = [];
  const signals: AbortSignal[] = [];
  const navigate = vi.fn<(tab: ReservedTab, url: string) => void>();
  const deps: HistoricalBranchOpenDeps = {
    reserve: () => {
      const tab = fakeTab();
      tabs.push(tab);
      return tab;
    },
    resolve: (_item, signal) => {
      signals.push(signal);
      const reply = deferred<string | null>();
      replies.push(reply);
      return reply.promise;
    },
    isCurrent: () => true,
    navigate,
    ...overrides,
  };
  return { deps, tabs, replies, signals, navigate };
}

// eslint-disable-next-line typescript/no-restricted-types -- Hook slots hold heterogeneous state, narrowed by slot position.
type SlotValue = unknown;

const eligibleSlice = {
  remoteId: COMMIT.remoteId,
  commitCandidates: [COMMIT.artifactId],
  artifacts: [{ id: COMMIT.artifactId, refData: { sha: COMMIT.sha } }],
};

const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: new Map<number, SlotValue>(),
  layout: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
  viewerId: "viewer-a",
  query: vi.fn<(input: object, opts: { signal: AbortSignal }) => Promise<typeof eligibleSlice>>(),
  setData: vi.fn(),
  mutate: vi.fn<(input: object, opts: { signal: AbortSignal }) => Promise<string | null>>(),
  open: vi.fn<(url: string, target: string) => object | null>(),
  toast: { error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: hooks.toast }));
vi.mock("@/contexts/viewer", () => ({ useViewer: () => ({ id: hooks.viewerId }) }));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      task: { artifactSlice: { setData: hooks.setData } },
      client: {
        task: {
          artifactSlice: { query: hooks.query },
          resolveHistoricalBranchLink: { mutate: hooks.mutate },
          resolveHistoricalCommitLink: { mutate: hooks.mutate },
        },
      },
    }),
  },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useLayoutEffect: (effect: () => () => void, deps: readonly SlotValue[]) => {
    const slot = hooks.cursor;
    memoSlot(() => {
      hooks.layout.push(() => {
        hooks.cleanups.get(slot)?.();
        hooks.cleanups.set(slot, effect());
      });
    }, deps);
  },
  useRef: <T>(initial: T) => memoSlot(() => ({ current: initial }), []),
  useState: <T>(initial: T) => {
    const slot = hooks.cursor++;
    if (!hooks.slots.has(slot)) hooks.slots.set(slot, initial);
    return [
      hooks.slots.get(slot) as T,
      (next: SetStateAction<T>) => {
        const prev = hooks.slots.get(slot) as T;
        hooks.slots.set(slot, typeof next === "function" ? (next as (prev: T) => T)(prev) : next);
      },
    ];
  },
}));

function memoSlot<T>(factory: () => T, deps: readonly SlotValue[]): T {
  const slot = hooks.cursor++;
  const prev = hooks.slots.get(slot) as { deps: readonly SlotValue[]; value: T } | undefined;
  if (prev?.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, prev.deps[i]))) {
    return prev.value;
  }
  const value = factory();
  hooks.slots.set(slot, { deps, value });
  return value;
}

/** Render, then run the commit's layout effects, as React does before any passive effect. */
function render<T>(read: () => T): T {
  hooks.cursor = 0;
  const result = read();
  for (const run of hooks.layout.splice(0)) run();
  return result;
}

const commit = (item: HistoricalBranchItem | null) =>
  render(() => useHistoricalBranchOpen(item, "p"));

function unmount() {
  for (const cleanup of hooks.cleanups.values()) cleanup();
  hooks.cleanups.clear();
}

const pagehide = Object.assign(new EventTarget(), {
  open: (url: string, target: string) => hooks.open(url, target),
});

beforeAll(() => {
  vi.stubGlobal("window", pagehide);
});

afterEach(() => {
  setHistoricalCommitSocket(null);
  reopenHistoricalBranchOpens();
});

describe("historical branch opens", () => {
  it("keys sidebar artifacts and transcript events apart", () => {
    expect(historicalBranchItemKey(SIDEBAR)).not.toBe(historicalBranchItemKey(EVENT));
  });

  it("navigates the reserved tab once, after detaching its opener", async () => {
    const h = harness();
    const handle = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    const tab = h.tabs[0];
    expect(tab?.opener).toBeNull();
    h.replies[0]?.resolve(URL_A);
    await expect(handle.outcome).resolves.toBe("navigated");
    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(h.navigate).toHaveBeenCalledWith(tab, URL_A);
    expect(tab?.closes).toBe(0);
  });

  it.each([
    ["no link", null],
    ["a non-web link", "javascript:alert(1)"],
  ])("closes the tab and reports a denial for %s", async (_label, reply) => {
    const h = harness();
    const handle = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    h.replies[0]?.resolve(reply);
    await expect(handle.outcome).resolves.toBe("denied");
    expect(h.tabs[0]?.closes).toBe(1);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("closes the tab and reports a denial when the call fails", async () => {
    const h = harness();
    const handle = startHistoricalBranchOpen(EVENT, "p", h.deps);
    h.replies[0]?.reject(new Error("FORBIDDEN"));
    await expect(handle.outcome).resolves.toBe("denied");
    expect(h.tabs[0]?.closes).toBe(1);
  });

  it("sends nothing when the browser blocks the tab", async () => {
    const resolve = vi.fn<HistoricalBranchOpenDeps["resolve"]>();
    const handle = startHistoricalBranchOpen(SIDEBAR, "p", {
      reserve: () => null,
      resolve,
      isCurrent: () => true,
    });
    await expect(handle.outcome).resolves.toBe("blocked");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("ignores a second click on the item already opening", async () => {
    const h = harness();
    const first = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    const second = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    await expect(second.outcome).resolves.toBe("ignored");
    expect(h.tabs).toHaveLength(1);
    h.replies[0]?.resolve(URL_A);
    await expect(first.outcome).resolves.toBe("navigated");
  });

  it("lets a click on the same item start afresh once the user closed its tab", async () => {
    const h = harness();
    const first = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    expect(first.isWaiting()).toBe(true);
    const tab = h.tabs[0];
    if (tab) tab.closed = true;
    expect(first.isWaiting()).toBe(false);
    const second = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    expect(h.tabs).toHaveLength(2);
    expect(h.replies).toHaveLength(2);
    expect(h.signals[0]?.aborted).toBe(true);
    await expect(first.outcome).resolves.toBe("stale");
    h.replies[0]?.resolve(URL_A);
    await Promise.resolve();
    expect(h.navigate).not.toHaveBeenCalled();
    h.replies[1]?.resolve(URL_A);
    await expect(second.outcome).resolves.toBe("navigated");
    expect(h.navigate).toHaveBeenCalledExactlyOnceWith(h.tabs[1], URL_A);
    expect(second.isWaiting()).toBe(false);
  });

  it.each([
    [
      "navigated to another document",
      (tab: FakeTab) => (tab.document = { URL: URL_A } as Document),
    ],
    [
      "moved off about:blank",
      (tab: FakeTab) => Object.assign(tab.document, { URL: "https://example.test/" }),
    ],
    [
      "no longer readable",
      (tab: FakeTab) =>
        Object.defineProperty(tab, "document", {
          get: () => {
            throw new DOMException("Blocked a frame", "SecurityError");
          },
        }),
    ],
  ] as const)(
    "leaves a reserved tab the user %s alone, and lets a click start afresh",
    async (_how, takeElsewhere) => {
      const h = harness();
      const first = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
      const tab = h.tabs[0];
      if (!tab) throw new Error("Expected a reserved tab");
      takeElsewhere(tab);
      expect(first.isWaiting()).toBe(false);
      // Not a duplicate: the new click reserves and sends; the old tab stays open.
      const second = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
      expect(h.tabs).toHaveLength(2);
      await expect(first.outcome).resolves.toBe("stale");
      expect(tab.closes).toBe(0);
      h.replies[0]?.resolve(URL_A);
      h.replies[1]?.resolve(URL_A);
      await expect(second.outcome).resolves.toBe("navigated");
      expect(h.navigate).toHaveBeenCalledExactlyOnceWith(h.tabs[1], URL_A);
    },
  );

  it("neither navigates nor closes a tab taken elsewhere before the reply", async () => {
    const h = harness();
    const open = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    const tab = h.tabs[0];
    if (!tab) throw new Error("Expected a reserved tab");
    tab.document = { URL: URL_A } as Document;
    h.replies[0]?.resolve(URL_A);
    await expect(open.outcome).resolves.toBe("stale");
    expect(h.navigate).not.toHaveBeenCalled();
    expect(tab.closes).toBe(0);
  });

  it.each([
    ["a denial", "deny"],
    ["a failed call", "fail"],
    ["the deadline", "expire"],
    ["a cancel", "cancel"],
  ] as const)("leaves a tab taken elsewhere open at %s", async (_end, end) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness();
      const open = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
      const tab = h.tabs[0];
      if (!tab) throw new Error("Expected a reserved tab");
      tab.document = { URL: URL_A } as Document;
      if (end === "deny") h.replies[0]?.resolve(null);
      if (end === "fail") h.replies[0]?.reject(new Error("Network down"));
      if (end === "expire") await vi.advanceTimersByTimeAsync(HISTORICAL_BRANCH_OPEN_DEADLINE_MS);
      if (end === "cancel") open.cancel();
      await expect(open.outcome).resolves.toBe("stale");
      expect(tab.closes).toBe(0);
      expect(h.navigate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a denial", "deny"],
    ["the deadline", "expire"],
    ["a cancel", "cancel"],
  ] as const)("closes a blank reservation at %s", async (_end, end) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness();
      const open = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
      if (end === "deny") h.replies[0]?.resolve(null);
      if (end === "expire") await vi.advanceTimersByTimeAsync(HISTORICAL_BRANCH_OPEN_DEADLINE_MS);
      if (end === "cancel") open.cancel();
      await expect(open.outcome).resolves.toBe(end === "cancel" ? "stale" : "denied");
      expect(h.tabs[0]?.closes).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a newer open supersede an older one", async () => {
    const h = harness();
    const older = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    const newer = startHistoricalBranchOpen(EVENT, "p", h.deps);
    expect(h.tabs[0]?.closes).toBe(1);
    expect(h.signals[0]?.aborted).toBe(true);
    h.replies[0]?.resolve(URL_A);
    await expect(older.outcome).resolves.toBe("stale");
    h.replies[1]?.resolve(URL_A);
    await expect(newer.outcome).resolves.toBe("navigated");
    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(h.navigate).toHaveBeenCalledWith(h.tabs[1], URL_A);
  });

  it.each([
    ["the owner cancels", () => undefined, true],
    ["the page is hidden for unload", () => pagehide.dispatchEvent(new Event("pagehide")), false],
    ["every open is cancelled", cancelAllHistoricalBranchOpens, false],
    [
      "its project changes",
      () => {
        cancelHistoricalBranchOpensForProject("p");
      },
      false,
    ],
    ["sign-out or auth loss closes opens", closeHistoricalBranchOpens, false],
  ])("drops a late reply when %s", async (_label, invalidate, viaHandle) => {
    const h = harness();
    const handle = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    if (viaHandle) handle.cancel();
    else invalidate();
    expect(h.tabs[0]?.closes).toBe(1);
    expect(h.signals[0]?.aborted).toBe(true);
    h.replies[0]?.resolve(URL_A);
    await expect(handle.outcome).resolves.toBe("stale");
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("closes a stalled open at its deadline, drops the late reply and lets a retry send", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const h = harness();
      const stalled = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
      await vi.advanceTimersByTimeAsync(HISTORICAL_BRANCH_OPEN_DEADLINE_MS - 1);
      expect(h.tabs[0]?.closes).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await expect(stalled.outcome).resolves.toBe("denied");
      expect(h.tabs[0]?.closes).toBe(1);
      expect(h.signals[0]?.aborted).toBe(true);

      const retry = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
      expect(h.tabs).toHaveLength(2);
      expect(h.replies).toHaveLength(2);
      // The stalled reply lands while the retry is still waiting.
      h.replies[0]?.resolve(URL_A);
      await Promise.resolve();
      expect(h.navigate).not.toHaveBeenCalled();
      expect(h.tabs[1]?.closes).toBe(0);
      h.replies[1]?.resolve(URL_A);
      await expect(retry.outcome).resolves.toBe("navigated");
      expect(h.navigate).toHaveBeenCalledExactlyOnceWith(h.tabs[1], URL_A);
      // A settled open leaves no deadline behind.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps opens of another project when one project changes", async () => {
    const h = harness();
    const handle = startHistoricalBranchOpen(SIDEBAR, "other", h.deps);
    cancelHistoricalBranchOpensForProject("p");
    h.replies[0]?.resolve(URL_A);
    await expect(handle.outcome).resolves.toBe("navigated");
  });

  it("drops a reply whose owner is no longer current, and a tab the user closed", async () => {
    let current = true;
    const h = harness({ isCurrent: () => current });
    const owned = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    current = false;
    h.replies[0]?.resolve(URL_A);
    await expect(owned.outcome).resolves.toBe("stale");
    expect(h.tabs[0]?.closes).toBe(1);

    current = true;
    const closedByUser = startHistoricalBranchOpen(EVENT, "p", h.deps);
    const tab = h.tabs[1];
    if (tab) tab.closed = true;
    h.replies[1]?.resolve(URL_A);
    await expect(closedByUser.outcome).resolves.toBe("stale");
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("refuses opens after sign-out until the next session reopens them", async () => {
    const h = harness();
    closeHistoricalBranchOpens();
    const refused = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    await expect(refused.outcome).resolves.toBe("ignored");
    expect(h.tabs).toHaveLength(0);
    expect(h.replies).toHaveLength(0);

    reopenHistoricalBranchOpens();
    const reopened = startHistoricalBranchOpen(SIDEBAR, "p", h.deps);
    h.replies[0]?.resolve(URL_A);
    await expect(reopened.outcome).resolves.toBe("navigated");
  });

  it("navigates from inside the blank document with no referrer", () => {
    const appended: { tag: string; props: Record<string, string> }[] = [];
    const clicks: string[] = [];
    const element = (tag: string) => {
      const props: Record<string, string> = {};
      const node = new Proxy(props, {
        get: (target, prop) =>
          prop === "click"
            ? () => {
                clicks.push(target.href ?? "");
              }
            : target[String(prop)],
        set: (target, prop, value: string) => {
          target[String(prop)] = value;
          return true;
        },
      });
      appended.push({ tag, props });
      return node;
    };
    const container = { append: () => undefined };
    const doc = { createElement: element, head: container, body: container };
    navigateReservedTab(fakeTab(doc as object as Document), URL_A);
    expect(appended).toEqual([
      { tag: "meta", props: { name: "referrer", content: "no-referrer" } },
      { tag: "a", props: { href: URL_A, rel: "noreferrer", referrerPolicy: "no-referrer" } },
    ]);
    expect(clicks).toEqual([URL_A]);
  });
});

describe("useHistoricalBranchOpen", () => {
  let reply: ReturnType<typeof deferred<string | null>>;
  let tab: FakeTab;
  let clicks: string[];

  beforeEach(() => {
    setHistoricalCommitSocket({ readyState: 1 });
    hooks.slots.clear();
    hooks.cleanups.clear();
    hooks.layout.length = 0;
    hooks.viewerId = "viewer-a";
    hooks.toast.error.mockReset();
    hooks.query.mockReset();
    hooks.setData.mockReset();
    hooks.mutate.mockReset();
    clicks = [];
    const node = () => ({
      click() {
        clicks.push((this as { href?: string }).href ?? "");
      },
    });
    const container = { append: () => undefined };
    tab = fakeTab({
      URL: "about:blank",
      createElement: node,
      head: container,
      body: container,
    } as object as Document);
    hooks.open.mockReset().mockReturnValue(tab);
    reply = deferred<string | null>();
    hooks.mutate.mockReturnValue(reply.promise);
  });

  afterEach(unmount);

  it.each(["viewer", "pin", "sha", "withdrawn"])(
    "cancels a held SHA reply on a %s change",
    async (change) => {
      const item = COMMIT;
      commit(item).open?.();
      expect(hooks.mutate).toHaveBeenCalledExactlyOnceWith(item, {
        signal: expect.any(AbortSignal) as AbortSignal,
      });
      if (change === "viewer") hooks.viewerId = "viewer-b";
      commit(
        change === "withdrawn"
          ? null
          : {
              ...item,
              remoteId: change === "pin" ? "other" : item.remoteId,
              sha: change === "sha" ? "b".repeat(40) : item.sha,
            },
      );
      expect(tab.closes).toBe(1);
      reply.resolve(URL_A);
      await Promise.resolve();
      await Promise.resolve();
      expect(clicks).toEqual([]);
    },
  );

  describe("commit denial and local eligibility share one deadline", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    async function holdRefresh() {
      const refresh = deferred<typeof eligibleSlice>();
      hooks.query.mockReturnValue(refresh.promise);
      commit(COMMIT).open?.();
      await vi.advanceTimersByTimeAsync(HISTORICAL_BRANCH_OPEN_DEADLINE_MS - 100);
      reply.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      const signal = hooks.mutate.mock.calls[0]?.[1].signal;
      if (!signal) throw new Error("Missing open signal");
      expect(hooks.query).toHaveBeenCalledExactlyOnceWith(
        { projectId: "p", taskId: "a" },
        { signal },
      );
      expect(tab.closes).toBe(1);
      expect(commit(COMMIT).pending).toBe(true);
      commit(COMMIT).open?.();
      expect(hooks.open).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(99);
      expect(signal.aborted).toBe(false);
      return { signal, refresh };
    }

    it.each([true, false])(
      "accepts a delayed read inside the deadline (eligible: %s)",
      async (eligible) => {
        const { refresh } = await holdRefresh();
        refresh.resolve(eligible ? eligibleSlice : { ...eligibleSlice, commitCandidates: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(commit(COMMIT).pending).toBe(false);
        expect(hooks.setData).toHaveBeenCalledTimes(eligible ? 0 : 1);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it.each(["deadline", "changed SHA"])(
      "ignores a late conflict after %s while a new open is pending",
      async (end) => {
        const { signal, refresh } = await holdRefresh();
        const next = end === "deadline" ? COMMIT : { ...COMMIT, sha: "b".repeat(40) };
        if (end === "deadline") await vi.advanceTimersByTimeAsync(1);
        else {
          commit(next);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(signal.aborted).toBe(true);
        expect(commit(next).pending).toBe(false);
        expect(tab.closes).toBe(1);
        const retry = deferred<string | null>();
        const retryTab = fakeTab(tab.document);
        hooks.open.mockReturnValue(retryTab);
        hooks.mutate.mockReturnValue(retry.promise);
        commit(next).open?.();
        expect(hooks.mutate).toHaveBeenCalledTimes(2);
        refresh.resolve({ ...eligibleSlice, commitCandidates: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(hooks.setData).not.toHaveBeenCalled();
        expect(commit(next).pending).toBe(true);
        expect(retryTab.closes).toBe(0);
        expect(clicks).toEqual([]);
        const url = "https://github.com/acme/api/commit/" + next.sha;
        retry.resolve(url);
        await vi.advanceTimersByTimeAsync(0);
        expect(clicks).toEqual([url]);
        expect(commit(next).pending).toBe(false);
        expect(hooks.toast.error).toHaveBeenCalledTimes(end === "deadline" ? 1 : 0);
      },
    );
  });

  it("ignores a denied SHA reply after the drawer changes commits", async () => {
    commit(COMMIT).open?.();
    reply.resolve(null);
    commit({ ...COMMIT, sha: "b".repeat(40) });
    await Promise.resolve();
    await Promise.resolve();
    expect(tab.closes).toBe(1);
    expect(hooks.query).not.toHaveBeenCalled();
    expect(hooks.toast.error).not.toHaveBeenCalled();
  });

  it("renders text, with no open, for a row without an exact item", () => {
    expect(commit(null)).toEqual({ open: null, pending: false });
  });

  it("sends nothing until clicked, then opens once with a no-opener tab", async () => {
    const first = commit(SIDEBAR);
    expect(hooks.mutate).not.toHaveBeenCalled();
    first.open?.();
    expect(hooks.open).toHaveBeenCalledExactlyOnceWith("about:blank", "_blank");
    expect(tab.opener).toBeNull();
    expect(hooks.mutate).toHaveBeenCalledExactlyOnceWith(SIDEBAR, {
      signal: expect.any(AbortSignal) as AbortSignal,
    });
    expect(commit(SIDEBAR).pending).toBe(true);
    reply.resolve(URL_A);
    await vi.waitFor(() => {
      expect(clicks).toEqual([URL_A]);
    });
    expect(commit(SIDEBAR).pending).toBe(false);
    expect(hooks.toast.error).not.toHaveBeenCalled();
  });

  it("toasts a denial, closes the tab, and lets an explicit retry send again", async () => {
    commit(EVENT).open?.();
    reply.resolve(null);
    await vi.waitFor(() => {
      expect(hooks.toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't verify this branch");
    });
    expect(hooks.query).not.toHaveBeenCalled();
    expect(tab.closes).toBe(1);
    expect(clicks).toEqual([]);
    hooks.mutate.mockReturnValue(new Promise(() => undefined));
    commit(EVENT).open?.();
    expect(hooks.mutate).toHaveBeenCalledTimes(2);
  });

  it("ignores repeat clicks on a live reservation, and starts afresh once its tab is closed", async () => {
    commit(SIDEBAR).open?.();
    commit(SIDEBAR).open?.();
    expect(hooks.mutate).toHaveBeenCalledTimes(1);
    expect(hooks.open).toHaveBeenCalledTimes(1);

    tab.closed = true;
    const retryReply = deferred<string | null>();
    hooks.mutate.mockReturnValue(retryReply.promise);
    const retryTab = fakeTab(tab.document);
    hooks.open.mockReturnValue(retryTab);
    commit(SIDEBAR).open?.();
    expect(hooks.mutate).toHaveBeenCalledTimes(2);
    expect(commit(SIDEBAR).pending).toBe(true);
    reply.resolve(URL_A);
    await Promise.resolve();
    await Promise.resolve();
    expect(clicks).toEqual([]);
    expect(commit(SIDEBAR).pending).toBe(true);
    retryReply.resolve(URL_A);
    await vi.waitFor(() => {
      expect(clicks).toEqual([URL_A]);
    });
    expect(commit(SIDEBAR).pending).toBe(false);
    expect(hooks.toast.error).not.toHaveBeenCalled();
  });

  it("ends a stalled open at its deadline with the denial toast, then lets a retry send", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      commit(SIDEBAR).open?.();
      expect(commit(SIDEBAR).pending).toBe(true);
      await vi.advanceTimersByTimeAsync(HISTORICAL_BRANCH_OPEN_DEADLINE_MS);
      expect(hooks.toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't verify this branch");
      expect(tab.closes).toBe(1);
      expect(commit(SIDEBAR).pending).toBe(false);

      const retryReply = deferred<string | null>();
      hooks.mutate.mockReturnValue(retryReply.promise);
      const retryTab = fakeTab(tab.document);
      hooks.open.mockReturnValue(retryTab);
      commit(SIDEBAR).open?.();
      expect(hooks.mutate).toHaveBeenCalledTimes(2);
      expect(commit(SIDEBAR).pending).toBe(true);
      reply.resolve(URL_A);
      await Promise.resolve();
      expect(clicks).toEqual([]);
      expect(retryTab.closes).toBe(0);
      expect(commit(SIDEBAR).pending).toBe(true);
      retryReply.resolve(URL_A);
      await vi.waitFor(() => {
        expect(clicks).toEqual([URL_A]);
      });
      expect(hooks.toast.error).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["another item", () => commit(EVENT)],
    ["removal", () => commit(null)],
    ["another task", () => commit({ taskId: "task-b", artifactId: "artifact-a" })],
    [
      "another viewer",
      () => {
        hooks.viewerId = "viewer-b";
        return commit(SIDEBAR);
      },
    ],
    ["unmount", unmount],
  ])("drops a reply arriving right after the commit that brings %s", async (_label, next) => {
    commit(SIDEBAR).open?.();
    next();
    // Revoked by the layout commit itself, before any passive effect could run.
    expect(tab.closes).toBe(1);
    reply.resolve(URL_A);
    await Promise.resolve();
    await Promise.resolve();
    expect(clicks).toEqual([]);
    expect(hooks.toast.error).not.toHaveBeenCalled();
  });
});
