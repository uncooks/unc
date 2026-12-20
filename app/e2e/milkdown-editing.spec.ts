import { expect, test, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { suppressToastPointerEvents } from "./helpers/toasts";

/**
 * Editing mechanics of the Milkdown composer that a schema default or a
 * missing plugin used to get wrong:
 *
 *  - the link mark and the inline-code mark are non-inclusive, so a caret that
 *    arrives at the end of one types outside it;
 *  - a code block can be left with Enter, and a code block (or any other
 *    non-paragraph block) that ends the document always has a paragraph after
 *    it to move into;
 *  - Cmd+Z is ProseMirror's own undo stack, so it takes back the last edit and
 *    Shift+Cmd+Z puts it back.
 */
test.describe("Milkdown editing", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  const UI_TIMEOUT = 20_000;
  const TYPE_DELAY = 100;
  const AGENT = "editing-agent";
  // ProseMirror's keymap resolves `Mod` from the browser's platform.
  const MOD = process.platform === "darwin" ? "Meta" : "Control";
  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let taskId = "";
  let projectSlug = "";
  let documentRoute = "";
  let linkedDocumentRef = "";
  let planRef = "";
  const linkedDocumentTitle = "Linked spec";
  // Every Markdown-active character a title can carry. A mention inserts the
  // title as the pill label, literally.
  const specialTitle = "Fix `parse` *fast* ]now [x]";
  let specialTaskRef = "";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  function editorOf(page: Page) {
    return page.locator('[data-editor-ready="true"] [contenteditable="true"]').last();
  }

  async function openChat(page: Page) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    const editor = editorOf(page);
    await expect(editor).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("mention-popover")).toHaveAttribute(
      "data-provider-ready",
      "true",
      { timeout: UI_TIMEOUT },
    );
    await editor.click();
    return editor;
  }

  async function enterCodeFence(page: Page, editor: ReturnType<typeof editorOf>) {
    await page.keyboard.insertText("```");
    await editor.press("Space");
  }

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-md-editing-${unique}@example.com`,
      password: "password12345",
      handle: `pwmdediting-${unique}`,
      organizationHandle: `md-editing-e2e-${unique}`,
    });
  });

  test("setup: a project with a running task and one agent to mention", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `md-editing-${uniqueSuffix()}`,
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
      name: "md-editing-workflow",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    // No workflow on the chat task, deliberately. A workflow puts the Workflow
    // and Agents sections in the right sidebar, and every extra subscription on
    // this page re-renders the chat tree — which is what makes ProseMirror drop
    // and reorder input here (see the composer's own note in
    // `milkdown-editor.tsx`). The plan fixture below carries the workflow.
    const task = await client.task.create.mutate({
      projectId,
      slug: `md-editing-${uniqueSuffix()}`,
      title: "Milkdown editing",
      content: "Milkdown editing",
      deliverable: "answer",
    });
    // `executing` renders the chat composer. No runtime: a send is a plain
    // transcript append, which is all the round-trip assertion needs.
    await client.e2e.setTaskStatePreset.mutate({ projectId, taskId: task.id, preset: "executing" });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId: role.id,
      wireName: AGENT,
    });
    taskId = task.id;
    projectSlug = project.slug;

    const special = await client.task.create.mutate({
      projectId,
      slug: `md-special-${uniqueSuffix()}`,
      title: specialTitle,
      content: "The task whose title has Markdown in it.",
      deliverable: "answer",
    });
    specialTaskRef = `unc://${projectSlug}/task/${String(special.number)}`;

    // The document editor is the other composed Milkdown surface, and the only
    // one with a stored Markdown body to read back. It carries the bare-ref
    // pill proofs: the headless unit test passes whether or not the plugin is
    // registered in `MilkdownEditor`, so it cannot see a pill that never rendered.
    // A second task, because the plan snapshot is only installable while a task
    // is authoring one and the state preset is a revision-1 write: the chat task
    // above is already `executing`.
    const planTask = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `md-editing-plan-${uniqueSuffix()}`,
      title: "Plan holder",
      content: "Holds the plan a bare ref opens.",
      deliverable: "answer",
      requirePlanApproval: true,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: planTask.id,
      preset: "plan_authoring",
    });
    const plan = await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId: planTask.id,
      content: "# Plan\n\nThe plan a bare ref opens.",
      approvalStatus: "approved",
    });
    const planSlice = await client.task.planSlice.query({ projectId, taskId: planTask.id });
    const seededPlan = planSlice.plans.find((row) => row.id === plan.planId);
    if (!seededPlan) throw new Error("Seeded plan is missing from the plan slice");
    planRef = `unc://${projectSlug}/plan/${String(seededPlan.number)}`;
    await client.document.createKind.mutate({
      projectId,
      name: "notes",
      description: "E2E notes documents.",
    });
    const linked = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: linkedDocumentTitle,
      kind: "notes",
      body: "## Linked\n\nThe document a bare ref opens.",
      rationale: "Create the autolink target.",
    });
    linkedDocumentRef = `unc://${projectSlug}/document/${String(linked.seq)}`;
    const host = await client.document.create.mutate({
      projectId,
      placement: "library",
      title: "Autolink host",
      kind: "notes",
      body: `## Refs\n\nSpec: ${linkedDocumentRef}\n\nPlan: ${planRef}\n\nEdit here.`,
      rationale: "Create the autolink host.",
    });
    documentRoute = `/${seed.organizationHandle}/${projectSlug}/documents/doc_${String(host.seq)}`;
  });

  test("Enter on a blank line under a blank line leaves the code block", async ({ page }) => {
    // Under the default Send with = Enter, Enter sends: this is the editor's own Enter.
    await client.user.updateUiPrefs.mutate({ submitShortcut: "mod-enter" });
    try {
      await codeBlockEnterChain(page);
    } finally {
      await client.user.updateUiPrefs.mutate({ submitShortcut: "enter" });
    }
  });

  async function codeBlockEnterChain(page: Page) {
    const editor = await openChat(page);
    // The code-block input rule fires on the whitespace after the fence.
    await enterCodeFence(page, editor);
    await expect(editor.locator("pre code")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.insertText("const a = 1;");
    // Two Enters are two newlines inside the block; the third is the exit.
    await editor.press("Enter");
    await editor.press("Enter");
    await editor.press("Enter");
    await page.keyboard.insertText("after the block");

    await expect(editor.locator("pre code")).toHaveText("const a = 1;", { timeout: UI_TIMEOUT });
    await expect(editor.locator("p").last()).toHaveText("after the block", {
      timeout: UI_TIMEOUT,
    });

    // The markdown the composer produces is a fenced block and a paragraph,
    // with no residue from the exit or from the trailing paragraph. The
    // persisted draft is that markdown, written ~500ms behind the keystrokes.
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            Object.values(localStorage).find((value) => value.includes("after the block")),
          ),
        { timeout: UI_TIMEOUT },
      )
      .toMatch(/^```\nconst a = 1;\n```\n\nafter the block\n?$/);
  }

  test("ArrowDown from a code block that ends the document reaches a paragraph", async ({
    page,
  }) => {
    const editor = await openChat(page);
    await enterCodeFence(page, editor);
    await expect(editor.locator("pre code")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.insertText("x");
    await editor.press("ArrowDown");
    await page.keyboard.insertText("below");

    await expect(editor.locator("pre code")).toHaveText("x", { timeout: UI_TIMEOUT });
    await expect(editor.locator("p").last()).toHaveText("below", { timeout: UI_TIMEOUT });
  });

  test("Cmd+Z takes back the last edit and Shift+Cmd+Z puts it back", async ({ page }) => {
    const editor = await openChat(page);
    await page.keyboard.insertText("alpha");
    await expect(editor).toHaveText("alpha", { timeout: UI_TIMEOUT });
    // Past prosemirror-history's 500ms group delay, so the next word is its
    // own undo step rather than part of this one.
    await page.waitForTimeout(700);
    await page.keyboard.insertText(" beta");
    await expect(editor).toHaveText("alpha beta", { timeout: UI_TIMEOUT });

    await editor.press(`${MOD}+z`);
    await expect(editor).toHaveText("alpha", { timeout: UI_TIMEOUT });
    await editor.press(`${MOD}+Shift+z`);
    await expect(editor).toHaveText("alpha beta", { timeout: UI_TIMEOUT });
  });

  test("a click outside the editor hides the selection toolbar", async ({ page }) => {
    const editor = await openChat(page);
    const toolbar = page.locator(".milkdown-selection-toolbar");
    await page.keyboard.insertText("select me");
    await expect(editor).toHaveText("select me", { timeout: UI_TIMEOUT });

    // The transcript above the composer: nothing there takes focus.
    async function clickOutside() {
      const box = await editor.boundingBox();
      if (!box) throw new Error("editor has no box");
      await page.mouse.click(box.x + box.width / 2, box.y - 150);
    }

    await editor.press(`${MOD}+a`);
    await expect(toolbar).toBeVisible({ timeout: UI_TIMEOUT });
    await clickOutside();
    await expect(toolbar).toBeHidden({ timeout: UI_TIMEOUT });

    await editor.click();
    await editor.press(`${MOD}+a`);
    await expect(toolbar).toBeVisible({ timeout: UI_TIMEOUT });
    await toolbar.getByTitle("Add link").click();
    const linkInput = toolbar.getByPlaceholder("Paste link...");
    await expect(linkInput).toBeFocused({ timeout: UI_TIMEOUT });
    await clickOutside();
    await expect(toolbar).toBeHidden({ timeout: UI_TIMEOUT });

    // Hiding reset the link input: the next selection offers the buttons.
    await editor.click();
    await editor.press(`${MOD}+a`);
    await expect(toolbar.getByTitle("Add link")).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("typing after inline code lands outside it", async ({ page }) => {
    const editor = await openChat(page);
    await editor.pressSequentially("`x`", { delay: TYPE_DELAY });
    await expect(editor.locator("code")).toHaveText("x", { timeout: UI_TIMEOUT });
    await page.keyboard.insertText("y");

    await expect(editor).toHaveText("xy", { timeout: UI_TIMEOUT });
    await expect(editor.locator("code")).toHaveText("x");
  });

  test("Backspace after the separator removes the whole pill", async ({ page }) => {
    const editor = await openChat(page);
    await page.keyboard.insertText("before ");
    await editor.pressSequentially("@", { delay: TYPE_DELAY });
    await expect(page.getByTestId("mention-popover")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.getByTestId(`mention-agent-${AGENT}`).click();
    const pill = editor.locator(`a.md-ref[href="agent://${AGENT}"]`);
    await expect(pill).toHaveText(`@${AGENT}`, { timeout: UI_TIMEOUT });
    await expect(pill).toHaveAttribute("data-ref-kind", "agent");

    // The insert parks the caret after a separator space. The first Backspace
    // takes the space, the second the pill, never one character of its label.
    await editor.press("Backspace");
    await expect(pill).toHaveCount(1);
    await editor.press("Backspace");
    await expect(pill).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(editor).toHaveText("before ");

    // Typing where the pill was lands in plain prose.
    await page.keyboard.insertText("z");
    await expect(editor).toHaveText("before z", { timeout: UI_TIMEOUT });
    await expect(editor.locator("a")).toHaveCount(0);
  });

  /** Visible text outside every pill, whitespace collapsed. */
  async function textOutsidePills(editor: ReturnType<typeof editorOf>): Promise<string> {
    return editor.evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement;
      for (const pill of clone.querySelectorAll("a.md-ref")) pill.remove();
      return clone.textContent.replace(/\s+/g, " ").trim();
    });
  }

  async function nextFrame(page: Page) {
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
  }

  async function mentionAgent(page: Page) {
    await page.keyboard.type("@", { delay: TYPE_DELAY });
    await expect(page.getByTestId("mention-popover")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.getByTestId(`mention-agent-${AGENT}`).click();
  }

  async function mentionSpecialTask(page: Page) {
    await page.keyboard.type("#parse", { delay: TYPE_DELAY });
    const row = page.getByTestId(`mention-task-${specialTaskRef}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await row.click();
  }

  test("Delete before a pill and Backspace right after it remove it whole", async ({ page }) => {
    const editor = await openChat(page);
    const pill = editor.locator(`a.md-ref[href="agent://${AGENT}"]`);

    await mentionAgent(page);
    await expect(pill).toHaveCount(1, { timeout: UI_TIMEOUT });
    // Caret to the very start, before the pill. Home is the browser's own
    // caret move, and ProseMirror learns of it from the async selectionchange
    // event, so let a frame pass before the key that reads the selection.
    await editor.press("Home");
    await nextFrame(page);
    await editor.press("Delete");
    await expect(pill).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(await textOutsidePills(editor)).toBe("");

    // Step back over the separator space so the caret touches the pill.
    await editor.press("End");
    await mentionAgent(page);
    await expect(pill).toHaveCount(1, { timeout: UI_TIMEOUT });
    await editor.press("ArrowLeft");
    await nextFrame(page);
    await editor.press("Backspace");
    await expect(pill).toHaveCount(0, { timeout: UI_TIMEOUT });
    // Not one character of the label survives.
    expect(await textOutsidePills(editor)).toBe("");
    await expect(editor).not.toContainText(AGENT);
  });

  test("a second reference after one pill and after several replaces only the query", async ({
    page,
  }) => {
    const editor = await openChat(page);
    const pills = editor.locator("a.md-ref");

    await mentionAgent(page);
    await mentionSpecialTask(page);
    await expect(pills).toHaveCount(2, { timeout: UI_TIMEOUT });
    // `#parse` went away with the pick; nothing before it was eaten.
    expect(await textOutsidePills(editor)).toBe("");

    await page.keyboard.insertText("and ");
    await mentionAgent(page);
    await mentionSpecialTask(page);
    await expect(pills).toHaveCount(4, { timeout: UI_TIMEOUT });
    expect(await textOutsidePills(editor)).toBe("and");
    expect(await pills.evaluateAll((els) => els.map((el) => el.getAttribute("href")))).toEqual([
      `agent://${AGENT}`,
      specialTaskRef,
      `agent://${AGENT}`,
      specialTaskRef,
    ]);
  });

  test("a task title full of Markdown characters inserts one pill and survives a reload", async ({
    page,
  }) => {
    const editor = await openChat(page);
    await mentionSpecialTask(page);

    const pill = editor.locator(`a.md-ref[href="${specialTaskRef}"]`);
    await expect(pill).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(pill.locator(".md-ref-label")).toHaveText(specialTitle);
    await expect(pill).toHaveAttribute("data-ref-kind", "task");
    // No stray link, emphasis or code split out of the title.
    await expect(editor.locator("a")).toHaveCount(1);
    await expect(editor.locator("em, strong, code")).toHaveCount(0);
    expect(await textOutsidePills(editor)).toBe("");

    // The persisted draft is the serialized Markdown. Reading it back must give
    // the same single pill, so the label escaping round-trips.
    await expect
      .poll(
        () =>
          page.evaluate(
            (ref) => Object.values(localStorage).some((value) => value.includes(ref)),
            specialTaskRef,
          ),
        { timeout: UI_TIMEOUT },
      )
      .toBe(true);
    await page.reload();
    const restored = editorOf(page);
    await expect(restored.locator(`a.md-ref[href="${specialTaskRef}"]`)).toHaveCount(1, {
      timeout: UI_TIMEOUT,
    });
    await expect(restored.locator("a.md-ref .md-ref-label")).toHaveText([specialTitle]);
    await expect(restored.locator("a")).toHaveCount(1);
    expect(await textOutsidePills(restored)).toBe("");
  });

  test("a plain click on a pill in the composer opens its drawer", async ({ page }) => {
    const editor = await openChat(page);
    await mentionSpecialTask(page);
    const pill = editor.locator(`a.md-ref[href="${specialTaskRef}"]`);
    await expect(pill).toHaveCount(1, { timeout: UI_TIMEOUT });

    await pill.click();
    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: "The task whose title has Markdown in it." });
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });
    // Opening it did not edit it.
    await expect(pill).toHaveCount(1);
    await expect(pill.locator(".md-ref-label")).toHaveText(specialTitle);
  });

  test.describe("touch references", () => {
    test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

    test("a reference tap releases editor selection and permits editing after close", async ({
      page,
    }) => {
      const editor = await openChat(page);
      await mentionSpecialTask(page);
      const pill = editor.locator(`a.md-ref[href="${specialTaskRef}"]`);
      await expect(pill).toBeVisible();
      await expect(pill).toHaveAttribute("contenteditable", "false");
      // Model an existing native selection before the tap. The drawer must
      // release it even when it predates pointer handling on the pill.
      await pill.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      });
      await pill.tap();
      const drawer = page
        .locator('[data-slot="drawer-content"]')
        .filter({ hasText: "The task whose title has Markdown in it." });
      await expect(drawer).toHaveCount(1);
      await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
      await expect
        .poll(() =>
          editor.evaluate((el) => {
            const selection = document.getSelection();
            return (
              el.contains(document.activeElement) ||
              el.contains(selection?.anchorNode ?? null) ||
              el.contains(selection?.focusNode ?? null)
            );
          }),
        )
        .toBe(false);
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
      await editor.focus();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.insertText("after close");
      await expect(pill.locator(".md-ref-label")).toHaveText(specialTitle);
      expect(await textOutsidePills(editor)).toContain("after close");
    });
  });

  test("pasting a non-image file uploads it as a pill and inserts no fallback text", async ({
    page,
  }) => {
    const editor = await openChat(page);
    const uploaded = page.waitForResponse(
      (response) =>
        response.url().includes("/api/upload") && response.request().method() === "POST",
    );
    await editor.evaluate((el) => {
      const data = new DataTransfer();
      data.items.add(new File(["pasted file body"], "notes.txt", { type: "text/plain" }));
      // A file copied from a file manager also carries its name as text. The
      // editor must take the file and drop that text.
      data.setData("text/plain", "notes.txt fallback");
      el.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    expect((await uploaded).ok()).toBe(true);

    const pill = editor.locator('a.md-ref[data-ref-kind="upload"]');
    await expect(pill).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(pill).toHaveAttribute("href", /^upload:\/\/[0-9a-f-]{36}$/);
    await expect(pill.locator(".md-ref-label")).toHaveText("notes.txt");
    expect(await textOutsidePills(editor)).toBe("");
    await expect(editor).not.toContainText("fallback");
    await expect(editor).not.toContainText("pasted file body");
  });

  /**
   * The bare-ref pill, in the real composed editor. The headless unit test
   * drives the parser and serializer directly, so it passes whether or not the
   * plugin is registered in `MilkdownEditor`.
   */
  async function openDocument(page: Page) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${projectBaseURL()}${documentRoute}`);
    await suppressToastPointerEvents(page);
    // Documents open read-only; these tests are about the editor.
    await page.getByTestId("document-edit").click({ timeout: UI_TIMEOUT });
    const body = page.getByTestId("document-editor-body");
    await expect(body).toBeVisible({ timeout: UI_TIMEOUT });
    return body;
  }

  test("a bare ref in the editor is a pill carrying the raw ref", async ({ page }) => {
    const body = await openDocument(page);

    for (const [ref, kind] of [
      [linkedDocumentRef, "document"],
      [planRef, "plan"],
    ] as const) {
      const pill = body.locator(`a.md-ref[href="${ref}"]`);
      await expect(pill, `no pill for ${ref}`).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(pill).toHaveAttribute("data-ref-bare", "");
      await expect(pill).toHaveAttribute("data-ref-kind", kind);
      await expect(pill).toHaveAttribute("contenteditable", "false");
      // The label is the ref, not a rewritten one, and the href is verbatim.
      await expect(pill.locator(".md-ref-label")).toHaveText(ref);
      // The icon comes from the sprite mounted in AppProviders. A `<use>`
      // aimed at a missing symbol draws nothing and throws nothing.
      const icon = await pill.evaluate((el) => {
        const target = el.querySelector("svg use")?.getAttribute("href") ?? "";
        const symbol = target ? document.querySelector(target) : null;
        return { target, symbol: symbol?.tagName.toLowerCase() ?? null };
      });
      expect(icon).toEqual({ target: `#ref-icon-${kind}`, symbol: "symbol" });
      const painted = await pill.evaluate((el) => {
        const style = window.getComputedStyle(el);
        return { background: style.backgroundColor, radius: style.borderTopLeftRadius };
      });
      expect(painted.background).not.toMatch(/^rgba\([^)]*,\s*0(?:\.0+)?\)$/);
      expect(Number.parseFloat(painted.radius)).toBeGreaterThan(0);
    }
  });

  test("a bare ref opens the same surface its linked form opens", async ({ page }) => {
    const body = await openDocument(page);

    // A pill is an atom the caret cannot enter, so a plain click opens it
    // while editing, document refs included.
    await body.locator(`a.md-ref[href="${linkedDocumentRef}"]`).click();
    const drawer = page.getByTestId("document-drawer");
    await expect(drawer).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(drawer.getByTestId("document-view-title")).toHaveText(linkedDocumentTitle);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: UI_TIMEOUT });

    await body.locator(`a.md-ref[href="${planRef}"]`).click();
    await expect(
      page
        .locator('[data-slot="drawer-content"]')
        .filter({ hasText: "The plan a bare ref opens." }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("editing and saving leaves a bare ref byte-identical", async ({ page }) => {
    const body = await openDocument(page);

    const paragraph = body.locator("p", { hasText: "Edit here." }).first();
    await paragraph.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" Changed.");
    await expect(paragraph).toHaveText("Edit here. Changed.", { timeout: UI_TIMEOUT });

    const documents = await client.document.list.query({ projectId });
    const host = documents.items.find((row) => row.title === "Autolink host");
    if (!host) throw new Error("Autolink host document is missing");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    // Poll the stored row rather than a button state: the save is what this
    // asserts, and the button is enabled again either way.
    await expect
      .poll(
        async () => (await client.document.get.query({ projectId, documentId: host.id })).version,
        { timeout: UI_TIMEOUT },
      )
      .toBeGreaterThan(1);
    const stored = await client.document.get.query({ projectId, documentId: host.id });
    expect(stored.body).toContain(" Changed.");
    // A bare pill writes its href back as text, never as `[ref](ref)`.
    expect(stored.body).toContain(`Spec: ${linkedDocumentRef}`);
    expect(stored.body).toContain(`Plan: ${planRef}`);
    expect(stored.body).not.toContain("](unc://");
  });
});
