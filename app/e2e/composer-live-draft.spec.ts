import { sealForAccount } from "./helpers/sealed-secrets";
import { expect, test, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { commandRows, gateCommandProcedure } from "./helpers/command-outbox";
import { openAccountSettings } from "./helpers/sidebar";

/**
 * The composer must send what is on screen, not what a debounce got around to
 * telling React.
 *
 * Milkdown's `markdownUpdated` listener is debounced 200ms and coalesces, and
 * the composer used to reach React state through nothing else. Three failures
 * came out of that, all reproduced by hand before this spec existed:
 *
 *  - a send pressed inside the window shipped the message without whatever was
 *    typed in it, because `send()` read React state;
 *  - the send button is gated on the draft being non-empty, so for 200ms after
 *    the first character of a message there was nothing to press;
 *  - a programmatic write (the optimistic clear, a failed-send restore) and a
 *    keystroke landing in the same window arrived as ONE listener call, which
 *    the old one-shot suppression flag swallowed whole — the keystroke never
 *    reached the draft at all, so the composer showed text the send path could
 *    not see.
 *
 * The debounce itself stays: it feeds persistence, and re-rendering a chat view
 * per keystroke is worse than the lag — it makes ProseMirror reorder characters
 * under load. The composer reads the document directly at send instead, and
 * takes emptiness live.
 *
 * Deliberately no `fillMilkdown` here: that helper settles and then forces a
 * trailing no-op edit precisely to paper over this lag, which would make every
 * assertion below vacuous. These tests type and act immediately, and each one
 * starts from a state where the send button already exists — otherwise
 * Playwright's auto-wait would sit out the debounce on its own and the old code
 * would pass.
 */
test.describe("Composer live draft", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  const UI_TIMEOUT = 20_000;
  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let taskId = "";

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  function editorOf(page: Page) {
    // The transcript renders read-only Markdown, so the composer is the page's
    // only editable one; there is no wrapping test ID to hang onto.
    return page.locator('[data-editor-ready="true"] [contenteditable="true"]').last();
  }

  /** Type text and let the draft settle, so the send button is already mounted. */
  async function settle(page: Page, text: string): Promise<void> {
    const editor = editorOf(page);
    await editor.click();
    await page.keyboard.insertText(text);
    await expect(editor).toContainText(text, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("task-chat-send")).toBeVisible({ timeout: UI_TIMEOUT });
  }

  async function openChat(page: Page): Promise<void> {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);
    await expect(editorOf(page)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("mention-popover")).toHaveAttribute(
      "data-provider-ready",
      "true",
      { timeout: UI_TIMEOUT },
    );
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-live-draft-${unique}@example.com`,
      password: "password12345",
      handle: `pwlivedraft-${unique}`,
      organizationHandle: `live-draft-e2e-${unique}`,
    });
  });

  test("setup: a project with a running task", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `live-draft-${uniqueSuffix()}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const coordinatorRole = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Composer delivery fixture",
      systemPrompt: "Receive composer input",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorRole) throw new Error("Failed to create coordinator role");
    // The composer resolves its coordinator through the task's workflow. A task
    // without one refuses every send with "Coordinator not found".
    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "composer-live-draft",
      coordinatorRoleId: coordinatorRole.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");

    const task = await client.task.create.mutate({
      projectId,
      workflowId: workflow.id,
      slug: `live-draft-${uniqueSuffix()}`,
      title: "Composer live draft",
      content: "Composer live draft",
    });
    // `created` renders the setup view, not the chat. The inert coordinator row
    // gives composer input a transcript owner without starting a runtime.
    await client.e2e.setTaskStatePreset.mutate({
      projectId,
      taskId: task.id,
      preset: "executing",
    });
    await client.e2e.injectAgent.mutate({
      projectId,
      taskId: task.id,
      roleId: coordinatorRole.id,
      wireName: "coordinator",
      state: "idle",
    });
    taskId = task.id;
  });

  test("a send pressed straight after a keystroke carries the last characters", async ({
    page,
  }) => {
    await openChat(page);
    // The prefix settles first, so the send button is already on screen and
    // clicking it cannot wait out the debounce that used to eat the tail.
    await settle(page, "prefix-holds ");

    const editor = editorOf(page);
    await page.keyboard.insertText("TAILWORD");
    await page.getByTestId("task-chat-send").click();

    await expect(editor).not.toContainText("TAILWORD", { timeout: UI_TIMEOUT });
    await expect(page.getByText("prefix-holds TAILWORD").first()).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("text typed right after a clear is not swallowed", async ({ page }) => {
    await openChat(page);
    await settle(page, "throwaway text");

    // The eraser is a programmatic write: it replaces the whole document. Typing
    // into the same coalescing window is what the old one-shot flag discarded,
    // leaving a composer full of text and a draft the send path saw as empty.
    await page.getByTestId("task-chat-clear").click();
    const editor = editorOf(page);
    await editor.pressSequentially("survives-the-clear", { delay: 0 });

    await expect(page.getByTestId("task-chat-send")).toBeVisible({ timeout: UI_TIMEOUT });
    await page.getByTestId("task-chat-send").click();
    await expect(page.getByText("survives-the-clear").first()).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("whitespace alone does not offer a send button", async ({ page }) => {
    await openChat(page);
    const editor = editorOf(page);
    await editor.click();
    await page.keyboard.insertText("   ");

    // Emptiness has to mean the same thing here as it does in `submit`, which
    // sends on the trimmed text. A document of nothing but spaces that offers an
    // enabled Send is a button that does nothing when pressed.
    await expect(page.getByTestId("task-chat-send")).toHaveCount(0);
    await expect(page.getByTestId("task-chat-clear")).toHaveCount(0);
  });

  test("Cmd+Enter during a pending send does not eat the next message", async ({ page }) => {
    await openChat(page);

    // Hold the first send open. Chat sends go through the command outbox: the
    // composer empties at once and the message shows as a pending bubble while
    // the request is in flight. A second Cmd+Enter in that window must queue
    // the second message instead of dropping it, and both must land in order.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("task.sendCoordinatorInput")) {
        await held;
      }
      // A request the page abandons while this handler waits is already handled
      // by the time it gets here, and `continue()` throws for it.
      await route.continue().catch(() => undefined);
    });
    let delivered = 0;
    page.on("response", (response) => {
      if (response.url().includes("task.sendCoordinatorInput") && response.ok()) delivered += 1;
    });

    const editor = editorOf(page);
    const pendingBubble = (text: string) =>
      page.locator('[data-pending="true"]').filter({ hasText: text });
    await settle(page, "first message");
    await editor.press("Control+Enter");
    await expect(editor).not.toContainText("first message", { timeout: UI_TIMEOUT });
    await expect(pendingBubble("first message")).toBeVisible({ timeout: UI_TIMEOUT });

    await editor.click();
    await editor.pressSequentially("second message", { delay: 0 });
    await expect(editor).toContainText("second message", { timeout: UI_TIMEOUT });
    await editor.press("Control+Enter");
    await expect(editor).not.toContainText("second message", { timeout: UI_TIMEOUT });
    await expect(pendingBubble("second message")).toBeVisible({ timeout: UI_TIMEOUT });

    release();
    await expect.poll(() => delivered, { timeout: UI_TIMEOUT }).toBe(2);
    await page.unroute("**/api/trpc/**");

    // Both reached the server, in the order they were sent.
    await page.reload();
    const first = page.getByText("first message").first();
    const second = page.getByText("second message").first();
    await expect(first).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(second).toBeVisible({ timeout: UI_TIMEOUT });
    const firstBox = await first.boundingBox();
    const secondBox = await second.boundingBox();
    expect(firstBox?.y ?? 0).toBeLessThan(secondBox?.y ?? 0);
  });

  test("a draft erased right before a reload stays erased", async ({ page }) => {
    await openChat(page);
    const stored = () =>
      page.evaluate((id) => localStorage.getItem(`unc.taskChatDraft.${id}`), taskId);
    await settle(page, "erased-before-reload");
    await expect.poll(stored, { timeout: UI_TIMEOUT }).toBe("erased-before-reload");

    // The erase is still inside the editor's change debounce and the draft's
    // save debounce when the page goes; only the page-hide flush persists it.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.reload();

    await expect(editorOf(page)).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(editorOf(page)).toHaveText("");
    expect(await stored()).toBeNull();
  });

  test("reloading an untouched second tab keeps the draft the first tab saved", async ({
    page,
  }) => {
    const stored = () =>
      page.evaluate((id) => localStorage.getItem(`unc.taskChatDraft.${id}`), taskId);
    // The second tab loads before any draft exists, so its own copy is empty.
    const other = await page.context().newPage();
    await openChat(other);
    await openChat(page);
    await settle(page, "saved-in-the-first-tab");
    await expect.poll(stored, { timeout: UI_TIMEOUT }).toBe("saved-in-the-first-tab");

    await other.reload();
    await expect(editorOf(other)).toHaveText("saved-in-the-first-tab", { timeout: UI_TIMEOUT });
    expect(await stored()).toBe("saved-in-the-first-tab");
    await other.close();
  });

  test("a send after reload clears its draft with an unsettled command restored", async ({
    page,
  }) => {
    await openChat(page);
    const gate = await gateCommandProcedure(page, "task.sendCoordinatorInput");
    const firstText = "pending-before-reload";
    const nextText = "sent-after-reload";
    try {
      await settle(page, firstText);
      await editorOf(page).press("Control+Enter");
      await expect(editorOf(page)).toHaveText("", { timeout: UI_TIMEOUT });
      await expect.poll(() => gate.calls.length, { timeout: UI_TIMEOUT }).toBe(1);
      const firstId = gate.calls[0]?.input.commandId;
      expect(typeof firstId).toBe("string");
      // Keep admission unresolved so the durable row survives the reload.
      expect((await commandRows(page)).some((row) => row.commandId === firstId)).toBe(true);

      await page.reload();
      await expect(editorOf(page)).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(
        page.locator('[data-pending="true"]').filter({ hasText: firstText }),
      ).toBeVisible({ timeout: UI_TIMEOUT });
      expect((await commandRows(page)).some((row) => row.commandId === firstId)).toBe(true);

      await settle(page, nextText);
      await expect(page.getByTestId("task-chat-send")).toBeEnabled({ timeout: UI_TIMEOUT });
      await editorOf(page).press("Control+Enter");
      // Clearing depends on persistence, not on this held HTTP response.
      await expect(editorOf(page)).toHaveText("", { timeout: UI_TIMEOUT });
      await expect
        .poll(
          async () =>
            (await commandRows(page)).filter((row) => row.payload.text === nextText).length,
          { timeout: UI_TIMEOUT },
        )
        .toBe(1);
      await expect
        .poll(
          () => page.evaluate((id) => localStorage.getItem(`unc.taskChatDraft.${id}`), taskId),
          { timeout: UI_TIMEOUT },
        )
        .toBeNull();
      await editorOf(page).press("Control+Enter");
      const delivered = page.waitForResponse(
        (response) =>
          response.url().includes("task.sendCoordinatorInput") &&
          (response.request().postData()?.includes(nextText) ?? false) &&
          response.ok(),
      );
      gate.release();
      await delivered;
      await expect(page.getByTestId("task-chat-send")).toHaveCount(0);
      await expect(editorOf(page)).toHaveText("");
      expect(gate.calls.filter((call) => call.input.text === nextText)).toHaveLength(1);
    } finally {
      await gate.dispose();
    }
  });

  test("Send with defaults to Enter: Alt+Enter starts a line and Enter sends; Cmd/Ctrl+Enter persists", async ({
    page,
  }) => {
    await openChat(page);
    try {
      await openAccountSettings(page, "preferences");
      await expect(page.getByTestId("prefs-submit-enter")).toHaveClass(/active/);
      await expect(page.getByTestId("prefs-submit-mod-enter")).not.toHaveClass(/active/);
      await page.keyboard.press("Escape");

      const editor = editorOf(page);
      await settle(page, "enter line one");
      await editor.press("Alt+Enter");
      await editor.pressSequentially("enter line two", { delay: 0 });
      await expect(editor.locator("p")).toHaveCount(2, { timeout: UI_TIMEOUT });
      await editor.press("Enter");
      await expect(editor).not.toContainText("enter line one", { timeout: UI_TIMEOUT });
      await expect(page.getByText("enter line two").first()).toBeVisible({ timeout: UI_TIMEOUT });

      // Cmd/Ctrl+Enter is a saved choice: Enter starts a line under it, and the
      // server seeds it on the next load.
      await openAccountSettings(page, "preferences");
      const saved = page.waitForResponse(
        (response) => response.url().includes("user.updateUiPrefs") && response.ok(),
      );
      await page.getByTestId("prefs-submit-mod-enter").click();
      await saved;
      await expect(page.getByTestId("prefs-submit-mod-enter")).toHaveClass(/active/);
      await page.keyboard.press("Escape");
      await settle(page, "mod line one");
      await editor.press("Enter");
      await editor.pressSequentially("mod line two", { delay: 0 });
      await expect(editor.locator("p")).toHaveCount(2, { timeout: UI_TIMEOUT });
      await page.reload();
      await expect(editorOf(page)).toBeVisible({ timeout: UI_TIMEOUT });
      await openAccountSettings(page, "preferences");
      await expect(page.getByTestId("prefs-submit-mod-enter")).toHaveClass(/active/);
      await expect(page.getByTestId("prefs-submit-enter")).not.toHaveClass(/active/);
    } finally {
      await client.user.updateUiPrefs.mutate({ submitShortcut: "enter" });
    }
  });
});
