import { clientCheckpoint, installClientWorkObserver } from "./helpers/client-checkpoint";
import { sealForAccount } from "./helpers/sealed-secrets";
import superjson, { type SuperJSONResult } from "superjson";
import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { openProjectSettings } from "./helpers/sidebar";
import { captureTrpcProcedureCalls } from "./helpers/trpc-request-capture";
import { installUserSocketController } from "./helpers/ws-reconnect";
import { renderedAbandonActionCredentials } from "./helpers/task-action";

type JsonPayload =
  | null
  | boolean
  | number
  | string
  | JsonPayload[]
  | { [key: string]: JsonPayload };

interface CapturedTaskEntityFrame {
  raw: string;
  fromVersion: number | null;
  toVersion: number;
  entity: Record<string, JsonPayload> | null;
}

async function installTaskEntityFrameProxy(page: Page, taskId: string) {
  let disconnectedUsers = 0;
  let disconnectedUi = 0;
  const userRoutes: WebSocketRoute[] = [];
  const uiRoutes: WebSocketRoute[] = [];
  const frames: CapturedTaskEntityFrame[] = [];
  let forwardTaskFrames = true;
  const latestRoutes = () => {
    const user = userRoutes.at(-1);
    const ui = uiRoutes.at(-1);
    if (!user || !ui) throw new Error("Missing task socket");
    return [user, ui];
  };

  function connect(pageSocket: WebSocketRoute, captureFrames: boolean) {
    const serverSocket = pageSocket.connectToServer();
    serverSocket.onMessage((message) => {
      const raw = String(message);
      try {
        const frame = JSON.parse(raw) as {
          type?: string;
          taskId?: string;
          fromVersion?: number | null;
          toVersion?: number;
          entity?: Record<string, JsonPayload> | null;
        };
        // The compatibility card carries a full entity and would hide whether
        // the client applied or healed the change frame under test.
        if (frame.type === "taskCardChanged" && frame.taskId === taskId) return;
        if (
          frame.type === "TaskEntityChanged" &&
          frame.taskId === taskId &&
          typeof frame.toVersion === "number" &&
          (typeof frame.fromVersion === "number" || frame.fromVersion === null)
        ) {
          if (captureFrames) {
            frames.push({
              raw,
              fromVersion: frame.fromVersion,
              toVersion: frame.toVersion,
              entity: frame.entity ?? null,
            });
          }
          if (!forwardTaskFrames) return;
        }
      } catch {
        // Other user-socket messages are forwarded without inspection.
      }
      pageSocket.send(message);
    });
  }

  await page.routeWebSocket(/\/ws\/user(\?|$)/, (pageSocket) => {
    userRoutes.push(pageSocket);
    connect(pageSocket, true);
  });
  await page.routeWebSocket(/\/ws\/ui(\?|$)/, (pageSocket) => {
    uiRoutes.push(pageSocket);
    connect(pageSocket, false);
  });
  await installClientWorkObserver(page);

  return {
    frames,
    setForwardTaskFrames(value: boolean) {
      forwardTaskFrames = value;
    },
    deliver(raw: string) {
      userRoutes.at(-1)?.send(raw);
    },
    checkpoint: () => clientCheckpoint(page, latestRoutes()),
    async disconnect() {
      disconnectedUsers = userRoutes.length;
      disconnectedUi = uiRoutes.length;
      await Promise.all([userRoutes.at(-1)?.close(), uiRoutes.at(-1)?.close()]);
    },
    async waitForConnection() {
      await expect.poll(() => userRoutes.length).toBeGreaterThan(0);
      await expect.poll(() => uiRoutes.length).toBeGreaterThan(0);
    },
    async waitForAutoReconnect() {
      await expect.poll(() => userRoutes.length).toBeGreaterThan(disconnectedUsers);
      await expect.poll(() => uiRoutes.length).toBeGreaterThan(disconnectedUi);
      await clientCheckpoint(page, latestRoutes());
    },
  };
}

/**
 * Call before navigating; await the result once the page has painted. The
 * sidebar paints before the boot reconcile page (`task.listCardChanges`), lazy
 * chunks and route prefetches settle, and that work can still land on, or be
 * cut by, whatever the test does next.
 */
function watchBootReconcile(page: Page): () => Promise<void> {
  const bootPage = page.waitForResponse((response) =>
    response.url().includes("task.listCardChanges"),
  );
  return async () => {
    await bootPage;
    await page.waitForLoadState("networkidle");
  };
}

async function openSearchPalette(page: Page) {
  await page.getByTestId("sidebar-global-search-trigger").click();
  const input = page.getByTestId("search-palette-input");
  await expect(input).toBeVisible({ timeout: 10_000 });
  return input;
}

/**
 * Client C (merge) — "scalable client cache" Step 6. On a genuine `/ws/user`
 * reconnect, `onResync` (`app/src/contexts/user-ui-events.tsx`) runs
 * `reconcileTaskLists`: bounded per-project `task.listCardChanges` pages,
 * merged into each cached `task.list` instance via `mergeTaskListDelta` /
 * `taskMatchesListInput` (`app/src/lib/task-card-patch.ts`), while every
 * OTHER `/ws/user`-driven query (project.list, task.searchAll,
 * task.countDone, role/workflow/runtime, goal-children) still gets the
 * original blanket `utils.invalidate({ predicate: q => !isTaskListQuery(...) })`
 * catch-up (N1).
 *
 * Reconnect trigger: see `helpers/ws-reconnect.ts` for why this uses
 * `page.routeWebSocket` to genuinely sever + auto-heal the `/ws/user`
 * connection, rather than `context.setOffline` (doesn't reliably close an
 * open WebSocket under Chromium's offline emulation — confirmed against the
 * real client) or a synthetic `visibilitychange` (forces a reconnect, but
 * the OLD socket stays live and subscribed the whole time up to that point,
 * so a change made "during" it is delivered by the ordinary live-push path
 * before the reconnect ever runs — it can't isolate the delta-merge
 * behavior from the pre-existing live-push behavior). Every fixture mutation
 * below goes through a separate out-of-band tRPC `client` (a plain Node HTTP
 * connection, unaffected by the page's WS state), applied strictly between
 * `disconnect()` and `waitForAutoReconnect()` so it is genuinely missed by
 * the page's socket, not just raced against it.
 */
test.describe("task.list reconnect delta (B1/N1/N2)", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";

  let taskUnchangedId = "";
  let taskFrameId = "";
  let taskContentId = "";
  let taskArchiveId = "";
  let taskXArchivedReferencedId = "";
  let taskYLiveReferencerId = "";
  let workflowId = "";

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-reconnect-delta-${unique}@example.com`,
      password: "password12345",
      handle: `pwreconnectdelta-${unique}`,
      organizationHandle: `reconnect-delta-e2e-org-${unique}`,
    });
  });

  test("setup: project + fixture tasks for each scenario", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `reconnect-delta-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create role");
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;

    async function mkTask(
      title: string,
      status: "created" | "running" = "running",
      relatedTaskId?: string,
    ) {
      const t = await client.task.create.mutate({
        projectId,
        workflowId,
        slug: `t-${crypto.randomUUID().slice(0, 8)}`,
        title,
        content: "c",
        requirePlanApproval: false,
        ...(relatedTaskId ? { relatedTaskId } : {}),
      });
      if (status === "running") {
        await client.e2e.setTaskStatePreset.mutate({
          projectId,
          taskId: t.id,
          preset: "executing",
        });
      }
      return t.id;
    }

    taskUnchangedId = await mkTask("Reconnect: unchanged control");
    taskFrameId = await mkTask("Reconnect: frame baseline");
    taskContentId = await mkTask("Reconnect: content before change");
    taskArchiveId = await mkTask("Reconnect: will be archived");

    // N2 fixture: an already-archived task, referenced by a live task. The
    // server keeps it in the default (includeArchived:false) `task.list`, and
    // the Tasks pane shows it only in the referencer's row tooltip.
    taskXArchivedReferencedId = await mkTask("Reconnect: archived-but-referenced (X)", "running");
    await client.task.updateStatus.mutate({
      projectId,
      id: taskXArchivedReferencedId,
      ...(await renderedAbandonActionCredentials(client, projectId, taskXArchivedReferencedId)),
    });
    taskYLiveReferencerId = await mkTask(
      "Reconnect: live referencer (Y)",
      "running",
      taskXArchivedReferencedId,
    );

    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskUnchangedId}`)).toBeVisible({
      timeout: 10_000,
    });
    // Baseline for N2: Y has a row, archived X has none.
    const pane = page.getByTestId("sidebar-tasks-pane");
    await expect(pane.getByTestId(`sidebar-task-link-${taskYLiveReferencerId}`)).toBeVisible({
      timeout: 10_000,
    });
    await expect(pane.getByTestId(`sidebar-task-link-${taskXArchivedReferencedId}`)).toHaveCount(0);
  });

  test("B1(a): a content-only change made while genuinely disconnected is patched into the left-nav on reconnect", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskContentId}`)).toBeVisible({
      timeout: 10_000,
    });

    const capture = captureTrpcProcedureCalls(page, "task.listCardChanges", "afterCursor");
    await sock.disconnect();
    const newTitle = `Reconnect: content AFTER change ${String(Date.now())}`;
    await client.task.update.mutate({ projectId, taskId: taskContentId, title: newTitle });
    await sock.waitForAutoReconnect();

    await expect(page.getByText(newTitle)).toBeVisible({ timeout: 10_000 });
    // The reconnect must use the durable cursor feed, not a full list refetch.
    expect(capture.calls.some((c) => c.hasKey)).toBe(true);
    capture.dispose();
  });

  test("one exact frame updates sidebar, search, and detail from the hydrated entity", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const proxy = await installTaskEntityFrameProxy(page, taskFrameId);
    await gotoResolved(page, `${origin}/api/go/task/${taskFrameId}`);
    await expect(page.getByLabel("Task title")).toHaveValue("Reconnect: frame baseline", {
      timeout: 10_000,
    });
    await proxy.waitForConnection();

    await proxy.disconnect();
    const titleMarker = `normalized-${String(Date.now())}`;
    const hydratedTitle = `${titleMarker} hydrated baseline`;
    await client.task.update.mutate({ projectId, taskId: taskFrameId, title: hydratedTitle });
    await proxy.waitForAutoReconnect();
    await expect(page.getByLabel("Task title")).toHaveValue(hydratedTitle, { timeout: 10_000 });

    const searchInput = await openSearchPalette(page);
    const initialSearchResponse = page.waitForResponse((response) =>
      decodeURIComponent(new URL(response.url()).pathname).includes("search.everything"),
    );
    await searchInput.fill(titleMarker);
    await initialSearchResponse;
    const sidebarTask = page.getByTestId(`sidebar-task-link-${taskFrameId}`);
    const searchTask = page.getByTestId(`search-palette-result-backlog:${taskFrameId}`);
    await expect(sidebarTask).toContainText(hydratedTitle, { timeout: 10_000 });
    await expect(searchTask).toContainText(hydratedTitle, { timeout: 10_000 });

    const baseline = await client.task.entity.query({ projectId, id: taskFrameId });
    const baselineVersion = baseline?.version;
    if (baselineVersion == null) {
      throw new Error("Reconnect entity hydration has no version");
    }
    const snapshotCapture = captureTrpcProcedureCalls(page, "task.snapshot", "taskId");
    const captures = [
      captureTrpcProcedureCalls(page, "task.entity", "id"),
      snapshotCapture,
      captureTrpcProcedureCalls(page, "task.list", "projectId"),
      captureTrpcProcedureCalls(page, "search.everything", "query"),
    ];
    proxy.frames.splice(0);
    const framedTitle = `${titleMarker} exact frame`;
    await client.task.update.mutate({ projectId, taskId: taskFrameId, title: framedTitle });

    await expect(page.getByLabel("Task title")).toHaveValue(framedTitle, { timeout: 10_000 });
    await expect(sidebarTask).toContainText(framedTitle, { timeout: 10_000 });
    await expect(searchTask).toContainText(framedTitle, { timeout: 10_000 });
    await expect.poll(() => proxy.frames).toHaveLength(1);
    expect(proxy.frames[0]).toMatchObject({
      fromVersion: baselineVersion,
      entity: { title: framedTitle },
    });
    await proxy.checkpoint();
    for (const capture of captures) {
      // Background cache warm-up can fetch other tasks, not the framed task.
      const calls =
        capture === snapshotCapture
          ? capture.calls.filter((call) => call.url.includes(taskFrameId))
          : capture.calls;
      expect(calls).toHaveLength(0);
      capture.dispose();
    }
  });

  test("a dropped frame, reversed delivery, and duplicates converge through one entity heal", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const proxy = await installTaskEntityFrameProxy(page, taskFrameId);
    proxy.setForwardTaskFrames(false);
    const before = await client.task.entity.query({ projectId, id: taskFrameId });
    if (before?.version == null) throw new Error("Frame fixture has no version");
    const beforeVersion = before.version;
    const bootSettled = watchBootReconcile(page);
    await gotoResolved(page, `${origin}/api/go/task/${taskFrameId}`);
    await proxy.waitForConnection();
    // Let the page's own reads land BEFORE mutating. The proxy blocks frames but
    // cannot block HTTP, and `task.list`/`task.snapshot` hydrate the entity cache
    // through `useNormalizedData` — a response arriving after the mutations
    // carries the final version, so `applyFrame` answers "superseded" and the
    // delayed frame below has nothing left to heal. The sidebar row proves
    // `task.list` resolved; the title proves the detail read did.
    await expect(page.getByTestId(`sidebar-task-link-${taskFrameId}`)).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByLabel("Task title")).toHaveValue(before.title, { timeout: 10_000 });
    // The boot reconcile page reads every card too and lands after first paint.
    await bootSettled();

    const entityFetches = captureTrpcProcedureCalls(page, "task.entity", "id");
    const firstTitle = `Reconnect: dropped frame ${String(Date.now())}`;
    const finalTitle = `Reconnect: final frame ${String(Date.now())}`;
    await client.task.update.mutate({ projectId, taskId: taskFrameId, title: firstTitle });
    await client.task.update.mutate({ projectId, taskId: taskFrameId, title: finalTitle });
    await expect.poll(() => proxy.frames.length).toBe(2);

    const first = proxy.frames[0];
    const second = proxy.frames[1];
    if (!first || !second) throw new Error("Expected two captured entity frames");
    expect(first.fromVersion).toBe(beforeVersion);
    expect(second.fromVersion).toBe(first.toVersion);

    proxy.deliver(second.raw);
    await expect(page.getByLabel("Task title")).toHaveValue(finalTitle, { timeout: 10_000 });
    await expect.poll(() => entityFetches.calls.length).toBe(1);

    proxy.deliver(first.raw);
    proxy.deliver(second.raw);
    await proxy.checkpoint();
    await expect(page.getByLabel("Task title")).toHaveValue(finalTitle);
    expect(entityFetches.calls).toHaveLength(1);
    entityFetches.dispose();
  });

  test("an invalid entity frame heals without applying its payload", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const proxy = await installTaskEntityFrameProxy(page, taskFrameId);
    await gotoResolved(page, `${origin}/api/go/task/${taskFrameId}`);
    await proxy.waitForConnection();
    const canonical = await client.task.entity.query({ projectId, id: taskFrameId });
    if (!canonical) throw new Error("Invalid-frame fixture is missing");
    await expect(page.getByLabel("Task title")).toHaveValue(canonical.title, { timeout: 10_000 });

    const entityFetches = captureTrpcProcedureCalls(page, "task.entity", "id");
    proxy.deliver(
      JSON.stringify({
        type: "TaskEntityChanged",
        taskId: taskFrameId,
        projectId,
        fromVersion: canonical.version,
        toVersion: "invalid",
        entity: { title: "must not render" },
        lazySlices: [],
        actions: [],
      }),
    );

    await expect.poll(() => entityFetches.calls.length).toBe(1);
    await expect(page.getByLabel("Task title")).toHaveValue(canonical.title);
    entityFetches.dispose();
  });

  test("B1(d): more than one bounded reconnect page is applied", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    const bootSettled = watchBootReconcile(page);
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskUnchangedId}`)).toBeVisible({
      timeout: 10_000,
    });
    // Going offline under boot work fails it and leaves the reconnect racing
    // its retries, so the network is cut only once the page is quiet.
    await bootSettled();

    const capture = captureTrpcProcedureCalls(page, "task.listCardChanges", "throughCursor");
    // routeWebSocket closes the live socket, while offline mode prevents its
    // fixed two-second retry from reconnecting halfway through this larger
    // fixture. The out-of-band Node tRPC client remains online.
    await page.context().setOffline(true);
    await sock.disconnect();
    const marker = `multipage-${String(Date.now())}`;
    const created: string[] = [];
    // Batches keep request pressure reasonable while still allocating more
    // than the server's 128-card page cap during one disconnected interval.
    for (let offset = 0; offset < 130; offset += 10) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(10, 130 - offset) }, async (_, index) => {
          const n = offset + index;
          return client.task.create.mutate({
            projectId,
            workflowId,
            slug: `${marker}-${String(n)}`,
            title: `${marker} card ${String(n)}`,
            content: "c",
            requirePlanApproval: false,
          });
        }),
      );
      created.push(...batch.map((task) => task.id));
    }
    await page.context().setOffline(false);
    await sock.waitForAutoReconnect();

    await expect(page.getByTestId(`sidebar-task-link-${created.at(-1) ?? "missing"}`)).toBeVisible({
      timeout: 30_000,
    });
    // Two requests prove this reconnect crossed the 128 row boundary. Stable
    // throughCursor propagation is asserted at the router and client layers.
    await expect.poll(() => capture.calls.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    capture.dispose();
  });

  test("B1(b): a task archived while genuinely disconnected is removed from the default sidebar on reconnect", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskArchiveId}`)).toBeVisible({
      timeout: 10_000,
    });

    await sock.disconnect();
    await client.task.updateStatus.mutate({
      projectId,
      id: taskArchiveId,
      ...(await renderedAbandonActionCredentials(client, projectId, taskArchiveId)),
    });
    await sock.waitForAutoReconnect();

    await expect(page.getByTestId(`sidebar-task-link-${taskArchiveId}`)).toHaveCount(0, {
      timeout: 10_000,
    });
  });

  test("B1: a no-change reconnect never issues a task.list refetch", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await expect(page.getByTestId(`sidebar-task-link-${taskUnchangedId}`)).toBeVisible({
      timeout: 10_000,
    });

    // Settle cursor changes made by prior serial scenarios. Live websocket
    // patches do not advance the durable reconnect watermark by design.
    await sock.disconnect();
    await sock.waitForAutoReconnect();
    const capture = captureTrpcProcedureCalls(page, "task.list", "projectId");
    await sock.disconnect();
    // No mutation at all — genuinely nothing changed while disconnected.
    await sock.waitForAutoReconnect();

    // The durable cursor feed is separate from `task.list`. A no-change pass
    // must not refetch the mounted full list.
    expect(capture.calls).toHaveLength(0);
    capture.dispose();
  });

  test("N1: a non-task.list settings query refreshes on reconnect", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await openProjectSettings(page, projectId, "workflows");
    const section = page.getByTestId("settings-workflows-section");
    await expect(section).toContainText("Default", { timeout: 10_000 });
    await sock.disconnect();
    const name = `Reconnect-workflow-${crypto.randomUUID().slice(0, 8)}`;
    await client.workflow.update.mutate({ projectId, id: workflowId, name });
    await sock.waitForAutoReconnect();
    await expect(section).toContainText(name, { timeout: 10_000 });
  });

  test("N2: an archived-but-referenced task is retained (not dropped) when its own card changes on reconnect", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    // X must reach Y's tooltip only through the default `task.list` and its
    // reconnect delta. Two other sources could supply it: `task.listDone`,
    // which the pane loads while Y references an archived task and refetches
    // on resync, and the `task.relatedChain` read a tooltip makes when its
    // pool runs out. The first answers empty; the second must never run.
    const relatedChainCalls: string[] = [];
    await page.route("**/api/trpc/**", async (route) => {
      const url = new URL(route.request().url());
      const procedures = decodeURIComponent(
        url.pathname.slice(url.pathname.indexOf("/api/trpc/") + "/api/trpc/".length),
      ).split(",");
      if (procedures.includes("task.relatedChain")) relatedChainCalls.push(url.pathname);
      if (!procedures.includes("task.listDone")) {
        await route.continue();
        return;
      }
      const batched = url.searchParams.has("batch");
      interface Entry {
        result?: { data?: SuperJSONResult };
      }
      const upstream = await route.fetch();
      const rawPayload = JSON.parse(await upstream.text()) as Entry[] | Entry;
      const payload: Entry[] = Array.isArray(rawPayload) ? rawPayload : [rawPayload];
      for (const [index, procedure] of procedures.entries()) {
        if (procedure !== "task.listDone" || !payload[index]?.result) continue;
        payload[index] = { result: { data: superjson.serialize([]) } };
      }
      await route.fulfill({
        response: upstream,
        body: JSON.stringify(batched ? payload : payload[0]),
      });
    });

    await loginViaApi(page, { email: seed.email, password: seed.password });
    const sock = await installUserSocketController(page);
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    const pane = page.getByTestId("sidebar-tasks-pane");
    const rowY = pane.getByTestId(`sidebar-task-link-${taskYLiveReferencerId}`);
    const chainX = page
      .getByTestId(`sidebar-task-tooltip-${taskYLiveReferencerId}`)
      .getByTestId(`sidebar-task-tooltip-chain-${taskXArchivedReferencedId}`);
    await expect(rowY).toBeVisible({ timeout: 10_000 });
    await expect(pane.getByTestId(`sidebar-task-link-${taskXArchivedReferencedId}`)).toHaveCount(0);
    await rowY.hover();
    await expect(chainX).toContainText("Reconnect: archived-but-referenced (X)", {
      timeout: 10_000,
    });
    await page.mouse.move(0, 0);
    await expect(chainX).toHaveCount(0);

    // Change X's own card (title) while disconnected. X stays archived, but
    // its card changes, so it is in the reconnect delta, and the merge must
    // keep it in the default list with the new title.
    const newXTitle = `Reconnect: X renamed while disconnected ${String(Date.now())}`;
    await sock.disconnect();
    await client.task.update.mutate({
      projectId,
      taskId: taskXArchivedReferencedId,
      title: newXTitle,
    });
    await sock.waitForAutoReconnect();

    await expect(pane.getByTestId(`sidebar-task-link-${taskXArchivedReferencedId}`)).toHaveCount(0);
    await rowY.hover();
    await expect(chainX).toContainText(newXTitle, { timeout: 10_000 });
    expect(relatedChainCalls).toEqual([]);
  });
});
