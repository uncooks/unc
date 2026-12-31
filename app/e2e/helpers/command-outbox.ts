import { expect, type Locator, type Page, type Route, type WebSocketRoute } from "@playwright/test";
import { clientCheckpoint } from "./client-checkpoint";
import { readClientCacheStore } from "./client-db";
import type { CommandRow } from "@/lib/command-contract";
import type { JsonObject, JsonValue } from "@/lib/json-value";

export const COMMAND_UI_TIMEOUT = 20_000;
export const REFUSAL_MESSAGE = "This exact command was refused by the test gate";

/**
 * `commit-abort` and `commit-refuse` forward the gated call to the server, then
 * discard its response or replace it with a structured refusal, whatever the
 * server answered. Tests assert the resulting server state separately.
 */
type GateMode = "hold" | "pass" | "abort" | "refuse" | "commit-abort" | "commit-refuse";
interface BatchInput {
  json?: JsonObject;
}

/** The gate holds only batches containing the named procedure. Other batches keep flowing. */
export async function gateCommandProcedure(page: Page, procedure: string) {
  let mode: GateMode = "hold";
  let disposed = false;
  const isDisposed = () => disposed;
  const waiters = new Set<() => void>();
  const calls: { input: JsonObject; body: string }[] = [];
  const handler = async (route: Route) => {
    if (isDisposed()) return route.fallback();
    const request = route.request();
    const url = new URL(request.url());
    const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    const indices = procedures.flatMap((name, index) => (name === procedure ? [index] : []));
    if (!indices.length || request.method() !== "POST") return route.fallback();
    const body = request.postData() ?? "{}";
    const inputs = JSON.parse(body) as Record<string, BatchInput>;
    for (const index of indices) calls.push({ input: inputs[String(index)]?.json ?? {}, body });
    if (mode === "hold") await new Promise<void>((resolve) => waiters.add(resolve));
    try {
      if (isDisposed()) {
        await route.fallback();
        return;
      }
      if (mode === "abort") {
        await route.abort("connectionfailed");
        return;
      }
      if (mode === "commit-abort") {
        await route.fetch();
        await route.abort("connectionfailed");
        return;
      }
      if (mode !== "refuse" && mode !== "commit-refuse") {
        await route.continue();
        return;
      }
      // `refuse` never admits the gated procedure; `commit-refuse` admits it and refuses only
      // its response. Unrelated calls in the batch go through the actual server and keep
      // their original index.
      const responses = await Promise.all(
        procedures.map(async (name, index) => {
          const single = new URL(url);
          single.pathname = `/api/trpc/${name}`;
          const forward = async () => {
            const response = await route.fetch({
              url: single.href,
              postData: JSON.stringify({ "0": inputs[String(index)] }),
            });
            const result = (await response.json()) as object[];
            return result[0];
          };
          if (name === procedure && mode === "commit-refuse") await forward();
          if (name === procedure)
            return {
              error: {
                json: {
                  message: REFUSAL_MESSAGE,
                  code: -32009,
                  data: {
                    code: "CONFLICT",
                    httpStatus: 409,
                    path: name,
                    commandOutcome: "refused",
                  },
                },
              },
            };
          return forward();
        }),
      );
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(responses),
      });
    } catch {
      // Reload cancels the old document's held requests.
    }
  };
  await page.route("**/api/trpc/**", handler);
  const release = (next: GateMode = "pass") => {
    mode = next;
    for (const waiter of waiters) waiter();
    waiters.clear();
  };
  return {
    calls,
    release,
    hold: () => {
      mode = "hold";
    },
    dispose: () => {
      // Removing the last route can strand a browser request during interception teardown.
      disposed = true;
      release();
      return Promise.resolve();
    },
  };
}

/**
 * Fails every `task.commandOutcomes` lookup with a server error, so a command
 * whose outcome is unknown stays unknown and keeps retrying. The batch still
 * reaches the server, and the other queries in it keep their answers.
 */
export async function failCommandLookups(page: Page) {
  const procedure = "task.commandOutcomes";
  let disposed = false;
  const isDisposed = () => disposed;
  let failed = 0;
  const handler = async (route: Route) => {
    if (isDisposed()) return route.fallback();
    const request = route.request();
    const url = new URL(request.url());
    const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    if (request.method() !== "GET" || !procedures.includes(procedure)) return route.fallback();
    const failure = {
      error: {
        json: {
          message: "Command lookup failed by the test gate",
          code: -32603,
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: procedure },
        },
      },
    };
    try {
      const response = await route.fetch();
      const answered = isDisposed() ? null : ((await response.json()) as JsonValue);
      // The request already went to the server; do not send it again with fallback.
      if (isDisposed()) {
        await route.fulfill({ response });
        return;
      }
      const body = Array.isArray(answered)
        ? answered.map((item, index) => (procedures[index] === procedure ? failure : item))
        : failure;
      failed += procedures.filter((name) => name === procedure).length;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    } catch {
      // Reload cancels the old document's requests.
    }
  };
  await page.route("**/api/trpc/**", handler);
  return {
    failed: () => failed,
    dispose: () => {
      disposed = true;
      return Promise.resolve();
    },
  };
}

/** Install before navigation, then hold only after the initial task is ready. */
export async function gateCommandFrames(page: Page, initialProjectRefresh?: string) {
  let held = false;
  const subscribed = Promise.withResolvers<WebSocketRoute>();
  const frames: { socket: WebSocketRoute; message: string | Buffer }[] = [];
  const projectRefreshes: { socket: WebSocketRoute; message: string }[] = [];
  await page.routeWebSocket(/\/ws\/(?:ui|user)(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    const userStream = new URL(socket.url()).pathname === "/ws/user";
    socket.onMessage((message) => {
      server.send(message);
    });
    server.onMessage((message) => {
      if (held) {
        frames.push({ socket, message });
        return;
      }
      if (userStream && typeof message === "string") {
        const signal = JSON.parse(message) as { type: string; projectId?: string };
        if (
          signal.type === "projectChanged" &&
          initialProjectRefresh &&
          signal.projectId === initialProjectRefresh
        ) {
          projectRefreshes.push({ socket, message });
          return;
        }
        if (signal.type === "noticesChanged") subscribed.resolve(socket);
      }
      socket.send(message);
    });
  });
  return {
    flushInitialProjectRefreshes: async () => {
      initialProjectRefresh = undefined;
      for (const frame of projectRefreshes.splice(0)) frame.socket.send(frame.message);
      await clientCheckpoint(page, [await subscribed.promise]);
    },
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
      for (const frame of frames.splice(0)) frame.socket.send(frame.message);
    },
    count: () => frames.length,
  };
}

/**
 * Base UI keeps a closing alert dialog mounted, without `data-open`, until its exit
 * animation ends. Under load that outlasts a refusal round, so a plain
 * `getByRole("alertdialog")` can resolve the closing popup and click a button that detaches.
 */
export async function openAlertDialog(page: Page, trigger: Locator) {
  const open = page.locator('[role="alertdialog"][data-open]');
  if (await open.isVisible()) return open;
  await expect(page.getByRole("alertdialog")).toHaveCount(0, { timeout: COMMAND_UI_TIMEOUT });
  await trigger.click();
  await expect(open).toBeVisible();
  return open;
}

export async function commandRows(page: Page) {
  return readClientCacheStore<CommandRow>(page, "commands");
}

/**
 * Measure the visible commit from the first successful commands-store transaction.
 * `pendingText` narrows `selector` to elements whose trimmed text equals it.
 * `clickTransitionSelector` must first match in the click frame.
 */
export async function commandFrameProbe(
  page: Page,
  options: {
    selector: string;
    timing?: "click" | "persistence";
    pendingText?: string;
    clickTransitionSelector?: string;
  },
) {
  const { timing = "persistence" } = options;
  const handle = await page.evaluateHandle((probeOptions) => {
    const state = {
      frame: 0,
      clickFrame: -1,
      persistenceFrame: -1,
      overlayFrame: -1,
      transitionFrame: -1,
    };
    const prototype = IDBObjectStore.prototype;
    // oxlint-disable-next-line typescript/unbound-method
    const originals = { put: prototype.put, add: prototype.add };
    const trackPersistence = (store: IDBObjectStore, value: JsonValue | undefined) => {
      if (
        state.clickFrame < 0 ||
        store.transaction.db.name !== "unc-client-cache" ||
        store.name !== "commands" ||
        typeof value !== "object" ||
        value === null ||
        !("state" in value) ||
        value.state !== "queued" ||
        !("attempts" in value) ||
        value.attempts !== 0
      ) {
        return;
      }
      store.transaction.addEventListener(
        "complete",
        () => {
          if (state.persistenceFrame < 0) state.persistenceFrame = state.frame;
        },
        { once: true },
      );
    };
    prototype.put = function (value, key) {
      const request = originals.put.call(this, value, key);
      trackPersistence(this, value);
      return request;
    };
    prototype.add = function (value, key) {
      const request = originals.add.call(this, value, key);
      trackPersistence(this, value);
      return request;
    };
    let animation = 0;
    const tick = () => {
      state.frame += 1;
      animation = requestAnimationFrame(tick);
    };
    animation = requestAnimationFrame(tick);
    const click = () => {
      if (state.clickFrame < 0) state.clickFrame = state.frame;
    };
    document.addEventListener("click", click, true);
    const pendingMatches = () => {
      const { selector, pendingText } = probeOptions;
      if (pendingText === undefined) return document.querySelector(selector) !== null;
      return Array.from(document.querySelectorAll(selector)).some(
        (element) => element.textContent.trim() === pendingText,
      );
    };
    const transition = probeOptions.clickTransitionSelector;
    const observer = new MutationObserver(() => {
      if (state.clickFrame < 0) return;
      if (state.overlayFrame < 0 && pendingMatches()) state.overlayFrame = state.frame;
      if (transition && state.transitionFrame < 0 && document.querySelector(transition)) {
        state.transitionFrame = state.frame;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    return {
      state,
      dispose: () => {
        observer.disconnect();
        cancelAnimationFrame(animation);
        document.removeEventListener("click", click, true);
        prototype.put = originals.put;
        prototype.add = originals.add;
      },
    };
  }, options);
  return {
    assert: async () => {
      await expect
        .poll(() => handle.evaluate((probe) => probe.state.overlayFrame))
        .toBeGreaterThanOrEqual(0);
      if (options.clickTransitionSelector) {
        await expect
          .poll(() => handle.evaluate((probe) => probe.state.transitionFrame))
          .toBeGreaterThanOrEqual(0);
      }
      const state = await handle.evaluate((probe) => probe.state);
      if (options.clickTransitionSelector)
        expect(state.transitionFrame, JSON.stringify(state)).toBe(state.clickFrame);
      if (timing === "click") {
        expect(state.overlayFrame, JSON.stringify(state)).toBe(state.clickFrame);
        return;
      }
      expect(state.persistenceFrame, JSON.stringify(state)).toBeGreaterThanOrEqual(0);
      expect(state.overlayFrame, JSON.stringify(state)).toBeGreaterThanOrEqual(
        state.persistenceFrame,
      );
      expect(
        state.overlayFrame - state.persistenceFrame,
        JSON.stringify(state),
      ).toBeLessThanOrEqual(1);
    },
    dispose: async () => {
      await handle.evaluate((probe) => {
        probe.dispose();
      });
      await handle.dispose();
    },
  };
}

const COMMAND_EVIDENCE_PROCEDURES = new Set([
  "task.snapshot",
  "task.entity",
  "task.actions",
  "task.planSlice",
  "task.todoSlice",
  "task.resultSlice",
  "task.artifactSlice",
  "task.agentSlice",
  "task.validationSlice",
  "task.taskMetaSlice",
  "task.runtimeSlice",
  "task.goalSlice",
  "task.documentsSlice",
  "task.getValidationTarget",
  "task.projectSetupSlice",
  "task.childrenSlice",
  "task.joinableRolesSlice",
  "task.agentCommandAttempts",
  "project.getResultView",
]);

/** Bootstrap and heal reads can confirm state independently of slices and socket frames. */
export function isCommandEvidenceRequest(method: string, path: string, taskId?: string): boolean {
  if (method !== "GET") return false;
  if (taskId !== undefined && path === `/api/task-events/${taskId}`) return true;
  const prefix = "/api/trpc/";
  if (!path.startsWith(prefix)) return false;
  return decodeURIComponent(path.slice(prefix.length))
    .split(",")
    .some((procedure) => COMMAND_EVIDENCE_PROCEDURES.has(procedure));
}

/** Hold confirmation reads independently from mutation admission. */
export async function gateCommandEvidence(page: Page, taskId: string | undefined) {
  let held = false;
  let disposed = false;
  const isDisposed = () => disposed;
  const waiters = new Set<() => void>();
  let heldReads = 0;
  const handler = async (route: Route) => {
    if (isDisposed()) return route.fallback();
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const evidence = isCommandEvidenceRequest(request.method(), path, taskId);
    if (!held || !evidence) return route.fallback();
    heldReads += 1;
    await new Promise<void>((resolve) => waiters.add(resolve));
    await (isDisposed() ? route.fallback() : route.continue()).catch(() => undefined);
  };
  await page.route("**/api/**", handler);
  const release = () => {
    held = false;
    for (const done of waiters) done();
    waiters.clear();
  };
  return {
    hold: () => {
      held = true;
    },
    release,
    count: () => heldReads,
    dispose: () => {
      disposed = true;
      release();
      return Promise.resolve();
    },
  };
}

/** Every action exercises refusal, reload replay, offline recovery and evidence settlement. */
export async function exerciseQueuedCommand(options: {
  page: Page;
  procedure: string;
  taskId?: string;
  pendingSelector: string;
  /** The probe matches only `pendingSelector` elements whose trimmed text equals this. */
  pendingText?: string;
  /** Source-only progress, such as diff submission or agent start/stop, can begin on the click before persistence. */
  pendingTiming?: "click" | "persistence";
  /** A source transition, such as a menu dismissing, that must first match in the click frame. */
  clickTransitionSelector?: string;
  /** Source control, scoped to the exact action owner. The locator must stop matching while
   *  pending: the control unmounts, or an `:enabled` locator sees it disabled. */
  source?: () => Locator;
  /** Pending row locator scoped to the transcript tail, rather than the source panel. */
  destination?: () => Locator;
  /** Confirmed row for this command only, excluding older acts on the same owner. */
  confirmed?: () => Locator;
  prepare?: () => Promise<void>;
  submit: () => Promise<void>;
  remount?: () => Promise<void>;
  confirm?: () => Promise<void>;
  frames: Awaited<ReturnType<typeof gateCommandFrames>>;
  afterRefusal?: () => Promise<void>;
  /** Chat messages keep a refusal as a failed bubble; the exerciser discards it there. */
  refusedChatText?: string;
  /** Retry a refusal with the same identity when the source payload has not changed. */
  refusalReusesCommandId?: boolean;
  mergePending?: boolean;
  /** Per-surface label checks: `pending` runs with every pending assertion, `idle` after refusal and settlement. */
  labels?: { pending: () => Promise<void>; idle: () => Promise<void> };
}) {
  const { page, procedure, pendingSelector, frames } = options;
  // Actions have no timeout of their own, so a stuck click would wait for the test timeout,
  // which closes the page and leaves the diagnostic below unable to read the outbox.
  page.setDefaultTimeout(COMMAND_UI_TIMEOUT);
  const gate = await gateCommandProcedure(page, procedure);
  const evidence = await gateCommandEvidence(page, options.taskId);
  const pending = () => options.destination?.() ?? page.locator(pendingSelector);
  const assertPending = async () => {
    await expect(pending().first()).toBeVisible({ timeout: COMMAND_UI_TIMEOUT });
    if (options.destination) await expect(pending()).toHaveCount(1);
    if (options.source) await expect(options.source()).toHaveCount(0);
    if (options.confirmed) await expect(pending().or(options.confirmed())).toHaveCount(1);
    await options.labels?.pending();
  };
  try {
    await options.prepare?.();
    await expect(pending()).toHaveCount(0);
    if (options.source) await expect(options.source()).toBeVisible();
    const probe = await commandFrameProbe(page, {
      selector: pendingSelector,
      timing: options.pendingTiming,
      pendingText: options.pendingText,
      clickTransitionSelector: options.clickTransitionSelector,
    });
    try {
      await options.submit();
      await assertPending();
      await probe.assert();
    } finally {
      await probe.dispose();
    }
    await expect.poll(() => gate.calls.length).toBeGreaterThan(0);
    await expect.poll(async () => (await commandRows(page)).length).toBe(1);
    const first = gate.calls[0]?.input.commandId;
    gate.release("refuse");
    if (options.refusedChatText !== undefined) {
      const refused = await expectRefusedChatMessage(
        page,
        options.refusedChatText,
        REFUSAL_MESSAGE,
      );
      await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
      await discardRefusedChatMessage(page, refused);
    } else
      await expect(
        page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE }),
      ).toBeVisible();
    await expect.poll(async () => (await commandRows(page)).length).toBe(0);
    await expect(pending()).toHaveCount(0);
    if (options.confirmed) await expect(options.confirmed()).toHaveCount(0);
    if (options.source) await expect(options.source()).toBeVisible();
    await options.labels?.idle();
    await options.afterRefusal?.();

    gate.hold();
    await options.prepare?.();
    await options.submit();
    await assertPending();
    await expect.poll(async () => (await commandRows(page)).length).toBe(1);
    const row = (await commandRows(page))[0];
    if (!row) throw new Error("No durable queued command");
    if (options.refusalReusesCommandId) expect(row.commandId).toBe(first);
    else expect(row.commandId).not.toBe(first);
    gate.release("abort");
    await expect.poll(async () => (await commandRows(page))[0]?.hadUnknownAttempt).toBe(true);
    await assertPending();
    gate.hold();
    const beforeReload = gate.calls.length;
    await page.reload({ waitUntil: "domcontentloaded" });
    await options.remount?.();
    await assertPending();
    await expect
      .poll(() => gate.calls.length, { timeout: COMMAND_UI_TIMEOUT })
      .toBeGreaterThan(beforeReload);
    expect((await commandRows(page))[0]?.commandId).toBe(row.commandId);
    expect(gate.calls.at(-1)?.input).toEqual(row.payload);

    await page.context().setOffline(true);
    gate.release("abort");
    await expect.poll(async () => (await commandRows(page))[0]?.state).toBe("unknown");
    await assertPending();
    gate.hold();
    const beforeOnline = gate.calls.length;
    await page.context().setOffline(false);
    await expect
      .poll(() => gate.calls.length, { timeout: COMMAND_UI_TIMEOUT })
      .toBeGreaterThan(beforeOnline);
    expect(gate.calls.at(-1)?.input).toEqual(row.payload);
    frames.hold();
    evidence.hold();
    gate.release();
    await expect.poll(async () => (await commandRows(page))[0]?.state).toBe("accepted");
    await assertPending();
    // A completed RPC alone leaves the optimistic command pending while both evidence channels are held.
    await options.confirm?.();
    await expect.poll(() => frames.count()).toBeGreaterThan(0);
    await expect.poll(() => evidence.count()).toBeGreaterThan(0);
    await assertPending();
    frames.release();
    evidence.release();
    await expect
      .poll(async () => (await commandRows(page)).length, { timeout: COMMAND_UI_TIMEOUT })
      .toBe(0);
    if (!options.mergePending)
      await expect(pending()).toHaveCount(0, { timeout: COMMAND_UI_TIMEOUT });
    await options.labels?.idle();
    if (options.confirmed) {
      await expect(options.confirmed()).toHaveCount(1, { timeout: COMMAND_UI_TIMEOUT });
      await expect(options.confirmed()).toBeVisible();
      await expect(pending().or(options.confirmed())).toHaveCount(1);
    }
  } catch (error) {
    console.error(
      "Queued command diagnostic",
      procedure,
      JSON.stringify(await commandRows(page)),
      await pending().count(),
    );
    throw error;
  } finally {
    await page.context().setOffline(false);
    gate.release();
    evidence.release();
    frames.release();
    await gate.dispose();
    await evidence.dispose();
  }
}

/**
 * A refused chat message stays in the transcript as a failed bubble carrying the
 * refusal, with Retry and Discard; the composer is not refilled.
 */
export async function expectRefusedChatMessage(
  page: Page,
  text: string,
  error: string,
  timeout = COMMAND_UI_TIMEOUT,
) {
  const row = page.getByTestId("local-command-row").filter({ hasText: text });
  await expect(row.locator('[data-delivery-failed="true"]')).toBeVisible({ timeout });
  await expect(row.getByTestId("chat-delivery-failure-line")).toContainText(error);
  await expect(row.getByTestId("chat-bubble-retry")).toBeVisible();
  await expect(row.getByTestId("chat-bubble-discard")).toBeVisible();
  return row;
}

/** Discards a refused chat message; it leaves the transcript and the command store. */
export async function discardRefusedChatMessage(page: Page, row: Locator) {
  const commandId = await row.getAttribute("data-command-id");
  await row.getByTestId("chat-bubble-discard").click();
  await expect(row).toHaveCount(0);
  await expect
    .poll(async () => (await commandRows(page)).some((command) => command.commandId === commandId))
    .toBe(false);
}
