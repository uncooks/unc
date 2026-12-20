import { expect, test, type Locator, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { suppressToastPointerEvents } from "./helpers/toasts";

/** The composer keeps its editor, caret and mention state across slice fills and frames.
 * Tests type directly without debounce repair helpers. */
test.describe("Composer hydration stability", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  const UI_TIMEOUT = 20_000;
  const READY_EDITOR = '[data-editor-ready="true"] [contenteditable="true"]';
  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let coordinatorRoleId = "";
  /** The chat every test types into. */
  let taskId = "";
  let coordinatorAgentId = 0;
  /** A second, untouched task. Publishing a Result moves a task out of
   *  execution, and only one is accepted, so the two tests that need that frame
   *  cannot share one task. */
  let spareTaskId = "";
  let spareCoordinatorAgentId = 0;

  /** The task-detail reads, as they appear in a batched tRPC request URL. */
  const TASK_DETAIL_PROCEDURES = [
    "task.snapshot",
    "task.planSlice",
    "task.todoSlice",
    "task.resultSlice",
    "task.artifactSlice",
    "task.agentSlice",
    "task.projectSetupSlice",
  ];

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  function composer(page: Page): Locator {
    return page.getByTestId("chat-composer");
  }

  function composerEditor(page: Page): Locator {
    return composer(page).locator(READY_EDITOR);
  }

  function composerPopover(page: Page): Locator {
    return composer(page).getByTestId("mention-popover");
  }

  function mentionRows(popover: Locator): Locator {
    return popover.locator('[data-testid^="mention-agent-"], [data-testid^="mention-role-"]');
  }

  /** The composer's render counter, written by `ChatComposer` on every render. */
  async function composerRenders(page: Page): Promise<number> {
    const raw = await composer(page).getAttribute("data-composer-renders");
    if (raw === null) throw new Error("composer render counter is missing");
    return Number(raw);
  }

  /**
   * Intercept every tRPC batch that reads part of the task detail.
   *
   * `started` resolves on the FIRST matching request, which is the only proof a
   * spec has that the read it provoked actually left the browser — releasing on
   * a timer instead lets the gate open before the frame is processed, and the
   * refetch then sails through an already-resolved promise.
   *
   * `mode: "hold"` parks matching requests until `release()`; `mode: "fail"`
   * aborts them. The optional procedure list isolates a surface's hydration
   * prerequisites while the other task-detail reads complete.
   */
  async function interceptTaskDetailReads(
    page: Page,
    opts?: { mode?: "hold" | "fail"; match?: readonly string[] },
  ) {
    const mode = opts?.mode ?? "hold";
    const match = opts?.match ?? TASK_DETAIL_PROCEDURES;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let calls = 0;
    await page.route("**/api/trpc/**", async (route) => {
      const url = route.request().url();
      if (match.some((name) => url.includes(name))) {
        calls += 1;
        markStarted();
        if (mode === "fail") {
          await route.abort();
          return;
        }
        await held;
      }
      // A request the page abandoned while this handler waited is already
      // handled by the time it gets here, and `continue()` throws for it.
      await route.continue().catch(() => undefined);
    });
    return {
      release,
      started,
      calls: () => calls,
      dispose: async () => {
        release();
        await page.unroute("**/api/trpc/**");
      },
    };
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-hydration-${unique}@example.com`,
      password: "password12345",
      handle: `pwhydration-${unique}`,
      organizationHandle: `hydration-e2e-${unique}`,
    });
  });

  test("setup: a project with a running task", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    // Repo-less, so the task's deliverable is an answer and no git path runs.
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `hydration-${uniqueSuffix()}`,
    });
    if (!project) throw new Error("Failed to create project");
    projectId = project.id;

    const coordinatorRole = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Composer hydration fixture",
      systemPrompt: "Receive composer input",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorRole) throw new Error("Failed to create coordinator role");
    coordinatorRoleId = coordinatorRole.id;

    const seedChatTask = async () => {
      const task = await client.task.create.mutate({
        projectId,
        slug: `hydration-${uniqueSuffix()}`,
        title: "Composer hydration",
        content: "Composer hydration",
        deliverable: "answer",
        requirePlanApproval: false,
      });
      // `created` renders the setup view, not the chat. The inert coordinator
      // row gives composer input a transcript owner without starting a runtime,
      // and the extra agents give the mention popover rows to show.
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: task.id,
        preset: "executing",
      });
      const coordinator = await client.e2e.injectAgent.mutate({
        projectId,
        taskId: task.id,
        roleId: coordinatorRoleId,
        wireName: "coordinator",
        state: "idle",
      });
      for (let i = 0; i < 3; i++) {
        await client.e2e.injectAgent.mutate({
          projectId,
          taskId: task.id,
          roleId: coordinatorRoleId,
          wireName: `hydration-agent-${String(i)}`,
        });
      }
      return { taskId: task.id, coordinatorAgentId: coordinator.agentId };
    };

    const main = await seedChatTask();
    taskId = main.taskId;
    coordinatorAgentId = main.coordinatorAgentId;
    const spare = await seedChatTask();
    spareTaskId = spare.taskId;
    spareCoordinatorAgentId = spare.coordinatorAgentId;
  });

  /**
   * Park the caret before `text` with one DOM selection write instead of a run
   * of arrow keys, so no keystroke can race the editor's selection read. Shift
   * then flushes the selection through the editor's key handler without moving it.
   */
  async function placeCaretBefore(editor: Locator, text: string) {
    await editor.evaluate((el, needle) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent?.indexOf(needle) ?? -1;
        if (at === -1) continue;
        document.getSelection()?.setPosition(node, at);
        return;
      }
      throw new Error(`missing composer text: ${needle}`);
    }, text);
    await editor.press("Shift");
  }

  async function openLoadedChat(page: Page, task = taskId) {
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${task}`);
    await suppressToastPointerEvents(page);
    const editor = composerEditor(page);
    await expect(editor).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(composerPopover(page)).toHaveAttribute("data-provider-ready", "true", {
      timeout: UI_TIMEOUT,
    });
    return editor;
  }

  test("the header fills before the composer prerequisites", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const hold = await interceptTaskDetailReads(page, {
      match: ["task.planSlice", "task.todoSlice"],
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    await hold.started;
    await expect(page.getByRole("textbox", { name: "Task title", exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("task-chat-loading")).toHaveCount(0);
    await expect(page.getByTestId("task-composer-loading")).toBeVisible();
    await expect(composerEditor(page)).toHaveCount(0);

    hold.release();
    await expect(page.getByTestId("task-chat-loading")).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(composerEditor(page)).toHaveCount(1, { timeout: UI_TIMEOUT });
    await hold.dispose();
  });

  test("a setup task waiting on its slices loads as the setup page", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // A fresh `task.create` stays in setup.
    const setupTask = await client.task.create.mutate({
      projectId,
      slug: `hydration-setup-${uniqueSuffix()}`,
      title: "Setup hydration",
      content: "Setup hydration",
      deliverable: "answer",
    });
    // The setup view owns its prerequisite wait once the snapshot identifies the phase.
    const hold = await interceptTaskDetailReads(page, {
      match: TASK_DETAIL_PROCEDURES.filter((name) => name !== "task.snapshot"),
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${setupTask.id}`);

    const loading = page.locator('[data-variant="setup"]');
    await expect(loading).toHaveAttribute("data-variant", "setup", { timeout: UI_TIMEOUT });

    hold.release();
    await expect(loading).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("task-setup-content")).toBeVisible({ timeout: UI_TIMEOUT });
    await hold.dispose();
  });

  test("socket traffic neither re-renders the composer nor disturbs it", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const editor = await openLoadedChat(page);
    const popover = composerPopover(page);

    // A `/ws/user` + `/ws/ui` entity frame with no heavy slice in it: a title
    // change names only the `tasks` source. The chat view re-renders — the
    // header proves it — and the memoized composer must not.
    const rendersBefore = await composerRenders(page);
    const newTitle = `Composer hydration ${uniqueSuffix()}`;
    await client.task.update.mutate({ projectId, taskId, title: newTitle });
    await expect(page.getByRole("textbox", { name: "Task title", exact: true })).toHaveValue(
      newTitle,
      { timeout: UI_TIMEOUT },
    );
    expect(await composerRenders(page)).toBe(rendersBefore);

    // Park the caret inside the text. It lives in the editor's selection, which
    // is what a remount throws away.
    await editor.click();
    await page.keyboard.insertText("hello world");
    await expect(editor).toContainText("hello world", { timeout: UI_TIMEOUT });
    await placeCaretBefore(editor, "world");

    // Now a frame that DOES name a heavy slice the chat reads. A Result
    // published through the production service writes `task_results` and
    // `result_attempts`, both in the `results` entry of
    // TASK_ENTITY_LAZY_SLICE_DEPENDENCIES, so the client refetches
    // `task.resultSlice` (and `task.actions`) and replays the transcript event
    // over `/ws/ui`. Nothing about that is supposed to move the composer: no
    // pending plan, no setup view, and the Result panel opens only on a click.
    const hold = await interceptTaskDetailReads(page, { match: ["task.resultSlice"] });
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId,
      coordinatorAgentId,
      commandId: `hydration-${uniqueSuffix()}`,
      summary: "A Result landing while the user is mid-sentence.",
    });
    // The refetch has actually left the browser — so the assertions below are
    // about the state DURING it, not about a frame the page has yet to see.
    await hold.started;

    // Typing into the middle of that traffic, which is the case the user
    // reported: the mention menu opens on this keystroke and stays open.
    await page.keyboard.type("@");
    await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(mentionRows(popover).first()).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(editor).toBeFocused();
    await expect(editor).toHaveText("hello @world");

    hold.release();
    await expect(page.getByTestId("task-chat-loading")).toHaveCount(0);
    await expect(editor).toBeFocused();
    await expect(popover).toBeVisible();
    await expect(mentionRows(popover).first()).toBeVisible();

    // No repair keystroke before this one: `X` lands wherever the caret
    // actually is. After the `@` is the caret the user left; at the head of the
    // document (`Xhello @world`) is a composer that was rebuilt underneath them.
    await editor.pressSequentially("X", { delay: 0 });
    await expect(editor).toHaveText("hello @Xworld", { timeout: UI_TIMEOUT });
    await hold.dispose();
  });

  test("a failed first load offers a retry that reloads the task detail", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // Only the snapshot read fails. The slice queries are `enabled` on it, so
    // nothing else is even asked — which is why Retry has to reset the snapshot
    // query and not only refetch the slices.
    const failing = await interceptTaskDetailReads(page, {
      mode: "fail",
      match: ["task.snapshot"],
    });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await suppressToastPointerEvents(page);

    // React Query retries a failed query three times (1s, 2s, 4s apart) before
    // the error surfaces. Each aborted request reads as a network failure, so
    // reachability recovery refetches the snapshot once more, retries included,
    // before the error settles: two rounds of about 7s each.
    const retry = page.getByRole("button", { name: "Retry" });
    await expect(page.getByText("Task details could not be loaded.")).toBeVisible({
      timeout: 30_000,
    });
    await expect(composerEditor(page)).toHaveCount(0);

    await failing.dispose();
    await retry.click();
    // The Result submitted by the socket-traffic case adds an inline editor.
    // Wait for that editor too so the count checks the two-editor scenario.
    const feedbackEditor = page
      .getByTestId("result-card")
      .locator(READY_EDITOR)
      .and(page.getByRole("textbox", { name: "Requested changes", exact: true }));
    await expect(feedbackEditor).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(composerEditor(page)).toHaveCount(1, { timeout: UI_TIMEOUT });
    await expect(page.getByText("Task details could not be loaded.")).toHaveCount(0);
  });

  test("a failed background refetch leaves the loaded composer untouched", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const editor = await openLoadedChat(page, spareTaskId);
    const popover = composerPopover(page);

    await editor.click();
    await page.keyboard.insertText("hello world");
    await expect(editor).toContainText("hello world", { timeout: UI_TIMEOUT });
    await placeCaretBefore(editor, "world");
    await page.keyboard.type("@");
    await expect(popover).toBeVisible({ timeout: UI_TIMEOUT });

    // Every refetch of this slice now fails, while the cached slice data stays
    // perfectly usable. `heavySlices.error` is set the whole time — an error
    // gate that does not ask whether there is anything to show would replace
    // the chat here and take the live editor with it.
    const failing = await interceptTaskDetailReads(page, {
      mode: "fail",
      match: ["task.resultSlice"],
    });
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId: spareTaskId,
      coordinatorAgentId: spareCoordinatorAgentId,
      commandId: `hydration-fail-${uniqueSuffix()}`,
      summary: "A Result whose slice read never lands.",
    });
    await failing.started;
    // Four attempts: the first plus React Query's three retries. Waiting for
    // them is waiting for `error` to be set, which is the state under test.
    await expect.poll(() => failing.calls(), { timeout: UI_TIMEOUT }).toBeGreaterThanOrEqual(4);

    // Nowhere on the page: the chat AND the right rail both read these slices,
    // and neither may trade a live surface for an error card while its cached
    // data is still usable.
    await expect(page.getByText("Task details could not be loaded.")).toHaveCount(0);
    await expect(editor).toBeFocused();
    await expect(popover).toBeVisible();
    await expect(editor).toHaveText("hello @world");
    await editor.pressSequentially("X", { delay: 0 });
    await expect(editor).toHaveText("hello @Xworld", { timeout: UI_TIMEOUT });
    await failing.dispose();
  });
});
