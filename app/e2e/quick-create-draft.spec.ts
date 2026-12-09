import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openQuickCreate, switchSidebarMode } from "./helpers/sidebar";
import { capturePopupGround, expectAlignedPopup } from "./helpers/popup-geometry";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

// See at-mentions.spec.ts: browser-rendered assertions flake under full-suite
// load on the single serial worker, so use one generous window.
const UI_TIMEOUT = 20_000;

test.describe("quick-create draft persistence", () => {
  test.describe.configure({ mode: "serial", timeout: 60_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let defaultWorkflowId = "";
  let collabWorkflowId = "";
  let coordinatorRoleId = "";

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(60_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-qcdraft-${unique}@example.com`,
      password: "password12345",
      handle: `pwqcdraft-${unique}`,
      organizationHandle: `qcdraft-e2e-org-${unique}`,
    });
  });

  test("setup: login and create project/role/workflow", async ({ page }) => {
    const origin = projectBaseURL();

    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");

    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const projectResult = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `qcdraft-test-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!projectResult) throw new Error("Failed to create project");
    projectId = projectResult.id;

    const coordinatorResult = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorResult) throw new Error("Failed to create coordinator role");

    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinatorResult.id,
      roleIds: [],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");
    defaultWorkflowId = workflowResult.id;
    const alternate = await client.workflow.create.mutate({
      projectId,
      name: "Alternate",
      coordinatorRoleId: coordinatorResult.id,
      roleIds: [],
    });
    if (!alternate) throw new Error("Failed to create alternate workflow");
    const collabWorkflow = await client.workflow.create.mutate({
      projectId,
      name: "Discussion",
      coordinatorRoleId: coordinatorResult.id,
      roleIds: [],
      isCollabWorkflow: true,
    });
    if (!collabWorkflow) throw new Error("Failed to create collab workflow");
    collabWorkflowId = collabWorkflow.id;
    coordinatorRoleId = coordinatorResult.id;

    // A second project in the org turns on project-row drag-to-reorder, which
    // is what a press inside the quick-create popover must not trigger.
    const sibling = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `qcdraft-sibling-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!sibling) throw new Error("Failed to create sibling project");
  });

  test("workflow and Type controls stay distinct and keyboard reachable", async ({
    page,
  }, testInfo) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    await openQuickCreate(page, projectId);

    const editor = page.locator('[contenteditable="true"]').last();
    await editor.fill("Workflow control keyboard probe");
    const workflow = page.getByRole("combobox", { name: "Workflow" });
    await expect(workflow).toContainText("Default");
    const code = page.getByRole("button", { name: "Code type" });
    const other = page.getByRole("button", { name: "Other type" });
    await expect(code).toBeEnabled();
    await expect(code).toContainText("Code");
    await expect(other).toContainText("Other");
    await code.focus();
    await page.keyboard.press("ArrowRight");
    await expect(other).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(code).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(workflow).toBeFocused();
    await page.screenshot({
      path: testInfo.outputPath("quick-create-default-desktop.png"),
      fullPage: true,
    });

    await workflow.click();
    await expect(page.getByRole("option", { name: "Default", exact: true })).toBeVisible();
    // The options begin below the actual trigger.
    const triggerBox = await workflow.boundingBox();
    const listBox = await page.getByRole("listbox").boundingBox();
    if (!triggerBox || !listBox) throw new Error("workflow trigger or menu missing");
    expect(listBox.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
    await expect(page.getByRole("option", { name: "Alternate", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: /Discussion/ })).toHaveCount(0);
    await expect(page.getByRole("option", { name: "Manager", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    const chat = page.getByRole("button", { name: "Collab", exact: true });
    await chat.click();
    // One collab workflow leaves nothing to choose: no control, no label.
    await expect(workflow).toHaveCount(0);
    await expect(page.getByText("Discussion", { exact: true })).toHaveCount(0);
    await expect(code).toBeEnabled();
    await expect(chat).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
    await chat.focus();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeFocused();
    await page.screenshot({
      path: testInfo.outputPath("quick-create-discussion-desktop.png"),
      fullPage: true,
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Open navigation" }).click();
    await openQuickCreate(page, projectId);
    const mobileWorkflow = page.getByRole("combobox", { name: "Workflow" });
    const mobileCode = page.getByRole("button", { name: "Code type" });
    const mobileOther = page.getByRole("button", { name: "Other type" });
    await mobileCode.click();
    await expect(mobileWorkflow).toContainText("Default");
    await expect(mobileCode).toBeVisible();
    await expect(mobileOther).toBeVisible();
    await mobileCode.focus();
    await page.keyboard.press("ArrowRight");
    await expect(mobileOther).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(mobileCode).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(mobileWorkflow).toBeFocused();
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(0);
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("quick-create-default-390.png"),
      fullPage: true,
    });

    await page.getByRole("button", { name: "Collab", exact: true }).click();
    await expect(mobileWorkflow).toHaveCount(0);
    await expect(page.getByText("Discussion", { exact: true })).toHaveCount(0);
    await expect(mobileCode).toBeEnabled();
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Collab", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeFocused();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    await page.screenshot({
      path: testInfo.outputPath("quick-create-discussion-390.png"),
      fullPage: true,
    });

    // The keyboard shrinks the phone underneath its open, bottom-anchored
    // form. Pick a height from actual geometry so this exercises a shift,
    // not a hard-coded viewport at which a smaller panel may still fit.
    const popup = page.locator('[data-slot="popover-content"][data-open]');
    const trigger = page
      .getByTestId(`sidebar-row-actions-${projectId}`)
      .locator("visible=true")
      .getByTestId("quick-create-trigger");
    const surface = popup.locator("..").locator('[data-slot="popup-cover-surface"]');
    await expect(popup).toHaveAttribute("data-twin", "attached");
    const inViewport = async (height: number) => {
      // Floating UI commits resize geometry asynchronously. Measure the
      // painted union (which includes the tab when attached), not just body.
      await expect
        .poll(async () => {
          const box = await surface.boundingBox();
          if (!box) return false;
          return (
            box.x >= -0.5 &&
            box.y >= -0.5 &&
            box.x + box.width <= 390.5 &&
            box.y + box.height <= height + 0.5
          );
        })
        .toBe(true);
    };
    await inViewport(844);
    const initialFrame = await popup.boundingBox();
    const initialTrigger = await trigger.boundingBox();
    if (!initialFrame || !initialTrigger) throw new Error("Missing attached quick-create geometry");
    const heightWithRoom = Math.ceil(initialFrame.y + initialFrame.height + 16);
    await page.setViewportSize({ width: 390, height: heightWithRoom });
    await inViewport(heightWithRoom);
    await expect(popup).toHaveAttribute("data-side", "bottom");

    const minimumHeight = Math.ceil(initialFrame.height + 8);
    let detachedHeight: number | null = null;
    for (let height = heightWithRoom - 16; height >= minimumHeight; height -= 8) {
      await page.setViewportSize({ width: 390, height });
      // Wait for a positioning+paint frame after each resize before reading
      // the attachment marker. The next step is only needed if still attached.
      await popup.evaluate(async () => {
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      });
      await inViewport(height);
      if ((await popup.getAttribute("data-twin")) === "detached") {
        detachedHeight = height;
        break;
      }
    }
    expect(
      detachedHeight,
      "find a height that forces the bottom panel off its trigger",
    ).not.toBeNull();
    if (detachedHeight === null) throw new Error("Quick-create never detached");
    await expect(popup).toHaveAttribute("data-side", "bottom");
    await expect(popup).toHaveAttribute("data-twin", "detached");
    // The inert measurement slot can stay mounted; detached paint is what
    // must disappear. Playwright's visibility check deliberately ignores opacity.
    await expect(popup.locator("..").locator('[data-slot="popup-cover-twin"]')).toHaveCSS(
      "opacity",
      "0",
    );
    const frame = await popup.boundingBox();
    const shiftedTrigger = await trigger.boundingBox();
    if (!frame || !shiftedTrigger) throw new Error("Missing detached geometry");
    expect(Math.abs(frame.y - shiftedTrigger.y - shiftedTrigger.height)).toBeGreaterThan(0.5);

    // The frame's padding is non-interactive, but still protects the portal
    // from outside-press dismissal (and the drawer beneath it).
    const point = { x: frame.x + frame.width / 2, y: frame.y + 3 };
    expect(
      await popup.evaluate((el, { x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return (
          hit !== null &&
          el.parentElement?.contains(hit) &&
          !hit.closest("button,input,textarea,a,[role=option],[contenteditable=true]")
        );
      }, point),
    ).toBe(true);
    await page.mouse.click(point.x, point.y);
    await expect(popup).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("quick-create-keyboard-390.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(popup).toHaveAttribute("data-twin", "attached");
    await inViewport(844);
    await page.keyboard.press("Escape");
  });

  test("brief survives a page reload and clears after create", async ({ page }) => {
    const briefText = "Persisted quick-create draft brief";

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    await openQuickCreate(page, projectId);

    const briefEditor = page.locator('[contenteditable="true"]').last();
    await briefEditor.click();
    await page.keyboard.type(briefText);
    await expect(briefEditor).toContainText(briefText, { timeout: UI_TIMEOUT });

    // Wait for the debounced localStorage write (~500ms) to land before reload.
    await expect
      .poll(
        () =>
          page.evaluate(
            (pid) => localStorage.getItem(`unc.quickCreateDraft.${pid}`) ?? "",
            projectId,
          ),
        { timeout: UI_TIMEOUT },
      )
      .toContain(briefText);

    // Reload: the brief must be restored from localStorage when the popover reopens.
    await page.reload();
    await openQuickCreate(page, projectId);
    const restoredEditor = page.locator('[contenteditable="true"]').last();
    await expect(restoredEditor).toContainText(briefText, { timeout: UI_TIMEOUT });

    // Creating the task must clear the persisted draft.
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect
      .poll(
        () =>
          page.evaluate((pid) => localStorage.getItem(`unc.quickCreateDraft.${pid}`), projectId),
        { timeout: UI_TIMEOUT },
      )
      .toBeNull();

    // Reopening starts empty.
    await openQuickCreate(page, projectId);
    const freshEditor = page.locator('[contenteditable="true"]').last();
    await expect(freshEditor).not.toContainText(briefText, { timeout: UI_TIMEOUT });
  });

  test("answer deliverable survives closing and reopening the draft", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    await openQuickCreate(page, projectId);

    await page.getByTestId("quick-create-deliverable-answer").click();
    await expect(page.getByTestId("quick-create-deliverable-answer")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Dismiss the popover without creating. The deliverable is part of the same
    // per-project draft as the brief and must not silently reset to code.
    await page.keyboard.press("Escape");
    await openQuickCreate(page, projectId);
    await expect(page.getByTestId("quick-create-deliverable-answer")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Persistence crosses a remount/navigation too, not merely a hidden popover.
    await page.reload();
    await openQuickCreate(page, projectId);
    await expect(page.getByTestId("quick-create-deliverable-answer")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByTestId("quick-create-deliverable-code")).not.toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("a saved Collab falls back while no collab workflow exists and returns with one", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
    await openQuickCreate(page, projectId);
    const chat = page.getByRole("button", { name: "Collab", exact: true });
    await chat.click();
    await expect(chat).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");

    await client.workflow.delete.mutate({ projectId, id: collabWorkflowId });
    try {
      // Unavailable Types are absent, not disabled; the first offered one is selected.
      await page.reload();
      await openQuickCreate(page, projectId);
      await expect(page.getByTestId("quick-create-deliverable-code")).toHaveAttribute(
        "aria-pressed",
        "true",
        { timeout: UI_TIMEOUT },
      );
      await expect(chat).toHaveCount(0);
      await page.keyboard.press("Escape");
    } finally {
      await client.workflow.restore.mutate({ projectId, id: collabWorkflowId });
    }

    await page.reload();
    await openQuickCreate(page, projectId);
    await expect(chat).toHaveAttribute("aria-pressed", "true", { timeout: UI_TIMEOUT });
  });

  test("brief text selects with the mouse instead of lifting the project row", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    // Drag-to-reorder is live on this row: the project has a sibling.
    await expect(page.getByTestId(`sidebar-project-link-${projectId}`).first()).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await openQuickCreate(page, projectId);

    const briefEditor = page.locator('[contenteditable="true"]').last();
    await briefEditor.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
    await page.keyboard.type("alpha beta gamma");
    await expect(briefEditor).toContainText("alpha beta gamma", { timeout: UI_TIMEOUT });

    const line = page.locator('[contenteditable="true"] p').last();
    const lineBox = await line.boundingBox();
    if (!lineBox) throw new Error("brief line has no box");
    const y = lineBox.y + lineBox.height / 2;

    const pageState = () =>
      page.evaluate(() => ({
        selected: window.getSelection()?.toString() ?? "",
        rowLifted: document.querySelector("[data-dragging]") !== null,
        bodyDragging: document.body.classList.contains("dnd-dragging"),
        editorFocused:
          document.activeElement?.getAttribute("contenteditable") === "true" &&
          document.activeElement.closest("[data-slot=popover-content]") !== null,
      }));

    // The click above focused the editor and armed ProseMirror's 20ms
    // first-focus timer, which writes its own selection over a DOM selection
    // it has not read yet. On a busy page it can fire mid-drag and collapse
    // the selection; a timer with the same delay, set now, runs after it.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 20)));

    // Press-and-drag across the text: a selection, no carried row.
    await page.mouse.move(lineBox.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(lineBox.x + 60, y, { steps: 6 });
    const midDrag = await pageState();
    expect(midDrag.rowLifted).toBe(false);
    expect(midDrag.bodyDragging).toBe(false);
    // Release over the text itself. The selection toolbar opens beside a
    // selection, and a release on it is a different gesture.
    await page.mouse.move(lineBox.x + 90, y, { steps: 6 });
    await page.mouse.up();
    const dragged = await pageState();
    expect(dragged.selected.length).toBeGreaterThan(0);
    expect(dragged.rowLifted).toBe(false);
    expect(dragged.editorFocused).toBe(true);

    // Double click selects the word under the pointer and keeps the editor.
    // A press inside the current selection starts a text drag. Collapse the
    // selection before double clicking. The editor may still be settling the
    // drag when End arrives and restore the drag's range, so repeat the key
    // until the collapse sticks.
    await expect(async () => {
      await page.keyboard.press("End");
      expect((await pageState()).selected).toBe("");
    }).toPass({ timeout: 10_000 });
    // On "gamma", away from where the drag pressed: ProseMirror counts a press
    // within 10px and 500ms of the last one as the next click of a series.
    const gamma = await line.evaluate((p) => {
      const text = p.firstChild;
      if (!text) return null;
      const start = (text.textContent ?? "").indexOf("gamma");
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + "gamma".length);
      const r = range.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!gamma) throw new Error("brief line has no text");
    await page.mouse.dblclick(gamma.x, gamma.y);
    await expect.poll(async () => (await pageState()).selected.trim()).toBe("gamma");
    expect((await pageState()).editorFocused).toBe(true);

    await page.keyboard.press("Escape");
  });

  // Last in the file: the extra collab workflows put a picker on Collab, which
  // the one-collab-workflow checks above rely on not having.
  test("footer actions stay together and right-aligned beside the Collab workflow picker", async ({
    page,
  }, testInfo) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}/`);
    const client = createTrpcClient(
      projectBaseURL(),
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const longName = "cross-team-incident-retrospective-and-follow-up-coordination";
    for (const name of ["bughunt", longName]) {
      const created = await client.workflow.create.mutate({
        projectId,
        name,
        coordinatorRoleId,
        roleIds: [],
        isCollabWorkflow: true,
      });
      if (!created) throw new Error(`Failed to create ${name}`);
    }

    await openQuickCreate(page, projectId);
    await page.locator('[contenteditable="true"]').last().fill("Footer layout probe");
    await page.getByRole("button", { name: "Collab", exact: true }).click();
    const workflow = page.getByRole("combobox", { name: "Workflow" });
    const create = page.getByRole("button", { name: "Create", exact: true });
    const createOpen = page.getByRole("button", { name: "Create & open", exact: true });
    // The footer row: the actions' group sits directly inside it.
    const footer = createOpen.locator("xpath=../..");
    const pick = async (name: string) => {
      await workflow.click();
      await page.getByRole("option", { name }).click();
      await expect(page.getByRole("listbox")).toHaveCount(0);
      await expect(workflow).toContainText(name.slice(0, 20));
    };
    const box = async (locator: typeof workflow) => {
      const found = await locator.boundingBox();
      if (!found) throw new Error("element has no box");
      return found;
    };
    const layout = async () => {
      const [trigger, createBox, openBox, row, marker] = await Promise.all([
        box(workflow),
        box(create),
        box(createOpen),
        box(footer),
        box(workflow.getByRole("img", { name: "Collab workflow" })),
      ]);
      // Together, on one line, flush with the footer's right edge.
      expect(createBox.y).toBe(openBox.y);
      expect(createBox.x + createBox.width).toBeLessThan(openBox.x);
      expect(Math.abs(openBox.x + openBox.width - (row.x + row.width))).toBeLessThanOrEqual(1);
      // The picker never overflows the footer, and its marker stays inside it.
      expect(trigger.x + trigger.width).toBeLessThanOrEqual(row.x + row.width + 1);
      expect(marker.x + marker.width).toBeLessThanOrEqual(trigger.x + trigger.width);
      return { trigger, actions: openBox };
    };

    // The reported case fits: picker and actions share one row.
    await pick("bughunt");
    const fitting = await layout();
    expect(fitting.actions.y).toBeLessThan(fitting.trigger.y + fitting.trigger.height);
    await page.screenshot({ path: testInfo.outputPath("quick-create-footer-bughunt.png") });

    // A name wider than the footer: the actions wrap below the picker as one
    // right-aligned group.
    await pick(longName);
    const wrapped = await layout();
    expect(wrapped.actions.y).toBeGreaterThanOrEqual(wrapped.trigger.y + wrapped.trigger.height);
    await page.screenshot({ path: testInfo.outputPath("quick-create-footer-long-name.png") });
    await page.keyboard.press("Escape");
  });
  test("cut surfaces compose their real grounds in all four theme variants", async ({
    page,
  }, info) => {
    test.setTimeout(120_000);
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((c) => `${c.name}=${c.value}`).join("; "),
    );
    // Enough source panes make the active overflow picker use its translucent
    // selected fill over the shell. A second project gives the Docs toolbar
    // an actual no-fill, deliberately centered menu.
    for (const source of ["slack", "github", "gitlab", "webhook", "schedule"] as const) {
      const task = await client.task.create.mutate({
        projectId,
        workflowId: defaultWorkflowId,
        slug: `ground-${source}-${crypto.randomUUID().slice(0, 8)}`,
        title: `Ground ${source}`,
        content: "Popup ground fixture",
        deliverable: "answer",
      });
      await client.e2e.setSidebarTaskSource.mutate({ projectId, taskId: task.id, source });
    }
    const before = await client.user.getSelf.query();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page
      .context()
      .addCookies([{ name: "sidebar_left_width", value: "350", url: projectBaseURL() }]);
    const menu = page.locator('[data-slot="dropdown-menu-content"][data-open]');
    const popover = page.locator('[data-slot="popover-content"][data-open]');
    try {
      for (const theme of ["gradient", "bw"] as const) {
        for (const darkMode of ["light", "dark"] as const) {
          const name = `${theme}-${darkMode}`;
          await client.user.updateUiPrefs.mutate({ theme, darkMode });
          await page.goto("/home");
          await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
          if (darkMode === "dark") await expect(page.locator("html")).toHaveClass(/\bdark\b/);
          else await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
          await switchSidebarMode(page, "webhook");
          const active = page.getByTestId("sidebar-mode-more");
          await expect(active).toHaveAttribute("aria-pressed", "true");
          await active.click();
          await expectAlignedPopup(active, menu, "start");
          await capturePopupGround(menu, "page", `ground-page-${name}`, info);
          await page.keyboard.press("Escape");
          await expect(menu).toHaveCount(0);
          await switchSidebarMode(page, "docs");
          const docs = page.getByTestId("sidebar-docs-new");
          await docs.click();
          await expectAlignedPopup(docs, menu, "center", true);
          await capturePopupGround(menu, "float", `ground-float-${name}`, info);
          await page.keyboard.press("Escape");
          await expect(menu).toHaveCount(0);
          await switchSidebarMode(page, "user");
          await openQuickCreate(page, projectId);
          await capturePopupGround(popover, "content", `ground-content-${name}`, info);
          await page.keyboard.press("Escape");
          await expect(popover).toHaveCount(0);
        }
      }
    } finally {
      const prefs = before?.uiPrefs;
      await client.user.updateUiPrefs.mutate({
        theme: prefs?.theme ?? "bw",
        darkMode: prefs?.darkMode ?? "system",
      });
    }
  });
});
