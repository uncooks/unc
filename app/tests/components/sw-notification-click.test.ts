import { readFile } from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import type { JsonValue } from "@/lib/json-value";
import { closeEndedOsNotifications, NotificationCardsStore } from "@/lib/notification-card-store";
import { describe, expect, it, vi } from "vitest";

/**
 * `public/sw.js` is shipped as-is to the browser, so it is exercised the same
 * way: load the source into a sandbox that looks like a ServiceWorkerGlobalScope
 * and fire the events at it.
 *
 * The behaviour under test is the one the old handler got wrong — a push names
 * a page the user is NOT looking at, so an exact-URL match nearly never hits
 * and everything fell through to `openWindow()`, which an installed PWA with a
 * live window handles badly.
 */

const ORIGIN = "https://unc.example";

/** What `sw.js` posts to a window it wants to route. */
interface NavigateMessage {
  type: string;
  url: string;
}

/** The port the worker attaches so the page can say "I handled it". */
interface AckPort {
  postMessage: (value: { handled: boolean }) => void;
}

interface FakeClient {
  id: string;
  url: string;
  visibilityState?: string;
  focused: boolean;
  navigatedTo: string | null;
  messages: NavigateMessage[];
  /** When true the client answers the worker's port, i.e. it routed itself. */
  acks: boolean;
  focus: () => Promise<FakeClient>;
  /** Absent for a client the browser would refuse to navigate. */
  navigate?: (url: string) => Promise<FakeClient>;
  postMessage: (data: NavigateMessage, transfer?: AckPort[]) => void;
}

interface NotificationClickEvent {
  notification: {
    close: () => void;
    tag?: string;
    data: { url: string | undefined; notificationId?: string; accountId?: string };
  };
  waitUntil: (work: PromiseLike<void>) => void;
}

interface PushEvent {
  data: { json: () => JsonValue };
  notification?: object;
  waitUntil: (work: PromiseLike<void>) => void;
}
interface ShownNotification {
  title: string;
  options: {
    body?: string;
    tag?: string;
    data: { url?: string; notificationId?: string; accountId?: string };
  };
}
type SwEvent = NotificationClickEvent & PushEvent;
type SwListener = (event: SwEvent) => void;

interface Harness {
  listeners: Map<string, SwListener[]>;
  openedWindows: string[];
  clients: FakeClient[];
  click: (
    url: string | undefined,
    identity?: { notificationId: string; tag: string },
  ) => Promise<void>;
  push: (payload: JsonValue, declarativeNotification?: object) => Promise<void>;
  shown: ShownNotification[];
  fetches: { url: string; options: { method: string; keepalive: boolean; body: string } }[];
}

function makeClient(init: {
  id: string;
  url: string;
  visibilityState?: string;
  acks?: boolean;
  canNavigate?: boolean;
}): FakeClient {
  const client: FakeClient = {
    id: init.id,
    url: init.url,
    visibilityState: init.visibilityState ?? "hidden",
    focused: false,
    navigatedTo: null,
    messages: [],
    acks: init.acks ?? false,
    focus: () => {
      client.focused = true;
      return Promise.resolve(client);
    },
    navigate: (url: string) => {
      client.navigatedTo = url;
      return Promise.resolve(client);
    },
    postMessage: (data, transfer) => {
      client.messages.push(data);
      const port = transfer?.[0];
      if (client.acks && port) port.postMessage({ handled: true });
    },
  };
  if (init.canNavigate === false) {
    // A client the browser will not let us navigate (uncontrolled, old engine).
    delete client.navigate;
  }
  return client;
}

async function loadWorker(clientsList: FakeClient[], fetchFails = false): Promise<Harness> {
  const source = await readFile(path.join(process.cwd(), "public", "sw.js"), "utf8");

  const listeners = new Map<string, SwListener[]>();
  const openedWindows: string[] = [];
  const shown: ShownNotification[] = [];
  const fetches: Harness["fetches"] = [];

  const clientsApi = {
    matchAll: () => Promise.resolve(clientsList),
    openWindow: (url: string) => {
      openedWindows.push(url);
      return Promise.resolve(null);
    },
    claim: () => Promise.resolve(),
  };

  const self = {
    location: { origin: ORIGIN },
    registration: {
      showNotification: (title: string, options: ShownNotification["options"]) => {
        shown.push({ title, options });
        return Promise.resolve();
      },
    },
    clients: clientsApi,
    skipWaiting: () => undefined,
    addEventListener: (type: string, fn: SwListener) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };

  const context = vm.createContext({
    self,
    fetch: (url: string, options: Harness["fetches"][number]["options"]) => {
      fetches.push({ url, options });
      return fetchFails ? Promise.reject(new Error("Offline")) : Promise.resolve();
    },
    clients: clientsApi,
    URL,
    MessageChannel,
    Promise,
    setTimeout,
    clearTimeout,
    console,
  });
  vm.runInContext(source, context);

  return {
    listeners,
    openedWindows,
    clients: clientsList,
    shown,
    fetches,
    push: async (payload, declarativeNotification) => {
      const handler = listeners.get("push")?.[0];
      if (!handler) throw new Error("sw.js registered no push handler");
      let pending: PromiseLike<void> = Promise.resolve();
      handler({
        data: { json: () => payload },
        notification: declarativeNotification,
        waitUntil: (work) => {
          pending = work;
        },
      } as SwEvent);
      await pending;
    },
    click: async (url: string | undefined, identity) => {
      const handler = listeners.get("notificationclick")?.[0];
      if (!handler) throw new Error("sw.js registered no notificationclick handler");
      let pending: PromiseLike<void> = Promise.resolve();
      handler({
        notification: {
          close: () => undefined,
          tag: identity?.tag,
          data: { url, notificationId: identity?.notificationId },
        },
        waitUntil: (work) => {
          pending = work;
        },
      } as SwEvent);
      await pending;
    },
  };
}

describe("sw.js notificationclick", () => {
  const TASK_PATH = "/acme/web/42";
  const TARGET = `${ORIGIN}${TASK_PATH}`;

  let harness: Harness;

  it("focuses an open window sitting on a DIFFERENT page and hands it the target", async () => {
    const open = makeClient({
      id: "a",
      url: `${ORIGIN}/acme/web/7`,
      visibilityState: "visible",
      acks: true,
    });
    harness = await loadWorker([open]);

    await harness.click(TASK_PATH);

    expect(open.focused).toBe(true);
    expect(open.messages).toEqual([{ type: "unc:navigate", url: TARGET }]);
    // The page answered, so no full page load and no second window.
    expect(open.navigatedTo).toBeNull();
    expect(harness.openedWindows).toEqual([]);
  });

  it("falls back to a full navigate when the page never answers", async () => {
    const stale = makeClient({ id: "a", url: `${ORIGIN}/home`, acks: false });
    harness = await loadWorker([stale]);

    await harness.click(TASK_PATH);

    expect(stale.focused).toBe(true);
    expect(stale.navigatedTo).toBe(TARGET);
    expect(harness.openedWindows).toEqual([]);
  });

  it("opens a window only when there is no client to reuse", async () => {
    harness = await loadWorker([]);

    await harness.click(TASK_PATH);

    expect(harness.openedWindows).toEqual([TARGET]);
  });

  it("prefers a client already on the target, and leaves it alone", async () => {
    const other = makeClient({ id: "a", url: `${ORIGIN}/home`, visibilityState: "visible" });
    const onTarget = makeClient({ id: "b", url: TARGET });
    harness = await loadWorker([other, onTarget]);

    await harness.click(TASK_PATH);

    expect(onTarget.focused).toBe(true);
    expect(onTarget.messages).toEqual([]);
    expect(other.focused).toBe(false);
    expect(harness.openedWindows).toEqual([]);
  });

  it("ignores windows from another origin", async () => {
    const foreign = makeClient({ id: "a", url: "https://elsewhere.example/acme/web/42" });
    harness = await loadWorker([foreign]);

    await harness.click(TASK_PATH);

    expect(foreign.focused).toBe(false);
    expect(harness.openedWindows).toEqual([TARGET]);
  });

  it("opens a cross-origin destination without navigating or focusing an existing app window", async () => {
    const open = makeClient({ id: "a", url: `${ORIGIN}/home`, acks: true });
    const target = "https://beta.unc.test/web/42?unc_ack=row";
    harness = await loadWorker([open]);

    await harness.click(target);

    expect(harness.openedWindows).toEqual([target]);
    expect(open.focused).toBe(false);
    expect(open.messages).toEqual([]);
    expect(open.navigatedTo).toBeNull();
  });

  it("opens a window when the only client cannot be navigated and does not answer", async () => {
    const stubborn = makeClient({
      id: "a",
      url: `${ORIGIN}/home`,
      acks: false,
      canNavigate: false,
    });
    harness = await loadWorker([stubborn]);

    await harness.click(TASK_PATH);

    expect(stubborn.focused).toBe(true);
    expect(harness.openedWindows).toEqual([TARGET]);
  });

  it("defaults a notification with no url to the app root", async () => {
    harness = await loadWorker([]);

    await harness.click(undefined);

    expect(harness.openedWindows).toEqual([`${ORIGIN}/`]);
  });
});

describe("sw.js push payloads", () => {
  it("shows imperative payloads with managed card/account data and a tag", async () => {
    const worker = await loadWorker([]);
    await worker.push({
      title: "Question",
      body: "Pick one",
      url: `${ORIGIN}/task?unc_ack=card`,
      tag: "unc:task:amber",
      notificationId: "card",
      accountId: "account",
    });
    expect(worker.shown).toEqual([
      {
        title: "Question",
        options: {
          body: "Pick one",
          tag: "unc:task:amber",
          data: {
            url: `${ORIGIN}/task?unc_ack=card`,
            notificationId: "card",
            accountId: "account",
          },
        },
      },
    ]);
  });
  it("shows declarative payloads on engines without event.notification", async () => {
    const worker = await loadWorker([]);
    await worker.push({
      web_push: 8030,
      notification: {
        title: "Task ready for review",
        body: "Ready",
        navigate: `${ORIGIN}/task?unc_ack=card`,
        tag: "unc:task:green",
      },
      unc: { notificationId: "card", accountId: "account" },
    });
    expect(worker.shown).toEqual([
      {
        title: "Task ready for review",
        options: {
          body: "Ready",
          tag: "unc:task:green",
          data: {
            url: `${ORIGIN}/task?unc_ack=card`,
            notificationId: "card",
            accountId: "account",
          },
        },
      },
    ]);
  });
  it("does not show a second notification when Safari exposes its declarative one", async () => {
    const worker = await loadWorker([]);
    await worker.push(
      {
        web_push: 8030,
        notification: { title: "Question", navigate: "/task" },
        unc: { notificationId: "card", accountId: "account" },
      },
      {},
    );
    expect(worker.shown).toEqual([]);
  });
  it("keeps legacy title/body/url payloads working", async () => {
    const worker = await loadWorker([]);
    await worker.push({ title: "Legacy", body: "Queued", url: "/task" });
    expect(worker.shown[0]).toMatchObject({
      title: "Legacy",
      options: { body: "Queued", data: { url: "/task" } },
    });
    expect(worker.shown[0]?.options.data.notificationId).toBeUndefined();
    expect(worker.shown[0]?.options.data.accountId).toBeUndefined();
  });
  it("posts click diagnostics without allowing a rejecting fetch to block navigation", async () => {
    const worker = await loadWorker([], true);
    await worker.click("/task?unc_ack=card", { notificationId: "card", tag: "unc:task:red" });
    expect(worker.fetches).toEqual([
      {
        url: "/api/push/click",
        options: {
          method: "POST",
          keepalive: true,
          body: JSON.stringify({ notificationId: "card", tag: "unc:task:red" }),
        },
      },
    ]);
    expect(worker.openedWindows).toEqual([`${ORIGIN}/task?unc_ack=card`]);
  });
});

it.each([false, true])(
  "generated push data retracts only after its own account snapshot, declarative=%s",
  async (declarative) => {
    const worker = await loadWorker([]);
    const url = `${ORIGIN}/task?unc_ack=card`;
    await worker.push(
      declarative
        ? {
            web_push: 8030,
            notification: { title: "Question", navigate: url, tag: "unc:task:amber" },
            unc: { notificationId: "card", accountId: "account" },
          }
        : {
            title: "Question",
            url,
            tag: "unc:task:amber",
            notificationId: "card",
            accountId: "account",
          },
    );
    const shown = worker.shown[0];
    if (!shown) throw new Error("worker did not show a notification");
    const close = vi.fn();
    const notification = {
      tag: shown.options.tag ?? "",
      data: JSON.parse(JSON.stringify(shown.options.data)) as JsonValue,
      close,
    };
    const store = new NotificationCardsStore();
    const registration = { getNotifications: () => Promise.resolve([notification]) };
    await closeEndedOsNotifications(registration, store.getSnapshot);
    expect(close).not.toHaveBeenCalled();
    store.apply({ accountId: "other", issuedAt: new Date(1), cards: [] });
    await closeEndedOsNotifications(registration, store.getSnapshot);
    expect(close).not.toHaveBeenCalled();
    store.apply({ accountId: "account", issuedAt: new Date(2), cards: [] });
    await closeEndedOsNotifications(registration, store.getSnapshot);
    expect(close).toHaveBeenCalledOnce();
  },
);
