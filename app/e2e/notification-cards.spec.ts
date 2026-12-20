import { expect, test, type Page } from "@playwright/test";
import { parseUserSignalJson } from "../src/lib/user-event-wire";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { createE2eMcpClient } from "./helpers/mcp";
import { captureBackgroundErrors } from "./helpers/background-errors";

function waitForNotificationSnapshot(page: Page) {
  return page
    .waitForEvent("websocket", {
      predicate: (socket) => new URL(socket.url()).pathname === "/ws/user",
    })
    .then((socket) =>
      socket.waitForEvent("framereceived", {
        predicate: (frame) =>
          parseUserSignalJson(String(frame.payload))?.type === "notificationsChanged",
      }),
    );
}

test("question cards arrive across routes, acknowledge on click, and wait in the mobile drawer", async ({
  page,
  request,
}, testInfo) => {
  const origin = testInfo.project.use.baseURL;
  if (!origin) throw new Error("Playwright baseURL missing");
  const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `notification-${unique}@example.com`,
    password: "password12345",
    handle: `notification-${unique}`,
    organizationHandle: `notifications-${unique}`,
  });
  await loginViaApi(page, seed);
  const errors = captureBackgroundErrors(page);
  try {
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      origin,
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `notifications-${unique}`,
    });
    if (!project) throw new Error("project creation failed");
    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Asks questions",
      systemPrompt: "Ask the user",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("role creation failed");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Notification-test",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("workflow creation failed");
    const mcpClients: Awaited<ReturnType<typeof createE2eMcpClient>>[] = [];
    for (let index = 0; index < 4; index++) {
      const task = await client.task.create.mutate({
        projectId: project.id,
        workflowId: workflow.id,
        slug: `question-${String(index)}`,
        title: `Notification question ${String(index)}`,
        content: "Ask a human question",
        requirePlanApproval: false,
        deliverable: "answer",
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId: project.id,
        taskId: task.id,
        preset: "executing",
      });
      const wireName = `notification_coord_${String(index)}`;
      await client.e2e.injectAgent.mutate({
        projectId: project.id,
        taskId: task.id,
        roleId: role.id,
        wireName,
      });
      mcpClients.push(
        await createE2eMcpClient(origin, {
          projectId: project.id,
          task: `task_${String(task.number)}`,
          sub: wireName,
          role: "coordinator",
          executionGeneration: 0,
        }),
      );
    }
    const socketConnected = waitForNotificationSnapshot(page);
    await page.goto("/home");
    await socketConnected;
    await expect(page.getByTestId("notification-card")).toHaveCount(0);
    const rail = page.getByRole("navigation", { name: "Sidebar modes" });
    const railBefore = await rail.boundingBox();
    const first = mcpClients[0];
    if (!first) throw new Error("first MCP client missing");
    await first.callToolText("ask_user", {
      user: seed.handle,
      questions: [{ content: "Which auth redirect should we keep?" }],
    });
    const firstCard = page.getByTestId("notification-card");
    await expect(firstCard).toBeVisible();
    await expect(firstCard).toContainText("Question");
    await expect(firstCard).toContainText("Notification question 0");
    await expect(page).toHaveURL(/\/home$/);
    const stackBounds = await page.getByTestId("notification-sidebar-stack").boundingBox();
    const sidebarBounds = await page
      .locator('[data-slot="sidebar-container"][data-side="left"]')
      .boundingBox();
    const cardBounds = await firstCard.boundingBox();
    const railAfter = await rail.boundingBox();
    if (!stackBounds || !sidebarBounds || !cardBounds || !railBefore || !railAfter)
      throw new Error("desktop notification/sidebar geometry missing");
    expect(stackBounds.x).toBe(sidebarBounds.x);
    expect(stackBounds.width).toBe(sidebarBounds.width);
    expect(stackBounds.y + stackBounds.height).toBe(cardBounds.y + cardBounds.height);
    expect(railAfter.y).toBe(railBefore.y);
    const target = await firstCard.getByRole("link").getAttribute("href");
    if (!target) throw new Error("notification task URL missing");
    await firstCard.getByRole("link").click();
    const sameTabTarget = new URL(target, origin);
    sameTabTarget.searchParams.delete("unc_ack");
    await expect(page).toHaveURL(sameTabTarget.href);
    await expect(page.getByTestId("notification-card")).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await client.notifications.list.query()).accounts.flatMap((account) => account.cards)
            .length,
      )
      .toBe(0);
    const reconnected = waitForNotificationSnapshot(page);
    await page.reload();
    await reconnected;
    await expect(page.getByTestId("notification-card")).toHaveCount(0);

    const newTabMcp = mcpClients[1];
    if (!newTabMcp) throw new Error("new-tab MCP client missing");
    await newTabMcp.callToolText("ask_user", {
      user: seed.handle,
      questions: [{ content: "Open this question in another tab" }],
    });
    const newTabCard = page.getByTestId("notification-card");
    await expect(newTabCard).toBeVisible();
    const newTabHref = await newTabCard.getByRole("link").getAttribute("href");
    if (!newTabHref) throw new Error("new-tab notification task URL missing");
    expect(new URL(newTabHref, origin).searchParams.get("unc_ack")).toBe(
      await newTabCard.getAttribute("data-notification-id"),
    );
    const originalUrl = page.url();
    const openedPage = page.context().waitForEvent("page");
    await newTabCard.getByRole("link").click({ modifiers: ["ControlOrMeta"] });
    const taskPage = await openedPage;
    const taskPageErrors = captureBackgroundErrors(taskPage);
    try {
      const newTabTarget = new URL(newTabHref, origin);
      newTabTarget.searchParams.delete("unc_ack");
      await expect(taskPage).toHaveURL(newTabTarget.href);
      await expect(taskPage.getByTestId("notification-card")).toHaveCount(0);
      await expect(
        taskPage.getByText("Notification question 1", { exact: true }).first(),
      ).toBeVisible();
      await expect(page).toHaveURL(originalUrl);
      await expect(page.getByTestId("notification-card")).toHaveCount(0);
      await expect
        .poll(
          async () =>
            (await client.notifications.list.query()).accounts.flatMap((account) => account.cards)
              .length,
        )
        .toBe(0);
      await taskPageErrors.expectNone();
    } finally {
      taskPageErrors.dispose();
      await taskPage.close();
    }

    await page.setViewportSize({ width: 390, height: 844 });
    for (const mcp of mcpClients.slice(2)) {
      await mcp.callToolText("ask_user", {
        user: seed.handle,
        questions: [{ content: "Choose the next change" }],
      });
    }
    // Mobile keeps the app usable: the cards wait at the top of the closed
    // left drawer and the toggle carries their count and severity.
    const badge = page.getByTestId("notification-toggle-badge");
    await expect(badge).toHaveText("2");
    await expect(badge).toHaveAttribute("data-severity", "amber");
    await expect(page.getByRole("dialog", { name: "Notifications" })).toHaveCount(0);
    // The desktop task panel becomes a mobile drawer on resize and holds its own
    // scroll lock. With it closed, nothing notification-related locks the page.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Task panel", exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");
    await page
      .getByRole("button", { name: "Open navigation, 2 notifications", exact: true })
      .click();
    const drawer = page.locator('[data-slot="mobile-drawer-content"][data-side="left"]');
    const overlay = drawer.getByTestId("notification-sidebar-stack");
    await expect(overlay).toBeVisible();
    await expect(overlay.getByTestId("notification-card")).toHaveCount(2);
    const drawerBounds = await drawer.boundingBox();
    const bounds = await overlay.boundingBox();
    if (!drawerBounds || !bounds) throw new Error("mobile notification/drawer geometry missing");
    expect(bounds.width).toBeLessThanOrEqual(drawerBounds.width);
    expect(bounds.height).toBeLessThan(drawerBounds.height);
    await overlay.getByRole("button", { name: "Dismiss all", exact: true }).click();
    await expect(overlay).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await client.notifications.list.query()).accounts.flatMap((account) => account.cards)
            .length,
      )
      .toBe(0);
    const clearedSnapshot = waitForNotificationSnapshot(page);
    await page.reload();
    await clearedSnapshot;
    await expect(page.getByTestId("notification-sidebar-stack")).toHaveCount(0);
    await expect(page.getByTestId("notification-toggle-badge")).toHaveCount(0);
    await errors.expectNone();
  } finally {
    errors.dispose();
  }
});

async function setNotificationPresence(page: Page, visible: boolean, focused: boolean) {
  await page.evaluate(
    ({ visible, focused }) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: visible ? "visible" : "hidden",
      });
      Object.defineProperty(document, "hasFocus", {
        configurable: true,
        value: () => focused,
      });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event(focused ? "focus" : "blur"));
    },
    { visible, focused },
  );
  expect(await page.evaluate(() => document.hasFocus())).toBe(focused);
}

test("viewed-task cards ack only with recent input, visibility and focus, and stay hidden on both viewports", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(120_000);
  const origin = testInfo.project.use.baseURL;
  if (!origin) throw new Error("Playwright baseURL missing");
  const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 14);
  const seed = await seedAuthUserAndOrg(request, {
    email: `viewed-${unique}@example.com`,
    password: "password12345",
    handle: `viewed-${unique}`,
    organizationHandle: `viewed-${unique}`,
  });
  await loginViaApi(page, seed);
  const errors = captureBackgroundErrors(page);
  try {
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      origin,
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `viewed-${unique}`,
    });
    if (!project) throw new Error("project creation failed");
    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Asks questions",
      systemPrompt: "Ask the user",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("role creation failed");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Viewed-task-test",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("workflow creation failed");
    const taskClients = [];
    for (const name of ["X", "Y"]) {
      const task = await client.task.create.mutate({
        projectId: project.id,
        workflowId: workflow.id,
        slug: `viewed-${name.toLowerCase()}`,
        title: `Auto ack ${name}`,
        content: "Ask a human question",
        requirePlanApproval: false,
        deliverable: "answer",
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId: project.id,
        taskId: task.id,
        preset: "executing",
      });
      const wireName = `viewed_${name.toLowerCase()}`;
      await client.e2e.injectAgent.mutate({
        projectId: project.id,
        taskId: task.id,
        roleId: role.id,
        wireName,
      });
      const mcp = await createE2eMcpClient(origin, {
        projectId: project.id,
        task: `task_${String(task.number)}`,
        sub: wireName,
        role: "coordinator",
        executionGeneration: 0,
      });
      taskClients.push({ task, mcp });
    }
    const x = taskClients[0];
    const y = taskClients[1];
    if (!x || !y) throw new Error("notification task fixtures missing");
    const xPath = `/${seed.organizationHandle}/${project.slug}/${String(x.task.number)}`;
    const cards = async () =>
      (await client.notifications.list.query()).accounts.flatMap((account) => account.cards);
    const pendingFor = async (taskId: string) =>
      (await cards()).filter((card) => card.taskId === taskId).length;
    const ask = async (target: typeof x, content: string) => {
      await target.mcp.callToolText("ask_user", {
        user: seed.handle,
        questions: [{ content }],
      });
    };
    let latestXBody: string | undefined;
    page.on("websocket", (socket) => {
      if (new URL(socket.url()).pathname !== "/ws/user") return;
      socket.on("framereceived", (frame) => {
        const signal = parseUserSignalJson(String(frame.payload));
        if (signal?.type === "notificationsChanged")
          latestXBody = signal.cards.find((card) => card.taskId === x.task.id)?.body;
      });
    });
    const connected = waitForNotificationSnapshot(page);
    await page.goto("/home");
    await connected;
    await ask(x, "Existing X episode");
    await ask(y, "Keep Y pending");
    await expect(page.getByTestId("notification-card")).toHaveCount(2);
    // Navigate through the task row, without the notification link's explicit ack.
    await setNotificationPresence(page, true, true);
    await page.keyboard.press("Shift");
    // The floating cards cover the task row. Activate its native link after
    // real keyboard input, without invoking the notification click handler.
    await page.getByTestId(`sidebar-task-link-${x.task.id}`).evaluate((link) => {
      if (link instanceof HTMLAnchorElement) link.click();
    });
    await expect(page).toHaveURL(new URL(xPath, origin).href);
    await expect.poll(() => pendingFor(x.task.id)).toBe(0);
    await expect.poll(() => pendingFor(y.task.id)).toBe(1);
    await expect(page.getByTestId("notification-card")).toHaveCount(1);
    await expect(page.getByTestId("notification-card")).toContainText("Auto ack Y");

    await ask(x, "New X episode while viewing X");
    await expect.poll(() => pendingFor(x.task.id)).toBe(0);
    await expect(page.getByTestId("notification-card")).toHaveCount(1);

    await setNotificationPresence(page, false, true);
    await ask(x, "Hidden X episode");
    await expect.poll(() => pendingFor(x.task.id)).toBe(1);
    await expect(page.getByTestId("notification-card")).toHaveCount(1);
    await setNotificationPresence(page, true, true);
    await expect.poll(() => pendingFor(x.task.id)).toBe(0);

    await setNotificationPresence(page, true, false);
    await ask(x, "Unfocused X episode");
    await expect.poll(() => pendingFor(x.task.id)).toBe(1);
    await page.keyboard.press("Shift");
    expect(await pendingFor(x.task.id)).toBe(1);
    await setNotificationPresence(page, true, true);
    await expect.poll(() => pendingFor(x.task.id)).toBe(0);

    await page.clock.install({ time: new Date() });
    await page.keyboard.press("Shift");
    await page.clock.fastForward(120_001);
    await ask(x, "Idle X episode");
    await expect.poll(() => pendingFor(x.task.id)).toBe(1);
    await setNotificationPresence(page, true, false);
    await setNotificationPresence(page, true, true);
    expect(await pendingFor(x.task.id)).toBe(1);
    await expect(page.getByTestId("notification-card")).toHaveCount(1);
    await page.keyboard.press("Shift");
    await expect.poll(() => pendingFor(x.task.id)).toBe(0);

    await setNotificationPresence(page, true, false);
    await ask(x, "X stays hidden for screenshots");
    await expect.poll(() => pendingFor(x.task.id)).toBe(1);
    await expect(page.getByTestId("notification-card")).toContainText("Auto ack Y");
    await page.screenshot({ path: testInfo.outputPath("viewed-task-desktop.png") });
    await client.notifications.ack.mutate({ taskId: y.task.id });
    await expect(page.getByTestId("notification-card")).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("notification-toggle-badge")).toHaveCount(0);
    // The desktop task panel becomes a mobile drawer on resize. Close its
    // independent scroll lock before checking the notification-only state.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Task panel", exact: true })).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.body.style.overflow)).not.toBe("hidden");
    expect(await pendingFor(x.task.id)).toBe(1);
    await ask(y, "Y is the only mobile card");
    await expect(page.getByTestId("notification-toggle-badge")).toHaveText("1");
    await page
      .getByRole("button", { name: "Open navigation, 1 notification", exact: true })
      .click();
    const overlay = page
      .locator('[data-slot="mobile-drawer-content"][data-side="left"]')
      .getByTestId("notification-sidebar-stack");
    await expect(overlay).toBeVisible();
    await expect(overlay.getByTestId("notification-card")).toHaveCount(1);
    await expect(overlay).toContainText("Auto ack Y");
    expect(await pendingFor(x.task.id)).toBe(1);
    await page.screenshot({ path: testInfo.outputPath("viewed-task-mobile.png") });
    await client.notifications.ack.mutate({ taskId: y.task.id });
    await expect(overlay).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 720 });

    const coldSnapshot = waitForNotificationSnapshot(page);
    await page.reload();
    await coldSnapshot;
    await expect(page.getByTestId("notification-card")).toHaveCount(0);
    await expect.poll(() => pendingFor(x.task.id)).toBe(1);
    await setNotificationPresence(page, true, true);
    expect(await pendingFor(x.task.id)).toBe(1);
    await setNotificationPresence(page, true, false);

    let ackRequests = 0;
    let releaseFirst = () => undefined;
    let firstExecuted = () => undefined;
    const executed = new Promise<void>((resolve) => {
      firstExecuted = () => {
        resolve();
        return undefined;
      };
    });
    const released = new Promise<void>((resolve) => {
      releaseFirst = () => {
        resolve();
        return undefined;
      };
    });
    const ackHandlers: Promise<void>[] = [];
    const ackRoute = /\/api\/trpc\/notifications\.ack(?:\?|$)/;
    await page.route(ackRoute, (route) => {
      const requestNumber = ++ackRequests;
      const handler = (async () => {
        const response = await route.fetch();
        if (requestNumber === 1) {
          firstExecuted();
          await released;
        }
        await route.fulfill({ response });
      })();
      ackHandlers.push(handler);
      return handler;
    });
    try {
      await page.keyboard.press("Shift");
      await setNotificationPresence(page, true, true);
      await executed;
      expect(await pendingFor(x.task.id)).toBe(0);
      await ask(x, "Second episode while the first response is held");
      await expect.poll(() => pendingFor(x.task.id)).toBe(1);
      // Wait for the changed pending snapshot on the already-connected socket.
      await expect.poll(() => latestXBody).toBe("7 questions from coordinator");
      expect(ackRequests).toBe(1);
      releaseFirst();
      await expect.poll(() => pendingFor(x.task.id)).toBe(0);
      await expect.poll(() => ackRequests).toBe(2);
      expect(ackHandlers).toHaveLength(2);
      await ackHandlers[1];
      expect(ackRequests).toBe(2);
    } finally {
      releaseFirst();
      try {
        // Unregister only after every owned fetch/fulfill has settled.
        let joined = 0;
        while (joined < ackHandlers.length) {
          const pending = ackHandlers.slice(joined);
          joined = ackHandlers.length;
          await Promise.all(pending);
        }
      } finally {
        await page.unroute(ackRoute);
      }
    }
    await errors.expectNone();
  } finally {
    errors.dispose();
  }
});
