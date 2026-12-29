import { openPlanRegionComment } from "./helpers/plan-region-comment";
import { test, expect, type Locator, type Page } from "@playwright/test";
import superjson from "superjson";
import { captureTrpcProcedureCalls } from "./helpers/trpc-request-capture";
import { installUserSocketController } from "./helpers/ws-reconnect";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openQuickCreate } from "./helpers/sidebar";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { gotoResolved } from "./helpers/nav";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

// Browser-rendered assertions (popover/mention/link visibility) flake only under
// full-suite load: the single serial worker + freshly-built prod server starves the
// headless browser, so a fast render can land several seconds late. Route them all
// through one generous window; there are no tRPC poll assertions
// here to keep tight.
const UI_TIMEOUT = 20_000;

test.describe("@-mentions", () => {
  // 60s per-test budget: several UI_TIMEOUT waits can stack in a single test, which
  // would blow the 30s Playwright default under load.
  test.describe.configure({ mode: "serial", timeout: 60_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let roleId = "";
  let coordinatorRoleId = "";
  let workflowId = "";
  let taskId = "";
  let planTaskId = "";
  let cookieHeader = "";
  let fakeRuntime: FakeRuntime | undefined;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;
  let expectedFileErrors = 0;

  test.afterAll(async () => {
    await fakeRuntime?.close();
  });

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
    expectedFileErrors = 0;
  });

  test.afterEach(async () => {
    await backgroundErrors.expectOnly(
      Array.from(
        { length: expectedFileErrors },
        () => /tRPC error INTERNAL_SERVER_ERROR: fixture file listing failed:/,
      ),
    );
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(60_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-mentions-${unique}@example.com`,
      password: "password12345",
      handle: `pwmentions-${unique}`,
      organizationHandle: `mentions-e2e-org-${unique}`,
    });
  });

  test("setup: login and create project/roles/workflow/task", async ({ page }) => {
    const origin = projectBaseURL();

    // Login via UI
    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");

    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");

    const client = createTrpcClient(origin, cookieHeader);

    // Mentions need no repository capability. Keep the fixture repo-less so
    // composer background queries cannot reach an external provider.
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const projectResult = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `mentions-test-${unique}`,
    });
    projectId = projectResult.id;

    // Create coordinator role
    const coordinatorResult = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorResult) throw new Error("Failed to create coordinator role");
    coordinatorRoleId = coordinatorResult.id;

    // Create a worker role for mention testing
    const roleResult = await client.role.create.mutate({
      projectId,
      name: "TestWorker",
      description: "Test worker role",
      systemPrompt: "You implement tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!roleResult) throw new Error("Failed to create worker role");
    roleId = roleResult.id;

    // Create a workflow with both roles
    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId,
      roleIds: [roleResult.id],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");
    workflowId = workflowResult.id;

    // A task in the executing state renders the chat composer (the setup view
    // renders a brief editor instead), which is the bottom-of-page composer the
    // popover has to open above.
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `mentions-chat-${unique}`,
      title: "Mention popover fixture",
      content: "Fixture for the mention popover placement specs.",
      // The fixture project is deliberately repo-less, and a code deliverable
      // needs a repository.
      deliverable: "answer",
      requirePlanApproval: false,
    });
    taskId = task.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId,
      preset: "executing",
    });

    // 12 agents and 12 uploads. A bare `@` previews 5 of each; a query matching
    // both renders their 10-row cap, and 20 rows is taller than the space a
    // short viewport leaves above the caret.
    for (let i = 0; i < 12; i++) {
      await client.e2e.injectAgent.mutate({
        projectId,
        taskId,
        roleId: coordinatorRoleId,
        wireName: `mention-agent-${String(i).padStart(2, "0")}`,
      });
    }
    for (let i = 0; i < 12; i++) {
      const name = `mention-upload-${String(i).padStart(2, "0")}.txt`;
      // No completed socket is left in the page pool for the next upload to reuse.
      const res = await page.request.post(`${origin}/api/upload`, {
        headers: { Connection: "close" },
        multipart: {
          projectId,
          taskId,
          file: { name, mimeType: "text/plain", buffer: Buffer.from(`fixture ${name}`) },
        },
      });
      if (!res.ok()) throw new Error(`Upload ${name} failed: ${String(res.status())}`);
    }

    // A pending plan provides an anchored comment editor whose mention
    // popover must stay inside the viewport as suggestions arrive.
    const planTask = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `mentions-plan-${unique}`,
      title: "Mention popover plan fixture",
      content: "Fixture for the plan comment mention popover.",
      deliverable: "answer",
      requirePlanApproval: true,
    });
    planTaskId = planTask.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: planTaskId,
      preset: "plan_authoring",
    });
    for (let i = 0; i < 12; i++) {
      await client.e2e.injectAgent.mutate({
        projectId,
        taskId: planTaskId,
        roleId: coordinatorRoleId,
        wireName: `plan-agent-${String(i).padStart(2, "0")}`,
      });
    }
    for (let i = 0; i < 12; i++) {
      const name = `plan-upload-${String(i).padStart(2, "0")}.txt`;
      const res = await page.request.post(`${origin}/api/upload`, {
        multipart: {
          projectId,
          taskId: planTaskId,
          file: { name, mimeType: "text/plain", buffer: Buffer.from(`fixture ${name}`) },
        },
      });
      if (!res.ok()) throw new Error(`Upload ${name} failed: ${String(res.status())}`);
    }
    await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: planTaskId,
      content: "# Plan\n\nThe plan under review.",
    });

    // Manager task chat needs a placeable runtime.
    fakeRuntime = await connectFakeRuntime(client, origin);
  });

  // Role @-mentions surface in a *draft* editor (no task context), e.g. the
  // sidebar quick-create popover. In the task-setup editor the popover lists the
  // task's spawned agents instead, so we exercise mentions via quick-create.
  test("Test A: role mention inserts a styled agent:// link", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    await openQuickCreate(page, projectId);

    const briefEditor = page.locator('[contenteditable="true"]').last();
    await briefEditor.click();
    await page.keyboard.type("@Test");

    await expect(page.getByTestId("mention-popover")).toBeVisible({ timeout: UI_TIMEOUT });
    const roleButton = page.getByTestId(`mention-role-${roleId}`);
    await expect(roleButton).toBeVisible({ timeout: UI_TIMEOUT });
    // The query must fuzzy-filter the list: a role that does not match "Test"
    // (e.g. the Coordinator role) must be hidden, not just the matching one shown.
    await expect(page.getByTestId(`mention-role-${coordinatorRoleId}`)).toHaveCount(0);
    await roleButton.click();

    // The mention renders as a role link in the brief editor.
    const agentLink = briefEditor.locator(`a[href="agent://${roleId}"]`);
    await expect(agentLink).toBeVisible({ timeout: UI_TIMEOUT });

    // Verify mention styling is applied (non-transparent background).
    const bgColor = await agentLink.evaluate((el) => window.getComputedStyle(el).backgroundColor);
    expect(bgColor).not.toMatch(/^rgba\([^)]*,\s*0(?:\.0+)?\)$/);
  });

  test("Test B: mention popover appears on @ in quick-create", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    await openQuickCreate(page, projectId);

    const briefEditor = page.locator('[contenteditable="true"]').last();
    await briefEditor.click();
    await page.keyboard.type("@");

    await expect(page.getByTestId("mention-popover")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.press("Escape");
  });
  /**
   * Placement, not content: the composer sits at the bottom of the page, so a
   * popover that opens `bottom-start` under the caret hangs off the window.
   * Every assertion here is "the box is inside the viewport", which is what the
   * three failure modes broke — measuring a `display: none` box on the first
   * open, never repositioning when late query results grow it, and having
   * nothing but `flip()` to keep a 288px-wide box on a 390px screen.
   */
  async function expectInsideViewport(page: Page, locator: Locator, label: string) {
    const box = await locator.boundingBox();
    const viewport = page.viewportSize();
    if (!box || !viewport) throw new Error(`${label}: no bounding box`);
    const describe = `${label}: x=${String(box.x)} y=${String(box.y)} w=${String(box.width)} h=${String(box.height)} in ${String(viewport.width)}x${String(viewport.height)}`;
    expect(box.x, describe).toBeGreaterThanOrEqual(-0.5);
    expect(box.y, describe).toBeGreaterThanOrEqual(-0.5);
    expect(box.x + box.width, describe).toBeLessThanOrEqual(viewport.width + 0.5);
    expect(box.y + box.height, describe).toBeLessThanOrEqual(viewport.height + 0.5);
  }

  /**
   * The popover's rows, counted by their pre-existing testids rather than by
   * anything this fix added, so these specs fail on the placement bug itself
   * when run against the code before it.
   */
  function mentionRows(scope: Page | Locator): Locator {
    return scope.locator("[data-mention-index]");
  }

  /** The task chat composer: the last editable Milkdown editor on the page. */
  async function openTaskComposer(page: Page) {
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    // The composer's own visibility is the gate: the chat withholds it until
    // `task.snapshot` and its heavy slices are in, so the editor that appears
    // here is the one that stays (`e2e/composer-hydration-stability.spec.ts`).
    const composer = page.locator('[contenteditable="true"]').last();
    await expect(composer).toBeVisible({ timeout: UI_TIMEOUT });
    // Wait for the mention plugin UI to attach, not for any suggestion query.
    await expect(page.getByTestId("mention-popover")).toBeAttached({ timeout: UI_TIMEOUT });
    await composer.click();
    await expect(composer).toBeFocused();
    return composer;
  }

  test("Test C: the popover opens inside the window on the very first keystroke", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });

    for (const viewport of [
      { width: 1100, height: 800 },
      { width: 390, height: 800 },
    ]) {
      await page.setViewportSize(viewport);
      await openTaskComposer(page);
      const popover = page.getByTestId("mention-popover");
      // One `@` and nothing else: a second keystroke gives SlashProvider a
      // second positioning pass, which is what used to paper over the bug.
      for (const trigger of ["@", "#"]) {
        await page.keyboard.type(trigger);
        await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
        await expectInsideViewport(
          page,
          popover,
          `task composer ${trigger} ${String(viewport.width)}`,
        );
        await page.keyboard.press("Escape");
        await page.keyboard.press("Backspace");
      }
    }
  });

  test("Test D: a source settling after the keyboard scrolled keeps the selected row in view", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 900, height: 280 });
    // People never match the agent query, so holding them keeps the popover
    // loading without changing its rows.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const popover = page.getByTestId("mention-popover");
    try {
      // Held from the first load: a page that already fetched people would
      // open the popover without a loading pass.
      await page.route(/\/api\/trpc\//, async (route) => {
        if (route.request().url().includes("member.list")) await gate;
        await route.continue();
      });
      await openTaskComposer(page);
      await page.keyboard.type("@mention-agent");
      await expect(mentionRows(page)).toHaveCount(10, { timeout: UI_TIMEOUT });
      await expect(popover.getByTestId("mention-skeleton")).toBeVisible();
      await page.mouse.move(0, 0);
      for (let i = 0; i < 9; i++) await page.keyboard.press("ArrowDown");
      const selected = page.locator("[data-mention-index].sel");
      await expect(selected).toHaveAttribute("data-mention-index", "9");
      await expect(selected).toBeInViewport();
    } finally {
      release?.();
    }
    // Settling repositions the popover, which uncaps it to measure; the scroll
    // it loses there has to come back with the cap.
    await expect(popover.getByTestId("mention-skeleton")).toHaveCount(0, { timeout: UI_TIMEOUT });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );
    const popBox = await popover.boundingBox();
    const rowBox = await page.locator("[data-mention-index].sel").boundingBox();
    if (!popBox || !rowBox) throw new Error("no bounding box for the selected row");
    expect(rowBox.y).toBeGreaterThanOrEqual(popBox.y - 0.5);
    expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(popBox.y + popBox.height + 0.5);
  });

  for (const trigger of ["@", "#"] as const) {
    test(`Test D: an oversized list is capped, scrolls, and follows the keyboard (${trigger})`, async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      // Short enough that 20 rows cannot fit above the caret, so `size()` has to
      // cap the box instead of letting it run off the top.
      await page.setViewportSize({ width: 900, height: 280 });
      await openTaskComposer(page);

      const popover = page.getByTestId("mention-popover");
      // Matches every agent and upload, so both sections fill their 10-row cap.
      await page.keyboard.type(trigger === "@" ? "@mention-agent" : "#");
      if (trigger === "#") await page.getByTestId("mention-category-uploads").click();
      await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(mentionRows(page)).toHaveCount(trigger === "@" ? 10 : 12, {
        timeout: UI_TIMEOUT,
      });
      await expectInsideViewport(page, popover, "oversized list");

      const scroll = await popover.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);

      await page.mouse.move(0, 0);
      // Walk to the last row; it has to be scrolled into the capped box.
      for (let i = 0; i < (trigger === "@" ? 9 : 11); i++) {
        await page.keyboard.press("ArrowDown");
      }
      const selected = page.locator("[data-mention-index].sel");
      await expect(selected).toHaveAttribute(
        "data-mention-index",
        String(trigger === "@" ? 9 : 11),
        { timeout: UI_TIMEOUT },
      );
      // The row scrolls into view in an effect after `.sel` lands, so wait for it.
      await expect(async () => {
        const popBox = await popover.boundingBox();
        const rowBox = await selected.boundingBox();
        if (!popBox || !rowBox) throw new Error("no bounding box for the selected row");
        expect(rowBox.y).toBeGreaterThanOrEqual(popBox.y - 0.5);
        expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(popBox.y + popBox.height + 0.5);
      }).toPass({ timeout: UI_TIMEOUT });
    });
  }

  for (const trigger of ["@", "#"] as const) {
    test(`Test E: results that land after the popover is open reposition it (${trigger})`, async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await page.setViewportSize({ width: 1100, height: 800 });

      // A held tRPC batch can include every suggestion source. The spinner must
      // render before the batch completes, then the rows must reposition it.
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(/\/api\/trpc\//, async (route) => {
        if (
          route
            .request()
            .url()
            .includes(trigger === "@" ? "role.list" : "upload.list")
        )
          await gate;
        await route.continue();
      });

      const popover = page.getByTestId("mention-popover");
      try {
        if (trigger === "@") {
          await page.goto(`${projectBaseURL()}/`);
          await openQuickCreate(page, projectId);
          await page.locator('[contenteditable="true"]').last().click();
        } else {
          await openTaskComposer(page);
        }
        await page.keyboard.type(trigger === "@" ? "@TestWorker" : "#mention");
        await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
        await expect(popover.getByTestId("mention-skeleton")).toBeVisible();
      } finally {
        release?.();
      }
      await expect(mentionRows(page)).toHaveCount(trigger === "@" ? 1 : 8, {
        timeout: UI_TIMEOUT,
      });
      await expectInsideViewport(page, popover, "late results");
    });
  }

  test("Test F: manager composer and the slash menu stay inside the window", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1100, height: 800 });
    const client = createTrpcClient(projectBaseURL(), cookieHeader);
    const manager = await client.task.createManager.mutate({
      brief: "Coordinate the project",
      projectId,
      commandId: crypto.randomUUID(),
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: manager.taskId,
      preset: "executing",
    });
    const project = await client.project.get.query({ id: projectId });
    if (!project.managerRoleId) throw new Error("Manager role missing");
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: manager.taskId,
      roleId: project.managerRoleId,
      wireName: "coordinator",
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${manager.taskId}`);

    const composer = page.locator('[contenteditable="true"]').last();
    await expect(composer).toBeVisible({ timeout: UI_TIMEOUT });
    await composer.click();

    const popover = page.getByTestId("mention-popover");
    await page.keyboard.type("@");
    await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("mention-agent-coordinator")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // A Manager task takes no colleagues: an otherwise joinable worker is not offered.
    await expect(page.getByTestId(`mention-join-role-${roleId}`)).toHaveCount(0);
    await expectInsideViewport(page, popover, "manager composer");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");

    // The slash menu had no `position` at all, so floating-ui's coordinates were
    // inert and it sat in the composer's flow.
    const slashMenu = page.locator(".milkdown-wrap [data-testid=slash-menu]").last();
    await page.keyboard.type("/");
    await expect(slashMenu).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(slashMenu).toHaveCSS("position", "fixed");
    await expectInsideViewport(page, slashMenu, "slash menu");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");

    // Short enough that the menu (two groups, ten rows) has to be capped,
    // which makes it scroll — the row Enter would run has to stay visible in it.
    await page.setViewportSize({ width: 900, height: 260 });
    await page.keyboard.type("/");
    await expect(slashMenu).toBeVisible({ timeout: UI_TIMEOUT });
    await expectInsideViewport(page, slashMenu, "slash menu, short window");
    const slashScroll = await slashMenu.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(slashScroll.scrollHeight).toBeGreaterThan(slashScroll.clientHeight);
    const rows = await slashMenu.locator("[data-slash-index]").count();
    expect(rows).toBeGreaterThan(7);
    for (let i = 0; i < rows - 1; i++) {
      await page.keyboard.press("ArrowDown");
    }
    const lastItem = slashMenu.locator(`[data-slash-index="${String(rows - 1)}"]`);
    await expect(async () => {
      const menuBox = await slashMenu.boundingBox();
      const itemBox = await lastItem.boundingBox();
      if (!menuBox || !itemBox) throw new Error("no bounding box for the last slash item");
      expect(itemBox.y).toBeGreaterThanOrEqual(menuBox.y - 0.5);
      expect(itemBox.y + itemBox.height).toBeLessThanOrEqual(menuBox.y + menuBox.height + 0.5);
    }).toPass({ timeout: UI_TIMEOUT });
    await page.keyboard.press("Escape");
  });

  /**
   * The anchored plan comment editor. Filler
   * text pushes the caret towards the right edge of the field before the `@`
   * lands.
   */
  async function openPlanComment(page: Page) {
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${planTaskId}`);
    const reject = page.getByRole("button", { name: "Reject", exact: true });
    // A Plan opens by itself once. Every later visit in this context shows it
    // collapsed, and "Review plan" opens it again.
    const reviewPlan = page.getByRole("button", { name: "Review plan", exact: true });
    // The collapsed line can show for a moment before the plan settles, so retry
    // until Reject is on screen.
    await expect(async () => {
      if (!(await reject.isVisible()) && (await reviewPlan.isVisible())) {
        await reviewPlan.click({ timeout: 1_000 });
      }
      await expect(reject).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: UI_TIMEOUT });
    return openPlanRegionComment(page, "The plan under review.");
  }

  async function openPlanCommentMention(page: Page, query = "", trigger = "@") {
    const feedback = await openPlanComment(page);
    await page.keyboard.type("x".repeat(28) + " ");
    await page.keyboard.type(`${trigger}${query}`);
    return feedback;
  }

  for (const trigger of ["@", "#"] as const) {
    test(`Test H: the plan comment popover stays inside the window (${trigger})`, async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });

      const popover = page.getByTestId("anchored-comment-popover").getByTestId("mention-popover");
      for (const viewport of [
        { width: 1100, height: 800 },
        { width: 390, height: 800 },
      ]) {
        await page.setViewportSize(viewport);
        await openPlanCommentMention(page, trigger === "@" ? "plan-agent" : "plan", trigger);
        await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
        await expect(mentionRows(popover)).toHaveCount(trigger === "@" ? 10 : 8, {
          timeout: UI_TIMEOUT,
        });
        await expectInsideViewport(page, popover, `plan comment ${String(viewport.width)}`);
        await page.keyboard.press("Escape");
      }

      // Short enough that 20 rows fit on neither side of the caret, so `size()`
      // has to cap the box and the keyboard has to scroll inside it.
      await page.setViewportSize({ width: 900, height: 280 });
      await openPlanCommentMention(page, trigger === "@" ? "plan-agent" : "plan", trigger);
      await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(mentionRows(popover)).toHaveCount(trigger === "@" ? 10 : 8, {
        timeout: UI_TIMEOUT,
      });
      await expectInsideViewport(page, popover, "plan comment, short window");

      const scroll = await popover.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      }));
      expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);

      for (let i = 0; i < (trigger === "@" ? 9 : 7); i++) {
        await page.keyboard.press("ArrowDown");
      }
      const selected = popover.locator("[data-mention-index].sel");
      await expect(selected).toHaveAttribute(
        "data-mention-index",
        String(trigger === "@" ? 9 : 7),
        { timeout: UI_TIMEOUT },
      );
      // The row scrolls into view in an effect after `.sel` lands, so wait for it.
      await expect(async () => {
        const popBox = await popover.boundingBox();
        const rowBox = await selected.boundingBox();
        if (!popBox || !rowBox) throw new Error("no bounding box for the selected row");
        expect(rowBox.y).toBeGreaterThanOrEqual(popBox.y - 0.5);
        expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(popBox.y + popBox.height + 0.5);
      }).toPass({ timeout: UI_TIMEOUT });
    });
  }

  test("Test I: rows landing after the plan comment popover opened reposition it", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // Short enough that the upload results do not fit under the caret. The
    // query filters out agent rows, so the held upload read leaves the open
    // popover genuinely empty without holding any unrelated request.
    await page.setViewportSize({ width: 900, height: 420 });

    // The popover starts its sources when it opens. Hold only uploads;
    // the query text keeps every other source out of the rendered menu.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/trpc\//, async (route) => {
      if (route.request().url().includes("upload.list")) await gate;
      await route.continue();
    });

    const popover = page.getByTestId("anchored-comment-popover").getByTestId("mention-popover");
    let emptyBox: { y: number } | null = null;
    try {
      await openPlanCommentMention(page, "plan-upload", "#");
      await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(mentionRows(popover)).toHaveCount(0);
      emptyBox = await popover.boundingBox();
    } finally {
      release?.();
    }
    await expect(mentionRows(popover)).toHaveCount(8, { timeout: UI_TIMEOUT });
    await expectInsideViewport(page, popover, "plan comment, late results");

    // The anchored card's caret leaves less space above than a centered
    // editor. The populated menu still moves upward and exposes its final row
    // instead of retaining the empty menu's height cap.
    if (!emptyBox) throw new Error("no bounding box for the empty popover");
    const emptyY = emptyBox.y;
    await expect
      .poll(async () => (await popover.boundingBox())?.y ?? emptyY)
      .toBeLessThan(emptyY - 10);
    // A short viewport can clip the final row; keyboard navigation must scroll
    // the expanded menu rather than leave that row inaccessible.
    for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowDown");
    const selected = popover.locator("[data-mention-index].sel");
    await expect(selected).toHaveAttribute("data-mention-index", "7");
    await expect(async () => {
      const menuBox = await popover.boundingBox();
      const lastBox = await selected.boundingBox();
      if (!menuBox || !lastBox) throw new Error("mention geometry missing");
      expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(menuBox.y + menuBox.height + 0.5);
    }).toPass({ timeout: UI_TIMEOUT });
  });

  /**
   * Geometry is not allowed to cost interaction. The reposition pass that keeps
   * a growing popover inside the window runs while the user is already typing
   * into it, so it must not reopen the popover or move the selection: through
   * `SlashProvider.update` it would do both, 50ms late.
   */
  for (const trigger of ["@", "#"] as const) {
    test(`Test G: repositioning does not steal the selection or reopen the popover (${trigger})`, async ({
      page,
    }) => {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await page.setViewportSize({ width: 1100, height: 800 });
      await openTaskComposer(page);

      const popover = page.getByTestId("mention-popover");
      await page.keyboard.type(trigger);
      await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(mentionRows(page).first()).toBeVisible({ timeout: UI_TIMEOUT });

      await page.keyboard.press("ArrowDown");
      // Longer than SlashProvider's 50ms debounce: a pending semantic update would
      // land in this window and reset the selection to the first row.
      await page.waitForTimeout(500);
      await expect(page.locator("[data-mention-index].sel")).toHaveAttribute(
        "data-mention-index",
        "1",
      );

      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await page.waitForTimeout(500);
      await expect(popover).toBeHidden();
    });
  }

  test("# categories drill with the keyboard, go back, and pick an upload", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const editor = await openTaskComposer(page);
    const popover = page.getByTestId("mention-popover");
    await page.keyboard.type("#");
    await expect(page.getByTestId("mention-category-uploads")).toBeVisible();
    await expect(page.getByTestId("mention-category-files")).toHaveCount(0);
    await page.getByTestId("mention-category-uploads").hover();
    await page.keyboard.press("ArrowRight");
    await expect(popover).toHaveAttribute("data-category", "uploads");
    await expect(mentionRows(page)).toHaveCount(12);
    await page.keyboard.press("Backspace");
    await expect(page.getByTestId("mention-category-tasks")).toBeVisible();
    await page.getByTestId("mention-category-uploads").click();
    await expect(mentionRows(page)).toHaveCount(12);
    await page.keyboard.press("Enter");
    await expect(editor.locator('a[href^="upload://"]')).toHaveCount(1);
    await page.keyboard.type("#m");
    await expect(mentionRows(page)).toHaveCount(8);
    await expect(page.getByTestId("mention-category-tasks")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("#");
    await expect(page.getByTestId("mention-category-tasks")).toBeVisible();
  });

  test("@ people insert a non-navigating user pill", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const editor = await openTaskComposer(page);
    await page.keyboard.type("@");
    const person = page.locator('[data-testid^="mention-user-"]').first();
    await expect(person).toBeVisible();
    await person.click();
    const pill = editor.locator('a[href^="user://"]');
    await expect(pill).toHaveCount(1);
    await expect(pill).toHaveAttribute("data-ref-kind", "user");
    const url = page.url();
    await pill.click();
    await expect(page).toHaveURL(url);
    await pill.click({ modifiers: ["ControlOrMeta"] });
    await expect(page).toHaveURL(url);
  });

  test("# preserves Markdown headings, literal numbers and non-boundary text", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const editor = await openTaskComposer(page);
    const popover = page.getByTestId("mention-popover");
    for (const level of [1, 2, 3]) {
      await editor.press("ControlOrMeta+a");
      await editor.press("Backspace");
      await editor.press("Backspace");
      await page.keyboard.type("#".repeat(level) + " Heading");
      await expect(editor.locator(`h${String(level)}`)).toHaveText("Heading");
      await expect(popover).toBeHidden();
    }
    for (const prose of ["#12 ", "foo#bar", "file://a#b"]) {
      await editor.press("ControlOrMeta+a");
      await editor.press("Backspace");
      await editor.press("Backspace");
      await page.keyboard.type(prose);
      await expect(popover).toBeHidden();
      await expect(editor).toContainText(prose.trim());
      if (!prose.startsWith("file:")) await expect(editor.locator("a.md-ref")).toHaveCount(0);
    }
  });

  /** Replace only the file procedure's result; other batched reads remain real. */
  async function mockRepoFiles(
    page: Page,
    options: { delay?: Promise<void>; fail?: boolean } = {},
  ) {
    const calls = captureTrpcProcedureCalls(page, "project.listRepoFiles", "projectId");
    await page.route(/\/api\/trpc\//, async (route) => {
      const url = new URL(route.request().url());
      const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
      const index = procedures.indexOf("project.listRepoFiles");
      const projectIndex = procedures.indexOf("project.list");
      if (index === -1 && projectIndex !== -1 && route.request().method() === "GET") {
        const response = await route.fetch();
        const body = await response.json();
        const data = superjson.deserialize<{ id: string; repoUrl: string | null }[]>(
          body[projectIndex].result.data,
        );
        body[projectIndex].result.data = superjson.serialize(
          data.map((project) =>
            project.id === projectId
              ? { ...project, repoUrl: "https://example.com/fixture.git" }
              : project,
          ),
        );
        await route.fulfill({ response, json: body });
        return;
      }
      if (index === -1 || route.request().method() !== "GET") {
        await route.continue();
        return;
      }
      // The fixture project has no repository, so this cannot call a provider.
      const response = await route.fetch();
      const body = (await response.json()) as (
        | { result: { data: ReturnType<typeof superjson.serialize> } }
        | { error: ReturnType<typeof superjson.serialize> }
      )[];
      if (options.delay) await options.delay;
      if (options.fail) {
        expectedFileErrors += 1;
        body[index] = {
          error: superjson.serialize({
            message: "fixture file listing failed",
            code: -32603,
            data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "project.listRepoFiles" },
          }),
        };
      } else {
        body[index] = {
          result: {
            data: superjson.serialize({
              files: [
                { path: "src/lazy-target.ts", type: "blob" },
                { path: "src/lazy-target-directory", type: "tree" },
                { path: "src/another-file.ts", type: "blob" },
              ],
            }),
          },
        };
      }
      await route.fulfill({ response, json: body });
    });
    return calls;
  }

  test("lazy files: the composer fetches on #, loads, filters, and inserts", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const socket = await installUserSocketController(page);
    let release: (() => void) | undefined;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const files = await mockRepoFiles(page, { delay });
    const projects = captureTrpcProcedureCalls(page, "project.list", "projectId");
    const editor = await openTaskComposer(page);
    const popover = page.getByTestId("mention-popover");
    try {
      // A real recovery must occur; zero file calls alone could hide a dead socket.
      await page.waitForTimeout(500);
      const beforeReconnect = projects.calls.length;
      await socket.disconnect();
      await socket.waitForAutoReconnect();
      await expect.poll(() => projects.calls.length).toBeGreaterThan(beforeReconnect);
      expect(files.calls).toHaveLength(0);

      await editor.click();
      await page.keyboard.type("#");
      await expect(popover.getByText("Loading suggestions...")).toBeAttached();
      await expect(popover.getByTestId("mention-skeleton")).toBeVisible();
      await expect(popover.getByText("No results", { exact: true })).toHaveCount(0);
      await expect.poll(() => files.calls.length).toBe(1);
      await page.keyboard.type("lazy-target");
      release?.();
      await expect(page.getByTestId("mention-file-src/lazy-target.ts")).toBeVisible();
      await expect(page.getByTestId("mention-file-src/lazy-target-directory")).toHaveCount(0);
      await expect(page.getByTestId("mention-file-src/another-file.ts")).toHaveCount(0);
      await expect(popover.getByText("Loading suggestions...")).toHaveCount(0);
      expect(files.calls).toHaveLength(1);
      await page.keyboard.press("Enter");
      await expect(editor.locator('a[href="file://src/lazy-target.ts"]')).toBeVisible();

      // A fresh cache is reused. Once closed, even explicit recovery must not
      // refetch this listing for an invisible mention menu.
      await page.keyboard.type("#lazy");
      await expect(page.getByTestId("mention-file-src/lazy-target.ts")).toBeVisible();
      expect(files.calls).toHaveLength(1);
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      const beforeClosedReconnect = projects.calls.length;
      await socket.disconnect();
      await socket.waitForAutoReconnect();
      await expect.poll(() => projects.calls.length).toBeGreaterThan(beforeClosedReconnect);
      expect(files.calls).toHaveLength(1);
      await expect(popover).toBeHidden();
    } finally {
      release?.();
      files.dispose();
      projects.dispose();
    }
  });

  test("lazy files: the composer stays dismissed when a pending result arrives", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    let release: (() => void) | undefined;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const files = await mockRepoFiles(page, { delay });
    await openTaskComposer(page);
    const popover = page.getByTestId("mention-popover");
    try {
      await page.keyboard.type("#");
      await expect(popover.getByTestId("mention-skeleton")).toBeVisible();
      await expect.poll(() => files.calls.length).toBe(1);
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      const completed = page.waitForResponse((response) =>
        response.url().includes("project.listRepoFiles"),
      );
      release?.();
      await completed;
      await expect(popover).toBeHidden();
    } finally {
      release?.();
      files.dispose();
    }
  });

  test("Escape keeps a menu closed while a keystroke's update is still queued", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // SlashProvider debounces its updates by 50 ms. With the page clock paused,
    // a keystroke typed right before Escape leaves its update queued until
    // `runFor`, which is exactly when a hidden menu would reopen.
    await page.clock.install({ time: new Date() });
    const editor = await openTaskComposer(page);
    const menus = [
      { trigger: "#", next: "a", menu: page.getByTestId("mention-popover") },
      {
        trigger: "/",
        next: "/",
        menu: page.locator(".milkdown-wrap [data-testid=slash-menu]").last(),
      },
    ];
    for (const { trigger, next, menu } of menus) {
      await page.keyboard.type(trigger);
      await expect(menu).toBeVisible({ timeout: UI_TIMEOUT });
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 5_000);
      await page.keyboard.type(next);
      await page.keyboard.press("Escape");
      await page.clock.runFor(100);
      // The provider writes `data-show` synchronously, so a reopen is already
      // in the DOM when `runFor` returns.
      await expect(menu).toHaveAttribute("data-show", "false");
      await expect(menu).toBeHidden();
      await page.clock.resume();
      // An edit is a new editor state: the menu opens for it again.
      await page.keyboard.type(next);
      await expect(menu).toBeVisible({ timeout: UI_TIMEOUT });
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await editor.press("ControlOrMeta+a");
      await editor.press("Backspace");
    }
  });

  test("lazy files: the composer shows no results only after loading settles", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    let release: (() => void) | undefined;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const files = await mockRepoFiles(page, { delay });
    await openTaskComposer(page);
    const popover = page.getByTestId("mention-popover");
    try {
      await page.keyboard.type("#zzzznomatch");
      await expect(popover.getByText("Loading suggestions...")).toBeAttached();
      await expect(popover.getByTestId("mention-skeleton")).toBeVisible();
      await expect(popover.getByText("No results", { exact: true })).toHaveCount(0);
      release?.();
      await expect(popover.getByText("No results", { exact: true })).toBeVisible();
      await expect(popover.getByText("Loading suggestions...")).toHaveCount(0);
    } finally {
      release?.();
      files.dispose();
    }
  });

  test("lazy files: the composer reports a failed listing and keeps other suggestions", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const files = await mockRepoFiles(page, { fail: true });
    await openTaskComposer(page);
    const popover = page.getByTestId("mention-popover");
    try {
      await page.keyboard.type("#");
      await expect(popover.getByText("Could not load repository files")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect(popover.getByText("Loading suggestions...")).toHaveCount(0);
      await expect(popover.getByText("No results", { exact: true })).toHaveCount(0);
      await expect(page.getByTestId("mention-category-tasks")).toBeVisible();
    } finally {
      files.dispose();
    }
  });

  // Last: a failure in a serial block skips what follows.
  test("lazy files: closing a plan comment while loading does not reopen mentions", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    let release: (() => void) | undefined;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const files = await mockRepoFiles(page, { delay });
    const editor = await openPlanComment(page);
    const card = page.getByTestId("anchored-comment-popover");
    const popover = card.getByTestId("mention-popover");
    try {
      await page.keyboard.type("#");
      await expect(popover.getByTestId("mention-skeleton")).toBeVisible();
      await expect.poll(() => files.calls.length).toBe(1);
      // The first Escape closes only the popover; the second closes the card.
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
      await expect(card).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(card).toBeHidden();
      const completed = page.waitForResponse((response) =>
        response.url().includes("project.listRepoFiles"),
      );
      release?.();
      await completed;
      await page.locator("[data-comment-rail-pin]").click();
      await expect(editor).toBeVisible();
      await expect(editor).toHaveText("#");
      await expect(popover).toBeHidden();
      expect(files.calls).toHaveLength(1);
    } finally {
      release?.();
      files.dispose();
    }
  });
});
