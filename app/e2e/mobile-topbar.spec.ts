import { gotoResolved } from "./helpers/nav";
/**
 * Verification spec: mobile PWA top-bar layout fixes.
 *
 * 1. The app-inset context label (RealtimeStatusIndicator) truncates a long
 *    task title and stays clear of the two drawer-toggle buttons.
 * 2. Only the top-bar context label shows `unc` on the mobile home page.
 *
 * Not covered here: iOS native edge-swipe suppression (useEdgeDrawerGesture
 * preventDefault) — that behaviour only manifests on a real iOS WebKit gesture
 * and cannot be observed in headless Chromium.
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { captureBackgroundErrors } from "./helpers/background-errors";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

const LONG_TITLE =
  "Refactor the mobile PWA gesture layer so drawers follow the finger and never trigger iOS back navigation while rotating between a notched landscape workspace and the full portrait task transcript";

async function bounds(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Missing bounds for ${locator.toString()}`);
  return box;
}

// Do not let locator actions scroll a displaced control into view.
async function tapCenter(page: Page, locator: Locator) {
  const { x, y, width, height } = await bounds(locator);
  await page.touchscreen.tap(x + width / 2, y + height / 2);
}

test.describe("mobile top-bar layout", () => {
  test.describe.configure({ mode: "default" });
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let taskId = "";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request, browser }, testInfo) => {
    test.setTimeout(120_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-topbar-${unique}@example.com`,
      password: "password12345",
      handle: `pwtopbar${unique.slice(0, 8)}`,
      organizationHandle: `topbar-org-${unique}`,
    });
    const origin = projectBaseURL();
    const context = await browser.newContext({ baseURL: origin });
    try {
      const page = await context.newPage();
      await loginViaApi(page, { email: seed.email, password: seed.password });
      const cookies = await page.context().cookies();
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      const client = createTrpcClient(origin, cookieHeader);

      const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;

      const projectResult = await client.projectRemotes.createForAccount.mutate({
        accountId: seed.organizationId,
        slug: `topbar-${unique}`,
      });
      if (!projectResult) throw new Error("Failed to create project");
      projectId = projectResult.id;

      const role = await client.role.create.mutate({
        projectId,
        name: "Coordinator",
        description: "Task coordinator",
        systemPrompt: "Coordinate the task",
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

      const taskResult = await client.task.create.mutate({
        projectId,
        workflowId: workflow.id,
        slug: `topbar-task-${unique.slice(0, 12)}`,
        title: LONG_TITLE,
        content: "Body",
        deliverable: "answer",
        requirePlanApproval: false,
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: taskResult.id,
        preset: "executing",
      });
      taskId = taskResult.id;
      for (const source of ["slack", "github", "gitlab", "webhook", "schedule"] as const) {
        const task = await client.task.create.mutate({
          projectId,
          workflowId: workflow.id,
          slug: `source-${source}`,
          title: `${source} task`,
          content: "Source fixture",
          deliverable: "answer",
        });
        await client.e2e.setSidebarTaskSource.mutate({ projectId, taskId: task.id, source });
      }
    } finally {
      await context.close();
    }
  });

  test("task page: context label truncates and clears the toggles", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.waitForLoadState("networkidle");

    // The centered context label shows `#<n> <title>` and must overflow-hidden.
    const label = page.getByText(new RegExp(`#\\d+ ${LONG_TITLE.slice(0, 20)}`));
    await expect(label).toBeVisible({ timeout: 10_000 });

    // It must not extend under the left/right toggle buttons: its right edge
    // stays left of the right toggle's left edge, and vice-versa. The label
    // swaps between a <span> and the jump <button> as the transcript scroller
    // registers and the status pill comes and goes, so a measured node can
    // detach mid-read; retry the whole measurement until it reads one node.
    const leftToggle = page.getByRole("button", { name: "Open navigation" });
    const rightToggle = page.getByRole("button", { name: "Open task panel" });
    await expect(async () => {
      const labelBox = await label.boundingBox();
      const leftBox = await leftToggle.boundingBox();
      const rightBox = await rightToggle.boundingBox();
      expect(labelBox).not.toBeNull();
      expect(leftBox).not.toBeNull();
      expect(rightBox).not.toBeNull();
      if (labelBox && leftBox && rightBox) {
        expect(labelBox.x).toBeGreaterThanOrEqual(leftBox.x + leftBox.width - 1);
        expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(rightBox.x + 1);
      }
    }).toPass({ timeout: 10_000 });

    await page.screenshot({ path: "test-results/mobile-topbar-task.png" });
  });

  test("landscape notch clears the full rail and collapsed navigation", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/task/${taskId}`);
    await page.setViewportSize({ width: 844, height: 390 });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 48 } });

    const rail = page.getByRole("navigation", { name: "Sidebar modes" });
    const modes = rail.locator('[data-testid^="sidebar-mode-"]');
    await expect(modes).toHaveCount(6);
    const search = rail.getByRole("button", { name: "Search everything" });
    const main = page.locator('[data-slot="sidebar-inset"]');
    const panel = page.locator('[data-slot="sidebar-container"][data-side="left"]');
    await expect(async () => {
      expect((await bounds(modes.first())).x).toBeGreaterThanOrEqual(48);
      const box = await bounds(search);
      expect(box.x + box.width).toBeLessThanOrEqual((await bounds(main)).x);
    }).toPass({ timeout: 10_000 });
    await tapCenter(page, search);
    await expect(page.getByTestId("search-palette-input")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("search-palette")).toBeHidden();

    const nav = page.getByRole("button", { name: /^Open navigation/ });
    await tapCenter(page, nav);
    const label = page.getByText(new RegExp(`#\\d+ ${LONG_TITLE.slice(0, 20)}`));
    await expect(async () => {
      const sidebar = await bounds(panel);
      expect(sidebar.x + sidebar.width).toBeLessThanOrEqual(0);
      expect((await bounds(main)).x).toBe(0);
      const left = await bounds(nav);
      expect(left.x).toBeGreaterThanOrEqual(48);
      expect(await label.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
      const title = await bounds(label);
      expect(title.x).toBeGreaterThanOrEqual(left.x + left.width);
      const right = await bounds(page.getByRole("button", { name: "Open task panel" }));
      expect(title.x + title.width).toBeLessThanOrEqual(right.x);
    }).toPass({ timeout: 10_000 });
    await tapCenter(page, nav);
    await expect.poll(async () => (await bounds(panel)).x).toBe(0);
  });

  test("portrait bar and drawer receive taps on a displaced document after rotation", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `/api/go/task/${taskId}`);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.getByTestId("sidebar-mode-more")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => {
      const tail = document.createElement("div");
      tail.style.cssText = "position:absolute;top:100vh;height:120px;width:1px";
      document.body.append(tail);
      window.scrollTo(0, 48);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(48);
    const nav = page.getByRole("button", { name: /^Open navigation/ });
    const right = page.getByRole("button", { name: "Open task panel" });
    const label = page.getByText(new RegExp(`#\\d+ ${LONG_TITLE.slice(0, 20)}`));
    for (const control of [nav, right, label]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    await tapCenter(page, nav);
    const drawer = page.getByRole("dialog", { name: "Sidebar", exact: true });
    await expect.poll(async () => (await bounds(drawer)).x).toBe(0);
    await tapCenter(page, drawer.getByRole("button", { name: "Search everything" }));
    await expect(page.getByTestId("search-palette-input")).toBeVisible();
  });

  test("home page: no duplicate unc heading", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${origin}/`);
    await page.waitForLoadState("networkidle");

    // Exactly one accessible `unc` mark on screen, in the top bar. The current
    // brand projection is an SVG image rather than duplicate product-name text.
    await expect(page.getByRole("img", { name: "unc" })).toHaveCount(1);
    // No heading element with that text.
    await expect(page.getByRole("heading", { name: "unc" })).toHaveCount(0);

    await page.screenshot({ path: "test-results/mobile-home.png" });
  });
});
